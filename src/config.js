// Everything an ops person may want to tune lives here and is editable from the
// admin panel (stored in the settings table). Nothing below needs a code deploy.
import { parseHHMM } from './time.js';
import { validateTree } from './questions.js';

export const DEFAULT_CONFIG = {
  reminderIntervalHours: 4,
  quietHours: { start: '20:00', end: '08:00' }, // IST; messages only go out 8 AM to 8 PM
  // 4h apart inside an 8 AM to 8 PM window is at most 3 reminders a day.
  // After 3 (about one day) the CRO is asked to call; after 6 (about two days)
  // automation stops, because more messages only annoy the parent.
  escalateAfterReminders: 3,
  maxReminders: 6,
  formLinkTtlHours: 168, // 7 days, longer than the whole reminder cycle
  appLinkTtlHours: 720, // 30 days
  stuckAfterHours: 48,
  retry: { maxAttempts: 4, backoffMinutes: [1, 5, 15] },
  engagement: { checkTimeIst: '18:00', nudgeParentAfterDays: 2, escalateCroAfterDays: 3, sessionReminderHours: 2, sessionMissedAfterMinutes: 60 },
  cros: [
    { id: 'cro_priya', name: 'Priya Sharma', email: 'priya.cro@alcovia.example' },
    { id: 'cro_arjun', name: 'Arjun Rao', email: 'arjun.cro@alcovia.example' },
  ],
  apkUrl: 'https://alcovia.example/downloads/alcovia-latest.apk',
  simulation: {
    // Share of sends that fail with a temporary provider error, to show retries. 0 to 1.
    transientFailureRate: 0,
  },
  templates: {
    form_link_parent:
      'Hi {{parentName}}, welcome to Alcovia! Please fill in {{studentFirstName}}\'s onboarding form so we can set things up: {{link}}',
    form_link_cro: 'New student in onboarding: {{studentName}} ({{plan}}). Parent {{parentName}}, {{parentPhone}}.',
    form_reminder_parent:
      'Hi {{parentName}}, a gentle reminder to fill in {{studentFirstName}}\'s Alcovia onboarding form. It takes about 3 minutes: {{link}}',
    form_reminder_cro: 'Reminder {{n}} sent to {{parentName}} ({{parentPhone}}): onboarding form for {{studentName}} is still pending.',
    form_escalation_cro:
      'Please call {{parentName}} on {{parentPhone}}. The onboarding form for {{studentName}} is still pending after {{n}} reminders.',
    form_stopped_cro:
      'Automatic reminders have stopped for {{studentName}} after {{n}} reminders. The form is still pending. Please follow up personally.',
    form_done_cro: '{{parentName}} completed the onboarding form for {{studentName}}. App link sent.',
    app_link_parent:
      'Thank you {{parentName}}! Here is the Alcovia app for {{studentFirstName}}. Install it and log in with {{studentFirstName}}\'s number: {{link}}',
    app_link_student: 'Hi {{studentFirstName}}, welcome to Alcovia! Install the app and log in: {{link}}',
    app_reminder_parent: 'Hi {{parentName}}, {{studentFirstName}} has not logged in to the Alcovia app yet. Install link: {{link}}',
    app_reminder_student: 'Hi {{studentFirstName}}, your Alcovia app is waiting for you. Install and log in: {{link}}',
    app_reminder_cro: 'Reminder {{n}} sent: {{studentName}} has not logged in to the app yet.',
    app_escalation_cro:
      'Please call {{parentName}} on {{parentPhone}}. {{studentName}} has not logged in to the app after {{n}} reminders.',
    app_stopped_cro:
      'Automatic reminders have stopped for {{studentName}} after {{n}} reminders. The app is still not installed. Please follow up personally.',
    log_nudge_student: 'Hi {{studentFirstName}}, you have not logged today\'s study yet. Two minutes now keeps your streak going!',
    log_nudge_parent: 'Hi {{parentName}}, {{studentFirstName}} has not logged study for {{days}} days. A gentle word from you helps.',
    inactive_escalation_cro:
      '{{studentName}} has not logged study for {{days}} days (last log: {{lastLog}}). Nudges sent to the student and parent. Please check in.',
    session_reminder_student: 'Hi {{studentFirstName}}, your mentor session is at {{when}}. See you there!',
    session_reminder_parent: 'Hi {{parentName}}, {{studentFirstName}} has a mentor session at {{when}}.',
    session_missed_student: 'Hi {{studentFirstName}}, we missed you at your mentor session ({{when}}). Reply here and we will find a new time.',
    session_missed_parent: 'Hi {{parentName}}, {{studentFirstName}} missed the mentor session at {{when}}. {{croName}} will call to set a new time.',
    session_missed_cro: '{{studentName}} missed the mentor session at {{when}}. Please call {{parentName}} on {{parentPhone}} to rebook.',
  },
  questionTree: {
    questions: [
      {
        id: 'grade',
        text: 'Which grade are you in?',
        options: [
          { value: '8', label: 'Grade 8' },
          { value: '9', label: 'Grade 9' },
          { value: '10', label: 'Grade 10' },
          { value: '11', label: 'Grade 11' },
          { value: '12', label: 'Grade 12' },
        ],
      },
      {
        id: 'exam_prep',
        text: 'Are you preparing for a competitive exam (like JEE, NEET or an Olympiad)?',
        options: [
          { value: 'yes', label: 'Yes' },
          { value: 'no', label: 'No' },
        ],
      },
      {
        id: 'exam_name',
        text: 'Which exam are you preparing for?',
        showIf: [{ q: 'exam_prep', in: ['yes'] }],
        options: [
          { value: 'jee', label: 'JEE' },
          { value: 'neet', label: 'NEET' },
          { value: 'olympiad', label: 'Olympiad' },
          { value: 'other', label: 'Something else' },
        ],
      },
      {
        id: 'exam_hours',
        text: 'How many hours a day do you study for it right now?',
        showIf: [{ q: 'exam_prep', in: ['yes'] }],
        options: [
          { value: 'lt2', label: 'Less than 2' },
          { value: '2to4', label: '2 to 4' },
          { value: 'gt4', label: 'More than 4' },
        ],
      },
      {
        id: 'study_struggle',
        text: 'What is the hardest part of studying for you?',
        showIf: [{ q: 'exam_prep', in: ['no'] }],
        options: [
          { value: 'focus', label: 'Staying focused' },
          { value: 'planning', label: 'Planning my time' },
          { value: 'motivation', label: 'Staying motivated' },
        ],
      },
      {
        id: 'business_interest',
        text: 'Have you thought about starting your own business?',
        options: [
          { value: 'has_idea', label: 'Yes, I have an idea' },
          { value: 'curious', label: 'I am curious' },
          { value: 'no', label: 'Not really' },
        ],
      },
      {
        id: 'business_area',
        text: 'What area is your idea in?',
        showIf: [{ q: 'business_interest', in: ['has_idea'] }],
        options: [
          { value: 'tech', label: 'Tech or apps' },
          { value: 'food', label: 'Food' },
          { value: 'fashion', label: 'Fashion or art' },
          { value: 'other', label: 'Something else' },
        ],
      },
      {
        id: 'mentor_slot',
        text: 'When do you prefer to meet your mentor?',
        options: [
          { value: 'weekday_evening', label: 'Weekday evenings' },
          { value: 'weekend', label: 'Weekends' },
        ],
      },
    ],
    content: [
      { id: 'jee_planner', title: 'JEE weekly study planner', showIf: [{ q: 'exam_name', in: ['jee'] }] },
      { id: 'neet_planner', title: 'NEET biology revision plan', showIf: [{ q: 'exam_name', in: ['neet'] }] },
      { id: 'focus_kit', title: 'Focus toolkit: 25-minute study sprints', showIf: [{ q: 'study_struggle', in: ['focus'] }] },
      { id: 'planner_basic', title: 'Build your first weekly timetable', showIf: [{ q: 'study_struggle', in: ['planning'] }] },
      { id: 'idea_canvas', title: 'Turn your idea into a one-page plan', showIf: [{ q: 'business_interest', in: ['has_idea'] }] },
      { id: 'founder_stories', title: 'Stories of teen founders', showIf: [{ q: 'business_interest', in: ['curious'] }] },
    ],
  },
};

