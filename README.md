# Alcovia zero-touch onboarding engine

**Run:** Node 22.13+, `npm install && npm start`, open http://localhost:3000/admin. `npm test` runs 24 tests.

**Demo:** Simulate a payment, open the parent's link in the **Outbox**, and use the **time machine** ("Jump to 9:30 PM") to watch a reminder move to 8 AM. **Try to break it** replays webhooks, crashes the server mid-send and takes providers down. **Health & metrics** checks that nothing was duplicated or lost.

**Design:** one process, one SQLite file. Every future action is a row in `jobs`, claimed with a lease, so a restart loses nothing. Messages go into an outbox in the same transaction as their cause, under a unique key, and the message id is the provider's idempotency key. Quiet hours are applied in `scheduleJob` and checked again at send time.

**Assumptions**
- Quiet hours cover every message. IST is a fixed UTC+5:30.
- Reminders every 4 h. The CRO is asked to call after 3. Automation stops after 6 and the student goes to Needs attention. All values are in Settings.
- An APK install can't be seen, so the app's first login (`POST /api/app/first-login`) ends app reminders.
- Paying during a trial upgrades the plan and doesn't restart onboarding.
- Stage 5 uses rules: a question can only depend on earlier answers, checked on save. An LLM would map free-text answers to tags and write the CRO summary.
- Stage 6 examples: a daily study-log nudge, and mentor sessions (a reminder before, and an alert if missed).
- Providers are mocked. Phone numbers ending `1111` aren't on WhatsApp, numbers ending `0000` don't exist, and an email containing `bounce` bounces.
- Not in v1: real providers, admin login (`ADMIN_PASSWORD` turns on basic auth), per-parent quiet hours. At 10x scale: Postgres with `SKIP LOCKED` workers.
