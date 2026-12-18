// services/ops/opsDigestService.js
//
// Team (Operations Assistant) – Phase 3 daily messages:
//   morning  – each person's open tasks           (ops_settings.morning_time)
//   evening  – check-in + what is still open      (ops_settings.evening_time)
//   summary  – the owner's end-of-day summary      (ops_settings.summary_time)
// All times are in the business's own timezone (ops_settings.timezone).
//
// planDigests() is called by the scheduler every few minutes. It does NOT send
// anything itself: when a business's time arrives it adds one ops_reminders
// row per person (kind morning/evening/summary), and the reminder worker
// sends them in small batches. That keeps each backend call short and gives
// the daily messages the same claiming, retry and 24-hour-window handling as
// reminders. The message content is built at SEND time, so it is up to date.
//
// "Once a day" is guaranteed by ops_settings.last_<kind>_on: a business is
// only planned if that date can be moved to today (a conditional update), so
// two scheduler runs can never plan the same day twice.
//
// No AI is used here, so nothing is charged to the owner's credits.

import { supabase } from "../../config/supabase.js";
import { isOpsKilled } from "./opsSettingsService.js";
import { dueLabel } from "./opsTaskService.js";
import { firstName, OPS_PAYLOAD, ownerWaIds } from "./opsNotifyService.js";

const DEFAULT_TZ = "Asia/Kolkata";
// If the scheduler was down at the set time, still send within this window;
// after it the day's message is skipped (no "good morning" at 4 pm).
const CATCH_UP_MINUTES = 90;
const LIST_MAX = 10;
const SUMMARY_LIST_MAX = 8;
const RECENT_UPDATE_MS = 2 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const KINDS = [
  {
    kind: "morning",
    time: "morning_time",
    on: "morning_enabled",
    last: "last_morning_on",
  },
  {
    kind: "evening",
    time: "evening_time",
    on: "evening_enabled",
    last: "last_evening_on",
  },
  {
    kind: "summary",
    time: "summary_time",
    on: "summary_enabled",
    last: "last_summary_on",
  },
];

// ── Time helpers ───────────────────────────────────────────────────────────

export function safeTz(tz) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz || DEFAULT_TZ });
    return tz || DEFAULT_TZ;
  } catch {
    return DEFAULT_TZ;
  }
}

function parts(tz, d) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return p;
}

/** { day: "YYYY-MM-DD", minutes: minutes since local midnight } */
export function localNow(tz, d = new Date()) {
  const p = parts(tz, d);
  return {
    day: `${p.year}-${p.month}-${p.day}`,
    minutes: Number(p.hour) * 60 + Number(p.minute),
  };
}

/** The UTC instant when the given local day starts in tz. */
export function dayStartUtc(tz, day) {
  const [y, m, d] = day.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d);
  const p = parts(tz, new Date(guess));
  const asUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second),
  );
  return new Date(guess - (asUtc - guess));
}

export function minutesOf(time) {
  const [h, m] = String(time || "")
    .split(":")
    .map(Number);
  return Number.isFinite(h) ? h * 60 + (Number.isFinite(m) ? m : 0) : null;
}

/** "today 4:00 pm", "tomorrow 9:30 am", "yesterday 6:00 pm", "5 Dec, 4:00 pm". */
export function whenLabel(iso, now = new Date(), tz = DEFAULT_TZ) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const clock = new Intl.DateTimeFormat("en-IN", {
    timeZone: tz,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  })
    .format(d)
    .replace(/[  ]/g, " ")
    .toLowerCase();
  const day = localNow(tz, d).day;
  if (day === localNow(tz, now).day) return `today ${clock}`;
  if (day === localNow(tz, new Date(now.getTime() + DAY_MS)).day)
    return `tomorrow ${clock}`;
  if (day === localNow(tz, new Date(now.getTime() - DAY_MS)).day)
    return `yesterday ${clock}`;
  const dm = new Intl.DateTimeFormat("en-IN", {
    timeZone: tz,
    day: "numeric",
    month: "short",
  }).format(d);
  return `${dm}, ${clock}`;
}

// ── Planning (scheduler, every few minutes) ────────────────────────────────

