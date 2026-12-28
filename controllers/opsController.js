// controllers/opsController.js
//
// Dashboard (Kinde-authed) endpoints for the Team feature, mounted at /api/ops.
// The owner's user_id is always taken from req.user (the verified login),
// never from the request body or URL.

import {
  isOpsBetaUser,
  isOpsEnabled,
  isOpsKilled,
  setOpsEnabled,
  getSchedule,
  setSchedule,
  getLimits,
  setLimits,
  INDUSTRIES,
  LANGUAGES,
} from "../services/ops/opsSettingsService.js";
import {
  listFeaturesForOwner,
  setFeature,
} from "../services/ops/opsFeatureService.js";
import {
  listStaff,
  addStaff,
  reinviteStaff,
  updateStaff,
  removeStaffMember,
} from "../services/ops/opsService.js";
import { isAssistantConfigured } from "../services/samvaadikWaService.js";
import {
  listTasksForDashboard,
  teamToday,
} from "../services/ops/opsDashboardService.js";
import { listTaskPhotos, deletePhoto } from "../services/ops/opsPhotoStore.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(res, err, label) {
  if (err?.status) {
    return res
      .status(err.status)
      .json({ success: false, error: err.message, code: err.code });
  }
  if (err?.code === "ASSISTANT_NOT_CONFIGURED") {
    return res
      .status(503)
      .json({ success: false, error: err.message, code: err.code });
  }
  console.error(`❌ ops ${label}:`, err);
  return res.status(500).json({ success: false, error: err.message });
}

// Only accounts on the beta list ever get past this point. Everyone else
// gets "not available" without touching the database.
function requireBeta(req, res) {
  if (isOpsKilled() || !isOpsBetaUser(req.user.user_id)) {
    res.status(403).json({
      success: false,
      error: "The Team feature is not available for your account yet.",
      code: "OPS_NOT_AVAILABLE",
    });
    return false;
  }
  return true;
}

async function requireEnabled(req, res) {
  if (!requireBeta(req, res)) return false;
  if (!(await isOpsEnabled(req.user.user_id))) {
    res.status(403).json({
      success: false,
      error: "Switch on the Team feature first.",
      code: "OPS_NOT_ENABLED",
    });
    return false;
  }
  return true;
}

export const getSettings = async (req, res) => {
  try {
    const available = !isOpsKilled() && isOpsBetaUser(req.user.user_id);
    if (!available) {
      return res.json({ success: true, available: false, enabled: false });
    }
    return res.json({
      success: true,
      available: true,
      enabled: await isOpsEnabled(req.user.user_id),
      assistant_ready: isAssistantConfigured(),
    });
  } catch (err) {
    return fail(res, err, "getSettings");
  }
};

export const updateSettings = async (req, res) => {
  try {
    if (!requireBeta(req, res)) return;
    const enabled = req.body?.enabled === true;
    await setOpsEnabled(req.user.user_id, enabled);
    return res.json({ success: true, enabled });
  } catch (err) {
    return fail(res, err, "updateSettings");
  }
};

export const getStaff = async (req, res) => {
  try {
    if (!(await requireEnabled(req, res))) return;
    return res.json({
      success: true,
      staff: await listStaff(req.user.user_id),
    });
  } catch (err) {
    return fail(res, err, "getStaff");
  }
};

export const createStaff = async (req, res) => {
  try {
    if (!(await requireEnabled(req, res))) return;
    const { name, phone, role } = req.body || {};
    const result = await addStaff(req.user.user_id, { name, phone, role });
    return res.status(201).json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "createStaff");
  }
};

export const patchStaff = async (req, res) => {
  try {
    if (!(await requireEnabled(req, res))) return;
    const { name, role, daily_msg_cap, quiet_mode, quiet_start, quiet_end } =
      req.body || {};
    const staff = await updateStaff(req.user.user_id, req.params.staff_id, {
      name,
      role,
      daily_msg_cap,
      quiet_mode,
      quiet_start,
      quiet_end,
    });
    return res.json({ success: true, staff });
  } catch (err) {
    return fail(res, err, "patchStaff");
  }
};

export const resendInvite = async (req, res) => {
  try {
    if (!(await requireEnabled(req, res))) return;
    const result = await reinviteStaff(req.user.user_id, req.params.staff_id);
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "resendInvite");
  }
};

