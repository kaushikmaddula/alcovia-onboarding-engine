// One SQLite file holds everything: students, the message outbox and the job queue.
// Because jobs live in the database (not in memory or in setTimeout), a server
// restart loses nothing: the worker simply picks the jobs up again.
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS students (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT,
  parent_name TEXT NOT NULL,
  parent_phone TEXT,
  parent_email TEXT,
  identity_key TEXT NOT NULL UNIQUE,      -- parent phone + student name, so one child is never onboarded twice
  source TEXT NOT NULL,                   -- 'payment' or 'trial'
  plan TEXT NOT NULL,                     -- 'paid' or 'trial'
  cro_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  stage_entered_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0,
  epoch INTEGER NOT NULL DEFAULT 0,       -- bumped on pause/resume so old scheduled reminders become no-ops
  reminders_sent INTEGER NOT NULL DEFAULT 0,
  attention TEXT,                         -- why a human should look at this student (NULL = fine)
  form_data TEXT,
  form_via TEXT,                          -- which message's link the parent used
  first_login_at INTEGER,
  question_tree TEXT,                     -- snapshot of the question tree taken at first login
  answers TEXT NOT NULL DEFAULT '{}',
  onboarded_at INTEGER,
  last_log_date TEXT
);

-- Every trigger (payment webhook, admin trial) is recorded once by its idempotency key.
CREATE TABLE IF NOT EXISTS triggers (
  idempotency_key TEXT PRIMARY KEY,
  student_id TEXT NOT NULL,
  source TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  outcome TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stage_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id TEXT NOT NULL,
  from_stage TEXT,
  to_stage TEXT NOT NULL,
  at INTEGER NOT NULL,
  reason TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id TEXT,
  at INTEGER NOT NULL,
  type TEXT NOT NULL,
  detail TEXT
);

-- Only a hash of each link token is stored, so a database leak does not leak working links.
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY,
  student_id TEXT NOT NULL,
  purpose TEXT NOT NULL,                  -- 'form' or 'app'
  label TEXT NOT NULL,                    -- which message carried it ('first link', 'reminder 2'), to see what worked
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  revoked_at INTEGER
);

-- Every message we intend to send. dedupe_key makes "queue this message" safe to repeat.
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL,                     -- parent / student / cro
  channel TEXT NOT NULL,                  -- whatsapp / sms / email
  to_addr TEXT NOT NULL,
  template TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,                   -- queued / sending / retrying / delivered / failed / cancelled
  attempts INTEGER NOT NULL DEFAULT 0,
  error_kind TEXT,
  last_error TEXT,
  fallback_channel TEXT,
  fallback_of TEXT,
  manual INTEGER NOT NULL DEFAULT 0,
  acknowledged INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  scheduled_for INTEGER NOT NULL,
  sent_at INTEGER,
  provider_id TEXT
);

-- The durable job queue: reminders, deliveries, engagement checks.
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  student_id TEXT,
  payload TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  run_at INTEGER NOT NULL,
  deferred_from INTEGER,                  -- set when quiet hours pushed the job later
  status TEXT NOT NULL,                   -- pending / running / done / failed / cancelled
  attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);

-- Stand-in for the SMS / WhatsApp / email providers. Real providers keep their own
-- record of what they accepted; this table plays that part so the demo can show it.
CREATE TABLE IF NOT EXISTS provider_outbox (
  idempotency_key TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  body TEXT NOT NULL,
  accepted_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled',
  created_at INTEGER NOT NULL,
  marked_at INTEGER
);

CREATE TABLE IF NOT EXISTS study_logs (
  student_id TEXT NOT NULL,
  date TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (student_id, date)
);

CREATE INDEX IF NOT EXISTS jobs_due ON jobs(status, run_at);
CREATE INDEX IF NOT EXISTS jobs_student ON jobs(student_id, status);
CREATE INDEX IF NOT EXISTS messages_student ON messages(student_id, created_at);
CREATE INDEX IF NOT EXISTS events_student ON events(student_id, at);
CREATE INDEX IF NOT EXISTS tokens_student ON tokens(student_id, purpose);
`;

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA);
  db.txDepth = 0;
  return db;
}

// Run fn inside one transaction: either every write lands, or none does.
// Nested calls join the outer transaction.
export function tx(db, fn) {
  if (db.txDepth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  db.txDepth = 1;
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    db.txDepth = 0;
  }
}

export function newId(prefix) {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}
