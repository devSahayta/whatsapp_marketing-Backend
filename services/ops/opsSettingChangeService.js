// services/ops/opsSettingChangeService.js
//
// Settings by chat (Phase 6): "raat 9 ke baad staff ko message mat bhejo".
// Only the settings in SETTINGS below can be changed (a whitelist), only by
// the owner or a manager, and never without a "yes":
//
//   1. The assistant calls ops_update_setting without `confirmed`. Nothing is
//      saved. The change is remembered for this person (15 minutes) and the
//      assistant asks "Confirm?".
//   2. The person says yes in a LATER message. The assistant calls the tool
//      again with confirmed = true and the same change. It is saved only if
//      it matches what was asked in an earlier turn, so the AI can never
//      confirm on the person's behalf in the same reply.
//
// A manager's change is told to the owner in one line.

import { scoped } from "../../utils/scoped.js";
import {
  setSchedule,
  setLimits,
  getLimits,
  getSchedule,
  cleanTime,
  cleanCap,
} from "./opsSettingsService.js";
import { updateStaff } from "./opsService.js";
import { setFeature, listFeaturesForOwner } from "./opsFeatureService.js";
import { FEATURE_BY_KEY, ownerSwitchable } from "../../config/opsFeatures.js";
import { reachOwner } from "./opsNotifyService.js";

const PENDING_MS = 15 * 60 * 1000;
const DAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];
const DAY_LABEL = DAYS.map((d) => d[0].toUpperCase() + d.slice(1));

export const SETTINGS = [
  "quiet_hours", // value "HH:MM-HH:MM" | "off" | "default" (person only)
  "daily_limit", // value number | "default" (person only)
  "morning_time", // "HH:MM"
  "evening_time",
  "summary_time",
  "weekly_report_time",
  "morning_message", // "on" | "off"
  "evening_message",
  "daily_summary",
  "weekly_report_message",
  "weekly_report_day", // "monday".."sunday"
  "feature", // value "on" | "off", feature = key
];

export class SettingInputError extends Error {}

const ON_RE = /^(on|yes|true|enable|enabled|start|chalu|shuru)$/i;
const OFF_RE = /^(off|no|false|disable|disabled|stop|band|bandh|none)$/i;

function onOff(v) {
  const t = String(v ?? "").trim();
  if (ON_RE.test(t)) return true;
  if (OFF_RE.test(t)) return false;
  throw new SettingInputError('Say "on" or "off".');
}

