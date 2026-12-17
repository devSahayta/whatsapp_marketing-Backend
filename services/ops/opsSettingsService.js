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
