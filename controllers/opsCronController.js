// controllers/opsCronController.js
//
// Team (Operations Assistant) – Phase 3 endpoints called by the scheduler on
// Render (Samvaadik-campaign-scheduler/opsJobs.js), NOT by the dashboard.
// Protected by the same shared secret as the subscription auto-renewal
// endpoint: header x-cron-secret must equal CRON_SECRET.
//
//   POST /api/ops/cron/reminders  – every minute: send what is due (small batch)
//   POST /api/ops/cron/digests    – every 5 minutes: plan morning / evening /
//                                   summary messages whose time has come, AND
//                                   (Phase 2, added 11 Dec 2026) materialize
//                                   due recurring tasks and sweep for overdue
//                                   escalations. These piggyback on this
//                                   same 5-minute tick on purpose, so the
//                                   scheduler repo needs NO changes for
//                                   Phase 2 — it already calls this endpoint
//                                   and already ignores any extra keys in
//                                   the response it doesn't recognise.

import { processDueReminders } from "../services/opsReminderService.js";
import { planDigests } from "../services/opsDigestService.js";
import { materializeDueRecurringTasks } from "../services/opsRecurringTaskService.js";
import { runOverdueEscalationSweep } from "../services/opsEscalationService.js";

function authorized(req) {
  const secret = process.env.CRON_SECRET;
  return !!secret && req.headers["x-cron-secret"] === secret;
}

export async function runOpsReminders(req, res) {
  if (!authorized(req))
    return res.status(401).json({ message: "Unauthorized" });
  try {
    const result = await processDueReminders({ limit: 10, budgetMs: 7000 });
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("[OpsCron] reminders failed:", err);
    res.status(500).json({ success: false, message: err.message });
  }
}

export async function runOpsDigests(req, res) {
  if (!authorized(req))
    return res.status(401).json({ message: "Unauthorized" });
  try {
    const result = await planDigests();

    // Phase 2 additions. Each is wrapped on its own so a problem in one
    // never blocks digest planning above or the other, and never changes
    // this endpoint's HTTP status — the scheduler only reads `.planned`
    // from this response today, so adding keys here is safe either way.
    let recurring = { materialized: 0, notified: 0, failed: 0 };
    try {
      recurring = await materializeDueRecurringTasks();
    } catch (err) {
      console.error("[OpsCron] recurring task materialization failed:", err);
    }

    let escalations = { escalated: 0, failed: 0 };
    try {
      escalations = await runOverdueEscalationSweep();
    } catch (err) {
      console.error("[OpsCron] overdue escalation sweep failed:", err);
    }

    res.json({ success: true, ...result, recurring, escalations });
  } catch (err) {
    console.error("[OpsCron] digests failed:", err);
    res.status(500).json({ success: false, message: err.message });
  }
}
