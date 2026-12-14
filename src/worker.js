// The durable job queue. Every future action (a reminder, a message delivery,
// a daily engagement check) is a row in the jobs table with a run_at time.
//
// Restart safety: a job is "claimed" by setting status = 'running' and a lease
// (locked_until). If the server dies mid-job, the lease runs out and the next
// worker picks the job up again. Handlers are written so running twice is safe.
import { nextAllowed, MINUTE } from './time.js';
import { logEvent } from './events.js';

const LEASE_MS = 2 * MINUTE;
const MAX_JOB_ATTEMPTS = 5;

// Thrown only by tests and the chaos button, to imitate the process dying.
export class SimulatedCrash extends Error {}

// Add a job. Quiet hours are applied here, in one place, for every kind of job.
// The same dedupe_key twice is ignored, so scheduling is safe to repeat.
export function scheduleJob(ctx, { type, studentId = null, payload = {}, dedupeKey, runAt }) {
  const wanted = runAt ?? ctx.now();
  const allowed = nextAllowed(wanted, ctx.config().quietHours);
  const result = ctx.db
    .prepare(
      `INSERT INTO jobs (type, student_id, payload, dedupe_key, run_at, deferred_from, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?) ON CONFLICT(dedupe_key) DO NOTHING`,
    )
    .run(type, studentId, JSON.stringify(payload), dedupeKey, allowed, allowed !== wanted ? wanted : null, ctx.now());
  return result.changes === 1;
}

export function cancelJobs(ctx, studentId, types) {
  const marks = types.map(() => '?').join(',');
  ctx.db
    .prepare(`UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE student_id = ? AND status = 'pending' AND type IN (${marks})`)
    .run(ctx.now(), studentId, ...types);
}

// Atomically take the oldest due job (or one whose lease ran out after a crash).
function claimNextJob(ctx) {
  const now = ctx.now();
  return ctx.db
    .prepare(
      `UPDATE jobs SET status = 'running', locked_until = ?, attempts = attempts + 1
       WHERE id = (
         SELECT id FROM jobs
         WHERE (status = 'pending' AND run_at <= ?) OR (status = 'running' AND locked_until < ?)
         ORDER BY run_at, id LIMIT 1
       )
       RETURNING *`,
    )
    .get(now + LEASE_MS, now, now);
}

async function runJob(ctx, job) {
  const handler = ctx.handlers[job.type];
  const db = ctx.db;
  try {
    if (!handler) throw new Error(`No handler for job type ${job.type}`);
    const result = await handler(ctx, { ...job, payload: JSON.parse(job.payload) });
    if (result?.rescheduleAt) {
      // Not a failure: e.g. quiet hours started, or a delivery is backing off.
      const allowed = nextAllowed(result.rescheduleAt, ctx.config().quietHours);
      db.prepare(
        `UPDATE jobs SET status = 'pending', run_at = ?, deferred_from = ?, attempts = 0, locked_until = NULL WHERE id = ?`,
      ).run(allowed, allowed !== result.rescheduleAt ? result.rescheduleAt : null, job.id);
    } else {
      db.prepare(`UPDATE jobs SET status = 'done', finished_at = ?, locked_until = NULL WHERE id = ?`).run(ctx.now(), job.id);
    }
  } catch (err) {
    if (err instanceof SimulatedCrash) throw err; // a "dead" process does not clean up after itself
    const failed = job.attempts >= MAX_JOB_ATTEMPTS;
    db.prepare(`UPDATE jobs SET status = ?, run_at = ?, last_error = ?, locked_until = NULL, finished_at = ? WHERE id = ?`).run(
      failed ? 'failed' : 'pending',
      ctx.now() + job.attempts * MINUTE,
      String(err.stack ?? err).slice(0, 500),
      failed ? ctx.now() : null,
      job.id,
    );
    // A job that keeps failing is never dropped silently: it lands in "needs attention".
    if (failed) logEvent(ctx, job.student_id, 'job_failed', `${job.type} gave up after ${job.attempts} tries: ${err.message}`);
  }
}

// Run every job that is due now. Returns how many ran.
export async function runDueJobs(ctx, limit = 5000) {
  let count = 0;
  while (count < limit) {
    const job = claimNextJob(ctx);
    if (!job) break;
    count++;
    await runJob(ctx, job);
  }
  return count;
}

// Only one runner at a time inside this process (the timer and the
// fast-forward button share this lock).
export function withLock(ctx, fn) {
  const run = ctx.lock.then(fn, fn);
  ctx.lock = run.catch(() => {});
  return run;
}

// The demo "time machine": move the clock forward step by step, stopping at
// every job on the way, so each reminder fires at the time it really would.
export function advanceTime(ctx, ms) {
  return withLock(ctx, async () => {
    const target = ctx.now() + ms;
    await runDueJobs(ctx);
    for (let i = 0; i < 10000; i++) {
      const next = ctx.db.prepare("SELECT MIN(run_at) AS t FROM jobs WHERE status = 'pending'").get().t;
      if (next == null || next > target) break;
      if (next > ctx.now()) ctx.setNow(next);
      await runDueJobs(ctx);
    }
    ctx.setNow(target);
    await runDueJobs(ctx);
  });
}

export function startWorker(ctx, everyMs = 1000) {
  const timer = setInterval(() => {
    withLock(ctx, () => runDueJobs(ctx)).catch((err) => console.error('worker error', err));
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