export const deleteStaff = async (req, res) => {
  try {
    if (!(await requireEnabled(req, res))) return;
    await removeStaffMember(req.params.staff_id, req.user.user_id);
    return res.json({ success: true });
  } catch (err) {
    return fail(res, err, "deleteStaff");
  }
};

// Daily message schedule (morning list, evening check-in, owner summary)
export const getScheduleSettings = async (req, res) => {
  try {
    if (!(await requireEnabled(req, res))) return;
    return res.json({
      success: true,
      schedule: await getSchedule(req.user.user_id),
    });
  } catch (err) {
    return fail(res, err, "getScheduleSettings");
  }
};

export const updateScheduleSettings = async (req, res) => {
  try {
    if (!(await requireEnabled(req, res))) return;
    const schedule = await setSchedule(req.user.user_id, req.body || {});
    return res.json({ success: true, schedule });
  } catch (err) {
    return fail(res, err, "updateScheduleSettings");
  }
};

// The "Today" banner on the Team page: late work, waiting invites, counts per
// person and today's gold rates. Read-only.
export const getToday = async (req, res) => {
  try {
    if (!(await requireEnabled(req, res))) return;
    return res.json({ success: true, ...(await teamToday(req.user.user_id)) });
  } catch (err) {
    return fail(res, err, "getToday");
  }
};

// Read-only task list for the Team page → Tasks tab (Phase 5)
export const getTasks = async (req, res) => {
  try {
    if (!(await requireEnabled(req, res))) return;
    const { status, staff_id, day, page } = req.query || {};
    const result = await listTasksForDashboard(req.user.user_id, {
      status: status || "open",
      staff_id: staff_id || null,
      day: day || null,
      page,
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "getTasks");
  }
};

// Photo proof for one task (links work for 10 minutes).
export const getTaskPhotos = async (req, res) => {
  try {
    if (!(await requireEnabled(req, res))) return;
    const { task_id } = req.params;
    if (!UUID_RE.test(task_id || "")) {
      return res.status(400).json({ success: false, error: "Invalid task." });
    }
    const photos = await listTaskPhotos(req.user.user_id, task_id);
    return res.json({ success: true, photos });
  } catch (err) {
    return fail(res, err, "getTaskPhotos");
  }
};

// The owner deletes a photo (privacy).
export const removeTaskPhoto = async (req, res) => {
  try {
    if (!(await requireEnabled(req, res))) return;
    const { photo_id } = req.params;
    if (!UUID_RE.test(photo_id || "")) {
      return res.status(400).json({ success: false, error: "Invalid photo." });
    }
    const result = await deletePhoto(req.user.user_id, photo_id);
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "removeTaskPhoto");
  }
};

// ── Phase 6: Settings tab (features, message limits, business profile) ────

export const getFeatures = async (req, res) => {
  try {
    if (!(await requireEnabled(req, res))) return;
    return res.json({
      success: true,
      features: await listFeaturesForOwner(req.user.user_id),
    });
  } catch (err) {
    return fail(res, err, "getFeatures");
  }
};

export const updateFeature = async (req, res) => {
  try {
    if (!(await requireEnabled(req, res))) return;
    if (typeof req.body?.enabled !== "boolean") {
      return res
        .status(400)
        .json({ success: false, error: "enabled must be true or false." });
    }
    await setFeature(
      req.user.user_id,
      req.params.key,
      req.body.enabled,
      req.user.user_id,
    );
    return res.json({
      success: true,
      features: await listFeaturesForOwner(req.user.user_id),
    });
  } catch (err) {
    return fail(res, err, "updateFeature");
  }
};

export const getLimitSettings = async (req, res) => {
  try {
    if (!(await requireEnabled(req, res))) return;
    return res.json({
      success: true,
      limits: await getLimits(req.user.user_id),
      industries: INDUSTRIES,
      languages: LANGUAGES,
    });
  } catch (err) {
    return fail(res, err, "getLimitSettings");
  }
};

export const updateLimitSettings = async (req, res) => {
  try {
    if (!(await requireEnabled(req, res))) return;
    const limits = await setLimits(req.user.user_id, req.body || {});
    return res.json({ success: true, limits });
  } catch (err) {
    return fail(res, err, "updateLimitSettings");
  }
};
