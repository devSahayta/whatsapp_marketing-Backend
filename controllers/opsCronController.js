// controllers/opsCronController.js
//
// Team (Operations Assistant) – Phase 3 endpoints called by the scheduler on
// Render (Samvaadik-campaign-scheduler/opsJobs.js), NOT by the dashboard.
// Protected by the same shared secret as the subscription auto-renewal
// endpoint: header x-cron-secret must equal CRON_SECRET.
//
//   POST /api/ops/cron/reminders  – every minute: send what is due (small batch)
//   POST /api/ops/cron/digests    – every 5 minutes: plan morning / evening /
//                                   summary messages whose time has come

import { processDueReminders } from "../services/opsReminderService.js";
import { planDigests } from "../services/opsDigestService.js";

function authorized(req) {
  const secret = process.env.CRON_SECRET;
  return !!secret && req.headers["x-cron-secret"] === secret;
}

export async function runOpsReminders(req, res) {
  if (!authorized(req)) return res.status(401).json({ message: "Unauthorized" });
  try {
    const result = await processDueReminders({ limit: 10, budgetMs: 7000 });
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("[OpsCron] reminders failed:", err);
    res.status(500).json({ success: false, message: err.message });
  }
}

export async function runOpsDigests(req, res) {
  if (!authorized(req)) return res.status(401).json({ message: "Unauthorized" });
  try {
    const result = await planDigests();
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("[OpsCron] digests failed:", err);
    res.status(500).json({ success: false, message: err.message });
  }
}
