// HTTP layer: routes only. All the rules live in the other files.
import express from 'express';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createEngine } from './engine.js';
import { enrollStudent, handlePaymentWebhook, signWebhook } from './enroll.js';
import { runDueJobs, withLock, advanceTime, SimulatedCrash } from './worker.js';
import { saveConfig } from './config.js';
import { validateTree } from './questions.js';
import { checkToken } from './tokens.js';
import { logEvent } from './events.js';
import { HOUR, DAY, nextIstTime, istDate, parseIstLocal } from './time.js';
import * as P from './pipeline.js';
import { logStudy, bookSession, markSessionAttended } from './engagement.js';
import * as A from './views/admin.js';
import * as V from './views/public.js';
import { html } from './views/layout.js';

const PORT = Number(process.env.PORT ?? 3000);
const DB_PATH = process.env.DB_PATH ?? './data/alcovia.db';
const BASE_URL = (process.env.PUBLIC_BASE_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
const WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET ?? 'demo_webhook_secret';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? ''; // set it to protect /admin with a password

mkdirSync(dirname(DB_PATH), { recursive: true });
const makeEngine = () => createEngine({ dbPath: DB_PATH, baseUrl: BASE_URL, webhookSecret: WEBHOOK_SECRET });
let engine = makeEngine();
const demo = { crashArmed: false };

// ---- The worker loop, plus the "crash and restart" chaos demo ---------------

function restartAfterCrash(err) {
  console.warn('Simulated crash:', err.message);
  engine.close();
  engine = makeEngine(); // a fresh engine on the same database, like a new process
  logEvent(engine, null, 'restart', 'Server crashed mid-send and restarted. The half-done job will be picked up when its 2-minute lease runs out.');
  demo.lastCrash = err.message;
}

async function safely(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SimulatedCrash) return restartAfterCrash(err);
    throw err;
  }
}

setInterval(() => {
  safely(() => withLock(engine, () => runDueJobs(engine))).catch((err) => console.error('worker error', err));
}, 1000);

// ---- App setup ----------------------------------------------------------------

const app = express();
app.disable('x-powered-by');

// The webhook needs the exact raw bytes to check the signature, so it is parsed first.
app.post('/webhooks/razorpay', express.raw({ type: '*/*', limit: '200kb' }), (req, res) => {
  const result = handlePaymentWebhook(engine, req.body.toString('utf8'), req.get('x-razorpay-signature'));
  res.status(result.status).json(result);
});

app.use(express.urlencoded({ extended: false, limit: '500kb' }));
app.use(express.json({ limit: '100kb' }));

app.get('/', (req, res) => res.redirect('/admin'));
app.get('/healthz', (req, res) => res.json({ ok: true, now: new Date(engine.now()).toISOString() }));

const back = (res, path, msg, err = false) =>
  res.redirect(`${path}${path.includes('?') ? '&' : '?'}msg=${encodeURIComponent(msg)}${err ? '&err=1' : ''}`);
const flashOf = (req) => ({ flash: req.query.msg ?? null, flashErr: req.query.err === '1' });

// ---- Parent pages (secure form link) ------------------------------------------

const linkProblem = {
  invalid: ['Link not valid', 'This link is not valid. Please use the latest message from Alcovia.'],
  used: ['Already done', 'This form has already been submitted. Thank you! Check your messages for the app link.'],
  revoked: ['Already done', 'This form has already been submitted. Thank you! Check your messages for the app link.'],
};

app.get('/f/:token', (req, res) => {
  const { token, status } = checkToken(engine, req.params.token, 'form');
  if (status === 'ok') return res.send(V.parentFormPage(P.getStudent(engine, token.student_id), req.params.token));
  if (status === 'expired') {
    P.handleExpiredFormLink(engine, token);
    return res.send(V.messagePage('This link has expired', 'For your security, links expire. We have just sent you a fresh link on WhatsApp/SMS and email.'));
  }
  res.status(status === 'invalid' ? 404 : 200).send(V.messagePage(...linkProblem[status]));
});

app.post('/f/:token', (req, res) => {
  const { school, grade, studentPhone, goals } = req.body;
  const check = checkToken(engine, req.params.token, 'form');
  if (check.status === 'ok' && !String(school ?? '').trim())
    return res.send(V.parentFormPage(P.getStudent(engine, check.token.student_id), req.params.token, 'Please enter the school.'));
  const result = P.submitForm(engine, req.params.token, { school, grade, studentPhone, goals });
  if (result.status === 'ok')
    return res.send(V.messagePage('Thank you!', `We have sent the Alcovia app link. ${result.student.name.split(' ')[0]} can log in as soon as it is installed.`));
  if (result.status === 'expired') return res.redirect(`/f/${req.params.token}`);
  res.send(V.messagePage(...linkProblem[result.status]));
});

