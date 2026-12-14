// Mock WhatsApp / SMS / email providers.
//
// They behave like real ones in the ways that matter for reliability:
// - They accept an idempotency key. Sending twice with the same key does not
//   send twice; it returns the first result. Our message id is that key, so a
//   retry after a crash can never produce a duplicate message.
// - They fail in realistic ways, so retries and fallbacks can be seen:
//     phone ending in 0000  -> invalid number (permanent, all phone channels)
//     phone ending in 1111  -> not on WhatsApp (permanent, SMS still works)
//     email containing "bounce" -> bounced (permanent)
//     simulation.transientFailureRate -> random temporary errors (retried)
import { newId } from './db.js';

export class ProviderError extends Error {
  constructor(kind, code, message) {
    super(message);
    this.kind = kind; // 'transient' (retry) or 'permanent' (do not retry, try another channel)
    this.code = code;
  }
}

export function createMockProviders(ctx, { random = Math.random } = {}) {
  return {
    async send({ idempotencyKey, channel, to, body }) {
      const db = ctx.db;
      const existing = db.prepare('SELECT provider_id FROM provider_outbox WHERE idempotency_key = ?').get(idempotencyKey);
      if (existing) return { providerId: existing.provider_id, duplicate: true };

      if (channel === 'whatsapp' || channel === 'sms') {
        if (!/^\+\d{10,15}$/.test(to)) throw new ProviderError('permanent', 'invalid_number', `Invalid phone number ${to}`);
        if (to.endsWith('0000')) throw new ProviderError('permanent', 'invalid_number', `Number ${to} does not exist`);
        if (channel === 'whatsapp' && to.endsWith('1111'))
          throw new ProviderError('permanent', 'not_on_whatsapp', `${to} is not on WhatsApp`);
      } else if (channel === 'email') {
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) throw new ProviderError('permanent', 'invalid_email', `Invalid email ${to}`);
        if (to.includes('bounce')) throw new ProviderError('permanent', 'bounced', `Email to ${to} bounced`);
      } else {
        throw new ProviderError('permanent', 'unknown_channel', `Unknown channel ${channel}`);
      }

      const rate = ctx.config().simulation?.transientFailureRate ?? 0;
      if (rate > 0 && random() < rate) throw new ProviderError('transient', 'provider_timeout', `${channel} provider timed out`);

      const providerId = newId(channel);
      db.prepare(
        'INSERT INTO provider_outbox (idempotency_key, provider_id, channel, to_addr, body, accepted_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(idempotencyKey, providerId, channel, to, body, ctx.now());
      return { providerId, duplicate: false };
    },
  };
}
