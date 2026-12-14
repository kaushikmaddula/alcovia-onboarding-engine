// Stage 6 example: mentor session reminders and "missed" alerts, with quiet hours.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshEngine, enroll, outbox, run, ist } from './helpers.js';
import { bookSession, markSessionAttended } from '../src/engagement.js';
import { advanceTime } from '../src/worker.js';
import { isQuiet } from '../src/time.js';
import { healthChecks } from '../src/insights.js';

const sessionMessages = (ctx) => outbox(ctx).filter((r) => r.body.includes('mentor session'));

test('a missed 9 PM session: reminder at 7 PM, missed alert to student, parent and CRO at 8 AM', async () => {
  const ctx = freshEngine(ist('2026-12-14', '10:00'));
  const { student } = enroll(ctx);
  await run(ctx);
  const { id } = bookSession(ctx, student.id, ist('2026-12-14', '21:00'));

  await advanceTime(ctx, ist('2026-12-15', '09:00') - ctx.now());
  const sent = sessionMessages(ctx);
  const reminders = sent.filter((r) => r.body.includes('session is at') || r.body.includes('has a mentor session'));
  const missed = sent.filter((r) => r.body.includes('missed'));

  assert.equal(reminders.length, 3); // student WhatsApp, parent WhatsApp, parent email
  assert.ok(reminders.every((r) => r.accepted_at === ist('2026-12-14', '19:00')));
  assert.equal(missed.length, 4); // + CRO email
  assert.ok(missed.every((r) => r.accepted_at === ist('2026-12-15', '08:00')), 'missed alert waits for 8 AM');
  assert.ok(sent.every((r) => !isQuiet(r.accepted_at, ctx.config().quietHours)));
  assert.equal(ctx.db.prepare('SELECT status FROM sessions WHERE id = ?').get(id).status, 'missed');
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM events WHERE student_id = ? AND detail LIKE 'Missed mentor session%'").get(student.id).n, 1);
  assert.ok(healthChecks(ctx).every((c) => c.ok), JSON.stringify(healthChecks(ctx)));
});

test('an attended session sends no missed alert, and a past time is refused', async () => {
  const ctx = freshEngine(ist('2026-12-14', '10:00'));
  const { student } = enroll(ctx);
  const { id } = bookSession(ctx, student.id, ist('2026-12-14', '15:00'));
  await advanceTime(ctx, ist('2026-12-14', '15:30') - ctx.now());
  markSessionAttended(ctx, id);
  markSessionAttended(ctx, id); // a double click changes nothing
  await advanceTime(ctx, 3 * 60 * 60 * 1000);
  assert.equal(sessionMessages(ctx).filter((r) => r.body.includes('missed')).length, 0);
  assert.equal(ctx.db.prepare('SELECT status FROM sessions WHERE id = ?').get(id).status, 'attended');
  assert.ok(bookSession(ctx, student.id, ist('2026-12-14', '09:00')).error);
});
