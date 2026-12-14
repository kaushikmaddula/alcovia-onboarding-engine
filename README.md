# Alcovia zero-touch onboarding engine

Takes a student from "paid" (or "trial granted") to "onboarded and active" with no manual chasing. The admin panel is where you watch it, configure it and step in.

**Run it:** Node 22.13+, then `npm install && npm start` and open http://localhost:3000/admin. `npm test` runs 22 tests: quiet hours in any server time zone, duplicate webhooks, a crash mid-send, retries, fallbacks, expired links and the full journey.

**Demo path:** simulate a payment, then open the parent's link from the **Outbox**. Use the **time machine** (+4 hours, "Jump to 9:30 PM") to watch reminders move to 8 AM. Then submit the form, open the app link, log in and answer the questions. **Try to break it** has buttons that replay a webhook, crash the server mid-send or take the providers down. **Health & metrics** then checks that nothing was duplicated or lost.

## How it works (one paragraph)
One process, one SQLite file. Every future action (a reminder, a delivery, a daily check) is a row in a `jobs` table, and a worker claims rows with a lease, so a restart loses nothing. Messages go into an outbox table, in the same transaction as the change that caused them, with a unique `dedupe_key`. They are sent with the message id as the provider's idempotency key, so a retry never sends twice. Quiet hours are applied in one place (`scheduleJob`) and checked again at send time. A stage only changes in the same transaction as the fact that proves it.

## Assumptions
- Quiet hours apply to every message, the CRO's included. IST is UTC+5:30 with no daylight saving, so all scheduling maths is done in UTC plus a fixed offset.
- Reminders: every 4 h inside 8 AM to 8 PM (at most 3 a day). The CRO is asked to call after 3 (about a day). Automation stops after 6 (about two days) and the student goes to "Needs attention". Every value can be changed in Settings.
- "Installed" can't be seen for an APK installed outside the Play Store. The first successful login, which the app calls `POST /api/app/first-login`, is the signal that ends app reminders.
- A payment for a student already on a trial upgrades the plan and doesn't restart onboarding. A student is identified by parent phone + student name.
- Each message carries its own expiring link, and only a hash is stored. This shows which reminder worked. Opening an expired form link sends a fresh one.
- Stage 5 uses rules, not an LLM. A question can only depend on earlier answers (checked on save), so it can't contradict them. An LLM would help with free-text answers (mapped to fixed tags) and the CRO's escalation summary.
- Payments, WhatsApp, SMS and email are mocked. Test numbers: ending `1111` isn't on WhatsApp, ending `0000` doesn't exist, and an email containing `bounce` bounces.
- Left out of v1: real providers and delivery receipts, auth beyond optional basic auth (`ADMIN_PASSWORD`), per-parent quiet hours and language, and mentor-session tracking. At 10x scale, the next step is moving to Postgres with `FOR UPDATE SKIP LOCKED` workers.
