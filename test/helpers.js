// Shared test helpers: a fresh engine on a temp database with the clock set to an IST time.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngine } from '../src/engine.js';
import { enrollStudent } from '../src/enroll.js';
import { runDueJobs } from '../src/worker.js';

export const ist = (date, time) => Date.parse(`${date}T${time}:00+05:30`);

export function freshEngine(startAt = ist('2026-12-14', '14:00'), opts = {}) {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'alcovia-')), 'test.db');
  const ctx = createEngine({ dbPath, baseUrl: 'http://test', frozenClock: true, ...opts });
  ctx.setNow(startAt);
  return ctx;
}

export const parent = { name: 'Meena Rao', phone: '9876543210', email: 'meena@example.com' };

export function enroll(ctx, extra = {}) {
  return enrollStudent(ctx, {
    source: 'payment',
    idempotencyKey: 'payment:pay_1',
    student: { name: 'Aarav Rao', phone: '9876500000'.replace('00000', '12345') },
    parent,
    ...extra,
  });
}

export const outbox = (ctx) => ctx.db.prepare('SELECT * FROM provider_outbox ORDER BY accepted_at, rowid').all();
export const run = (ctx) => runDueJobs(ctx);

// Pull the newest link of a kind ('f' form, 'a' app) out of what the parent received.
export function latestToken(ctx, kind) {
  const rows = outbox(ctx).filter((r) => r.body.includes(`http://test/${kind}/`));
  const body = rows.at(-1).body;
  return body.match(new RegExp(`http://test/${kind}/([A-Za-z0-9_-]+)`))[1];
}
