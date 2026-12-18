// services/ops/opsWeeklyReportService.js
//
// Phase 4: the weekly team report. Plain database numbers, no AI.
//   - "week" / "report" fast replies and the ops_weekly_report tool
//   - the Monday-morning message to the owner (ops_reminders kind "weekly"),
//     planned here and sent by the existing reminder worker.

import { supabase } from "../../config/supabase.js";
import { ownerWaIds } from "./opsNotifyService.js";
import {
  safeTz,
  localNow,
  dayStartUtc,
  minutesOf,
} from "./opsDigestService.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const CATCH_UP_MINUTES = 90;
const PAGE = 1000;

const addDays = (day, n) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS)
    .toISOString()
    .slice(0, 10);
const weekdayOf = (day) => new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 = Sunday

function dayLabel(day) {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
  })
    .format(new Date(`${day}T00:00:00Z`))
    .replace("Sept", "Sep");
}

/**
 * period: "this"  Monday of this week up to today
 *         "last"  the previous Monday to Sunday
 *         "past7" the 7 full days before today (the scheduled message)
 */
export function periodDays(period, tz, now = new Date()) {
  const today = localNow(tz, now).day;
  const monday = addDays(today, -((weekdayOf(today) + 6) % 7));
  if (period === "last")
    return { from: addDays(monday, -7), to: addDays(monday, -1) };
  if (period === "past7")
    return { from: addDays(today, -7), to: addDays(today, -1) };
  return { from: monday, to: today };
}

/** Reads every row of a query, 1000 at a time (Supabase caps a response). */
async function readAll(build) {
  const out = [];
  for (let at = 0; ; at += PAGE) {
    const { data, error } = await build().range(at, at + PAGE - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < PAGE) return out;
  }
}

