// services/ops/opsLimitsService.js
//
// Message limits (Phase 6): nobody on a team is flooded or woken up.
// One decision for every message the assistant sends ON ITS OWN (reminders,
// daily lists, new-task notices, "task done" notices...). Replies to a
// person's own message never come here and are never limited.
//
//   quiet hours : nothing between quiet_start and quiet_end (business
//                 timezone). Business default on ops_settings, a person's own
//                 on ops_staff (NULL = business default). start = end = none.
//   daily cap   : at most N such messages per person per local day
//                 (staff and managers; the owner has no cap).
//   urgent      : owner escalations, alerts to the owner, (later) approvals.
//                 Always sent at once, but still counted.
//
// A message that may not go now gets `until`: when it may go. The caller
// keeps it waiting (see opsNotifyService / opsReminderService).

import { supabase } from "../../config/supabase.js";
import { scoped } from "../../utils/scoped.js";
import { safeTz, localNow, dayStartUtc, minutesOf } from "./opsDigestService.js";

const TTL_MS = 30 * 1000;
const DEFAULT_RELEASE_MIN = 8 * 60; // after a full day: 08:00 local
const DAY_MS = 24 * 60 * 60 * 1000;
const cache = new Map(); // owner -> { at, row }

export const LIMIT_DEFAULTS = { daily_msg_cap: 10, quiet_start: "21:00", quiet_end: "08:00" };

async function businessLimits(owner_user_id) {
  const hit = cache.get(owner_user_id);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.row;
  const { data, error } = await scoped(owner_user_id)
    .select("ops_settings", "timezone, daily_msg_cap, quiet_start, quiet_end")
    .maybeSingle();
  if (error) throw error;
  const row = data || {};
  cache.set(owner_user_id, { at: Date.now(), row });
  return row;
}

export function forgetLimits(owner_user_id) {
  cache.delete(owner_user_id);
}

async function personLimits(owner_user_id, staff_id) {
  if (!staff_id) return null;
  const { data, error } = await scoped(owner_user_id)
    .select("ops_staff", "daily_msg_cap, quiet_start, quiet_end")
    .eq("staff_id", staff_id)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

/** { start, end } in minutes, or null for "no quiet hours". */
export function quietWindow(start, end) {
  const s = minutesOf(start);
  const e = minutesOf(end);
  if (s === null || e === null || s === e) return null;
  return { start: s, end: e };
}

export function inQuiet(minutes, w) {
  if (!w) return false;
  return w.start < w.end
    ? minutes >= w.start && minutes < w.end
    : minutes >= w.start || minutes < w.end;
}

function addDays(day, n) {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) + n * DAY_MS);
  return t.toISOString().slice(0, 10);
}

const at = (tz, day, minutes) =>
  new Date(dayStartUtc(tz, day).getTime() + minutes * 60 * 1000);

/** When a message held for quiet hours may go. */
export function quietRelease(tz, w, now = new Date()) {
  const local = localNow(tz, now);
  return local.minutes < w.end
    ? at(tz, local.day, w.end)
    : at(tz, addDays(local.day, 1), w.end);
}

/** When a message held because today's cap is used up may go: tomorrow morning. */
export function capRelease(tz, w, now = new Date()) {
  const tomorrow = addDays(localNow(tz, now).day, 1);
  let minutes = DEFAULT_RELEASE_MIN;
  if (w && (w.start > w.end || inQuiet(minutes, w))) minutes = w.end;
  return at(tz, tomorrow, minutes);
}

/**
 * The rules that apply to one person (for the decision, the dashboard and
 * the assistant). link = { user_id, role, staff_id }.
 */
export async function rulesFor(link) {
  const owner = link.user_id;
  const biz = await businessLimits(owner);
  const tz = safeTz(biz.timezone);
  const isOwner = link.role === "owner" || !link.staff_id;
  const person = isOwner ? null : await personLimits(owner, link.staff_id);

  const qs = person?.quiet_start ?? biz.quiet_start ?? null;
  const qe = person?.quiet_end ?? biz.quiet_end ?? null;
  const ownQuiet = person && person.quiet_start != null && person.quiet_end != null;
  const window = ownQuiet
    ? quietWindow(person.quiet_start, person.quiet_end)
    : quietWindow(biz.quiet_start, biz.quiet_end);

  return {
    tz,
    quiet: window,
    quiet_start: qs,
    quiet_end: qe,
    cap: isOwner ? null : person?.daily_msg_cap ?? biz.daily_msg_cap ?? LIMIT_DEFAULTS.daily_msg_cap,
  };
}

/**
 * The decision for one unprompted message to one person.
 *   link   : the person's active samvaadik_wa_links row
 *            ({ user_id, role, staff_id, wa_id })
 *   urgent : skip quiet hours and the cap
 * Returns { allow: true } or { allow: false, reason: "quiet"|"cap", until }.
 * A message that is allowed is counted. Never throws: if the limits cannot
 * be read, the message goes (a missed reminder is worse than a late one).
 */
export async function checkSend(link, { urgent = false, now = new Date() } = {}) {
  try {
    const rules = await rulesFor(link);
    const local = localNow(rules.tz, now);

    if (!urgent && inQuiet(local.minutes, rules.quiet)) {
      await noteHeld(link, local.day);
      return {
        allow: false,
        reason: "quiet",
        until: quietRelease(rules.tz, rules.quiet, now).toISOString(),
      };
    }

    const { data: ok, error } = await supabase.rpc("ops_msg_take", {
      p_owner: link.user_id,
      p_wa_id: link.wa_id,
      p_day: local.day,
      p_staff: link.staff_id || null,
      p_cap: urgent ? null : rules.cap,
    });
    if (error) throw error;
    if (ok === false) {
      await noteHeld(link, local.day);
      return {
        allow: false,
        reason: "cap",
        until: capRelease(rules.tz, rules.quiet, now).toISOString(),
      };
    }
    return { allow: true };
  } catch (err) {
    console.error("[OpsLimits] check failed, sending anyway:", err.message || err);
    return { allow: true };
  }
}

async function noteHeld(link, day) {
  const { error } = await supabase.rpc("ops_msg_note_held", {
    p_owner: link.user_id,
    p_wa_id: link.wa_id,
    p_day: day,
    p_staff: link.staff_id || null,
  });
  if (error) console.error("[OpsLimits] held count not saved:", error.message);
}

/** How many messages were held today for this business (owner summary). */
export async function heldToday(owner_user_id, now = new Date(), theDay = null) {
  const biz = await businessLimits(owner_user_id);
  const day = theDay || localNow(safeTz(biz.timezone), now).day;
  const { data, error } = await scoped(owner_user_id)
    .select("ops_msg_counters", "held_count")
    .eq("day", day);
  if (error) throw error;
  return (data || []).reduce((n, r) => n + (r.held_count || 0), 0);
}
