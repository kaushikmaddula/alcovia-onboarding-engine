// Secure links. A token is 32 random bytes (impossible to guess). We store only
// its SHA-256 hash, plus who it belongs to and when it expires. The link itself
// carries no student id, so it cannot be edited to reach another student.
//
// Every message gets its own token. That way an old link keeps working until it
// expires, and we learn which message the parent actually clicked.
import { randomBytes, createHash } from 'node:crypto';
import { HOUR } from './time.js';

const hash = (raw) => createHash('sha256').update(raw).digest('hex');

export function issueToken(ctx, studentId, purpose, label, ttlHours) {
  const raw = randomBytes(32).toString('base64url');
  ctx.db
    .prepare('INSERT INTO tokens (hash, student_id, purpose, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(hash(raw), studentId, purpose, label, ctx.now(), ctx.now() + ttlHours * HOUR);
  return raw;
}

// Returns { token, status } where status is 'ok', 'expired', 'used', 'revoked' or 'invalid'.
export function checkToken(ctx, raw, purpose) {
  if (typeof raw !== 'string' || raw.length < 20) return { status: 'invalid' };
  const token = ctx.db.prepare('SELECT * FROM tokens WHERE hash = ?').get(hash(raw));
  if (!token || token.purpose !== purpose) return { status: 'invalid' };
  if (token.revoked_at) return { token, status: 'revoked' };
  if (token.used_at) return { token, status: 'used' };
  if (token.expires_at <= ctx.now()) return { token, status: 'expired' };
  return { token, status: 'ok' };
}

export function markUsed(ctx, token) {
  ctx.db.prepare('UPDATE tokens SET used_at = ? WHERE hash = ?').run(ctx.now(), token.hash);
  // Every other form link for this student stops working once the form is in.
  ctx.db
    .prepare('UPDATE tokens SET revoked_at = ? WHERE student_id = ? AND purpose = ? AND hash != ? AND used_at IS NULL')
    .run(ctx.now(), token.student_id, token.purpose, token.hash);
}
