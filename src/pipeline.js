// Stages 2 to 5: the onboarding pipeline itself.
//
// The rule for "the stage always matches reality": a student's stage changes
// ONLY inside the same transaction as the fact that proves it (the form row is
// saved, the first login is recorded, the last answer is stored). Sending a
// message never changes a stage. moveStage() also refuses to move a student
// who is not in the expected stage, so a double click or a retry cannot jump twice.
import { tx } from './db.js';
import { HOUR, nextAllowed, istDate } from './time.js';
import { notify } from './messaging.js';
import { scheduleJob, cancelJobs } from './worker.js';
import { issueToken, checkToken, markUsed } from './tokens.js';
import { logEvent } from './events.js';
import { nextQuestion } from './questions.js';
import { scheduleEngagementCheck } from './engagement.js';

export const STAGES = {
  AWAITING_FORM: 'Waiting for parent form',
  AWAITING_APP_LOGIN: 'Waiting for app login',
  ONBOARDING_QUESTIONS: 'Answering onboarding questions',
  ACTIVE: 'Onboarded and active',
};
const CHASED_STAGES = ['AWAITING_FORM', 'AWAITING_APP_LOGIN']; // stages with automatic reminders

export const getStudent = (ctx, id) => ctx.db.prepare('SELECT * FROM students WHERE id = ?').get(id);

export function moveStage(ctx, student, from, to, reason) {
  const changed = ctx.db
    .prepare('UPDATE students SET stage = ?, stage_entered_at = ?, reminders_sent = 0, attention = NULL WHERE id = ? AND stage = ?')
    .run(to, ctx.now(), student.id, from).changes;
  if (!changed) return false;
  ctx.db
    .prepare('INSERT INTO stage_history (student_id, from_stage, to_stage, at, reason) VALUES (?, ?, ?, ?, ?)')
    .run(student.id, from, to, ctx.now(), reason);
  cancelJobs(ctx, student.id, ['reminder']); // reminders for the old stage are no longer needed
  logEvent(ctx, student.id, 'stage', `${STAGES[from] ?? 'New'} -> ${STAGES[to]} (${reason})`);
  return true;
}

// A fresh, unique link for one message.
function makeLink(ctx, student, kind, label) {
  const cfg = ctx.config();
  const raw = issueToken(ctx, student.id, kind, label, kind === 'form' ? cfg.formLinkTtlHours : cfg.appLinkTtlHours);
  return `${ctx.baseUrl}/${kind === 'form' ? 'f' : 'a'}/${raw}`;
}

// Next reminder: one interval after the moment the last message really goes out
// (which itself may have been pushed to 8 AM). Quiet hours are applied again on top.
function scheduleReminder(ctx, student, n) {
  const cfg = ctx.config();
  const lastSend = nextAllowed(ctx.now(), cfg.quietHours);
  scheduleJob(ctx, {
    type: 'reminder',
    studentId: student.id,
    payload: { stage: student.stage, n, epoch: student.epoch },
    dedupeKey: `reminder:${student.id}:${student.stage}:e${student.epoch}:${n}`,
    runAt: lastSend + cfg.reminderIntervalHours * HOUR,
  });
}

// ---- Stage 2: parent onboarding link -------------------------------------

export function startFormStage(ctx, student) {
  const link = makeLink(ctx, student, 'form', 'first link');
  notify(ctx, student, 'parent', 'form_link_parent', { link }, `form:${student.id}:first`);
  notify(ctx, student, 'cro', 'form_link_cro', {}, `form:${student.id}:first`);
  scheduleReminder(ctx, student, 1);
}

// ---- Stage 3 and the Stage 4 follow-ups: one reminder handler for both -----

