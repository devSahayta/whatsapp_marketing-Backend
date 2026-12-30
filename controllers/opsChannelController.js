// controllers/opsChannelController.js
//
// Phase 8: Team -> Settings -> "WhatsApp number" (Kinde-authed).
//   GET  /api/ops/channel                  what the team uses now + progress
//   GET  /api/ops/channel/numbers          numbers in the business's WhatsApp account
//   PUT  /api/ops/channel                  { phone_number_id } choose the number
//   POST /api/ops/channel/templates        submit the team messages to Meta
//   POST /api/ops/channel/templates/check  read their status from Meta now
//   POST /api/ops/channel/live             move the team to the number
//   POST /api/ops/channel/switch-back      back to the Samvaadik number

import {
  isOpsBetaUser,
  isOpsEnabled,
  isOpsKilled,
} from "../services/ops/opsSettingsService.js";
import {
  getChannelView,
  listNumbers,
  chooseNumber,
  submitTemplates,
  refreshTemplates,
  goLive,
  switchBack,
} from "../services/ops/opsChannelSwitchService.js";

function fail(res, err, label) {
  if (err?.status) {
    return res.status(err.status).json({ success: false, error: err.message, code: err.code });
  }
  console.error(`❌ ops channel ${label}:`, err);
  return res.status(500).json({ success: false, error: err.message });
}

async function allowed(req, res) {
  if (isOpsKilled() || !isOpsBetaUser(req.user.user_id)) {
    res.status(403).json({ success: false, error: "The Team feature is not available for your account yet.", code: "OPS_NOT_AVAILABLE" });
    return false;
  }
  if (!(await isOpsEnabled(req.user.user_id))) {
    res.status(403).json({ success: false, error: "Switch on the Team feature first.", code: "OPS_NOT_ENABLED" });
    return false;
  }
  return true;
}

const wrap = (label, fn) => async (req, res) => {
  try {
    if (!(await allowed(req, res))) return;
    return res.json({ success: true, ...(await fn(req)) });
  } catch (err) {
    return fail(res, err, label);
  }
};

export const getChannel = wrap("get", (req) => getChannelView(req.user.user_id));
export const getNumbers = wrap("numbers", async (req) => ({ numbers: await listNumbers(req.user.user_id) }));
export const putChannel = wrap("choose", (req) => chooseNumber(req.user.user_id, req.body?.phone_number_id));
export const postTemplates = wrap("templates", (req) => submitTemplates(req.user.user_id));
export const checkTemplates = wrap("check", (req) => refreshTemplates(req.user.user_id));
export const postLive = wrap("live", (req) => goLive(req.user.user_id));
export const postSwitchBack = wrap("switch-back", (req) => switchBack(req.user.user_id, { reason: "owner" }));
