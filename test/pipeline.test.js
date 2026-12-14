import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshEngine, enroll, outbox, run, ist, latestToken } from './helpers.js';
import { advanceTime } from '../src/worker.js';
import { submitForm, recordFirstLogin, answerQuestion, getStudent } from '../src/pipeline.js';
import { logStudy } from '../src/engagement.js';
import { nextQuestion } from '../src/questions.js';
import { healthChecks } from '../src/insights.js';
import { DAY, HOUR, formatIst } from '../src/time.js';

const parentWhatsApp = (ctx) => outbox(ctx).filter((r) => r.channel === 'whatsapp' && r.to_addr === '+919876543210');

test('reminders every 4 hours, pushed past quiet hours, escalated at 3, stopped at 6', async () => {
  const ctx = freshEngine(ist('2026-12-14', '14:00'));
  const { student } = enroll(ctx);
  await run(ctx);
  await advanceTime(ctx, 3 * DAY);

  const times = parentWhatsApp(ctx).map((r) => formatIst(r.accepted_at));
  assert.deepEqual(times, [
    'Mon 14 Dec, 2:00 PM IST', // first link
    'Mon 14 Dec, 6:00 PM IST', // reminder 1
    'Tue 15 Dec, 8:00 AM IST', // reminder 2 was due 10 PM -> moved to 8 AM, not skipped
    'Tue 15 Dec, 12:00 PM IST', // reminder 3 (CRO asked to call)
    'Tue 15 Dec, 4:00 PM IST', // reminder 4
    'Wed 16 Dec, 8:00 AM IST', // reminder 5 was due 8 PM -> 8 AM
    'Wed 16 Dec, 12:00 PM IST', // reminder 6, then automation stops
  ]);

  const cro = outbox(ctx).filter((r) => r.to_addr.includes('.cro@'));
  assert.ok(cro.some((r) => r.body.startsWith('Please call Meena Rao')), 'CRO was asked to call');
  assert.ok(cro.some((r) => r.body.startsWith('Automatic reminders have stopped')), 'CRO told automation stopped');
  const s = getStudent(ctx, student.id);
  assert.match(s.attention, /Automation stopped/);
  assert.equal(s.reminders_sent, 6);
  assert.ok(healthChecks(ctx).every((c) => c.ok), JSON.stringify(healthChecks(ctx)));
});

test('a student who pays at 11 PM gets the first link at 8 AM, never at night', async () => {
  const ctx = freshEngine(ist('2026-12-14', '23:00'));
  enroll(ctx);
  await advanceTime(ctx, 10 * HOUR);
  const first = parentWhatsApp(ctx)[0];
  assert.equal(first.accepted_at, ist('2026-12-15', '08:00'));
});

test('full journey: payment -> form -> app login -> adaptive questions -> active -> nudges', async () => {
  const ctx = freshEngine(ist('2026-12-14', '10:00'));
  const { student } = enroll(ctx);
  await run(ctx);

  // Stage 4: parent submits the form; reminders for the form stop at once.
  const formResult = submitForm(ctx, latestToken(ctx, 'f'), { school: 'DPS', grade: '10', studentPhone: '9123456789' });
  assert.equal(formResult.status, 'ok');
  assert.equal(getStudent(ctx, student.id).stage, 'AWAITING_APP_LOGIN');
  await run(ctx);
  const appLinks = outbox(ctx).filter((r) => r.body.includes('http://test/a/'));
  assert.deepEqual(appLinks.map((r) => r.to_addr).sort(), ['+919123456789', '+919876543210', 'meena@example.com']);
  assert.equal(
    ctx.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE type = 'reminder' AND status = 'pending' AND payload LIKE '%AWAITING_FORM%'").get().n,
    0,
  );

  // The same form link cannot be used twice.
  assert.equal(submitForm(ctx, latestToken(ctx, 'f'), { school: 'X', grade: '9' }).status, 'used');

  // Stage 4 -> 5: first login.
  await advanceTime(ctx, 5 * HOUR); // one app reminder goes out meanwhile
  assert.equal(recordFirstLogin(ctx, latestToken(ctx, 'a')).status, 'ok');
  assert.equal(getStudent(ctx, student.id).stage, 'ONBOARDING_QUESTIONS');

  // Stage 5: says "no" to exam prep, so exam questions never appear.
  const answer = (id, v) => assert.deepEqual(answerQuestion(ctx, student.id, id, v), { ok: true });
  answer('grade', '9');
  answer('exam_prep', 'no');
  const s1 = getStudent(ctx, student.id);
  assert.equal(nextQuestion(JSON.parse(s1.question_tree), JSON.parse(s1.answers)).id, 'study_struggle');
  assert.ok(answerQuestion(ctx, student.id, 'exam_name', 'jee').error, 'exam question is refused');
  answer('study_struggle', 'focus');
  answer('business_interest', 'no');
  answer('mentor_slot', 'weekend');
  assert.equal(getStudent(ctx, student.id).stage, 'ACTIVE');

  // Stage 6: no study logs -> student nudged, then parent, then CRO once.
  await advanceTime(ctx, 3 * DAY);
  const bodies = outbox(ctx).map((r) => r.body);
  assert.ok(bodies.some((b) => b.includes("not logged today's study")));
  assert.ok(bodies.some((b) => b.includes('has not logged study for 2 days')));
  assert.equal(bodies.filter((b) => b.includes('has not logged study for 3 days (last log')).length, 1);
  assert.match(getStudent(ctx, student.id).attention, /Inactive/);
  logStudy(ctx, student.id);
  assert.equal(getStudent(ctx, student.id).attention, null);
  assert.ok(healthChecks(ctx).every((c) => c.ok), JSON.stringify(healthChecks(ctx)));
});
