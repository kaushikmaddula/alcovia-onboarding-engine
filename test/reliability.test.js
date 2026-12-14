import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshEngine, enroll, outbox, run, ist, latestToken, parent } from './helpers.js';
import { createEngine } from '../src/engine.js';
import { enrollStudent, handlePaymentWebhook, signWebhook } from '../src/enroll.js';
import { advanceTime, runDueJobs, SimulatedCrash } from '../src/worker.js';
import { submitForm, pauseStudent, resumeStudent, getStudent, handleExpiredFormLink } from '../src/pipeline.js';
import { checkToken } from '../src/tokens.js';
import { saveConfig } from '../src/config.js';
import { healthChecks, needsAttention } from '../src/insights.js';
import { DAY, HOUR, MINUTE } from '../src/time.js';

const count = (ctx, sql) => ctx.db.prepare(sql).get().n;

function paymentEvent(paymentId, notes = {}) {
  return JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: paymentId, amount: 4999900, notes: { student_name: 'Diya Shah', parent_name: 'Kiran Shah', parent_phone: '9811122233', parent_email: 'kiran@example.com', ...notes } } } },
  });
}

test('the same payment webhook twice starts onboarding once', async () => {
  const ctx = freshEngine();
  const body = paymentEvent('pay_ABC');
  const sig = signWebhook(ctx.webhookSecret, body);
  const first = handlePaymentWebhook(ctx, body, sig);
  const second = handlePaymentWebhook(ctx, body, sig);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(second.duplicate, true);
  await run(ctx);
  assert.equal(count(ctx, 'SELECT COUNT(*) AS n FROM students'), 1);
  assert.equal(outbox(ctx).filter((r) => r.body.includes('/f/')).length, 2); // one WhatsApp + one email, not four
});

test('a webhook with a bad signature is rejected and changes nothing', () => {
  const ctx = freshEngine();
  const result = handlePaymentWebhook(ctx, paymentEvent('pay_X'), 'forged');
  assert.equal(result.status, 401);
  assert.equal(count(ctx, 'SELECT COUNT(*) AS n FROM students'), 0);
});

test('an admin double-clicking "grant trial" creates one student', () => {
  const ctx = freshEngine();
  const trial = { source: 'trial', idempotencyKey: 'trial:form-123', student: { name: 'Ishaan Mehta' }, parent };
  enrollStudent(ctx, trial);
  const again = enrollStudent(ctx, trial);
  assert.equal(again.duplicate, true);
  assert.equal(count(ctx, 'SELECT COUNT(*) AS n FROM students'), 1);
});

test('paying after a trial upgrades the plan and does not restart onboarding', async () => {
  const ctx = freshEngine();
  enrollStudent(ctx, { source: 'trial', idempotencyKey: 'trial:t1', student: { name: 'Aarav Rao' }, parent });
  await run(ctx);
  const before = outbox(ctx).length;
  const result = enroll(ctx); // payment for the same child (same parent phone + name)
  await run(ctx);
  assert.equal(result.duplicate, true);
  assert.equal(getStudent(ctx, result.student.id).plan, 'paid');
  assert.equal(outbox(ctx).length, before, 'no new messages');
});

test('a crash right after the provider accepted a message does not send it twice', async () => {
  const ctx = freshEngine();
  enroll(ctx);
  let crashed = false;
  ctx.hooks.afterProviderSend = () => {
    if (!crashed) {
      crashed = true;
      throw new SimulatedCrash('power cut');
    }
  };
  await assert.rejects(runDueJobs(ctx), SimulatedCrash);
  const dbPath = ctx.db.location();
  ctx.close();

  // "Restart": a brand-new engine on the same database file.
  const restarted = createEngine({ dbPath, baseUrl: 'http://test', frozenClock: true });
  await advanceTime(restarted, 5 * MINUTE); // lease of the half-done job runs out
  const firstLinks = outbox(restarted).filter((r) => r.body.includes('/f/') && r.channel === 'whatsapp');
  assert.equal(firstLinks.length, 1, 'the parent got the link exactly once');
  assert.equal(count(restarted, "SELECT COUNT(*) AS n FROM messages WHERE status = 'delivered'"), outbox(restarted).length);
  assert.ok(healthChecks(restarted).every((c) => c.ok), JSON.stringify(healthChecks(restarted)));
});

test('a restart loses no scheduled reminders', async () => {
  const ctx = freshEngine(ist('2026-12-14', '09:00'));
  enroll(ctx);
  await run(ctx);
  const dbPath = ctx.db.location();
  ctx.close();
  const restarted = createEngine({ dbPath, baseUrl: 'http://test', frozenClock: true });
  await advanceTime(restarted, 9 * HOUR); // 1 PM and 5 PM reminders
  assert.equal(outbox(restarted).filter((r) => r.body.startsWith('Hi Meena Rao, a gentle reminder') && r.channel === 'whatsapp').length, 2);
});

