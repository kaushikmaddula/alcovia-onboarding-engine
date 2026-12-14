// Read-only views for the admin panel: what needs a person, what each student
// is waiting for, health checks against our own promises, and funnel numbers.
// Everything here is computed from the source tables on every request, so it
// cannot drift out of date.
import { formatIst, isQuiet, HOUR } from './time.js';
import { STAGES } from './pipeline.js';

// ---- "Needs attention" ------------------------------------------------------

export function needsAttention(ctx) {
  const db = ctx.db;
  const cfg = ctx.config();
  const items = [];
  for (const m of db
    .prepare(
      `SELECT m.*, s.name AS student_name FROM messages m JOIN students s ON s.id = m.student_id
       WHERE m.status = 'failed' AND m.acknowledged = 0 ORDER BY m.created_at DESC`,
    )
    .all()) {
    const what = { invalid_number: 'Invalid phone number', not_on_whatsapp: 'Not on WhatsApp', bounced: 'Email bounced' }[m.error_kind] ?? 'Send failed';
    const fallback = m.fallback_channel ? ` (tried ${m.fallback_channel} instead)` : '';
    items.push({ kind: what, studentId: m.student_id, studentName: m.student_name, detail: `${m.channel} to ${m.to_addr}: ${m.last_error}${fallback}`, messageId: m.id, at: m.created_at });
  }
  for (const s of db.prepare('SELECT * FROM students WHERE attention IS NOT NULL').all()) {
    items.push({ kind: 'Needs a person', studentId: s.id, studentName: s.name, detail: s.attention, at: s.stage_entered_at });
  }
  const stuckBefore = ctx.now() - cfg.stuckAfterHours * HOUR;
  for (const s of db.prepare("SELECT * FROM students WHERE stage != 'ACTIVE' AND stage_entered_at < ? AND attention IS NULL").all(stuckBefore)) {
    items.push({ kind: 'Stuck', studentId: s.id, studentName: s.name, detail: `In "${STAGES[s.stage]}" for over ${cfg.stuckAfterHours} hours`, at: s.stage_entered_at });
  }
  for (const j of db.prepare("SELECT * FROM jobs WHERE status = 'failed'").all()) {
    items.push({ kind: 'Job failed', studentId: j.student_id, studentName: '', detail: `${j.type}: ${(j.last_error ?? '').split('\n')[0]}`, at: j.finished_at });
  }
  return items;
}

// ---- "What happens next" for one student, in plain words --------------------

const describeJob = (ctx, job) => {
  const p = JSON.parse(job.payload);
  if (job.type === 'reminder') return `Reminder ${p.n} (${p.stage === 'AWAITING_FORM' ? 'form' : 'app'})`;
  if (job.type === 'engagement') return 'Daily study-log check';
  if (job.type === 'session') return p.kind === 'reminder' ? 'Mentor session reminder' : 'Check if the mentor session was attended';
  const m = ctx.db.prepare('SELECT role, channel, template FROM messages WHERE id = ?').get(p.messageId);
  return m ? `Send ${m.template.replace(/_/g, ' ')} to ${m.role} by ${m.channel}` : 'Send a message';
};

export function upcomingFor(ctx, studentId) {
  return ctx.db
    .prepare("SELECT * FROM jobs WHERE student_id = ? AND status IN ('pending', 'running') ORDER BY run_at, id")
    .all(studentId)
    .map((job) => ({
      what: describeJob(ctx, job),
      at: job.run_at,
      movedFrom: job.deferred_from,
    }));
}

export function nextStepText(ctx, student) {
  if (student.paused) return 'Paused by an admin';
  const next = upcomingFor(ctx, student.id)[0];
  if (!next) {
    if (student.stage === 'ONBOARDING_QUESTIONS') return 'Waiting for the student to answer questions';
    return student.attention ? 'Waiting for a person' : 'Nothing scheduled';
  }
  const moved = next.movedFrom ? ` (moved from ${formatIst(next.movedFrom).replace(/^\w+ \d+ \w+, /, '')} by quiet hours)` : '';
  return `${next.what} at ${formatIst(next.at)}${moved}`;
}

// ---- Health checks: does the system keep its own promises right now? --------