export async function weeklyData(
  owner_user_id,
  { period = "this", timezone = null, now = new Date() } = {},
) {
  let tz = timezone;
  if (!tz) {
    const { data } = await supabase
      .from("ops_settings")
      .select("timezone")
      .eq("owner_user_id", owner_user_id)
      .maybeSingle();
    tz = data?.timezone;
  }
  tz = safeTz(tz);
  const { from, to } = periodDays(period, tz, now);
  const start = dayStartUtc(tz, from).toISOString();
  const end = dayStartUtc(tz, addDays(to, 1)).toISOString();

  const [staff, done, open, updates] = await Promise.all([
    readAll(() =>
      supabase
        .from("ops_staff")
        .select("staff_id, name, status")
        .eq("owner_user_id", owner_user_id)
        .order("created_at", { ascending: true })
        .order("staff_id"),
    ),
    readAll(() =>
      supabase
        .from("ops_tasks")
        .select("task_id, assigned_to, due_at, completed_at")
        .eq("owner_user_id", owner_user_id)
        .eq("status", "done")
        .gte("completed_at", start)
        .lt("completed_at", end)
        .order("task_id"),
    ),
    readAll(() =>
      supabase
        .from("ops_tasks")
        .select("task_id, assigned_to, due_at")
        .eq("owner_user_id", owner_user_id)
        .in("status", ["open", "in_progress"])
        .order("task_id"),
    ),
    readAll(() =>
      supabase
        .from("ops_updates")
        .select("update_id, staff_id, kind")
        .eq("owner_user_id", owner_user_id)
        .gte("created_at", start)
        .lt("created_at", end)
        .order("update_id"),
    ),
  ]);

  const rows = new Map();
  const row = (id) => {
    if (!rows.has(id)) {
      rows.set(id, {
        done: 0,
        late: 0,
        with_deadline: 0,
        pending: 0,
        overdue: 0,
        updates: 0,
        blockers: 0,
      });
    }
    return rows.get(id);
  };
  for (const s of staff) if (s.status === "active") row(s.staff_id);
  for (const t of done) {
    const r = row(t.assigned_to);
    r.done++;
    if (t.due_at) {
      r.with_deadline++;
      if (new Date(t.completed_at) > new Date(t.due_at)) r.late++;
    }
  }
  for (const t of open) {
    const r = row(t.assigned_to);
    r.pending++;
    if (t.due_at && new Date(t.due_at) < now) r.overdue++;
  }
  for (const u of updates) {
    if (!u.staff_id) continue;
    const r = row(u.staff_id);
    r.updates++;
    if (u.kind === "blocker") r.blockers++;
  }

  const names = new Map(staff.map((s) => [s.staff_id, s.name]));
  const people = [...rows].map(([id, r]) => ({
    name: names.get(id) || "Unassigned",
    ...r,
    on_time_percent: r.with_deadline
      ? Math.round(((r.with_deadline - r.late) / r.with_deadline) * 100)
      : null,
  }));
  const sum = (k) => people.reduce((n, p) => n + p[k], 0);
  const withDeadline = sum("with_deadline");
  return {
    from,
    to,
    label: from === to ? dayLabel(from) : `${dayLabel(from)} - ${dayLabel(to)}`,
    people,
    total: {
      done: sum("done"),
      late: sum("late"),
      pending: sum("pending"),
      overdue: sum("overdue"),
      updates: sum("updates"),
      blockers: sum("blockers"),
      with_deadline: withDeadline,
      on_time_percent: withDeadline
        ? Math.round(((withDeadline - sum("late")) / withDeadline) * 100)
        : null,
    },
  };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function weeklyText(d, business = null) {
  const lines = [
    `*Team week${business ? ` for ${business}` : ""}* (${d.label})`,
  ];
  if (!d.people.length) return `${lines[0]}\nNo team members yet.`;
  for (const p of d.people) {
    const bits = [`${p.done} done`];
    if (p.late) bits.push(`${p.late} late`);
    if (p.pending)
      bits.push(
        `${p.pending} pending` + (p.overdue ? ` (${p.overdue} overdue)` : ""),
      );
    if (p.blockers) bits.push(plural(p.blockers, "blocker"));
    const rate = p.with_deadline
      ? ` · ${p.with_deadline - p.late} of ${p.with_deadline} deadline${p.with_deadline === 1 ? "" : "s"} met`
      : "";
    lines.push(`- *${p.name}*: ${bits.join(", ")}${rate}`);
  }
  const t = d.total;
  lines.push(
    "",
    `Total: ${t.done} done, ${t.late} late, ${t.pending} pending` +
      (t.with_deadline
        ? `. ${t.with_deadline - t.late} of ${t.with_deadline} deadline${t.with_deadline === 1 ? "" : "s"} met.`
        : "."),
  );
  return lines.join("\n");
}

/** What the reminder worker sends for a "weekly" row. */
export async function buildWeekly({ owner_user_id, business, timezone }) {
  const d = await weeklyData(owner_user_id, { period: "past7", timezone });
  if (!d.people.length) return { skip: "no team members" };
  const t = d.total;
  if (!t.done && !t.pending && !t.updates) return { skip: "nothing to report" };
  return {
    text: weeklyText(d, business),
    // Outside the 24-hour window: the approved ops_reminder template, one line.
    template: {
      name: "ops_reminder",
      params: [
        "there",
        business,
        `your team's week (${d.label}): ${t.done} done, ${t.late} late, ${t.pending} pending. Send "last week" for each person's numbers`,
      ],
      payloads: [],
    },
  };
}

/**
 * Called from planDigests() for each business. On the chosen weekday and time
 * it adds one "weekly" row. last_weekly_on makes it once per day at most.
 */
export async function planWeekly(s, now = new Date()) {
  if (s.weekly_report_enabled !== true) return null; // also: migration not run yet
  // Phase 6: the "Weekly report" feature switched off = no Monday report.
  const { isFeatureOn } = await import("./opsFeatureService.js");
  if (!(await isFeatureOn(s.owner_user_id, "weekly_report"))) return null;
  const tz = safeTz(s.timezone);
  const local = localNow(tz, now);
  if (weekdayOf(local.day) !== Number(s.weekly_report_day ?? 1)) return null;
  const at = minutesOf(s.weekly_report_time);
  if (
    at === null ||
    local.minutes < at ||
    local.minutes > at + CATCH_UP_MINUTES
  )
    return null;
  if (s.last_weekly_on === local.day) return null;
  if (!(await ownerWaIds(s.owner_user_id)).length) return null;

  const { data: claimed, error } = await supabase
    .from("ops_settings")
    .update({ last_weekly_on: local.day })
    .eq("owner_user_id", s.owner_user_id)
    .eq("enabled", true)
    .or(`last_weekly_on.is.null,last_weekly_on.neq.${local.day}`)
    .select("owner_user_id");
  if (error) throw error;
  if (!claimed?.length) return null;

  const { error: insErr } = await supabase.from("ops_reminders").insert({
    owner_user_id: s.owner_user_id,
    staff_id: null,
    kind: "weekly",
    remind_at: now.toISOString(),
    message: `weekly ${local.day}`,
  });
  if (insErr) {
    await supabase
      .from("ops_settings")
      .update({ last_weekly_on: s.last_weekly_on || null })
      .eq("owner_user_id", s.owner_user_id);
    throw insErr;
  }
  return { owner_user_id: s.owner_user_id, kind: "weekly", count: 1 };
}
