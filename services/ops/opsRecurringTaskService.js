// services/ops/opsRecurringTaskService.js
//
// Team (Operations Assistant) – Phase 2: recurring tasks, e.g. "every
// morning at 9, Ravi cleans the showcase". A recurring task is just a
// template; materializeDueRecurringTasks() (called from the existing
// /api/ops/cron/digests tick, see opsCronController.js) turns it into a
// real ops_tasks row on the days/time it is due, using the SAME createTask()
// that the ops_assign_task tool uses — so the 15-minute duplicate guard,
// title limits, etc. all apply exactly as they do for a task a manager types
// by hand, and nothing here bypasses that safety net.
//
// No AI is used when materializing (this runs from the cron, never from the
// chat), so nothing is charged to the owner's credits. Only the
// ops_create_recurring_task / ops_list_recurring_tasks /
// ops_pause_recurring_task tool CALLS go through the normal AI loop and are
// billed the same way every other AI step already is.

import { supabase } from "../../config/supabase.js";
import {
  OpsInputError,
  PRIORITIES,
  createTask,
  notifyStaffMember,
} from "./opsTaskService.js";
import {
  firstName,
  OPS_PAYLOAD,
} from "./opsNotifyService.js";
import { isOpsKilled } from "./opsSettingsService.js";
import { isFeatureOn } from "./opsFeatureService.js";
import { safeTz, localNow, minutesOf } from "./opsDigestService.js";

const TITLE_MIN = 3;
const TITLE_MAX = 200;
const TEXT_MAX = 1000;
const MAX_PER_OWNER = 40;
// If the cron tick runs a little late, still materialize within this many
// minutes of the scheduled time rather than waiting for tomorrow.
const CATCH_UP_MINUTES = 30;
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

function parseTime(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!m) {
    throw new OpsInputError(
      'Give the time as "HH:MM" in 24-hour form, e.g. "09:00".',
    );
  }
  return `${m[1].padStart(2, "0")}:${m[2]}:00`;
}

function parseDays(raw) {
  if (raw === undefined || raw === null) return [...ALL_DAYS];
  const arr = Array.isArray(raw) ? raw : [raw];
  const days = [...new Set(arr.map((d) => Number(d)))];
  if (
    !days.length ||
    days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)
  ) {
    throw new OpsInputError("Days must be 0 (Sunday) to 6 (Saturday).");
  }
  return days.sort((a, b) => a - b);
}

function daysLabel(days) {
  const d = days && days.length ? days : ALL_DAYS;
  if (d.length === 7) return "every day";
  return d.map((x) => DAY_NAMES[x]).join(", ");
}

/** A calendar date's day of week (0=Sun..6=Sat), independent of timezone. */
function weekdayOfDay(dayStr) {
  return new Date(`${dayStr}T00:00:00Z`).getUTCDay();
}

async function staffNameMap(owner_user_id) {
  const { data, error } = await supabase
    .from("ops_staff")
    .select("staff_id, name")
    .eq("owner_user_id", owner_user_id);
  if (error) throw error;
  return new Map((data || []).map((s) => [s.staff_id, s.name]));
}

function shapeRecurring(r, names) {
  return {
    recurring_id: r.recurring_id,
    title: r.title,
    details: r.details || undefined,
    assigned_to: names.get(r.assigned_to) || "someone",
    priority: r.priority,
    time: String(r.rrule_time || "").slice(0, 5),
    days: daysLabel(r.rrule_days),
    status: r.status,
  };
}

export async function createRecurringTask(
  owner_user_id,
  { title, details, assignee, createdBy = null, priority, time, days },
) {
  const cleanTitle = String(title || "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleanTitle.length < TITLE_MIN) {
    throw new OpsInputError("The recurring task needs a short title.");
  }
  const rrule_time = parseTime(time);
  const rrule_days = parseDays(days);

  const { count, error: countErr } = await supabase
    .from("ops_recurring_tasks")
    .select("recurring_id", { count: "exact", head: true })
    .eq("owner_user_id", owner_user_id)
    .eq("status", "active");
  if (countErr) throw countErr;
  if ((count || 0) >= MAX_PER_OWNER) {
    throw new OpsInputError(
      `You already have ${MAX_PER_OWNER} recurring tasks. Pause one before adding another.`,
    );
  }

  // The same recurring task for the same person already exists (active):
  // treat a repeat request as a no-op instead of creating a second copy.
  const { data: existing, error: exErr } = await supabase
    .from("ops_recurring_tasks")
    .select("*")
    .eq("owner_user_id", owner_user_id)
    .eq("assigned_to", assignee.staff_id)
    .eq("status", "active");
  if (exErr) throw exErr;
  const dup = (existing || []).find((r) => norm(r.title) === norm(cleanTitle));
  if (dup) {
    const names = await staffNameMap(owner_user_id);
    return { recurring: shapeRecurring(dup, names), duplicate: true };
  }

  const { data, error } = await supabase
    .from("ops_recurring_tasks")
    .insert({
      owner_user_id,
      assigned_to: assignee.staff_id,
      created_by: createdBy,
      title: cleanTitle.slice(0, TITLE_MAX),
      details: details ? String(details).trim().slice(0, TEXT_MAX) : null,
      priority: PRIORITIES.includes(priority) ? priority : "normal",
      rrule_time,
      rrule_days,
    })
    .select("*")
    .single();
  if (error) throw error;
  const names = await staffNameMap(owner_user_id);
  return { recurring: shapeRecurring(data, names) };
}