export function healthChecks(ctx) {
  const db = ctx.db;
  const cfg = ctx.config();
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const checks = [];
  const add = (name, bad, okText, badText) => checks.push({ name, ok: bad === 0, detail: bad === 0 ? okText : badText(bad) });

  add(
    'Stage matches the facts',
    one(`SELECT COUNT(*) AS n FROM students WHERE
          (stage = 'AWAITING_FORM' AND form_data IS NOT NULL) OR
          (stage != 'AWAITING_FORM' AND form_data IS NULL) OR
          (stage IN ('ONBOARDING_QUESTIONS', 'ACTIVE') AND first_login_at IS NULL) OR
          (stage = 'ACTIVE' AND onboarded_at IS NULL)`).n,
    'Every stage is backed by its form, login and answers',
    (n) => `${n} student(s) have a stage that does not match their data`,
  );
  add(
    'No one was messaged twice',
    one(`SELECT COUNT(*) AS n FROM (SELECT idempotency_key FROM provider_outbox GROUP BY idempotency_key HAVING COUNT(*) > 1)`).n +
      one(`SELECT COUNT(*) AS n FROM provider_outbox p LEFT JOIN messages m ON m.id = p.idempotency_key WHERE m.id IS NULL`).n,
    'Each message reached the provider at most once',
    (n) => `${n} message(s) reached the provider more than once`,
  );
  add(
    'Every trigger started at most one onboarding',
    one(`SELECT COUNT(*) AS n FROM (SELECT student_id FROM triggers WHERE outcome = 'started onboarding' GROUP BY student_id HAVING COUNT(*) > 1)`).n,
    `${one('SELECT COUNT(*) AS n FROM triggers').n} triggers received, no double starts`,
    (n) => `${n} student(s) were started twice`,
  );
  add(
    'No message is lost',
    one(`SELECT COUNT(*) AS n FROM messages m WHERE m.status IN ('queued', 'sending', 'retrying')
          AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key = 'deliver:' || m.id AND j.status IN ('pending', 'running'))`).n,
    'Every unsent message has a delivery job waiting',
    (n) => `${n} unsent message(s) have no delivery job`,
  );
  add(
    'Nothing was sent in quiet hours',
    db.prepare('SELECT accepted_at FROM provider_outbox').all().filter((r) => isQuiet(r.accepted_at, cfg.quietHours)).length,
    `No sends between ${cfg.quietHours.start} and ${cfg.quietHours.end} IST`,
    (n) => `${n} send(s) happened in quiet hours (was the window changed later?)`,
  );
  const chased = db
    .prepare(`SELECT s.id, (SELECT COUNT(*) FROM jobs j WHERE j.student_id = s.id AND j.type = 'reminder' AND j.status IN ('pending', 'running')) AS n
              FROM students s WHERE s.stage IN ('AWAITING_FORM', 'AWAITING_APP_LOGIN') AND s.paused = 0 AND s.reminders_sent < ?`)
    .all(cfg.maxReminders);
  add(
    'Every waiting student has exactly one next reminder',
    chased.filter((r) => r.n !== 1).length,
    `${chased.length} student(s) being chased, each with one reminder lined up`,
    (n) => `${n} student(s) have no reminder or more than one`,
  );
  add(
    'No job gave up silently',
    one("SELECT COUNT(*) AS n FROM jobs WHERE status = 'failed'").n,
    'No failed jobs',
    (n) => `${n} job(s) failed for good; they are listed in Needs attention`,
  );
  return checks;
}

// ---- Funnel and delivery numbers --------------------------------------------

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

export function metrics(ctx) {
  const db = ctx.db;
  const total = db.prepare('SELECT COUNT(*) AS n FROM students').get().n;
  const reached = (stage) => db.prepare('SELECT COUNT(DISTINCT student_id) AS n FROM stage_history WHERE to_stage = ?').get(stage).n;
  const funnel = Object.entries(STAGES).map(([key, label]) => ({
    key,
    label,
    now: db.prepare('SELECT COUNT(*) AS n FROM students WHERE stage = ?').get(key).n,
    reached: reached(key),
  }));
  const timeTo = (from, to) =>
    median(
      db
        .prepare(`SELECT b.at - a.at AS d FROM stage_history a JOIN stage_history b ON a.student_id = b.student_id
                  WHERE a.to_stage = ? AND b.to_stage = ?`)
        .all(from, to)
        .map((r) => r.d),
    );
  const durations = [
    { label: 'Payment to form filled', ms: timeTo('AWAITING_FORM', 'AWAITING_APP_LOGIN') },
    { label: 'Form filled to first login', ms: timeTo('AWAITING_APP_LOGIN', 'ONBOARDING_QUESTIONS') },
    { label: 'First login to onboarded', ms: timeTo('ONBOARDING_QUESTIONS', 'ACTIVE') },
  ];
  const formVia = db.prepare("SELECT form_via AS label, COUNT(*) AS n FROM students WHERE form_via IS NOT NULL GROUP BY form_via ORDER BY n DESC").all();
  const channels = db
    .prepare(`SELECT channel, SUM(status = 'delivered') AS delivered, SUM(status = 'failed') AS failed,
                SUM(status IN ('queued', 'sending', 'retrying')) AS pending, SUM(attempts > 1) AS retried
              FROM messages GROUP BY channel ORDER BY channel`)
    .all();
  const deferred = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE deferred_from IS NOT NULL").get().n;
  const fallbacks = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE fallback_of IS NOT NULL').get().n;
  return { total, funnel, durations, formVia, channels, deferred, fallbacks };
}

