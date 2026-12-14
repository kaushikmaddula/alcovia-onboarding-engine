// Sending messages without duplicates and without silent failures.
//
// 1. queueMessage() writes the message to the messages table (the outbox) and
//    schedules a 'deliver' job, in the same transaction as the change that
//    caused it. Its dedupe_key means queueing the same message twice is a no-op.
// 2. The deliver job calls the provider with the message id as idempotency key,
//    so a retry after a crash cannot send it twice.
// 3. A temporary error is retried with back-off. A permanent error (or running
//    out of retries) marks the message failed, tries the fallback channel
//    (WhatsApp -> SMS), and the failure shows in the admin "needs attention" list.
import { newId, tx } from './db.js';
import { isQuiet, nextAllowed, MINUTE } from './time.js';
import { scheduleJob } from './worker.js';
import { logEvent } from './events.js';

export function render(template, vars) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => (vars[key] ?? '').toString());
}

export function queueMessage(ctx, { studentId, role, channel, to, fallbackChannel = null, templateKey, vars = {}, body = null, dedupeKey, manual = false, fallbackOf = null }) {
  const cfg = ctx.config();
  const id = newId('msg');
  const text = body ?? render(cfg.templates[templateKey] ?? templateKey, vars);
  const scheduledFor = nextAllowed(ctx.now(), cfg.quietHours);
  const result = ctx.db
    .prepare(
      `INSERT INTO messages (id, student_id, dedupe_key, role, channel, to_addr, template, body, status, fallback_channel,
         fallback_of, manual, created_at, scheduled_for)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING`,
    )
    .run(id, studentId, dedupeKey, role, channel, to, templateKey, text, fallbackChannel, fallbackOf, manual ? 1 : 0, ctx.now(), scheduledFor);
  if (result.changes === 0) return null; // already queued before: nothing to do
  scheduleJob(ctx, { type: 'deliver', studentId, payload: { messageId: id }, dedupeKey: `deliver:${id}` });
  return id;
}

// Send one notification to a person on every channel we have for them.
// Phones get WhatsApp first with SMS as the fallback; parents also get email.
export function notify(ctx, student, role, templateKey, vars, key, { manual = false } = {}) {
  const cro = ctx.config().cros.find((c) => c.id === student.cro_id) ?? ctx.config().cros[0];
  const targets = [];
  if (role === 'parent') {
    if (student.parent_phone) targets.push({ channel: 'whatsapp', to: student.parent_phone, fallbackChannel: 'sms' });
    if (student.parent_email) targets.push({ channel: 'email', to: student.parent_email });
  } else if (role === 'student') {
    if (student.phone) targets.push({ channel: 'whatsapp', to: student.phone, fallbackChannel: 'sms' });
  } else if (role === 'cro') {
    targets.push({ channel: 'email', to: cro.email });
  }
  return targets.map((t) =>
    queueMessage(ctx, {
      studentId: student.id,
      role,
      ...t,
      templateKey,
      vars: { ...studentVars(student), croName: cro.name, ...vars },
      dedupeKey: `${key}:${role}:${t.channel}`,
      manual,
    }),
  );
}

export function studentVars(s) {
  return {
    studentName: s.name,
    studentFirstName: s.name.split(' ')[0],
    parentName: s.parent_name,
    parentPhone: s.parent_phone ?? 'no phone',
    plan: s.plan,
  };
}

// Job handler: deliver one message.
export async function deliverMessage(ctx, job) {
  const db = ctx.db;
  const cfg = ctx.config();
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(job.payload.messageId);
  if (!msg || ['delivered', 'failed', 'cancelled'].includes(msg.status)) return; // already settled

  // Quiet hours are checked again at send time, in case time or settings moved on.
  const now = ctx.now();
  if (isQuiet(now, cfg.quietHours)) return { rescheduleAt: nextAllowed(now, cfg.quietHours) };

  const student = db.prepare('SELECT paused FROM students WHERE id = ?').get(msg.student_id);
  if (student?.paused && !msg.manual) {
    db.prepare("UPDATE messages SET status = 'cancelled', last_error = 'automation paused' WHERE id = ?").run(msg.id);
    return;
  }

  db.prepare("UPDATE messages SET status = 'sending', attempts = attempts + 1 WHERE id = ?").run(msg.id);
  const attempt = msg.attempts + 1;
  try {
    const sent = await ctx.providers.send({ idempotencyKey: msg.id, channel: msg.channel, to: msg.to_addr, body: msg.body });
    ctx.hooks.afterProviderSend?.(msg); // the chaos button can "crash" here, after the provider accepted it
    db.prepare("UPDATE messages SET status = 'delivered', sent_at = ?, provider_id = ?, last_error = NULL WHERE id = ?").run(
      ctx.now(),
      sent.providerId,
      msg.id,
    );
  } catch (err) {
    if (!err.kind) throw err; // not a provider error (e.g. a simulated crash): let the worker handle it
    const canRetry = err.kind === 'transient' && attempt < cfg.retry.maxAttempts;
    if (canRetry) {
      const waits = cfg.retry.backoffMinutes;
      db.prepare("UPDATE messages SET status = 'retrying', last_error = ?, error_kind = ? WHERE id = ?").run(err.message, err.code, msg.id);
      return { rescheduleAt: ctx.now() + waits[Math.min(attempt - 1, waits.length - 1)] * MINUTE };
    }
    // One transaction: marking it failed and queueing the fallback happen together or not at all.
    tx(db, () => {
      db.prepare("UPDATE messages SET status = 'failed', last_error = ?, error_kind = ? WHERE id = ?").run(err.message, err.code, msg.id);
      logEvent(ctx, msg.student_id, 'send_failed', `${msg.channel} to ${msg.to_addr} failed: ${err.message}`);
      if (msg.fallback_channel) {
        queueMessage(ctx, {
          studentId: msg.student_id,
          role: msg.role,
          channel: msg.fallback_channel,
          to: msg.to_addr,
          templateKey: msg.template,
          body: msg.body, // same words, different channel
          dedupeKey: `${msg.dedupe_key}:fallback`,
          manual: !!msg.manual,
          fallbackOf: msg.id,
        });
        logEvent(ctx, msg.student_id, 'fallback', `Trying ${msg.fallback_channel} instead of ${msg.channel}`);
      }
    });
  }
}