test('temporary provider errors are retried with back-off until they succeed', async () => {
  const ctx = freshEngine(ist('2026-12-14', '10:00'), { random: (() => { const seq = [0, 0, 0, 0, 0.99]; let i = 0; return () => seq[i++] ?? 0.99; })() });
  saveConfig(ctx.db, { ...ctx.config(), simulation: { transientFailureRate: 0.5 } });
  enroll(ctx);
  await advanceTime(ctx, 30 * MINUTE);
  const messages = ctx.db.prepare('SELECT status, attempts FROM messages').all();
  assert.ok(messages.every((m) => m.status === 'delivered'), 'every message got through in the end');
  assert.ok(messages.some((m) => m.attempts === 3), 'one needed two retries (failed, failed, delivered)');
  assert.equal(count(ctx, "SELECT COUNT(*) AS n FROM messages WHERE fallback_of IS NOT NULL"), 0, 'no fallback needed for a temporary error');
});

test('an invalid number falls back to SMS, then shows in Needs attention; email still goes out', async () => {
  const ctx = freshEngine();
  enroll(ctx, { parent: { ...parent, phone: '9800000000' } });
  await advanceTime(ctx, 5 * MINUTE);
  const failed = ctx.db.prepare("SELECT channel FROM messages WHERE status = 'failed' ORDER BY created_at").all().map((m) => m.channel);
  assert.deepEqual(failed, ['whatsapp', 'sms']);
  assert.ok(needsAttention(ctx).some((i) => i.kind === 'Invalid phone number'));
  assert.ok(outbox(ctx).some((r) => r.channel === 'email' && r.to_addr === 'meena@example.com'));
});

test('a parent not on WhatsApp gets the same message by SMS', async () => {
  const ctx = freshEngine();
  enroll(ctx, { parent: { ...parent, phone: '9800001111' } });
  await advanceTime(ctx, 5 * MINUTE);
  assert.ok(outbox(ctx).some((r) => r.channel === 'sms' && r.body.includes('/f/')));
});

test('pause stops all automatic messages; resume picks up again', async () => {
  const ctx = freshEngine(ist('2026-12-14', '09:00'));
  const { student } = enroll(ctx);
  await run(ctx);
  pauseStudent(ctx, student.id);
  const before = outbox(ctx).length;
  await advanceTime(ctx, 2 * DAY);
  assert.equal(outbox(ctx).length, before, 'nothing sent while paused');
  resumeStudent(ctx, student.id);
  await advanceTime(ctx, 5 * HOUR);
  assert.ok(outbox(ctx).length > before, 'reminders resumed');
  assert.ok(healthChecks(ctx).every((c) => c.ok), JSON.stringify(healthChecks(ctx)));
});

test('links expire, cannot reach other students, and an expired click sends a fresh link', async () => {
  const ctx = freshEngine();
  const a = enroll(ctx).student;
  enrollStudent(ctx, { source: 'trial', idempotencyKey: 'trial:b', student: { name: 'Other Kid' }, parent: { name: 'Other Parent', phone: '9700000001' } });
  await run(ctx);
  const tokenA = latestToken(ctx, 'f');
  assert.equal(checkToken(ctx, 'made-up-token-made-up-token', 'form').status, 'invalid');
  assert.equal(checkToken(ctx, tokenA, 'app').status, 'invalid', 'a form link is not an app link');

  await advanceTime(ctx, 8 * DAY);
  const { token, status } = checkToken(ctx, tokenA, 'form');
  assert.equal(status, 'expired');
  assert.equal(submitForm(ctx, tokenA, { school: 'X', grade: '9' }).status, 'expired');
  assert.equal(handleExpiredFormLink(ctx, token), true);
  await advanceTime(ctx, HOUR);
  const fresh = outbox(ctx).filter((r) => r.to_addr === '+919876543210' && r.body.includes('/f/')).at(-1);
  const freshToken = fresh.body.match(/\/f\/([A-Za-z0-9_-]+)/)[1];
  assert.equal(submitForm(ctx, freshToken, { school: 'DPS', grade: '9' }).status, 'ok');
  assert.equal(getStudent(ctx, a.id).stage, 'AWAITING_APP_LOGIN');
});

test('a question tree that refers to a later question is rejected at save time', () => {
  const ctx = freshEngine();
  const bad = structuredClone(ctx.config());
  bad.questionTree.questions[0].showIf = [{ q: 'exam_prep', in: ['yes'] }];
  const errors = saveConfig(ctx.db, bad);
  assert.match(errors.join(' '), /not an earlier question/);
});