async function claimDay(owner_user_id, lastCol, day) {
  const { data, error } = await supabase
    .from("ops_settings")
    .update({ [lastCol]: day })
    .eq("owner_user_id", owner_user_id)
    .eq("enabled", true)
    .or(`${lastCol}.is.null,${lastCol}.neq.${day}`)
    .select("owner_user_id");
  if (error) throw error;
  return (data || []).length > 0;
}

async function activeStaffIds(owner_user_id) {
  const { data, error } = await supabase
    .from("ops_staff")
    .select("staff_id")
    .eq("owner_user_id", owner_user_id)
    .eq("status", "active");
  if (error) throw error;
  return (data || []).map((s) => s.staff_id);
}

/**
 * Adds today's morning / evening / summary rows for every business whose
 * time has come. Returns what was planned.
 */
export async function planDigests({ now = new Date() } = {}) {
  if (isOpsKilled()) return { skipped: "kill switch on" };
  const { data: settings, error } = await supabase
    .from("ops_settings")
    .select("*")
    .eq("enabled", true);
  if (error) throw error;

  const planned = [];
  for (const s of settings || []) {
    try {
      const tz = safeTz(s.timezone);
      const local = localNow(tz, now);
      for (const k of KINDS) {
        if (s[k.on] === false) continue;
        const at = minutesOf(s[k.time]);
        if (at === null) continue;
        if (local.minutes < at || local.minutes > at + CATCH_UP_MINUTES)
          continue;
        if (s[k.last] === local.day) continue;

        let rows;
        if (k.kind === "summary") {
          // Only if the owner can be reached and has a team.
          const [ids, staff] = await Promise.all([
            ownerWaIds(s.owner_user_id),
            activeStaffIds(s.owner_user_id),
          ]);
          if (!ids.length || !staff.length) continue;
          rows = [{ staff_id: null }];
        } else {
          const staff = await activeStaffIds(s.owner_user_id);
          if (!staff.length) continue;
          rows = staff.map((staff_id) => ({ staff_id }));
        }

        if (!(await claimDay(s.owner_user_id, k.last, local.day))) continue;

        const nowIso = now.toISOString();
        const { error: insErr } = await supabase.from("ops_reminders").insert(
          rows.map((r) => ({
            owner_user_id: s.owner_user_id,
            staff_id: r.staff_id,
            kind: k.kind,
            remind_at: nowIso,
            message: `${k.kind} ${local.day}`,
          })),
        );
        if (insErr) {
          // Give the day back so the next run can try again.
          await supabase
            .from("ops_settings")
            .update({ [k.last]: s[k.last] || null })
            .eq("owner_user_id", s.owner_user_id);
          throw insErr;
        }
        planned.push({
          owner_user_id: s.owner_user_id,
          kind: k.kind,
          count: rows.length,
        });
      }
    } catch (err) {
      console.error(`[OpsDigest] planning failed for ${s.owner_user_id}:`, err);
    }
  }
  // Phase 4: the owner's weekly report. Imported lazily (it uses this file's
  // time helpers) and kept separate, so a problem here can't stop the daily ones.
  const { planWeekly } = await import("./opsWeeklyReportService.js");
  for (const s of settings || []) {
    try {
      const w = await planWeekly(s, now);
      if (w) planned.push(w);
    } catch (err) {
      console.error(
        `[OpsDigest] weekly planning failed for ${s.owner_user_id}:`,
        err,
      );
    }
  }
  return { planned };
}

// ── Content (built when the row is sent) ──────────────────────────────────

async function openTasksOf(owner_user_id, staff_id) {
  const { data, error } = await supabase
    .from("ops_tasks")
    .select("task_id, title, status, priority, due_at")
    .eq("owner_user_id", owner_user_id)
    .eq("assigned_to", staff_id)
    .in("status", ["open", "in_progress"])
    .limit(50);
  if (error) throw error;
  return sortByUrgency(data || []);
}

function sortByUrgency(tasks) {
  const rank = { high: 0, normal: 1, low: 2 };
  return [...tasks].sort((a, b) => {
    const ad = a.due_at ? new Date(a.due_at).getTime() : Infinity;
    const bd = b.due_at ? new Date(b.due_at).getTime() : Infinity;
    if (ad !== bd) return ad - bd;
    return (rank[a.priority] ?? 1) - (rank[b.priority] ?? 1);
  });
}