// ---- Student "app" (stands in for the Android app) --------------------------

function appStudent(req, res) {
  const { token, status } = checkToken(engine, req.params.token, 'app');
  if (status !== 'ok') {
    res.status(404).send(V.messagePage('Link not valid', 'This app link is not valid or has expired. Ask your Alcovia coordinator for a new one.'));
    return null;
  }
  return { student: P.getStudent(engine, token.student_id), token };
}

app.get('/a/:token', (req, res) => {
  const found = appStudent(req, res);
  if (!found) return;
  const { student, token } = found;
  if (student.stage === 'AWAITING_APP_LOGIN') {
    logEvent(engine, student.id, 'app_link_opened', `App link opened (${token.label})`);
    return res.send(V.appLandingPage(student, req.params.token, engine.config().apkUrl));
  }
  res.redirect(`/a/${req.params.token}/home`);
});

// What the real app calls after its first successful OTP login.
app.post('/api/app/first-login', (req, res) => {
  const result = P.recordFirstLogin(engine, req.body?.token);
  res.status(result.status === 'ok' ? 200 : 401).json({ status: result.status, stage: result.student?.stage });
});

app.post('/a/:token/login', (req, res) => {
  P.recordFirstLogin(engine, req.params.token);
  res.redirect(`/a/${req.params.token}/home`);
});

app.get('/a/:token/home', (req, res) => {
  const found = appStudent(req, res);
  if (!found) return;
  const { student } = found;
  if (student.stage === 'AWAITING_APP_LOGIN') return res.redirect(`/a/${req.params.token}`);
  if (student.stage === 'ONBOARDING_QUESTIONS') return res.send(V.questionPage(student, req.params.token, req.query.err ?? ''));
  const today = engine.db.prepare('SELECT 1 FROM study_logs WHERE student_id = ? AND date = ?').get(student.id, istDate(engine.now()));
  res.send(V.homePage(student, req.params.token, !!today));
});

app.post('/a/:token/answer', (req, res) => {
  const found = appStudent(req, res);
  if (!found) return;
  const result = P.answerQuestion(engine, found.student.id, req.body.question, req.body.value);
  res.redirect(`/a/${req.params.token}/home${result.error ? `?err=${encodeURIComponent(result.error)}` : ''}`);
});

app.post('/a/:token/log', (req, res) => {
  const found = appStudent(req, res);
  if (!found) return;
  if (found.student.stage === 'ACTIVE') logStudy(engine, found.student.id);
  res.redirect(`/a/${req.params.token}/home`);
});

// ---- Admin ------------------------------------------------------------------

app.use('/admin', (req, res, next) => {
  if (!ADMIN_PASSWORD) return next();
  const [, encoded] = (req.get('authorization') ?? '').split(' ');
  const [, pass] = Buffer.from(encoded ?? '', 'base64').toString().split(':');
  if (pass === ADMIN_PASSWORD) return next();
  res.set('WWW-Authenticate', 'Basic realm="Alcovia admin"').status(401).send('Password needed');
});

const lastWebhook = () => engine.db.prepare("SELECT value FROM settings WHERE key = 'last_webhook'").get()?.value;

app.get('/admin', (req, res) => res.send(A.dashboardPage(engine, { ...flashOf(req), simulation: { ...demo, lastWebhook: !!lastWebhook() } })));
app.get('/admin/attention', (req, res) => res.send(A.attentionPage(engine, flashOf(req))));
app.get('/admin/outbox', (req, res) => res.send(A.outboxPage(engine)));
app.get('/admin/health', (req, res) => res.send(A.healthPage(engine, flashOf(req))));
app.get('/admin/settings', (req, res) => res.send(A.settingsPage(engine, flashOf(req))));
app.get('/admin/questions', (req, res) => res.send(A.questionsPage(engine, flashOf(req))));
app.get('/admin/students/:id', (req, res) => {
  const s = P.getStudent(engine, req.params.id);
  if (!s) return res.status(404).send('No such student');
  res.send(A.studentPage(engine, s, flashOf(req)));
});

