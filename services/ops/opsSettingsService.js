// services/ops/opsSettingsService.js
//
// On/off switch for the Team (Operations Assistant) feature.
// Kept in its own tiny file so both the WhatsApp linking service and the
// ops service can use it without importing each other.
//
// Three layers of protection, so existing clients never see this feature
// until we choose to turn it on for them:
//   1. OPS_BETA_USER_IDS (env)  – only these accounts may switch Team on.
//   2. ops_settings.enabled     – per-account flag, OFF by default.
//   3. OPS_KILL_SWITCH=1 (env)  – turns the feature off for everyone at once.

import { supabase } from "../../config/supabase.js";

export function isOpsKilled() {
  return process.env.OPS_KILL_SWITCH === "1";
}

/** True when this account is allowed to use Team during the beta. */
export function isOpsBetaUser(user_id) {
  if (!user_id) return false;
  const list = (process.env.OPS_BETA_USER_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.includes(user_id);
}

export async function isOpsEnabled(owner_user_id) {
  if (isOpsKilled()) return false;
  const { data, error } = await supabase
    .from("ops_settings")
    .select("enabled")
    .eq("owner_user_id", owner_user_id)
    .maybeSingle();
  if (error) throw error;
  return !!data?.enabled;
}

export async function setOpsEnabled(owner_user_id, enabled) {
  const { error } = await supabase.from("ops_settings").upsert(
    {
      owner_user_id,
      enabled: !!enabled,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "owner_user_id" },
  );
  if (error) throw error;
  return !!enabled;
}

// ── Daily message schedule (Phase 3) ───────────────────────────────────────
// When the team gets the morning task list and the evening check-in, and when
// the owner gets the daily summary. Times are in the business's timezone
// (India time by default). Each one can be switched off on its own.

const SCHEDULE_FIELDS = [
  "timezone",
  "morning_time",
  "evening_time",
  "summary_time",
  "morning_enabled",
  "evening_enabled",
  "summary_enabled",
  "weekly_report_enabled",
  "weekly_report_day",
  "weekly_report_time",
];
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(:00)?$/;

function shapeSchedule(row) {
  const hhmm = (t, d) => String(t || d).slice(0, 5);
  return {
    timezone: row?.timezone || "Asia/Kolkata",
    morning_time: hhmm(row?.morning_time, "09:30"),
    evening_time: hhmm(row?.evening_time, "18:30"),
    summary_time: hhmm(row?.summary_time, "20:00"),
    morning_enabled: row?.morning_enabled !== false,
    evening_enabled: row?.evening_enabled !== false,
    summary_enabled: row?.summary_enabled !== false,
    weekly_report_enabled: row?.weekly_report_enabled !== false,
    weekly_report_day: row?.weekly_report_day ?? 1,
    weekly_report_time: hhmm(row?.weekly_report_time, "09:30"),
  };
}

export async function getSchedule(owner_user_id) {
  const { data, error } = await supabase
    .from("ops_settings")
    .select(SCHEDULE_FIELDS.join(", "))
    .eq("owner_user_id", owner_user_id)
    .maybeSingle();
  if (error) throw error;
  return shapeSchedule(data);
}

/**
 * Saves only the fields given. Times are "HH:MM" (24-hour). Throws an error
 * with status 400 for a bad value. The timezone is not changeable here (the
 * Team assistant works in India time for now).
 */
export async function setSchedule(owner_user_id, input = {}) {
  const patch = {};
  if (input.weekly_report_day !== undefined) {
    const d = Number(input.weekly_report_day);
    if (!Number.isInteger(d) || d < 0 || d > 6) {
      const err = new Error("Please choose a valid day.");
      err.status = 400;
      err.code = "BAD_DAY";
      throw err;
    }
    patch.weekly_report_day = d;
  }
  for (const k of [
    "morning_time",
    "evening_time",
    "summary_time",
    "weekly_report_time",
  ]) {
    if (input[k] === undefined) continue;
    const v = String(input[k]).trim();
    if (!TIME_RE.test(v)) {
      const err = new Error("Please enter a valid time.");
      err.status = 400;
      err.code = "BAD_TIME";
      throw err;
    }
    patch[k] = v.length === 5 ? `${v}:00` : v;
  }
  for (const k of [
    "morning_enabled",
    "evening_enabled",
    "summary_enabled",
    "weekly_report_enabled",
  ]) {
    if (input[k] === undefined) continue;
    patch[k] = input[k] === true;
  }
  if (!Object.keys(patch).length) return getSchedule(owner_user_id);
  patch.updated_at = new Date().toISOString();
  const { data, error } = await supabase
    .from("ops_settings")
    .update(patch)
    .eq("owner_user_id", owner_user_id)
    .select(SCHEDULE_FIELDS.join(", "))
    .maybeSingle();
  if (error) throw error;
  return shapeSchedule(data);
}

// ── Message limits and business profile (Phase 6) ──────────────────────────
// Quiet hours: no unprompted messages between quiet_start and quiet_end
// (business timezone). Daily cap: unprompted messages per team member per
// day. Off = quiet_start/quiet_end empty. Each person can have their own on
// ops_staff (see opsService.updateStaff); empty there = these defaults.

const CAP_MIN = 1;
const CAP_MAX = 100;

export const INDUSTRIES = [
  "jewellery",
  "retail",
  "restaurant",
  "salon",
  "clinic",
  "coaching",
  "gym",
  "services",
  "manufacturing",
  "distribution",
  "other",
];
export const LANGUAGES = ["en", "hi", "hinglish"];

function settingError(code, message) {
  const err = new Error(message);
  err.status = 400;
  err.code = code;
  return err;
}

/** "HH:MM" or throws. */
export function cleanTime(v) {
  const t = String(v ?? "").trim();
  if (!TIME_RE.test(t)) throw settingError("BAD_TIME", "Please enter a valid time.");
  return t.slice(0, 5);
}

/** A cap 1-100 or throws. */
export function cleanCap(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < CAP_MIN || n > CAP_MAX) {
    throw settingError(
      "BAD_CAP",
      `The daily limit must be a whole number from ${CAP_MIN} to ${CAP_MAX}.`,
    );
  }
  return n;
}