/** "21:00-08:00", "9pm to 8am", "21 - 8" -> { start, end } ("HH:MM"). */
export function parseRange(raw) {
  const m = String(raw || "")
    .toLowerCase()
    .match(
      /(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?\s*(?:-|–|to|se)\s*(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?/,
    );
  if (!m)
    throw new SettingInputError(
      "Give the quiet hours as a start and end time, like 21:00-08:00.",
    );
  const conv = (h, min, ap) => {
    let hh = Number(h);
    if (ap === "pm" && hh < 12) hh += 12;
    if (ap === "am" && hh === 12) hh = 0;
    return cleanTime(`${String(hh).padStart(2, "0")}:${min || "00"}`);
  };
  const start = conv(m[1], m[2], m[3]);
  const end = conv(m[4], m[5], m[6]);
  if (start === end)
    throw new SettingInputError(
      "Quiet hours must start and end at different times.",
    );
  return { start, end };
}

const clock = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  const ap = h >= 12 ? "pm" : "am";
  const h12 = h % 12 || 12;
  return `${h12}:${String(m).padStart(2, "0")} ${ap}`;
};

/**
 * Checks the request and turns it into one exact change with a plain-words
 * description. person = an ops_staff row (or null = everyone / business).
 */
export function buildChange({ setting, value, person = null, feature = null }) {
  if (!SETTINGS.includes(setting))
    throw new SettingInputError("That setting can't be changed by chat.");
  const who = person ? person.name : "all staff";
  const v = String(value ?? "").trim();

  switch (setting) {
    case "quiet_hours": {
      if (/^default$/i.test(v)) {
        if (!person)
          throw new SettingInputError(
            "Say whose quiet hours should go back to the default.",
          );
        return {
          setting,
          person_id: person.staff_id,
          mode: "default",
          text: `Quiet hours for ${person.name}: back to the business default`,
        };
      }
      if (OFF_RE.test(v)) {
        return {
          setting,
          person_id: person?.staff_id || null,
          mode: "off",
          text: `No quiet hours for ${who}: messages can go at any time`,
        };
      }
      const { start, end } = parseRange(v);
      return {
        setting,
        person_id: person?.staff_id || null,
        mode: "custom",
        start,
        end,
        text: `Quiet hours for ${who}: ${clock(start)} to ${clock(end)}. Urgent messages (escalations, alerts) can still go`,
      };
    }
    case "daily_limit": {
      if (/^default$/i.test(v)) {
        if (!person)
          throw new SettingInputError(
            "Say whose daily limit should go back to the default.",
          );
        return {
          setting,
          person_id: person.staff_id,
          cap: null,
          text: `Daily message limit for ${person.name}: back to the business default`,
        };
      }
      let cap;
      try {
        cap = cleanCap(v);
      } catch (err) {
        throw new SettingInputError(err.message);
      }
      return {
        setting,
        person_id: person?.staff_id || null,
        cap,
        text: `At most ${cap} automatic messages a day for ${who} (extra ones wait until the next morning; urgent ones still go)`,
      };
    }
    case "morning_time":
    case "evening_time":
    case "summary_time":
    case "weekly_report_time": {
      if (person)
        throw new SettingInputError(
          "This setting is for the whole business, not one person.",
        );
      let t;
      try {
        t = cleanTime(v);
      } catch {
        throw new SettingInputError(
          "Give the time as HH:MM (24-hour), like 09:30.",
        );
      }
      const label = {
        morning_time: "Morning task list",
        evening_time: "Evening check-in",
        summary_time: "Your daily team summary",
        weekly_report_time: "Weekly report",
      }[setting];
      return { setting, time: t, text: `${label} at ${clock(t)}` };
    }
    case "morning_message":
    case "evening_message":
    case "daily_summary":
    case "weekly_report_message": {
      if (person)
        throw new SettingInputError(
          "This setting is for the whole business, not one person.",
        );
      const on = onOff(v);
      const label = {
        morning_message: "Morning task list to the team",
        evening_message: "Evening check-in to the team",
        daily_summary: "Your daily team summary",
        weekly_report_message: "Your weekly report message",
      }[setting];
      return { setting, on, text: `${label}: ${on ? "ON" : "OFF"}` };
    }
    case "weekly_report_day": {
      if (person)
        throw new SettingInputError(
          "This setting is for the whole business, not one person.",
        );
      const d = DAYS.findIndex((x) =>
        x.startsWith(v.toLowerCase().slice(0, 3)),
      );
      if (d < 0 || v.length < 3)
        throw new SettingInputError("Give a day of the week, like Monday.");
      return { setting, day: d, text: `Weekly report on ${DAY_LABEL[d]}` };
    }
    case "feature": {
      const key = String(feature || "").trim();
      const f = FEATURE_BY_KEY.get(key);
      if (!f || !f.built)
        throw new SettingInputError("That feature isn't available.");
      if (!ownerSwitchable(key))
        throw new SettingInputError(`${f.label} is always on.`);
      const on = onOff(v);
      return {
        setting,
        feature: key,
        on,
        text: `${f.label}: ${on ? "ON" : "OFF"}`,
      };
    }
    default:
      throw new SettingInputError("That setting can't be changed by chat.");
  }
}

/** What makes two requests "the same change" (ignores the wording). */
function signature(change) {
  const { text, ...core } = change;
  return JSON.stringify(core, Object.keys(core).sort());
}

const actorKey = (actor) =>
  actor.staff_id ? `staff:${actor.staff_id}` : "owner";

async function readPending(owner_user_id) {
  const { data, error } = await scoped(owner_user_id)
    .select("ops_settings", "onboarding_state")
    .maybeSingle();
  if (error) throw error;
  return data?.onboarding_state || {};
}

async function writePending(owner_user_id, state) {
  const { error } = await scoped(owner_user_id).update("ops_settings", {
    onboarding_state: state,
  });
  if (error) throw error;
}

async function remember(owner_user_id, actor, change, turnId) {
  const state = await readPending(owner_user_id);
  const pending = { ...(state.pending_settings || {}) };
  const old = pending[actorKey(actor)];
  // Same change already shown in an EARLIER message and still fresh: keep it,
  // so showing it again in the "yes" message doesn't cancel that yes.
  if (
    old &&
    old.sig === signature(change) &&
    Date.now() - new Date(old.at).getTime() < PENDING_MS &&
    (!turnId || old.turn !== turnId)
  )
    return;
  pending[actorKey(actor)] = {
    sig: signature(change),
    text: change.text,
    turn: turnId || null,
    at: new Date().toISOString(),
  };
  await writePending(owner_user_id, { ...state, pending_settings: pending });
}

async function takePending(owner_user_id, actor, change, turnId) {
  const state = await readPending(owner_user_id);
  const pending = { ...(state.pending_settings || {}) };
  const p = pending[actorKey(actor)];
  const ok =
    p &&
    p.sig === signature(change) &&
    Date.now() - new Date(p.at).getTime() < PENDING_MS &&
    (!turnId || p.turn !== turnId); // asked in an EARLIER message
  if (!ok) return false;
  delete pending[actorKey(actor)];
  await writePending(owner_user_id, { ...state, pending_settings: pending });
  return true;
}

async function apply(owner_user_id, change, actor) {
  const s = change.setting;
  if (s === "quiet_hours") {
    if (change.person_id) {
      await updateStaff(owner_user_id, change.person_id, {
        quiet_mode: change.mode,
        quiet_start: change.start,
        quiet_end: change.end,
      });
    } else if (change.mode === "off") {
      await setLimits(owner_user_id, { quiet_enabled: false });
    } else {
      await setLimits(owner_user_id, {
        quiet_enabled: true,
        quiet_start: change.start,
        quiet_end: change.end,
      });
    }
    return;
  }
  if (s === "daily_limit") {
    if (change.person_id) {
      await updateStaff(owner_user_id, change.person_id, {
        daily_msg_cap: change.cap,
      });
    } else {
      await setLimits(owner_user_id, { daily_msg_cap: change.cap });
    }
    return;
  }
  if (s.endsWith("_time")) {
    await setSchedule(owner_user_id, { [s]: change.time });
    return;
  }
  const toggles = {
    morning_message: "morning_enabled",
    evening_message: "evening_enabled",
    daily_summary: "summary_enabled",
    weekly_report_message: "weekly_report_enabled",
  };
  if (toggles[s]) {
    await setSchedule(owner_user_id, { [toggles[s]]: change.on });
    return;
  }
  if (s === "weekly_report_day") {
    await setSchedule(owner_user_id, { weekly_report_day: change.day });
    return;
  }
  if (s === "feature") {
    const by = actor.staff_id ? `staff:${actor.staff_id}` : owner_user_id;
    await setFeature(owner_user_id, change.feature, change.on, by);
  }
}

/**
 * The tool. ctx = { owner_user_id, actor, turnId }. person = staff row or null.
 * Returns what the AI reads.
 */
export async function updateSettingByChat(
  ctx,
  { setting, value, feature, person = null, confirmed = false },
) {
  const { owner_user_id, actor, turnId } = ctx;
  if (!["owner", "manager"].includes(actor.role)) {
    return { error: "Only the owner or a manager can change settings." };
  }
  let change;
  try {
    change = buildChange({ setting, value, person, feature });
  } catch (err) {
    if (err instanceof SettingInputError) return { error: err.message };
    throw err;
  }

  if (
    !confirmed ||
    !(await takePending(owner_user_id, actor, change, turnId))
  ) {
    await remember(owner_user_id, actor, change, turnId);
    return {
      confirmation_required: true,
      change: change.text,
      say: `${change.text}. Confirm? Reply *yes* to save it.`,
    };
  }

  try {
    await apply(owner_user_id, change, actor);
  } catch (err) {
    if (err?.status === 400 || err instanceof SettingInputError)
      return { error: err.message };
    throw err;
  }

  let owner_told = undefined;
  if (actor.role === "manager") {
    const r = await reachOwner(owner_user_id, {
      text: `${actor.name || "A manager"} changed a team setting: ${change.text}.`,
    });
    owner_told = !!r.ok;
  }
  return { saved: true, change: change.text, owner_told };
}

/** Current values, for "what are my settings?" (read-only, no confirm). */
export async function currentSettings(owner_user_id) {
  const [limits, schedule, features] = await Promise.all([
    getLimits(owner_user_id),
    getSchedule(owner_user_id),
    listFeaturesForOwner(owner_user_id),
  ]);
  return {
    quiet_hours: limits.quiet_enabled
      ? `${limits.quiet_start}-${limits.quiet_end}`
      : "off",
    daily_limit_per_person: limits.daily_msg_cap,
    morning_list: schedule.morning_enabled ? schedule.morning_time : "off",
    evening_check_in: schedule.evening_enabled ? schedule.evening_time : "off",
    daily_summary: schedule.summary_enabled ? schedule.summary_time : "off",
    weekly_report: schedule.weekly_report_enabled
      ? `${DAY_LABEL[schedule.weekly_report_day]} ${schedule.weekly_report_time}`
      : "off",
    features: Object.fromEntries(
      features.map((f) => [f.key, f.enabled ? "on" : "off"]),
    ),
  };
}
