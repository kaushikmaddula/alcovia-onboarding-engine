// Stage 6 (working example): the daily study-log check.
//
// Every day at the configured IST time (6 PM by default, inside the send window):
//   missed today                    -> nudge the student
//   missed N days in a row (2)      -> also nudge the parent
//   missed M days in a row (3)      -> escalate to the CRO once, with context
import { tx } from './db.js';
import { DAY, istDate, nextIstTime } from './time.js';
import { notify } from './messaging.js';
import { scheduleJob } from './worker.js';
import { logEvent } from './events.js';

export function scheduleEngagementCheck(ctx, student) {
  const runAt = nextIstTime(ctx.now(), ctx.config().engagement.checkTimeIst);
  scheduleJob(ctx, {
    type: 'engagement',
    studentId: student.id,
    payload: { epoch: student.epoch },
    dedupeKey: `engage:${student.id}:${istDate(runAt)}:e${student.epoch}`,
    runAt,
  });
}

const daysBetween = (fromDate, toDate) => Math.round((Date.parse(toDate) - Date.parse(fromDate)) / DAY);

export function runEngagementCheck(ctx, job) {
  tx(ctx.db, () => {
    const s = ctx.db.prepare('SELECT * FROM students WHERE id = ?').get(job.student_id);
    if (!s || s.stage !== 'ACTIVE' || s.paused || s.epoch !== job.payload.epoch) return;
    const cfg = ctx.config().engagement;
    const today = istDate(ctx.now());
    // Days in a row with no log, counting today.
    const missed = s.last_log_date
      ? daysBetween(s.last_log_date, today)
      : daysBetween(istDate(s.onboarded_at), today) + 1;

    if (missed >= 1) {
      notify(ctx, s, 'student', 'log_nudge_student', { days: missed }, `log:${s.id}:${today}`);
      if (missed >= cfg.nudgeParentAfterDays) notify(ctx, s, 'parent', 'log_nudge_parent', { days: missed }, `log:${s.id}:${today}`);
      if (missed >= cfg.escalateCroAfterDays) {
        // Once per inactive streak, not every day.
        const streak = s.last_log_date ?? 'never';
        const ids = notify(ctx, s, 'cro', 'inactive_escalation_cro', { days: missed, lastLog: streak }, `inactive:${s.id}:${streak}`);
        if (ids.some(Boolean)) {
          ctx.db.prepare('UPDATE students SET attention = ? WHERE id = ?').run(`Inactive: no study log for ${missed} days`, s.id);
          logEvent(ctx, s.id, 'attention', `Inactive for ${missed} days, escalated to CRO`);
        }
      }
      logEvent(ctx, s.id, 'engagement', `No study log for ${missed} day(s); nudges sent`);
    }
    scheduleEngagementCheck(ctx, s);
  });
}

export function logStudy(ctx, studentId) {
  tx(ctx.db, () => {
    const today = istDate(ctx.now());
    ctx.db.prepare('INSERT INTO study_logs (student_id, date, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(studentId, today, ctx.now());
    ctx.db
      .prepare("UPDATE students SET last_log_date = ?, attention = CASE WHEN attention LIKE 'Inactive:%' THEN NULL ELSE attention END WHERE id = ?")
      .run(today, studentId);
    logEvent(ctx, studentId, 'study_log', `Study logged for ${today}`);
  });
}
