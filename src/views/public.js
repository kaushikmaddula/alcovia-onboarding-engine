// Pages the parent and the student see. They show only this one student's
// first name: a link never reveals anything about anyone else.
import { html, page } from './layout.js';
import { nextQuestion, eligibleContent } from '../questions.js';

const phone = (inner) => html`<div class="phone">${inner}</div>`;
const firstName = (s) => s.name.split(' ')[0];

export function messagePage(title, text) {
  return page(title, phone(html`<h1>${title}</h1><p>${text}</p>`), { admin: false });
}

export function parentFormPage(student, token, error = '') {
  return page(
    'Onboarding form',
    phone(html`<h1>Welcome to Alcovia</h1>
      <p>Hi ${student.parent_name}, a few details to set up ${firstName(student)}'s account.</p>
      ${error ? html`<div class="flash err">${error}</div>` : ''}
      <form method="post" action="/f/${token}">
        <label>School</label><input name="school" required>
        <label>Grade</label><select name="grade">${['8', '9', '10', '11', '12'].map((g) => html`<option>${g}</option>`)}</select>
        <label>${firstName(student)}'s mobile number (optional, for the app link)</label><input name="studentPhone" inputmode="tel">
        <label>What do you hope ${firstName(student)} gets from Alcovia?</label><textarea name="goals" rows="3"></textarea>
        <p><button class="primary" style="width:100%">Submit</button></p>
      </form>`),
    { admin: false },
  );
}

// Stands in for the Android app. In production the APK opens, the student logs
// in with an OTP to their number, and the app calls POST /api/app/first-login.
export function appLandingPage(student, token, apkUrl) {
  return page(
    'Alcovia app',
    phone(html`<h1>Alcovia app</h1>
      <p>Hi ${firstName(student)}! Download the app, install it and log in.</p>
      <p><a class="btn" href="${apkUrl}">Download the APK</a></p>
      <hr><p class="muted">Demo only: this button does what the real app does after its first successful login.</p>
      <form method="post" action="/a/${token}/login"><button class="primary" style="width:100%">Open the app and log in</button></form>`),
    { admin: false },
  );
}

export function questionPage(student, token, error = '') {
  const tree = JSON.parse(student.question_tree);
  const answers = JSON.parse(student.answers);
  const q = nextQuestion(tree, answers);
  const done = Object.keys(answers).length;
  return page(
    'Getting to know you',
    phone(html`<p class="muted">Question ${done + 1}</p>
      ${error ? html`<div class="flash err">${error}</div>` : ''}
      <h1 style="font-size:19px">${q.text}</h1>
      ${q.options.map(
        (o) => html`<form method="post" action="/a/${token}/answer"><input type="hidden" name="question" value="${q.id}">
          <button class="opt" name="value" value="${o.value}">${o.label}</button></form>`,
      )}`),
    { admin: false },
  );
}

export function homePage(student, token, todayLogged) {
  const tree = JSON.parse(student.question_tree);
  const content = eligibleContent(tree, JSON.parse(student.answers));
  return page(
    'Home',
    phone(html`<h1>You're all set, ${firstName(student)}!</h1>
      <p>Picked for you:</p><ul>${content.map((c) => html`<li>${c.title}</li>`)}</ul>
      ${content.length ? '' : html`<p class="muted">Your mentor will share a plan at your first session.</p>`}
      <hr>
      ${todayLogged
        ? html`<p>Today's study is logged. Nice work.</p>`
        : html`<form method="post" action="/a/${token}/log"><button class="primary" style="width:100%">Log today's study</button></form>
          <p class="muted">If no study is logged by 6 PM, Alcovia sends a nudge (and tells a parent after 2 days).</p>`}`),
    { admin: false },
  );
}
