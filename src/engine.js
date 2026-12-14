// Wires everything together into one "engine" object (called ctx in the code).
// Tests create several engines on the same database file to imitate restarts.
import { openDb } from './db.js';
import { loadConfig } from './config.js';
import { createMockProviders } from './providers.js';
import { deliverMessage } from './messaging.js';
import { runReminder } from './pipeline.js';
import { runEngagementCheck } from './engagement.js';

export function createEngine({ dbPath, baseUrl = 'http://localhost:3000', webhookSecret = 'demo_webhook_secret', random } = {}) {
  const db = openDb(dbPath);
  const ctx = {
    db,
    baseUrl,
    webhookSecret,
    hooks: {},
    lock: Promise.resolve(),
    handlers: { deliver: deliverMessage, reminder: runReminder, engagement: runEngagementCheck },
  };

  // The clock. In the demo, "fast-forward" moves a stored offset, so even the
  // fast-forwarded time survives a restart.
  const offsetRow = db.prepare("SELECT value FROM settings WHERE key = 'clock_offset_ms'").get();
  let offset = offsetRow ? Number(offsetRow.value) : 0;
  ctx.now = () => Date.now() + offset;
  ctx.setNow = (ms) => {
    offset = ms - Date.now();
    db.prepare("INSERT INTO settings (key, value) VALUES ('clock_offset_ms', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      String(offset),
    );
  };

  // Config is read from the database on every use, so admin edits apply at once.
  ctx.config = () => loadConfig(db);
  ctx.providers = createMockProviders(ctx, { random });
  ctx.close = () => db.close();
  return ctx;
}
