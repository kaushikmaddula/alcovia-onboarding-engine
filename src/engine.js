// Wires everything together into one "engine" object (called ctx in the code).
// Tests create several engines on the same database file to imitate restarts.
import { openDb } from './db.js';
import { loadConfig } from './config.js';
import { createMockProviders } from './providers.js';
import { deliverMessage } from './messaging.js';
import { runReminder } from './pipeline.js';
import { runEngagementCheck, runSessionJob } from './engagement.js';

export function createEngine({ dbPath, baseUrl = 'http://localhost:3000', webhookSecret = 'demo_webhook_secret', random, frozenClock = false } = {}) {
  const db = openDb(dbPath);
  const ctx = {
    db,
    baseUrl,
    webhookSecret,
    hooks: {},
    lock: Promise.resolve(),
    handlers: { deliver: deliverMessage, reminder: runReminder, engagement: runEngagementCheck, session: runSessionJob },
  };

  // The clock. In the demo, "fast-forward" moves a stored offset, so even the
  // fast-forwarded time survives a restart. Tests use a frozen clock instead, so a
  // result never depends on how fast the machine runs.
  const clockKey = frozenClock ? 'frozen_now_ms' : 'clock_offset_ms';
  const clockRow = db.prepare('SELECT value FROM settings WHERE key = ?').get(clockKey);
  let stored = clockRow ? Number(clockRow.value) : frozenClock ? Date.now() : 0;
  ctx.now = frozenClock ? () => stored : () => Date.now() + stored;
  ctx.setNow = (ms) => {
    stored = frozenClock ? ms : ms - Date.now();
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(clockKey, String(stored));
  };

  // Config is read from the database on every use, so admin edits apply at once.
  ctx.config = () => loadConfig(db);
  ctx.providers = createMockProviders(ctx, { random });
  ctx.close = () => db.close();
  return ctx;
}