function taskLine(t, i) {
  let due = "";
  if (t.due_at) {
    const label = dueLabel(t.due_at);
    due = label.startsWith("overdue") ? ` - ${label}` : ` - due ${label}`;
  }
  const state = t.status === "in_progress" ? " (in progress)" : "";
  return `${i + 1}. *${t.title}*${due}${state}`;
}

function taskList(tasks) {
  const lines = tasks.slice(0, LIST_MAX).map(taskLine);
  if (tasks.length > LIST_MAX)
    lines.push(`...and ${tasks.length - LIST_MAX} more.`);
  return lines.join("\n");
}

function counts(tasks, tz, now = new Date()) {
  const today = localNow(tz, now).day;
  let overdue = 0;
  let dueToday = 0;
  for (const t of tasks) {
    if (!t.due_at) continue;
    const d = new Date(t.due_at);
    if (d.getTime() < now.getTime()) overdue++;
    else if (localNow(tz, d).day === today) dueToday++;
  }
  return { overdue, dueToday };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

export async function buildMorning({
  owner_user_id,
  staff,
  business,
  tz = DEFAULT_TZ,
}) {
  const tasks = await openTasksOf(owner_user_id, staff.staff_id);
  if (!tasks.length) return { skip: "no open tasks" };
  const first = firstName(staff.name);
  const { overdue, dueToday } = counts(tasks, tz);

  const text =
    `Good morning ${first}! Your tasks for today:\n${taskList(tasks)}\n\n` +
    `Reply *done* when one is finished, or send me an update any time.`;

  const bits = [plural(tasks.length, "open task")];
  if (dueToday) bits.push(`${dueToday} due today`);
  if (overdue) bits.push(`${overdue} overdue`);
  const summary = `${bits.join(", ")} (first: ${tasks[0].title})`;

  return {
    text,
    template: {
      name: "ops_daily_tasks",
      params: [first, business, summary],
      payloads: [OPS_PAYLOAD.SHOW_TASKS],
    },
  };
}

export async function buildEvening({
  owner_user_id,
  staff,
  business,
  tz = DEFAULT_TZ,
}) {
  const tasks = await openTasksOf(owner_user_id, staff.staff_id);
  if (!tasks.length) return { skip: "no open tasks" };

  const since = new Date(Date.now() - RECENT_UPDATE_MS).toISOString();
  const { count, error } = await supabase
    .from("ops_updates")
    .select("update_id", { count: "exact", head: true })
    .eq("owner_user_id", owner_user_id)
    .eq("staff_id", staff.staff_id)
    .gte("created_at", since);
  if (error) throw error;
  if (count > 0) return { skip: "already sent an update" };

  const first = firstName(staff.name);
  const { overdue } = counts(tasks, tz);
  const text =
    `Hi ${first}, how did today go? Still open:\n${taskList(tasks)}\n\n` +
    `Send me a short update on what you finished and anything that's stuck. Reply *done* for anything you finished.`;
  const open = `${plural(tasks.length, "open task")}${overdue ? ` (${overdue} overdue)` : ""}`;

  return {
    text,
    template: {
      name: "ops_evening_checkin",
      params: [first, business, open],
      payloads: [OPS_PAYLOAD.SEND_UPDATE, OPS_PAYLOAD.SHOW_TASKS],
    },
  };
}

/**
 * The owner's summary for one local day (default today). Used for the
 * evening message and for its "Show details" button.
 */
export async function summaryData({
  owner_user_id,
  business,
  timezone,
  day = null,
}) {
  const tz = safeTz(timezone);
  const now = new Date();
  const theDay = day || localNow(tz, now).day;
  const start = dayStartUtc(tz, theDay);
  const end = new Date(start.getTime() + DAY_MS);

  const [staffRes, doneRes, openRes, updRes] = await Promise.all([
    supabase
      .from("ops_staff")
      .select("staff_id, name")
      .eq("owner_user_id", owner_user_id)
      .eq("status", "active")
      .order("created_at", { ascending: true }),
    supabase
      .from("ops_tasks")
      .select("title, assigned_to, completed_at")
      .eq("owner_user_id", owner_user_id)
      .eq("status", "done")
      .gte("completed_at", start.toISOString())
      .lt("completed_at", end.toISOString())
      .order("completed_at", { ascending: true })
      .limit(200),
    supabase
      .from("ops_tasks")
      .select("title, assigned_to, due_at, priority, status")
      .eq("owner_user_id", owner_user_id)
      .in("status", ["open", "in_progress"])
      .limit(500),
    supabase
      .from("ops_updates")
      .select("staff_id, kind, body, created_at")
      .eq("owner_user_id", owner_user_id)
      .gte("created_at", start.toISOString())
      .lt("created_at", end.toISOString())
      .order("created_at", { ascending: true })
      .limit(500),
  ]);
  for (const r of [staffRes, doneRes, openRes, updRes])
    if (r.error) throw r.error;

  const staff = staffRes.data || [];
  const names = new Map(staff.map((s) => [s.staff_id, s.name]));
  const who = (id) => names.get(id) || "someone";
  const done = doneRes.data || [];
  const open = openRes.data || [];
  const overdue = sortByUrgency(
    open.filter(
      (t) => t.due_at && new Date(t.due_at).getTime() < now.getTime(),
    ),
  );
  const updates = updRes.data || [];
  const blockers = updates.filter((u) => u.kind === "blocker");
  const updatedIds = new Set(updates.map((u) => u.staff_id));
  const silent = staff.filter((s) => !updatedIds.has(s.staff_id));
  const updatedCount = staff.length - silent.length;

  const dateLabel = new Intl.DateTimeFormat("en-IN", {
    timeZone: tz,
    weekday: "short",
    day: "numeric",
    month: "short",
  }).format(new Date(start.getTime() + 12 * 60 * 60 * 1000)); // midday of that day

  const cap = (list, fn) => {
    const lines = list.slice(0, SUMMARY_LIST_MAX).map(fn);
    if (list.length > SUMMARY_LIST_MAX)
      lines.push(`- ...and ${list.length - SUMMARY_LIST_MAX} more`);
    return lines.join("\n");
  };

  const sections = [`*Team summary for ${business}* (${dateLabel})`];
  sections.push(
    `Done: ${done.length}` +
      (done.length
        ? `\n${cap(done, (t) => `- ${who(t.assigned_to)}: ${t.title}`)}`
        : ""),
  );
  sections.push(
    `Overdue: ${overdue.length}` +
      (overdue.length
        ? `\n${cap(overdue, (t) => `- ${who(t.assigned_to)}: ${t.title} (due ${whenLabel(t.due_at, now, tz)})`)}`
        : ""),
  );
  sections.push(`Still open in total: ${open.length}`);
  if (blockers.length) {
    sections.push(
      `Blockers:\n${cap(blockers, (u) => `- ${who(u.staff_id)}: ${String(u.body).replace(/\s+/g, " ").slice(0, 140)}`)}`,
    );
  }
  sections.push(
    silent.length
      ? `No update today: ${silent.map((s) => s.name).join(", ")}`
      : "Everyone sent an update today.",
  );

  // Phase 6: automatic messages that waited for quiet hours / the daily limit.
  let held = 0;
  try {
    const { heldToday } = await import("./opsLimitsService.js");
    held = await heldToday(owner_user_id, now, theDay);
  } catch (err) {
    console.error("[OpsDigest] held count failed:", err.message);
  }
  if (held) {
    sections.push(
      `${held} automatic message${held === 1 ? "" : "s"} held (quiet hours or daily limit). They go out when allowed.`,
    );
  }

  return {
    held,
    day: theDay,
    staffCount: staff.length,
    done: done.length,
    open: open.length,
    overdue: overdue.length,
    updatedCount,
    text: sections.join("\n\n"),
  };
}

export async function buildSummary({ owner_user_id, business, timezone }) {
  const s = await summaryData({ owner_user_id, business, timezone });
  if (!s.staffCount) return { skip: "no active team members" };
  return {
    text: s.text,
    template: {
      name: "ops_owner_summary",
      params: [
        "there",
        business,
        String(s.done),
        String(s.open),
        String(s.overdue),
        `${s.updatedCount} of ${s.staffCount} people` +
          (s.held ? ` (${s.held} held)` : ""),
      ],
      payloads: [OPS_PAYLOAD.summary(s.day)],
    },
  };
}