const clone = (x) => JSON.parse(JSON.stringify(x));

// Returns the list of problems with a config, or [] if it is fine.
// Bad config is rejected at save time so it can never break the running engine.
export function validateConfig(cfg) {
  const errors = [];
  const num = (v, name, min) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min) errors.push(`${name} must be a number of at least ${min}`);
  };
  num(cfg.reminderIntervalHours, 'Reminder interval (hours)', 0.25);
  num(cfg.maxReminders, 'Maximum reminders', 1);
  num(cfg.escalateAfterReminders, 'Escalate after reminders', 1);
  num(cfg.formLinkTtlHours, 'Form link lifetime (hours)', 1);
  num(cfg.appLinkTtlHours, 'App link lifetime (hours)', 1);
  num(cfg.stuckAfterHours, 'Stuck after (hours)', 1);
  num(cfg.retry?.maxAttempts, 'Retry attempts', 1);
  if (cfg.escalateAfterReminders > cfg.maxReminders) errors.push('Escalate after must not be more than maximum reminders');
  try {
    parseHHMM(cfg.quietHours.start);
    parseHHMM(cfg.quietHours.end);
  } catch (e) {
    errors.push(`Quiet hours: ${e.message}`);
  }
  num(cfg.engagement?.sessionReminderHours, 'Session reminder (hours before)', 0);
  num(cfg.engagement?.sessionMissedAfterMinutes, 'Mark session missed after (minutes)', 5);
  try {
    parseHHMM(cfg.engagement.checkTimeIst);
  } catch (e) {
    errors.push(`Engagement check time: ${e.message}`);
  }
  if (!Array.isArray(cfg.cros) || cfg.cros.length === 0) errors.push('At least one CRO is needed');
  const rate = cfg.simulation?.transientFailureRate;
  if (typeof rate !== 'number' || rate < 0 || rate > 1) errors.push('Failure rate must be between 0 and 1');
  for (const key of Object.keys(DEFAULT_CONFIG.templates)) {
    if (typeof cfg.templates?.[key] !== 'string' || !cfg.templates[key].trim()) errors.push(`Template ${key} is empty`);
  }
  errors.push(...validateTree(cfg.questionTree).map((e) => `Question tree: ${e}`));
  return errors;
}

export function loadConfig(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'config'").get();
  if (!row) return clone(DEFAULT_CONFIG);
  // New default keys show up even if an older config was saved.
  const saved = JSON.parse(row.value);
  const d = clone(DEFAULT_CONFIG);
  return { ...d, ...saved, engagement: { ...d.engagement, ...saved.engagement }, templates: { ...d.templates, ...saved.templates } };
}

export function saveConfig(db, cfg) {
  const errors = validateConfig(cfg);
  if (errors.length) return errors;
  db.prepare("INSERT INTO settings (key, value) VALUES ('config', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    JSON.stringify(cfg),
  );
  return [];
}
