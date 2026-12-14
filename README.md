# Alcovia zero-touch onboarding engine

**Run:** Node 22.13+, then `npm install && npm start`, open http://localhost:3000/admin. `npm test` runs 24 tests (duplicates, crash mid-send, retries, fallbacks, quiet hours in any server time zone, expired links, full journey).

**Demo:** Simulate a payment, open the parent's link from the **Outbox**, and use the **time machine** ("Jump to 9:30 PM", "+4 hours") to watch a reminder move to 8 AM. Then fill the form, open the app link, log in and answer the questions. **Try to break it** replays webhooks, crashes the server mid-send and takes providers down. **Health & metrics** proves nothing was duplicated or lost.

**Design:** one process, one SQLite file. Every future action is a row in `jobs`, claimed with a lease, so restarts lose nothing. Messages are written to an outbox in the same transaction as the change that caused them, with a unique key, and sent with the message id as the provider's idempotency key. Quiet hours are applied in one place (`scheduleJob`) and checked again at send time.

**Assumptions**
- Quiet hours cover every message, CRO included. IST is a fixed UTC+5:30.
- Reminders every 4 h (3 a day). The CRO is asked to call after 3. Automation stops after 6 and the student goes to Needs attention. All values can be changed in Settings.
- An APK install can't be seen, so the app's first login (`POST /api/app/first-login`) ends app reminders.
- A payment for a trial student upgrades the plan and doesn't restart onboarding.
- Stage 5 is rule-based: a question can only depend on earlier answers (checked on save). An LLM would map free-text answers to tags and write the CRO's summary.
- Stage 6 examples: a daily study-log check, and mentor sessions (reminder before, and student, parent and CRO told if missed).
- Payments, WhatsApp, SMS and email are mocked. Test numbers ending `1111` aren't on WhatsApp, numbers ending `0000` don't exist, and an email containing `bounce` bounces.
- Not in v1: real providers, admin login (`ADMIN_PASSWORD` gives basic auth), per-parent quiet hours. At 10x scale, the next step is Postgres with `SKIP LOCKED` workers.