export async function listRecurringTasks(
  owner_user_id,
  { assignedTo = null } = {},
) {
  let q = supabase
    .from("ops_recurring_tasks")
    .select("*")
    .eq("owner_user_id", owner_user_id)
    .order("created_at", { ascending: true });
  if (assignedTo) q = q.eq("assigned_to", assignedTo);
  const { data, error } = await q;
  if (error) throw error;
  const names = await staffNameMap(owner_user_id);
  return (data || []).map((r) => shapeRecurring(r, names));
}

/** Finds ONE recurring task by id or a few words of its title. */
export async function resolveRecurringTask(owner_user_id, ref) {
  const key = String(ref || "").trim();
  if (!key) return { error: "Which recurring task do you mean?" };
  const base = () =>
    supabase
      .from("ops_recurring_tasks")
      .select("*")
      .eq("owner_user_id", owner_user_id);
  if (UUID_RE.test(key)) {
    const { data, error } = await base().eq("recurring_id", key).maybeSingle();
    if (error) throw error;
    return data
      ? { recurring: data }
      : { error: "I couldn't find that recurring task." };
  }
  const { data, error } = await base();
  if (error) throw error;
  const rows = data || [];
  const k = norm(key);
  const words = k.split(" ").filter(Boolean);
  let hits = rows.filter((r) => norm(r.title) === k);
  if (!hits.length) {
    hits = rows.filter((r) => words.every((w) => norm(r.title).includes(w)));
  }
  if (hits.length === 1) return { recurring: hits[0] };
  if (hits.length > 1) {
    const names = await staffNameMap(owner_user_id);
    return {
      error: "More than one recurring task matches. Ask which one.",
      candidates: hits.slice(0, 5).map((r) => shapeRecurring(r, names)),
    };
  }
  return { error: "I couldn't find a recurring task like that." };
}

export async function setRecurringStatus(owner_user_id, recurring, status) {
  const { data, error } = await supabase
    .from("ops_recurring_tasks")
    .update({ status, updated_at: new Date().toISOString() })
    .eq("recurring_id", recurring.recurring_id)
    .eq("owner_user_id", owner_user_id)
    .select("*")
    .single();
  if (error) throw error;
  const names = await staffNameMap(owner_user_id);
  return shapeRecurring(data, names);
}

// ── The worker (called every 5 min, from the existing digests cron tick) ──

/**
 * Turns due recurring tasks into real ops_tasks rows, for every business
 * with the Team feature on. A conditional "claim today" update means two
 * overlapping cron calls can't both materialize the same occurrence, and
 * createTask()'s own 15-minute duplicate guard is a second safety net.
 */
export async function materializeDueRecurringTasks({ now = new Date() } = {}) {
  if (isOpsKilled()) return { skipped: "kill switch on" };

  const { data: settings, error: setErr } = await supabase
    .from("ops_settings")
    .select("owner_user_id, timezone")
    .eq("enabled", true);
  if (setErr) throw setErr;

  let materialized = 0;
  let notified = 0;
  let failed = 0;

  for (const s of settings || []) {
    try {
      // Phase 6: "Repeating tasks" switched off = none are created.
      if (!(await isFeatureOn(s.owner_user_id, "recurring"))) continue;
      const tz = safeTz(s.timezone);
      const local = localNow(tz, now);
      const weekday = weekdayOfDay(local.day);

      const { data: rows, error } = await supabase
        .from("ops_recurring_tasks")
        .select("*")
        .eq("owner_user_id", s.owner_user_id)
        .eq("status", "active");
      if (error) throw error;

      for (const row of rows || []) {
        try {
          const days =
            row.rrule_days && row.rrule_days.length ? row.rrule_days : ALL_DAYS;
          if (!days.includes(weekday)) continue;
          const at = minutesOf(row.rrule_time);
          if (at === null || at === undefined) continue;
          if (local.minutes < at || local.minutes > at + CATCH_UP_MINUTES)
            continue;
          if (row.last_materialized_on === local.day) continue;

          // Claim today for this row before doing anything else, so a
          // second cron call running at the same moment skips it.
          const { data: claimed, error: claimErr } = await supabase
            .from("ops_recurring_tasks")
            .update({ last_materialized_on: local.day })
            .eq("recurring_id", row.recurring_id)
            .eq("status", "active")
            .or(
              `last_materialized_on.is.null,last_materialized_on.neq.${local.day}`,
            )
            .select("recurring_id");
          if (claimErr) throw claimErr;
          if (!claimed || !claimed.length) continue; // someone else claimed it first

          const { data: staff } = await supabase
            .from("ops_staff")
            .select("*")
            .eq("staff_id", row.assigned_to)
            .maybeSingle();
          if (!staff || staff.status !== "active") continue; // nobody to assign to today

          const { raw, duplicate } = await createTask(s.owner_user_id, {
            title: row.title,
            details: row.details,
            assignee: staff,
            createdBy: row.created_by,
            priority: row.priority,
          });
          materialized++;
          if (duplicate) continue; // already created a moment ago; don't message again

          const n = await notifyStaffMember(
            staff,
            `New task (recurring):\n*${raw.title}*` +
              (raw.details ? `\n${raw.details}` : "") +
              `\n\nReply *done* when it's finished.`,
            {
              name: "ops_task_assigned",
              params: [
                firstName(staff.name),
                "your recurring tasks",
                raw.title,
                "no fixed deadline",
              ],
              payloads: [OPS_PAYLOAD.GOT_IT, OPS_PAYLOAD.SHOW_TASKS],
            },
          );
          if (n.ok) notified++;
        } catch (err) {
          failed++;
          console.error(`[OpsRecurring] ${row.recurring_id} failed:`, err);
        }
      }
    } catch (err) {
      console.error(`[OpsRecurring] sweep failed for ${s.owner_user_id}:`, err);
    }
  }
  return { materialized, notified, failed };
}
