// Stage 6 (working example): the daily study-log check.
//
// Every day at the configured IST time (6 PM by default, inside the send window):
//   missed today                    -> nudge the student
//   missed N days in a row (2)      -> also nudge the parent
//   missed M days in a row (3)      -> escalate to the CRO once, with context
import { tx, newId } from './db.js';
import { DAY, HOUR, MINUTE, istDate, nextIstTime, formatIst } from './time.js';
import { notify } from './messaging.js';
import { scheduleJob, cancelJobs } from './worker.js';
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

// ---- Stage 6, second example: mentor sessions ------------------------------
//
// An admin books a session. Two jobs are saved at once:
//   N hours before  -> remind the student and parent (session is pending)
//   M minutes after -> if nobody marked it attended, it is "missed":
//                      tell the student, parent and CRO, and flag it in Needs attention
// Both jobs go through scheduleJob, so quiet hours apply like everywhere else.

export function bookSession(ctx, studentId, startsAt) {
  return tx(ctx.db, () => {
    const s = ctx.db.prepare('SELECT * FROM students WHERE id = ?').get(studentId);
    if (!s) return { error: 'Student not found' };
    if (!Number.isFinite(startsAt) || startsAt <= ctx.now()) return { error: 'Pick a time in the future' };
    const cfg = ctx.config().engagement;
    const id = newId('ses');
    ctx.db.prepare('INSERT INTO sessions (id, student_id, starts_at, created_at) VALUES (?, ?, ?, ?)').run(id, studentId, startsAt, ctx.now());
    const remindAt = startsAt - cfg.sessionReminderHours * HOUR;
    if (cfg.sessionReminderHours > 0 && remindAt > ctx.now()) {
      scheduleJob(ctx, { type: 'session', studentId, payload: { sessionId: id, kind: 'reminder' }, dedupeKey: `session:${id}:reminder`, runAt: remindAt });
    }
    scheduleJob(ctx, {
      type: 'session',
      studentId,
      payload: { sessionId: id, kind: 'missed' },
      dedupeKey: `session:${id}:missed`,
      runAt: startsAt + cfg.sessionMissedAfterMinutes * MINUTE,
    });
    logEvent(ctx, studentId, 'session', `Mentor session booked for ${formatIst(startsAt)}`);
    return { id };
  });
}

export function markSessionAttended(ctx, sessionId) {
  tx(ctx.db, () => {
    const r = ctx.db
      .prepare("UPDATE sessions SET status = 'attended', marked_at = ? WHERE id = ? AND status = 'scheduled' RETURNING student_id, starts_at")
      .get(ctx.now(), sessionId);
    if (!r) return;
    cancelSessionJobs(ctx, sessionId);
    logEvent(ctx, r.student_id, 'session', `Mentor session at ${formatIst(r.starts_at)} attended`);
  });
}

function cancelSessionJobs(ctx, sessionId) {
  ctx.db
    .prepare("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE type = 'session' AND status = 'pending' AND json_extract(payload, '$.sessionId') = ?")
    .run(ctx.now(), sessionId);
}

export function runSessionJob(ctx, job) {
  tx(ctx.db, () => {
    const { sessionId, kind } = job.payload;
    const session = ctx.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!session || session.status !== 'scheduled') return; // attended or already handled
    const s = ctx.db.prepare('SELECT * FROM students WHERE id = ?').get(session.student_id);
    if (!s || s.paused) return;
    const when = formatIst(session.starts_at);
    if (kind === 'reminder') {
      if (ctx.now() >= session.starts_at) return; // quiet hours pushed it past the start: too late to help
      notify(ctx, s, 'student', 'session_reminder_student', { when }, `session:${sessionId}:reminder`);
      notify(ctx, s, 'parent', 'session_reminder_parent', { when }, `session:${sessionId}:reminder`);
      return;
    }
    ctx.db.prepare("UPDATE sessions SET status = 'missed', marked_at = ? WHERE id = ?").run(ctx.now(), sessionId);
    for (const role of ['student', 'parent', 'cro']) notify(ctx, s, role, `session_missed_${role}`, { when }, `session:${sessionId}:missed`);
    ctx.db.prepare('UPDATE students SET attention = ? WHERE id = ?').run(`Missed mentor session (${when})`, s.id);
    logEvent(ctx, s.id, 'attention', `Missed mentor session at ${when}; student, parent and CRO told`);
  });
}