// Sends a real signed HTTP request to our own webhook endpoint, like Razorpay would.
async function postWebhook(body) {
  const response = await fetch(`http://127.0.0.1:${PORT}/webhooks/razorpay`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-razorpay-signature': signWebhook(WEBHOOK_SECRET, body) },
    body,
  });
  return response.json();
}

const SCENARIOS = {
  normal: (b) => b,
  not_on_whatsapp: (b) => ({ ...b, parent_phone: '+919800001111' }),
  invalid_number: (b) => ({ ...b, parent_phone: '+919800000000' }),
  bounce: (b) => ({ ...b, parent_email: 'bounce.test@example.com' }),
};

app.post('/admin/payments/simulate', async (req, res) => {
  const fields = ['student_name', 'student_phone', 'parent_name', 'parent_phone', 'parent_email'];
  const notes = (SCENARIOS[req.body.scenario] ?? SCENARIOS.normal)(Object.fromEntries(fields.map((f) => [f, req.body[f] ?? ''])));
  const paymentId = `pay_${Math.random().toString(36).slice(2, 12)}`;
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: paymentId, amount: 4999900, currency: 'INR', notes } } } });
  engine.db.prepare("INSERT INTO settings (key, value) VALUES ('last_webhook', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(body);
  const result = await postWebhook(body);
  await safely(() => withLock(engine, () => runDueJobs(engine)));
  back(res, '/admin', `Webhook for ${paymentId}: ${result.note}`, !result.studentId);
});

app.post('/admin/chaos/replay', async (req, res) => {
  const body = lastWebhook();
  if (!body) return back(res, '/admin', 'No webhook to replay yet.', true);
  const result = await postWebhook(body);
  back(res, '/admin', `Replayed the same webhook: ${result.note}`);
});

app.post('/admin/trials', async (req, res) => {
  const b = req.body;
  const result = enrollStudent(engine, {
    source: 'trial',
    idempotencyKey: b.idempotency_key,
    student: { name: b.student_name, phone: b.student_phone },
    parent: { name: b.parent_name, phone: b.parent_phone, email: b.parent_email },
  });
  if (result.error) return back(res, '/admin', result.error, true);
  await safely(() => withLock(engine, () => runDueJobs(engine)));
  back(res, '/admin', `Trial: ${result.outcome}`);
});

app.post('/admin/students/:id/book-session', (req, res) => {
  const result = bookSession(engine, req.params.id, parseIstLocal(req.body.startsAt));
  back(res, `/admin/students/${req.params.id}`, result.error ?? 'Mentor session booked.', Boolean(result.error));
});

app.post('/admin/sessions/:id/attended', (req, res) => {
  markSessionAttended(engine, req.params.id);
  back(res, `/admin/students/${req.body.studentId}`, 'Marked as attended.');
});

app.post('/admin/students/:id/:action', (req, res) => {
  const id = req.params.id;
  const actions = {
    pause: () => (P.pauseStudent(engine, id), 'Automation paused.'),
    resume: () => (P.resumeStudent(engine, id), 'Automation resumed.'),
    resend: () => P.resendStep(engine, id).error ?? 'Link resent (marked as manual).',
    resolve: () => (P.resolveAttention(engine, id), 'Marked as handled.'),
  };
  const run = actions[req.params.action];
  if (!run) return res.status(404).send('Unknown action');
  back(res, `/admin/students/${id}`, run());
});

app.post('/admin/messages/:id/ack', (req, res) => {
  engine.db.prepare('UPDATE messages SET acknowledged = 1 WHERE id = ?').run(req.params.id);
  back(res, '/admin/attention', 'Dismissed.');
});

app.post('/admin/clock', async (req, res) => {
  const now = engine.now();
  const steps = {
    h1: HOUR,
    h4: 4 * HOUR,
    d1: DAY,
    night: nextIstTime(now, '21:30') - now,
    morning: nextIstTime(now, '08:00') + 1000 - now,
  };
  const target = String(req.body.back ?? '/admin').startsWith('/admin') ? req.body.back : '/admin';
  if (req.body.action === 'reset') {
    engine.setNow(Date.now());
    return back(res, target, 'Clock is back to real time. Jobs scheduled in the "future" will wait for real time to reach them.');
  }
  await safely(() => advanceTime(engine, steps[req.body.action] ?? 0));
  back(res, target, 'Time moved forward. Every job due on the way ran at its own time.');
});

