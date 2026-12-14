// Stage 1: a student enters the pipeline from a payment webhook or an admin trial.
// Both paths call enrollStudent(), so everything after this point is identical.
//
// Two locks against starting onboarding twice:
// 1. The trigger's idempotency key (Razorpay payment id, or the trial form's
//    one-time key) is stored once. A repeated webhook or a double click finds it.
// 2. The student's identity (parent phone + student name) is unique. A payment
//    that arrives for a student already on a trial upgrades the plan instead of
//    restarting onboarding.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { tx, newId } from './db.js';
import { logEvent } from './events.js';
import { startFormStage, normalizePhone, getStudent } from './pipeline.js';

export function enrollStudent(ctx, { source, idempotencyKey, student, parent }) {
  const name = String(student?.name ?? '').trim();
  const parentName = String(parent?.name ?? '').trim();
  const parentPhone = normalizePhone(parent?.phone);
  const parentEmail = String(parent?.email ?? '').trim() || null;
  if (!name || !parentName) return { error: 'Student name and parent name are required.' };
  if (!parentPhone && !parentEmail) return { error: 'We need a parent phone or email to reach them.' };
  if (!idempotencyKey) return { error: 'Missing idempotency key.' };

  return tx(ctx.db, () => {
    const db = ctx.db;
    const seen = db.prepare('SELECT * FROM triggers WHERE idempotency_key = ?').get(idempotencyKey);
    if (seen) return { duplicate: true, student: getStudent(ctx, seen.student_id), outcome: 'same trigger seen before: ignored' };

    const identityKey = `${parentPhone ?? parentEmail}|${name.toLowerCase().replace(/\s+/g, ' ')}`;
    const existing = db.prepare('SELECT * FROM students WHERE identity_key = ?').get(identityKey);
    if (existing) {
      let outcome = 'student already in the pipeline: not restarted';
      if (source === 'payment' && existing.plan === 'trial') {
        db.prepare("UPDATE students SET plan = 'paid' WHERE id = ?").run(existing.id);
        outcome = 'trial upgraded to paid: onboarding continues where it was';
      }
      db.prepare('INSERT INTO triggers (idempotency_key, student_id, source, received_at, outcome) VALUES (?, ?, ?, ?, ?)').run(
        idempotencyKey,
        existing.id,
        source,
        ctx.now(),
        outcome,
      );
      logEvent(ctx, existing.id, 'trigger', `${source}: ${outcome}`);
      return { duplicate: true, student: getStudent(ctx, existing.id), outcome };
    }

    const id = newId('stu');
    const cro = pickCro(ctx);
    db.prepare(
      `INSERT INTO students (id, name, phone, parent_name, parent_phone, parent_email, identity_key, source, plan, cro_id,
         stage, stage_entered_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'AWAITING_FORM', ?, ?)`,
    ).run(
      id,
      name,
      normalizePhone(student?.phone),
      parentName,
      parentPhone,
      parentEmail,
      identityKey,
      source,
      source === 'payment' ? 'paid' : 'trial',
      cro.id,
      ctx.now(),
      ctx.now(),
    );
    db.prepare('INSERT INTO triggers (idempotency_key, student_id, source, received_at, outcome) VALUES (?, ?, ?, ?, ?)').run(
      idempotencyKey,
      id,
      source,
      ctx.now(),
      'started onboarding',
    );
    db.prepare("INSERT INTO stage_history (student_id, from_stage, to_stage, at, reason) VALUES (?, NULL, 'AWAITING_FORM', ?, ?)").run(
      id,
      ctx.now(),
      source,
    );
    logEvent(ctx, id, 'enrolled', `Entered onboarding from ${source === 'payment' ? 'a payment' : 'an admin trial'}; CRO ${cro.name}`);
    const s = getStudent(ctx, id);
    startFormStage(ctx, s);
    return { duplicate: false, student: s, outcome: 'started onboarding' };
  });
}

// The CRO with the fewest students still being onboarded gets the new one.
function pickCro(ctx) {
  const cros = ctx.config().cros;
  const load = (croId) =>
    ctx.db.prepare("SELECT COUNT(*) AS n FROM students WHERE cro_id = ? AND stage != 'ACTIVE'").get(croId).n;
  return cros.reduce((best, c) => (load(c.id) < load(best.id) ? c : best), cros[0]);
}

// ---- Razorpay-style webhook ---------------------------------------------------

export function signWebhook(secret, rawBody) {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

// Returns an HTTP status and a short note. Duplicates still get 200, so the
// gateway stops retrying; they just do nothing.
export function handlePaymentWebhook(ctx, rawBody, signature) {
  const expected = Buffer.from(signWebhook(ctx.webhookSecret, rawBody));
  const given = Buffer.from(String(signature ?? ''));
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    logEvent(ctx, null, 'webhook_rejected', 'Payment webhook with a bad signature was rejected');
    return { status: 401, note: 'bad signature' };
  }
  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return { status: 400, note: 'body is not JSON' };
  }
  if (event.event !== 'payment.captured') return { status: 200, note: `ignored event ${event.event}` };
  const payment = event.payload?.payment?.entity ?? {};
  const notes = payment.notes ?? {};
  const result = enrollStudent(ctx, {
    source: 'payment',
    // Keyed on the payment id, not the event id: a gateway may send several
    // different events for one payment.
    idempotencyKey: `payment:${payment.id}`,
    student: { name: notes.student_name, phone: notes.student_phone },
    parent: { name: notes.parent_name, phone: notes.parent_phone, email: notes.parent_email },
  });
  if (result.error) {
    logEvent(ctx, null, 'webhook_invalid', `Payment ${payment.id}: ${result.error}`);
    return { status: 200, note: result.error }; // retrying will not fix bad data; it is logged for a person
  }
  return { status: 200, note: result.outcome, studentId: result.student.id, duplicate: result.duplicate };
}
