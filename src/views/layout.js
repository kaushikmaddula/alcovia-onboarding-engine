// Tiny HTML helpers. Pages are plain server-rendered HTML: no build step, no
// front-end framework, so any engineer (or ops person) can read them.

// Escape text before putting it in HTML, so data can never become markup.
export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// html`...` template: escapes every ${value} unless it is already safe HTML.
export class Safe {
  constructor(text) {
    this.text = text;
  }
  toString() {
    return this.text;
  }
}
export const raw = (text) => new Safe(text);
export function html(strings, ...values) {
  let out = strings[0];
  values.forEach((v, i) => {
    const piece = Array.isArray(v) ? v.map((x) => (x instanceof Safe ? x.text : esc(x))).join('') : v instanceof Safe ? v.text : esc(v);
    out += piece + strings[i + 1];
  });
  return new Safe(out);
}

const CSS = `
:root { --ink:#1d2433; --muted:#6b7385; --line:#e4e7ee; --bg:#f6f7fb; --card:#fff; --brand:#4b3fd6; --ok:#147a4a; --warn:#a15c00; --bad:#b42318; }
* { box-sizing: border-box; }
body { margin:0; font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; color:var(--ink); background:var(--bg); }
a { color:var(--brand); text-decoration:none; } a:hover { text-decoration:underline; }
header { background:#14112e; color:#fff; padding:10px 24px; display:flex; gap:24px; align-items:center; flex-wrap:wrap; }
header .logo { font-weight:700; letter-spacing:.3px; } header nav a { color:#cfd0ff; margin-right:16px; }
main { max-width:1180px; margin:0 auto; padding:20px 24px 60px; }
h1 { font-size:22px; margin:8px 0 16px; } h2 { font-size:17px; margin:0 0 12px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px 18px; margin-bottom:18px; }
.grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:18px; }
table { width:100%; border-collapse:collapse; font-size:14px; } th,td { text-align:left; padding:7px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
th { color:var(--muted); font-weight:600; font-size:12px; text-transform:uppercase; letter-spacing:.4px; }
.badge { display:inline-block; padding:1px 8px; border-radius:99px; font-size:12px; font-weight:600; background:#eef0f6; color:var(--muted); white-space:nowrap; }
.b-delivered,.b-ok,.b-ACTIVE { background:#e3f5ec; color:var(--ok); } .b-failed,.b-bad { background:#fde8e6; color:var(--bad); }
.b-retrying,.b-sending,.b-queued,.b-warn { background:#fff3dc; color:var(--warn); } .b-cancelled { background:#eee; color:#888; }
.b-AWAITING_FORM { background:#ece9ff; color:#4b3fd6; } .b-AWAITING_APP_LOGIN { background:#e2f0ff; color:#1f5fa8; } .b-ONBOARDING_QUESTIONS { background:#fdf0ff; color:#8a2c9c; }
.muted { color:var(--muted); font-size:13px; } .small { font-size:13px; }
form.inline { display:inline; } button, .btn { font:inherit; font-size:14px; border:1px solid var(--line); background:#fff; padding:6px 12px; border-radius:8px; cursor:pointer; color:var(--ink); }
button.primary { background:var(--brand); border-color:var(--brand); color:#fff; } button.danger { border-color:#f1b5ae; color:var(--bad); }
button:hover { filter:brightness(.96); }
input, select, textarea { font:inherit; font-size:14px; padding:6px 8px; border:1px solid #cdd2de; border-radius:7px; width:100%; }
textarea { font-family:ui-monospace,Menlo,monospace; font-size:12.5px; }
label { display:block; font-size:13px; color:var(--muted); margin:8px 0 3px; }
.row { display:flex; gap:10px; flex-wrap:wrap; align-items:end; } .row > * { flex:1; min-width:140px; }
.clock { background:#221d4a; color:#fff; border-radius:10px; padding:12px 16px; display:flex; gap:12px; align-items:center; flex-wrap:wrap; margin-bottom:18px; }
.clock .now { font-size:18px; font-weight:700; margin-right:8px; } .clock button { background:#352f6b; color:#fff; border-color:#4b4590; padding:4px 10px; }
.flash { padding:10px 14px; border-radius:8px; margin-bottom:16px; background:#e8f0ff; border:1px solid #c5d6fb; }
.flash.err { background:#fde8e6; border-color:#f1b5ae; }
.funnel { display:flex; gap:10px; flex-wrap:wrap; } .funnel .step { flex:1; min-width:150px; background:#f3f2ff; border-radius:10px; padding:10px 12px; }
.funnel .n { font-size:26px; font-weight:700; } .msgbody { white-space:pre-wrap; word-break:break-word; max-width:520px; }
.check { display:flex; gap:10px; padding:8px 0; border-bottom:1px solid var(--line); } .check:last-child { border:0; }
.phone { max-width:420px; margin:30px auto; background:#fff; border:1px solid var(--line); border-radius:22px; padding:26px; box-shadow:0 8px 30px rgba(20,17,46,.08); }
.opt { display:block; width:100%; text-align:left; margin:8px 0; padding:12px 14px; border-radius:10px; }
.bar { height:8px; background:#e8e6fb; border-radius:9px; overflow:hidden; } .bar > div { height:100%; background:var(--brand); }
`;

export function page(title, body, { admin = true, flash = null, flashErr = false } = {}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Alcovia onboarding</title><style>${CSS}</style></head><body>
${
  admin
    ? `<header><span class="logo">Alcovia · Onboarding engine</span><nav>
<a href="/admin">Pipeline</a><a href="/admin/attention">Needs attention</a><a href="/admin/outbox">Outbox</a>
<a href="/admin/health">Health &amp; metrics</a><a href="/admin/settings">Settings</a><a href="/admin/questions">Question tree</a></nav></header>`
    : ''
}
<main>${flash ? `<div class="flash ${flashErr ? 'err' : ''}">${esc(flash)}</div>` : ''}${body}</main></body></html>`;
}

export const badge = (text, cls = text) => html`<span class="badge b-${cls}">${text}</span>`;
