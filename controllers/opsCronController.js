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
//                                   escalations, AND delete photo proof older
//                                   than 30 days, AND (Phase 6) once a night
//                                   at 02:00 IST refresh the Meta message
//                                   prices from the assistant account's
//                                   pricing analytics. These piggyback on this
//                                   same 5-minute tick on purpose, so the
//                                   scheduler repo needs NO changes — it
//                                   already calls this endpoint and ignores
//                                   any extra keys in the response.

import { processDueReminders } from "../services/ops/opsReminderService.js";
import { planDigests } from "../services/ops/opsDigestService.js";
import { materializeDueRecurringTasks } from "../services/ops/opsRecurringTaskService.js";
import { runOverdueEscalationSweep } from "../services/ops/opsEscalationService.js";
import { cleanupExpiredPhotos } from "../services/ops/opsPhotoStore.js";
import {
  maybeRefreshMetaRates,
  refreshMetaRates,
} from "../services/ops/opsMetaFeeService.js";

import {
  dailyChannelCheck,
  isTokenCheckTime,
} from "../services/ops/opsChannelSwitchService.js";
import { flushOutbox } from "../services/ops/opsNotifyService.js";

function authorized(req) {
  const secret = process.env.CRON_SECRET;
  return !!secret && req.headers["x-cron-secret"] === secret;
}

export async function runOpsReminders(req, res) {
  if (!authorized(req))
    return res.status(401).json({ message: "Unauthorized" });
  try {
    const result = await processDueReminders({ limit: 10, budgetMs: 7000 });
    // Phase 8: messages that waited for a template on a business's own number
    let outbox = null;
    try {
      outbox = await flushOutbox();
    } catch (err) {
      console.error("[OpsCron] outbox failed:", err.message);
    }
    res.json({ success: true, ...result, outbox: outbox || undefined });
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

    // Photo proof expires after 30 days (a small batch each run).
    let photos = null;
    try {
      photos = await cleanupExpiredPhotos({ limit: 50 });
      if (photos.expired) console.log(`[OpsCron] ${photos.expired} expired photo(s) deleted`);
    } catch (err) {
      console.error("[OpsCron] photo cleanup failed:", err.message);
    }

    // Phase 6: Meta's prices, once a night (02:00-02:10 IST window).
    let metaRates = null;
    try {
      metaRates = await maybeRefreshMetaRates();
    } catch (err) {
      console.error("[OpsCron] Meta rate refresh failed:", err.message);
    }

    // Phase 8: template approvals on businesses' own numbers (backup for a
    // missed webhook), and once a day their Meta connection.
    let channels = null;
    try {
      channels = await dailyChannelCheck({ tokens: isTokenCheckTime() });
    } catch (err) {
      console.error("[OpsCron] channel check failed:", err.message);
    }

    res.json({
      success: true,
      ...result,
      recurring,
      escalations,
      channels: channels || undefined,
      meta_rates: metaRates?.saved ?? undefined,
      photos_expired: photos?.expired || 0,
    });
  } catch (err) {
    console.error("[OpsCron] digests failed:", err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * POST /api/ops/cron/meta-rates – refresh Meta message prices now (same
 * secret). For testing, or to run it by hand after Meta changes prices.
 */
export async function runOpsMetaRates(req, res) {
  if (!authorized(req))
    return res.status(401).json({ message: "Unauthorized" });
  try {
    const days = Math.min(Math.max(Number(req.body?.days) || 3, 1), 30);
    const result = await refreshMetaRates({ days });
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("[OpsCron] Meta rate refresh failed:", err);
    res.status(500).json({ success: false, message: err.message });
  }
}