app.post('/admin/chaos/crash', (req, res) => {
  demo.crashArmed = true;
  engine.hooks.afterProviderSend = (msg) => {
    engine.hooks.afterProviderSend = null;
    demo.crashArmed = false;
    throw new SimulatedCrash(`crashed right after the provider accepted message ${msg.id}`);
  };
  back(res, '/admin', 'Crash armed. Simulate a payment: the server will die mid-send and restart. Then press +1 hour and check the Outbox and Health pages.');
});

app.post('/admin/chaos/provider', (req, res) => {
  const cfg = engine.config();
  cfg.simulation.transientFailureRate = Number(req.body.rate);
  saveConfig(engine.db, cfg);
  back(res, '/admin', `Provider failure rate is now ${Math.round(cfg.simulation.transientFailureRate * 100)}%.`);
});

app.post('/admin/demo/reset', (req, res) => {
  for (const table of ['students', 'triggers', 'stage_history', 'events', 'tokens', 'messages', 'jobs', 'provider_outbox', 'study_logs']) {
    engine.db.exec(`DELETE FROM ${table}`);
  }
  engine.db.exec("DELETE FROM settings WHERE key IN ('last_webhook', 'clock_offset_ms')");
  engine.close();
  engine = makeEngine();
  back(res, '/admin', 'Demo data cleared. Settings were kept.');
});

const num = (v) => Number(String(v).trim());

app.post('/admin/settings', (req, res) => {
  const b = req.body;
  const cfg = engine.config();
  Object.assign(cfg, {
    reminderIntervalHours: num(b.reminderIntervalHours),
    maxReminders: num(b.maxReminders),
    escalateAfterReminders: num(b.escalateAfterReminders),
    stuckAfterHours: num(b.stuckAfterHours),
    formLinkTtlHours: num(b.formLinkTtlHours),
    appLinkTtlHours: num(b.appLinkTtlHours),
    quietHours: { start: String(b.quietStart).trim(), end: String(b.quietEnd).trim() },
    retry: { maxAttempts: num(b.retryMaxAttempts), backoffMinutes: String(b.retryBackoff).split(',').map(num).filter((n) => n > 0) },
    engagement: {
      checkTimeIst: String(b.checkTimeIst).trim(),
      nudgeParentAfterDays: num(b.nudgeParentAfterDays),
      escalateCroAfterDays: num(b.escalateCroAfterDays),
      sessionReminderHours: num(b.sessionReminderHours),
      sessionMissedAfterMinutes: num(b.sessionMissedAfterMinutes),
    },
    simulation: { transientFailureRate: num(b.failureRate) },
    cros: String(b.cros)
      .split('\n')
      .map((line) => line.split(',').map((x) => x.trim()))
      .filter((p) => p.length === 3 && p.every(Boolean))
      .map(([id, name, email]) => ({ id, name, email })),
  });
  for (const key of Object.keys(cfg.templates)) if (b[`tpl_${key}`] !== undefined) cfg.templates[key] = b[`tpl_${key}`];
  if (!cfg.retry.backoffMinutes.length) cfg.retry.backoffMinutes = [1];
  const errors = saveConfig(engine.db, cfg);
  back(res, '/admin/settings', errors.length ? `Not saved: ${errors.join('; ')}` : 'Settings saved.', errors.length > 0);
});

app.post('/admin/questions', (req, res) => {
  const treeText = String(req.body.tree ?? '');
  let tree;
  try {
    tree = JSON.parse(treeText);
  } catch (e) {
    return res.send(A.questionsPage(engine, { draft: treeText, flash: `That is not valid JSON: ${e.message}`, flashErr: true }));
  }
  const errors = validateTree(tree);
  if (errors.length) return res.send(A.questionsPage(engine, { draft: treeText, flash: errors.join('; '), flashErr: true }));
  if (req.body.do === 'save') {
    const cfg = engine.config();
    cfg.questionTree = tree;
    const saveErrors = saveConfig(engine.db, cfg);
    return back(res, '/admin/questions', saveErrors.length ? saveErrors.join('; ') : 'Question tree saved. New students get it at their first login.', saveErrors.length > 0);
  }
  let answers = {};
  try {
    answers = JSON.parse(req.body.answers ?? '{}');
  } catch {}
  if (req.body.pick) {
    const [q, value] = String(req.body.pick).split('=');
    answers[q] = value;
  }
  res.send(A.questionsPage(engine, { draft: treeText, preview: A.treePreview(tree, answers, treeText) }));
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).send(html`Something went wrong: ${err.message}`.toString());
});

app.listen(PORT, () => console.log(`Alcovia onboarding engine on ${BASE_URL} (admin at ${BASE_URL}/admin)`));