export function runReminder(ctx, job) {
  const { stage, n, epoch } = job.payload;
  tx(ctx.db, () => {
    const s = getStudent(ctx, job.student_id);
    // Safe to run late or twice: if anything moved on, this reminder is stale.
    if (!s || s.stage !== stage || s.paused || s.epoch !== epoch || s.reminders_sent >= n) return;
    const cfg = ctx.config();
    const kind = stage === 'AWAITING_FORM' ? 'form' : 'app';
    const key = `${kind}:${s.id}:e${epoch}:r${n}`;
    const link = makeLink(ctx, s, kind, `reminder ${n}`);
    notify(ctx, s, 'parent', `${kind}_reminder_parent`, { link, n }, key);
    if (kind === 'app') notify(ctx, s, 'student', 'app_reminder_student', { link, n }, key);
    notify(ctx, s, 'cro', `${kind}_reminder_cro`, { n }, key);
    ctx.db.prepare('UPDATE students SET reminders_sent = ? WHERE id = ?').run(n, s.id);
    logEvent(ctx, s.id, 'reminder', `Reminder ${n} sent for "${STAGES[stage]}"`);

    if (n === cfg.escalateAfterReminders) {
      notify(ctx, s, 'cro', `${kind}_escalation_cro`, { n }, `${key}:escalate`);
      setAttention(ctx, s.id, `Escalated: CRO asked to call the parent after ${n} reminders`);
    }
    if (n >= cfg.maxReminders) {
      notify(ctx, s, 'cro', `${kind}_stopped_cro`, { n }, `${key}:stopped`);
      setAttention(ctx, s.id, `No response after ${n} reminders. Automation stopped; a person needs to follow up`);
      return;
    }
    scheduleReminder(ctx, { ...s, reminders_sent: n }, n + 1);
  });
}

function setAttention(ctx, studentId, text) {
  ctx.db.prepare('UPDATE students SET attention = ? WHERE id = ?').run(text, studentId);
  logEvent(ctx, studentId, 'attention', text);
}

// ---- Stage 4: form submitted -> app link -----------------------------------

export function normalizePhone(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const digits = text.replace(/[^\d]/g, '');
  if (text.startsWith('+')) return `+${digits}`;
  if (digits.length === 10) return `+91${digits}`; // Indian mobile without country code
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return text; // keep as typed; the provider will reject it and it shows as "invalid number"
}

// Called the moment the parent presses Submit: no human polls anything.
export function submitForm(ctx, rawToken, form) {
  return tx(ctx.db, () => {
    const { token, status } = checkToken(ctx, rawToken, 'form');
    if (status !== 'ok') return { status };
    const s = getStudent(ctx, token.student_id);
    if (s.stage !== 'AWAITING_FORM') return { status: 'used' };

    const studentPhone = normalizePhone(form.studentPhone);
    const formData = { school: form.school, grade: form.grade, goals: form.goals ?? '', studentPhone };
    ctx.db
      .prepare('UPDATE students SET form_data = ?, form_via = ?, phone = COALESCE(?, phone) WHERE id = ?')
      .run(JSON.stringify(formData), token.label, studentPhone, s.id);
    markUsed(ctx, token);
    moveStage(ctx, s, 'AWAITING_FORM', 'AWAITING_APP_LOGIN', `parent submitted the form via ${token.label}`);
    startAppStage(ctx, getStudent(ctx, s.id));
    return { status: 'ok', student: getStudent(ctx, s.id) };
  });
}

export function startAppStage(ctx, student) {
  const link = makeLink(ctx, student, 'app', 'first link');
  notify(ctx, student, 'parent', 'app_link_parent', { link }, `app:${student.id}:first`);
  notify(ctx, student, 'student', 'app_link_student', { link }, `app:${student.id}:first`);
  notify(ctx, student, 'cro', 'form_done_cro', {}, `app:${student.id}:first`);
  scheduleReminder(ctx, student, 1);
}

// A parent opened an expired form link. They are clearly interested, so we send
// a fresh link straight away (at most once a day) instead of making them ask.
export function handleExpiredFormLink(ctx, token) {
  return tx(ctx.db, () => {
    const s = getStudent(ctx, token.student_id);
    if (s.stage !== 'AWAITING_FORM') return false;
    const link = makeLink(ctx, s, 'form', 'fresh link after expiry');
    notify(ctx, s, 'parent', 'form_link_parent', { link }, `form:${s.id}:relink:${istDate(ctx.now())}`);
    logEvent(ctx, s.id, 'link_expired', 'Parent opened an expired form link; a fresh link was sent');
    return true;
  });
}

// ---- Stage 4 -> 5: first login ----------------------------------------------
// "Installed" alone cannot be seen for an APK installed outside the Play Store.
// What we can see for sure is the first successful login: the app calls our API
// with the student's session. That is the signal that ends the app reminders.

export function recordFirstLogin(ctx, rawToken) {
  return tx(ctx.db, () => {
    const { token, status } = checkToken(ctx, rawToken, 'app');
    if (status !== 'ok') return { status };
    const s = getStudent(ctx, token.student_id);
    if (s.stage === 'AWAITING_APP_LOGIN') {
      // Snapshot the question tree, so an admin edit mid-way cannot confuse this student.
      ctx.db
        .prepare('UPDATE students SET first_login_at = ?, question_tree = ? WHERE id = ?')
        .run(ctx.now(), JSON.stringify(ctx.config().questionTree), s.id);
      moveStage(ctx, s, 'AWAITING_APP_LOGIN', 'ONBOARDING_QUESTIONS', `first login via ${token.label}`);
    }
    return { status: 'ok', student: getStudent(ctx, s.id) };
  });
}

