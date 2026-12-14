// Admin panel pages. Each function takes the engine (ctx) and returns HTML.
import { html, raw, esc, page, badge } from './layout.js';
import { formatIst, formatDuration, isQuiet } from '../time.js';
import { newId } from '../db.js';
import { STAGES } from '../pipeline.js';
import { needsAttention, nextStepText, upcomingFor, healthChecks, metrics } from '../insights.js';
import { nextQuestion, eligibleContent } from '../questions.js';

// Make links inside message text clickable (the demo "phone" is the outbox).
const linkify = (text) => raw(esc(text).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank">$1</a>'));

export function clockBar(ctx, back = '/admin') {
  const now = ctx.now();
  const quiet = isQuiet(now, ctx.config().quietHours);
  const button = (label, value) => html`<button name="action" value="${value}">${label}</button>`;
  return html`<form class="clock" method="post" action="/admin/clock">
    <input type="hidden" name="back" value="${back}">
    <span class="now">${formatIst(now)}</span>
    ${quiet ? badge('quiet hours: messages wait until ' + ctx.config().quietHours.end, 'warn') : badge('send window open', 'ok')}
    <span style="flex:1"></span>
    <span class="muted" style="color:#b9b6e6">Time machine:</span>
    ${button('+1 hour', 'h1')}${button('+4 hours', 'h4')}${button('+1 day', 'd1')}${button('Jump to 9:30 PM', 'night')}${button('Jump to next 8 AM', 'morning')}${button('Back to real time', 'reset')}
  </form>`;
}

const studentRow = (ctx, s) => html`<tr>
  <td><a href="/admin/students/${s.id}">${s.name}</a><div class="muted">${s.plan} · parent ${s.parent_name}</div></td>
  <td>${badge(STAGES[s.stage], s.stage)}${s.paused ? html` ${badge('paused', 'warn')}` : ''}</td>
  <td>${formatDuration(ctx.now() - s.stage_entered_at)}</td>
  <td>${s.reminders_sent || ''}</td>
  <td class="small">${nextStepText(ctx, s)}</td>
  <td class="small">${s.attention ? badge('needs a person', 'bad') : ''}</td>
</tr>`;

export function dashboardPage(ctx, { flash, flashErr, simulation }) {
  const students = ctx.db.prepare('SELECT * FROM students ORDER BY created_at DESC').all();
  const m = metrics(ctx);
  const attention = needsAttention(ctx).length;
  const rate = ctx.config().simulation.transientFailureRate;
  const systemLog = ctx.db.prepare('SELECT * FROM events WHERE student_id IS NULL ORDER BY id DESC LIMIT 8').all();
  const body = html`
  ${clockBar(ctx)}
  <div class="funnel card">
    ${m.funnel.map((f) => html`<div class="step"><div class="muted">${f.label}</div><div class="n">${f.now}</div><div class="muted">${f.reached} reached this stage</div></div>`)}
    <div class="step" style="background:${attention ? '#fde8e6' : '#e3f5ec'}"><div class="muted">Needs attention</div><div class="n">${attention}</div><a href="/admin/attention">open list</a></div>
  </div>

  <div class="card"><h2>Pipeline</h2>
    ${students.length
      ? html`<table><tr><th>Student</th><th>Stage</th><th>In stage for</th><th>Reminders</th><th>What happens next</th><th></th></tr>
        ${students.map((s) => studentRow(ctx, s))}</table>`
      : html`<p class="muted">No students yet. Simulate a payment or grant a trial below.</p>`}
  </div>

  <div class="grid">
    <form class="card" method="post" action="/admin/payments/simulate">
      <h2>1. Simulate a Razorpay payment</h2>
      <p class="muted">Builds a signed <code>payment.captured</code> webhook and posts it to <code>/webhooks/razorpay</code>, exactly like the gateway would.</p>
      <div class="row"><div><label>Student name</label><input name="student_name" value="Aarav Rao" required></div>
        <div><label>Student phone (optional)</label><input name="student_phone" value=""></div></div>
      <div class="row"><div><label>Parent name</label><input name="parent_name" value="Meena Rao" required></div>
        <div><label>Parent phone</label><input name="parent_phone" value="98765 43210"></div></div>
      <label>Parent email</label><input name="parent_email" value="meena.rao@example.com">
      <label>Test scenario</label><select name="scenario">
        <option value="normal">Everything works</option>
        <option value="not_on_whatsapp">Parent is not on WhatsApp (falls back to SMS)</option>
        <option value="invalid_number">Parent phone number does not exist</option>
        <option value="bounce">Parent email bounces</option></select>
      <p><button class="primary">Send payment webhook</button></p>
    </form>

    <form class="card" method="post" action="/admin/trials">
      <h2>2. Grant a trial</h2>
      <p class="muted">Same pipeline as a payment. The hidden one-time key on this form means a double click creates one student, not two.</p>
      <input type="hidden" name="idempotency_key" value="trial:${newId('form')}">
      <div class="row"><div><label>Student name</label><input name="student_name" required></div><div><label>Student phone</label><input name="student_phone"></div></div>
      <div class="row"><div><label>Parent name</label><input name="parent_name" required></div><div><label>Parent phone</label><input name="parent_phone"></div></div>
      <label>Parent email</label><input name="parent_email">
      <p><button class="primary">Grant trial</button></p>
    </form>

    <div class="card">
      <h2>3. Try to break it</h2>
      <p class="muted">Chaos buttons to show the reliability rules working live.</p>
      <form method="post" action="/admin/chaos/replay"><button ${simulation.lastWebhook ? '' : 'disabled'}>Send the last payment webhook again</button></form>
      <p class="muted">Expected: "same trigger seen before: ignored". No second student, no second message.</p>
      <form method="post" action="/admin/chaos/crash"><button class="danger" ${simulation.crashArmed ? 'disabled' : ''}>${simulation.crashArmed ? 'Crash armed: waiting for the next send' : 'Crash the server during the next send'}</button></form>
      <p class="muted">The server "dies" right after the provider accepts a message, then restarts. Expected: the message is not sent twice.</p>
      <form method="post" action="/admin/chaos/provider" class="row">
        <button name="rate" value="0" ${rate === 0 ? 'disabled' : ''}>Providers healthy</button>
        <button name="rate" value="0.5" ${rate === 0.5 ? 'disabled' : ''}>Flaky (50% fail)</button>
        <button name="rate" value="1" ${rate === 1 ? 'disabled' : ''}>Down (100% fail)</button>
      </form>
      <p class="muted">Flaky: sends are retried after 1, 5 and 15 minutes. Down: after the retries, WhatsApp falls back to SMS, then it shows in Needs attention.</p>
      <form method="post" action="/admin/demo/reset" onsubmit="return confirm('Delete all demo data?')"><button class="danger">Reset demo data</button></form>
    </div>
  </div>
  ${systemLog.length ? html`<div class="card"><h2>System log</h2><table>${systemLog.map((e) => html`<tr><td class="small" style="width:190px">${formatIst(e.at)}</td><td class="small"><b>${e.type}</b> ${e.detail}</td></tr>`)}</table></div>` : ''}`;
  return page('Pipeline', body, { flash, flashErr });
}

const messageRows = (messages) => html`<table><tr><th>When</th><th>To</th><th>Channel</th><th>Status</th><th>Message</th></tr>
  ${messages.map(
    (m) => html`<tr>
      <td class="small">${formatIst(m.sent_at ?? m.scheduled_for)}${m.manual ? html`<div>${badge('manual')}</div>` : ''}</td>
      <td class="small">${m.role}<div class="muted">${m.to_addr}</div></td>
      <td>${m.channel}${m.fallback_of ? html`<div class="muted">fallback</div>` : ''}</td>
      <td>${badge(m.status)}${m.attempts > 1 ? html`<div class="muted">${m.attempts} tries</div>` : ''}${m.last_error ? html`<div class="muted">${m.last_error}</div>` : ''}</td>
      <td class="msgbody small">${linkify(m.body)}</td></tr>`,
  )}</table>`;

// Stage 6 example: book a mentor session; if nobody marks it attended, the engine
// treats it as missed and tells the student, parent and CRO.
function sessionsCard(s, sessions) {
  const tone = { scheduled: 'warn', attended: 'ok', missed: 'bad' };
  return html`<div class="card"><h2>Mentor sessions</h2>
    <form class="row" method="post" action="/admin/students/${s.id}/book-session">
      <div><label>Session time (IST)</label><input type="datetime-local" name="startsAt" required></div>
      <div style="align-self:end"><button>Book session</button></div></form>
    ${sessions.length
      ? html`<table>${sessions.map((x) => html`<tr><td>${formatIst(x.starts_at)}</td><td>${badge(x.status, tone[x.status])}</td>
          <td>${x.status === 'scheduled' ? html`<form class="inline" method="post" action="/admin/sessions/${x.id}/attended"><input type="hidden" name="studentId" value="${s.id}"><button>Mark attended</button></form>` : ''}</td></tr>`)}</table>`
      : html`<p class="muted">No sessions booked yet.</p>`}</div>`;
}

export function studentPage(ctx, s, { flash, flashErr } = {}) {
  const db = ctx.db;
  const messages = db.prepare('SELECT * FROM messages WHERE student_id = ? ORDER BY created_at DESC, rowid DESC').all(s.id);
  const events = db.prepare('SELECT * FROM events WHERE student_id = ? ORDER BY at DESC, id DESC').all(s.id);
  const history = db.prepare('SELECT * FROM stage_history WHERE student_id = ? ORDER BY at, id').all(s.id);
  const upcoming = upcomingFor(ctx, s.id);
  const sessions = db.prepare('SELECT * FROM sessions WHERE student_id = ? ORDER BY starts_at DESC').all(s.id);
  const cro = ctx.config().cros.find((c) => c.id === s.cro_id);
  const answers = JSON.parse(s.answers);
  const tree = s.question_tree ? JSON.parse(s.question_tree) : null;
  const action = (path, label, cls = '') => html`<form class="inline" method="post" action="/admin/students/${s.id}/${path}"><button class="${cls}">${label}</button></form>`;

  const body = html`${clockBar(ctx, `/admin/students/${s.id}`)}
  <h1>${s.name} ${badge(STAGES[s.stage], s.stage)} ${s.paused ? badge('automation paused', 'warn') : ''}</h1>
  ${s.attention ? html`<div class="flash err">${s.attention}</div>` : ''}
  <div class="grid">
    <div class="card"><h2>Details</h2><table>
      <tr><td>Plan</td><td>${s.plan} (from ${s.source})</td></tr>
      <tr><td>Parent</td><td>${s.parent_name}<div class="muted">${s.parent_phone ?? 'no phone'} · ${s.parent_email ?? 'no email'}</div></td></tr>
      <tr><td>Student phone</td><td>${s.phone ?? 'not given'}</td></tr>
      <tr><td>CRO</td><td>${cro?.name ?? s.cro_id}</td></tr>
      <tr><td>In this stage for</td><td>${formatDuration(ctx.now() - s.stage_entered_at)}</td></tr>
      <tr><td>Reminders this stage</td><td>${s.reminders_sent} of ${ctx.config().maxReminders}</td></tr>
      ${s.form_via ? html`<tr><td>Form filled via</td><td>${s.form_via}</td></tr>` : ''}
    </table></div>
    <div class="card"><h2>Admin actions</h2>
      <p>${s.paused ? action('resume', 'Resume automation', 'primary') : action('pause', 'Pause automation')}
         ${['AWAITING_FORM', 'AWAITING_APP_LOGIN'].includes(s.stage) ? action('resend', 'Resend current link now') : ''}
         ${s.attention ? action('resolve', 'Mark issue handled') : ''}</p>
      <p class="muted">Pause stops every automatic message for this student. Resend is a manual override: it goes out even when paused, and it is marked "manual" in the history.</p>
      <h2>What happens next</h2>
      ${upcoming.length
        ? html`<table>${upcoming.map((u) => html`<tr><td class="small">${formatIst(u.at)}${u.movedFrom ? html`<div class="muted">was due ${formatIst(u.movedFrom)}, moved by quiet hours</div>` : ''}</td><td class="small">${u.what}</td></tr>`)}</table>`
        : html`<p class="muted">${nextStepText(ctx, s)}</p>`}
    </div>
    <div class="card"><h2>Stage history</h2><table>${history.map((h) => html`<tr><td class="small">${formatIst(h.at)}</td><td>${badge(STAGES[h.to_stage], h.to_stage)}<div class="muted">${h.reason}</div></td></tr>`)}</table></div>
  </div>
  ${tree ? html`<div class="card"><h2>Onboarding answers</h2>
      <table>${Object.entries(answers).map(([q, v]) => {
        const question = tree.questions.find((x) => x.id === q);
        return html`<tr><td>${question?.text ?? q}</td><td>${question?.options.find((o) => o.value === v)?.label ?? v}</td></tr>`;
      })}</table>
      <p class="muted">${nextQuestion(tree, answers) ? `Next question for this student: "${nextQuestion(tree, answers).text}"` : 'All questions answered.'}
      Content picked for them: ${eligibleContent(tree, answers).map((c) => c.title).join(', ') || 'none yet'}</p></div>` : ''}
  ${s.stage === 'ACTIVE' ? sessionsCard(s, sessions) : ''}
  <div class="card"><h2>Notification history (${messages.length})</h2>${messageRows(messages)}</div>
  <div class="card"><h2>Timeline</h2><table>${events.map((e) => html`<tr><td class="small" style="width:190px">${formatIst(e.at)}</td><td class="small"><b>${e.type}</b> ${e.detail}</td></tr>`)}</table></div>`;
  return page(s.name, body, { flash, flashErr });
}

export function attentionPage(ctx, { flash } = {}) {
  const items = needsAttention(ctx);
  const body = html`<h1>Needs attention (${items.length})</h1>
  <div class="card">${items.length
    ? html`<table><tr><th>What</th><th>Student</th><th>Detail</th><th>Since</th><th></th></tr>
      ${items.map((i) => html`<tr><td>${badge(i.kind, 'bad')}</td>
        <td>${i.studentId ? html`<a href="/admin/students/${i.studentId}">${i.studentName || i.studentId}</a>` : ''}</td>
        <td class="small">${i.detail}</td><td class="small">${formatIst(i.at)}</td>
        <td>${i.messageId ? html`<form method="post" action="/admin/messages/${i.messageId}/ack"><button>Dismiss</button></form>` : ''}</td></tr>`)}</table>`
    : html`<p>Nothing needs a person right now.</p>`}</div>
  <p class="muted">This list is built fresh from the data on every load: failed sends (after retries and fallback), students a person must contact, students stuck longer than the configured limit, and jobs that gave up.</p>`;
  return page('Needs attention', body, { flash });
}

export function outboxPage(ctx) {
  const rows = ctx.db
    .prepare('SELECT p.*, m.student_id, m.role, s.name FROM provider_outbox p LEFT JOIN messages m ON m.id = p.idempotency_key LEFT JOIN students s ON s.id = m.student_id ORDER BY p.accepted_at DESC, p.rowid DESC LIMIT 300')
    .all();
  const body = html`${clockBar(ctx, '/admin/outbox')}<h1>Outbox: what the SMS, WhatsApp and email providers received</h1>
  <p class="muted">Each row is one message the (mock) provider accepted. Links in messages work: open one to act as the parent or the student.</p>
  <div class="card"><table><tr><th>Sent at</th><th>Channel</th><th>To</th><th>Student</th><th>Message</th></tr>
  ${rows.map((r) => html`<tr><td class="small">${formatIst(r.accepted_at)}</td><td>${r.channel}</td><td class="small">${r.role}<div class="muted">${r.to_addr}</div></td>
    <td class="small">${r.student_id ? html`<a href="/admin/students/${r.student_id}">${r.name}</a>` : ''}</td><td class="msgbody small">${linkify(r.body)}</td></tr>`)}</table></div>`;
  return page('Outbox', body);
}

export function healthPage(ctx, { flash } = {}) {
  const checks = healthChecks(ctx);
  const m = metrics(ctx);
  const top = Math.max(1, ...m.funnel.map((f) => f.reached));
  const body = html`<h1>Health and metrics</h1>
  <div class="grid">
    <div class="card"><h2>Health checks ${checks.every((c) => c.ok) ? badge('all passing', 'ok') : badge('problem found', 'bad')}</h2>
      ${checks.map((c) => html`<div class="check">${c.ok ? badge('pass', 'ok') : badge('fail', 'bad')}<div><b>${c.name}</b><div class="muted">${c.detail}</div></div></div>`)}
      <p class="muted">These checks run against the live data every time this page loads. They test the promises in the brief: no duplicates, nothing lost, stage matches reality, quiet hours kept.</p></div>
    <div class="card"><h2>Funnel</h2>
      ${m.funnel.map((f) => html`<div style="margin:10px 0"><div class="row" style="justify-content:space-between"><span>${f.label}</span><span class="muted" style="text-align:right">${f.reached} reached</span></div>
        <div class="bar"><div style="width:${Math.round((f.reached / top) * 100)}%"></div></div></div>`)}
      <h2 style="margin-top:18px">Median time between stages</h2>
      <table>${m.durations.map((d) => html`<tr><td>${d.label}</td><td>${d.ms == null ? 'no data yet' : formatDuration(d.ms)}</td></tr>`)}</table></div>
    <div class="card"><h2>Which message got the form filled</h2>
      ${m.formVia.length ? html`<table>${m.formVia.map((r) => html`<tr><td>${r.label}</td><td>${r.n}</td></tr>`)}</table>` : html`<p class="muted">No forms yet.</p>`}
      <p class="muted">Each message carries its own link, so we know which reminder worked. If most forms come from reminder 1, the interval is right; if reminder 5 and 6 never convert, lower the maximum.</p>
      <h2>Delivery by channel</h2>
      <table><tr><th>Channel</th><th>Delivered</th><th>Failed</th><th>Pending</th><th>Needed retries</th></tr>
        ${m.channels.map((c) => html`<tr><td>${c.channel}</td><td>${c.delivered}</td><td>${c.failed}</td><td>${c.pending}</td><td>${c.retried}</td></tr>`)}</table>
      <p class="muted">${m.fallbacks} message(s) used a fallback channel. ${m.deferred} job(s) were moved out of quiet hours.</p></div>
  </div>`;
  return page('Health', body, { flash });
}

export function settingsPage(ctx, { flash, flashErr } = {}) {
  const c = ctx.config();
  const field = (name, label, value, hint = '') => html`<div><label>${label}</label><input name="${name}" value="${value}">${hint ? html`<div class="muted">${hint}</div>` : ''}</div>`;
  const body = html`<h1>Settings</h1>
  <form method="post" action="/admin/settings">
  <div class="grid">
    <div class="card"><h2>Reminders and escalation</h2>
      <div class="row">${field('reminderIntervalHours', 'Reminder every (hours)', c.reminderIntervalHours)}${field('maxReminders', 'Stop after (reminders)', c.maxReminders)}</div>
      <div class="row">${field('escalateAfterReminders', 'Ask CRO to call after', c.escalateAfterReminders)}${field('stuckAfterHours', 'Flag as stuck after (hours)', c.stuckAfterHours)}</div>
      <p class="muted">Default: 4-hour reminders, the CRO is asked to call after 3 (about one day), and automation stops after 6 (about two days). More than that annoys parents; a phone call works better.</p></div>
    <div class="card"><h2>Quiet hours (IST)</h2>
      <div class="row">${field('quietStart', 'Quiet from', c.quietHours.start, 'HH:MM, 24-hour')}${field('quietEnd', 'Quiet until', c.quietHours.end)}</div>
      <p class="muted">Nothing is sent in this window. Anything due is moved to the end of it, never skipped.</p>
      <h2>Links</h2><div class="row">${field('formLinkTtlHours', 'Form link valid for (hours)', c.formLinkTtlHours)}${field('appLinkTtlHours', 'App link valid for (hours)', c.appLinkTtlHours)}</div></div>
    <div class="card"><h2>Delivery</h2>
      <div class="row">${field('retryMaxAttempts', 'Tries per message', c.retry.maxAttempts)}${field('retryBackoff', 'Wait between tries (minutes)', c.retry.backoffMinutes.join(', '))}</div>
      ${field('failureRate', 'Simulated provider failure rate (0 to 1)', c.simulation.transientFailureRate)}
      <h2>Daily engagement check</h2>
      <div class="row">${field('checkTimeIst', 'Check at (IST)', c.engagement.checkTimeIst)}${field('nudgeParentAfterDays', 'Nudge parent after (days)', c.engagement.nudgeParentAfterDays)}${field('escalateCroAfterDays', 'Escalate to CRO after (days)', c.engagement.escalateCroAfterDays)}</div>
      <h2>Mentor sessions</h2>
      <div class="row">${field('sessionReminderHours', 'Remind before (hours)', c.engagement.sessionReminderHours)}${field('sessionMissedAfterMinutes', 'Call it missed after (minutes)', c.engagement.sessionMissedAfterMinutes)}</div></div>
  </div>
  <div class="card"><h2>Message templates</h2><p class="muted">Use {{parentName}}, {{studentName}}, {{studentFirstName}}, {{link}}, {{n}} (reminder number), {{days}}, {{croName}}.</p>
    ${Object.entries(c.templates).map(([key, text]) => html`<label>${key}</label><textarea name="tpl_${key}" rows="2">${text}</textarea>`)}</div>
  <div class="card"><h2>CROs</h2><p class="muted">One per line: id, name, email. New students go to the CRO with the fewest students in onboarding.</p>
    <textarea name="cros" rows="3">${c.cros.map((x) => `${x.id}, ${x.name}, ${x.email}`).join('\n')}</textarea></div>
  <p><button class="primary">Save settings</button> <span class="muted">Changes apply to the next scheduled step; no deploy needed.</span></p>
  </form>`;
  return page('Settings', body, { flash, flashErr });
}

export function questionsPage(ctx, { flash, flashErr, draft, preview } = {}) {
  const treeText = draft ?? JSON.stringify(ctx.config().questionTree, null, 2);
  const body = html`<h1>Onboarding question tree</h1>
  <div class="grid" style="grid-template-columns:3fr 2fr">
    <form class="card" method="post" action="/admin/questions">
      <h2>Edit</h2>
      <p class="muted">Questions are asked in order. A question with <code>showIf</code> appears only when the student's earlier answers match, for example <code>{"q": "exam_prep", "in": ["yes"]}</code>. A rule may only look at an earlier question, which is checked on save, so a student can never get a question that contradicts their answers. Students who already started keep the tree they started with.</p>
      <textarea name="tree" rows="30">${treeText}</textarea>
      <p><button name="do" value="preview">Try it as a student</button> <button class="primary" name="do" value="save">Save tree</button></p>
    </form>
    <div class="card"><h2>Preview</h2>${preview ?? html`<p class="muted">Press "Try it as a student" to click through this tree before saving.</p>`}</div>
  </div>`;
  return page('Question tree', body, { flash, flashErr });
}

// The preview walks the draft tree using answers carried in the form itself.
export function treePreview(tree, answers, treeText) {
  const q = nextQuestion(tree, answers);
  const hidden = html`<input type="hidden" name="tree" value="${treeText}"><input type="hidden" name="answers" value="${JSON.stringify(answers)}">`;
  const given = Object.entries(answers).map(([k, v]) => html`<div class="muted">${tree.questions.find((x) => x.id === k)?.text}: <b>${v}</b></div>`);
  if (!q) {
    return html`${given}<p><b>Done.</b> Content this student would see:</p><ul>${eligibleContent(tree, answers).map((c) => html`<li>${c.title}</li>`)}</ul>
      <form method="post" action="/admin/questions"><input type="hidden" name="tree" value="${treeText}"><input type="hidden" name="answers" value="{}"><button name="do" value="preview">Start again</button></form>`;
  }
  return html`${given}<p><b>${q.text}</b></p>${q.options.map(
    (o) => html`<form method="post" action="/admin/questions">${hidden}<input type="hidden" name="pick" value="${q.id}=${o.value}"><button class="opt" name="do" value="preview">${o.label}</button></form>`,
  )}`;
}