const hhmmOrNull = (t) => (t ? String(t).slice(0, 5) : null);

function shapeLimits(row) {
  const qs = hhmmOrNull(row?.quiet_start);
  const qe = hhmmOrNull(row?.quiet_end);
  return {
    daily_msg_cap: row?.daily_msg_cap ?? 10,
    quiet_enabled: !!qs && !!qe && qs !== qe,
    quiet_start: qs || "21:00",
    quiet_end: qe || "08:00",
    industry: row?.industry || null,
    default_language: row?.default_language || "en",
  };
}

const LIMIT_FIELDS =
  "daily_msg_cap, quiet_start, quiet_end, industry, default_language";

export async function getLimits(owner_user_id) {
  const { data, error } = await supabase
    .from("ops_settings")
    .select(LIMIT_FIELDS)
    .eq("owner_user_id", owner_user_id)
    .maybeSingle();
  if (error) throw error;
  return shapeLimits(data);
}

/**
 * Saves only the fields given:
 *   daily_msg_cap (1-100), quiet_enabled (bool), quiet_start / quiet_end
 *   ("HH:MM"), industry (one of INDUSTRIES or null), default_language.
 */
export async function setLimits(owner_user_id, input = {}) {
  const patch = {};
  if (input.daily_msg_cap !== undefined) patch.daily_msg_cap = cleanCap(input.daily_msg_cap);
  if (input.quiet_enabled === false) {
    patch.quiet_start = null;
    patch.quiet_end = null;
  } else if (
    input.quiet_enabled === true ||
    input.quiet_start !== undefined ||
    input.quiet_end !== undefined
  ) {
    const cur = await getLimits(owner_user_id);
    const s = cleanTime(input.quiet_start ?? cur.quiet_start);
    const e = cleanTime(input.quiet_end ?? cur.quiet_end);
    if (s === e) {
      throw settingError("BAD_QUIET", "Quiet hours must start and end at different times.");
    }
    patch.quiet_start = `${s}:00`;
    patch.quiet_end = `${e}:00`;
  }
  if (input.industry !== undefined) {
    const v = input.industry ? String(input.industry).toLowerCase() : null;
    if (v && !INDUSTRIES.includes(v)) throw settingError("BAD_INDUSTRY", "Please choose a business type from the list.");
    patch.industry = v;
  }
  if (input.default_language !== undefined) {
    const v = String(input.default_language || "").toLowerCase();
    if (!LANGUAGES.includes(v)) throw settingError("BAD_LANGUAGE", "Please choose a language from the list.");
    patch.default_language = v;
  }
  if (!Object.keys(patch).length) return getLimits(owner_user_id);
  patch.updated_at = new Date().toISOString();
  const { data, error } = await supabase
    .from("ops_settings")
    .update(patch)
    .eq("owner_user_id", owner_user_id)
    .select(LIMIT_FIELDS)
    .maybeSingle();
  if (error) throw error;
  const { forgetLimits } = await import("./opsLimitsService.js");
  forgetLimits(owner_user_id);
  return shapeLimits(data);
}