// ---- Stage 5: adaptive onboarding questions --------------------------------

export function answerQuestion(ctx, studentId, questionId, value) {
  return tx(ctx.db, () => {
    const s = getStudent(ctx, studentId);
    if (s.stage !== 'ONBOARDING_QUESTIONS') return { error: 'Onboarding questions are not open for this student.' };
    const tree = JSON.parse(s.question_tree);
    const answers = JSON.parse(s.answers);
    const current = nextQuestion(tree, answers);
    // Only the question the model chose can be answered. This blocks replayed or
    // forged answers to questions that should not be shown.
    if (!current || current.id !== questionId) return { error: 'That question is not the current one.' };
    if (!current.options.some((o) => o.value === value)) return { error: 'That is not one of the options.' };
    answers[questionId] = value;
    ctx.db.prepare('UPDATE students SET answers = ? WHERE id = ?').run(JSON.stringify(answers), s.id);
    if (!nextQuestion(tree, answers)) {
      ctx.db.prepare('UPDATE students SET onboarded_at = ? WHERE id = ?').run(ctx.now(), s.id);
      moveStage(ctx, s, 'ONBOARDING_QUESTIONS', 'ACTIVE', 'answered all onboarding questions');
      scheduleEngagementCheck(ctx, getStudent(ctx, s.id));
    }
    return { ok: true };
  });
}

// ---- Admin overrides --------------------------------------------------------

export function pauseStudent(ctx, id) {
  tx(ctx.db, () => {
    ctx.db.prepare('UPDATE students SET paused = 1, epoch = epoch + 1 WHERE id = ? AND paused = 0').run(id);
    cancelJobs(ctx, id, ['reminder', 'engagement']);
    ctx.db
      .prepare("UPDATE messages SET status = 'cancelled', last_error = 'automation paused' WHERE student_id = ? AND manual = 0 AND status IN ('queued', 'retrying')")
      .run(id);
    logEvent(ctx, id, 'paused', 'Automation paused by admin');
  });
}

export function resumeStudent(ctx, id) {
  tx(ctx.db, () => {
    const changed = ctx.db.prepare('UPDATE students SET paused = 0, epoch = epoch + 1 WHERE id = ? AND paused = 1').run(id).changes;
    if (!changed) return;
    let s = getStudent(ctx, id);
    if (CHASED_STAGES.includes(s.stage)) {
      // If reminders had run out, resuming starts a fresh cycle.
      if (s.reminders_sent >= ctx.config().maxReminders) {
        ctx.db.prepare('UPDATE students SET reminders_sent = 0, attention = NULL WHERE id = ?').run(id);
        s = getStudent(ctx, id);
      }
      scheduleReminder(ctx, s, s.reminders_sent + 1);
    }
    if (s.stage === 'ACTIVE') scheduleEngagementCheck(ctx, s);
    logEvent(ctx, id, 'resumed', 'Automation resumed by admin');
  });
}

// Manual resend is an override: it always sends, even if paused, and is marked manual.
export function resendStep(ctx, id) {
  return tx(ctx.db, () => {
    const s = getStudent(ctx, id);
    const stamp = `${ctx.now()}`;
    if (s.stage === 'AWAITING_FORM') {
      const link = makeLink(ctx, s, 'form', 'manual resend');
      notify(ctx, s, 'parent', 'form_link_parent', { link }, `form:${s.id}:manual:${stamp}`, { manual: true });
    } else if (s.stage === 'AWAITING_APP_LOGIN') {
      const link = makeLink(ctx, s, 'app', 'manual resend');
      notify(ctx, s, 'parent', 'app_link_parent', { link }, `app:${s.id}:manual:${stamp}`, { manual: true });
      notify(ctx, s, 'student', 'app_link_student', { link }, `app:${s.id}:manual:${stamp}`, { manual: true });
    } else {
      return { error: 'Nothing to resend at this stage.' };
    }
    logEvent(ctx, s.id, 'manual_resend', `Admin resent the "${STAGES[s.stage]}" link`);
    return { ok: true };
  });
}

export function resolveAttention(ctx, id) {
  ctx.db.prepare('UPDATE students SET attention = NULL WHERE id = ?').run(id);
  logEvent(ctx, id, 'resolved', 'Admin marked the issue as handled');
}
