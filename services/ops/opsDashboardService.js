// services/ops/opsDashboardService.js
//
// Team (Operations Assistant) – Phase 5: read-only task list for the owner's
// dashboard (Team page → Tasks tab). Nothing here changes data.
//
// Filters (all optional):
//   status   open (open + in progress, default) | overdue | done | cancelled | all
//   staff_id one team member
//   day      "YYYY-MM-DD" in the business's timezone: tasks due that day, or
//            finished that day
//   page     1, 2, … (PAGE_SIZE tasks per page)
//
// Every query is limited to the signed-in owner's own tasks.

import { supabase } from "../../config/supabase.js";
import { safeTz, localNow, dayStartUtc } from "./opsDigestService.js";
import { photoCounts } from "./opsPhotoStore.js";
import { isFeatureOn } from "./opsFeatureService.js";
import { getScheme } from "./opsSchemeService.js";
import { currentValues } from "./opsDailyValueService.js";

const PAGE_SIZE = 25;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const TASK_FILTERS = ["open", "overdue", "done", "cancelled", "all"];
const OPEN = ["open", "in_progress"];

function badInput(message) {
  const err = new Error(message);
  err.status = 400;
  err.code = "BAD_FILTER";
  return err;
}

async function businessTz(owner_user_id) {
  const { data } = await supabase
    .from("ops_settings")
    .select("timezone")
    .eq("owner_user_id", owner_user_id)
    .maybeSingle();
  return safeTz(data?.timezone);
}

function dayRange(tz, day) {
  const start = dayStartUtc(tz, day);
  // The next local day's start (handles days that are not exactly 24h).
  const next = localNow(
    tz,
    new Date(start.getTime() + DAY_MS + 2 * 60 * 60 * 1000),
  ).day;
  return { from: start.toISOString(), to: dayStartUtc(tz, next).toISOString() };
}

function applyStatus(q, status, nowIso) {
  if (status === "open") return q.in("status", OPEN);
  if (status === "overdue") return q.in("status", OPEN).lt("due_at", nowIso);
  if (status === "done") return q.eq("status", "done");
  if (status === "cancelled") return q.eq("status", "cancelled");
  return q; // all
}

export async function listTasksForDashboard(
  owner_user_id,
  { status = "open", staff_id = null, day = null, page = 1 } = {},
) {
  if (!TASK_FILTERS.includes(status)) throw badInput("Unknown status filter.");
  if (staff_id && !UUID_RE.test(staff_id))
    throw badInput("Unknown team member.");
  if (day && !DAY_RE.test(day)) throw badInput("Please pick a valid date.");
  const pageNo = Math.min(Math.max(parseInt(page, 10) || 1, 1), 200);

  const tz = await businessTz(owner_user_id);
  const now = new Date();
  const nowIso = now.toISOString();

  let q = supabase
    .from("ops_tasks")
    .select(
      "task_id, title, details, status, priority, assigned_to, created_by, due_at, completed_at, created_at, proof_required",
      { count: "exact" },
    )
    .eq("owner_user_id", owner_user_id);
  q = applyStatus(q, status, nowIso);
  if (staff_id) q = q.eq("assigned_to", staff_id);
  if (day) {
    const { from, to } = dayRange(tz, day);
    q = q.or(
      `and(due_at.gte.${from},due_at.lt.${to}),and(completed_at.gte.${from},completed_at.lt.${to})`,
    );
  }

  // Unfinished work: soonest due first (no due date last).
  // Finished / all: most recently changed first.
  if (status === "open" || status === "overdue") {
    q = q
      .order("due_at", { ascending: true, nullsFirst: false })
      .order("created_at", { ascending: false });
  } else if (status === "done") {
    q = q.order("completed_at", { ascending: false, nullsFirst: false });
  } else {
    q = q.order("created_at", { ascending: false });
  }
  const offset = (pageNo - 1) * PAGE_SIZE;
  q = q.range(offset, offset + PAGE_SIZE - 1);

  const [{ data, error, count }, staffRes, assignedRes] = await Promise.all([
    q,
    supabase
      .from("ops_staff")
      .select("staff_id, name, role, status")
      .eq("owner_user_id", owner_user_id),
    supabase
      .from("ops_tasks")
      .select("assigned_to")
      .eq("owner_user_id", owner_user_id)
      .limit(5000),
  ]);
  if (error) throw error;
  if (staffRes.error) throw staffRes.error;
  if (assignedRes.error) throw assignedRes.error;
  const hasTasks = new Set((assignedRes.data || []).map((r) => r.assigned_to));

  const people = new Map((staffRes.data || []).map((s) => [s.staff_id, s]));
  const photos = await photoCounts(
    owner_user_id,
    (data || []).map((t) => t.task_id),
  );
  const tasks = (data || []).map((t) => {
    const who = people.get(t.assigned_to);
    const by = t.created_by ? people.get(t.created_by) : null;
    return {
      task_id: t.task_id,
      title: t.title,
      details: t.details || null,
      status: t.status,
      priority: t.priority || "normal",
      assigned_to: who
        ? {
            staff_id: who.staff_id,
            name: who.name,
            removed: who.status === "removed",
          }
        : null,
      created_by: t.created_by ? by?.name || "A team member" : "You",
      due_at: t.due_at,
      completed_at: t.completed_at,
      created_at: t.created_at,
      overdue:
        OPEN.includes(t.status) && !!t.due_at && new Date(t.due_at) < now,
      proof_required: !!t.proof_required,
      photo_count: photos.get(t.task_id) || 0,
    };
  });

  return {
    tasks,
    page: pageNo,
    page_size: PAGE_SIZE,
    total: count || 0,
    timezone: tz,
    summary: await taskCounts(owner_user_id, tz, now),
    // For the person filter: current team members, plus removed people who
    // still have tasks (so their old work can be looked up).
    people: (staffRes.data || [])
      .filter((s) => s.status !== "removed" || hasTasks.has(s.staff_id))
      .map((s) => ({
        staff_id: s.staff_id,
        name: s.name,
        removed: s.status === "removed",
      }))
      .sort((a, b) => a.removed - b.removed || a.name.localeCompare(b.name)),
  };
}

/** The numbers at the top of the Tasks tab: open, overdue, done today. */
async function taskCounts(owner_user_id, tz, now) {
  const head = () =>
    supabase
      .from("ops_tasks")
      .select("task_id", { count: "exact", head: true })
      .eq("owner_user_id", owner_user_id);
  const today = dayRange(tz, localNow(tz, now).day);
  const [open, overdue, doneToday] = await Promise.all([
    head().in("status", OPEN),
    head().in("status", OPEN).lt("due_at", now.toISOString()),
    head()
      .eq("status", "done")
      .gte("completed_at", today.from)
      .lt("completed_at", today.to),
  ]);
  for (const r of [open, overdue, doneToday]) if (r.error) throw r.error;
  return {
    open: open.count || 0,
    overdue: overdue.count || 0,
    done_today: doneToday.count || 0,
  };
}

/**
 * The "Today" banner on the Team page: what needs the owner's attention now.
 *   counts      open, late (due time passed), due_today (still to come today),
 *               done_today
 *   late_tasks  the 3 most late open tasks, with who has them
 *   waiting     people invited who haven't replied YES yet
 *   people      open and late task counts for each team member
 *   rates       today's gold rates (only when the gold scheme is on and set up)
 * Read-only, and limited to the signed-in owner's own data.
 */
export async function teamToday(owner_user_id) {
  const tz = await businessTz(owner_user_id);
  const now = new Date();
  const today = localNow(tz, now).day;
  const range = dayRange(tz, today);

  const [openRes, doneRes, staffRes] = await Promise.all([
    supabase
      .from("ops_tasks")
      .select("task_id, title, assigned_to, due_at")
      .eq("owner_user_id", owner_user_id)
      .in("status", OPEN)
      .limit(5000),
    supabase
      .from("ops_tasks")
      .select("task_id", { count: "exact", head: true })
      .eq("owner_user_id", owner_user_id)
      .eq("status", "done")
      .gte("completed_at", range.from)
      .lt("completed_at", range.to),
    supabase
      .from("ops_staff")
      .select("staff_id, name, status, created_at")
      .eq("owner_user_id", owner_user_id)
      .neq("status", "removed"),
  ]);
  for (const r of [openRes, doneRes, staffRes]) if (r.error) throw r.error;

  const staff = staffRes.data || [];
  const names = new Map(staff.map((s) => [s.staff_id, s.name]));
  const people = {};
  for (const s of staff) people[s.staff_id] = { open: 0, late: 0 };

  const nowMs = now.getTime();
  const fromMs = new Date(range.from).getTime();
  const toMs = new Date(range.to).getTime();
  const late = [];
  let dueToday = 0;
  for (const t of openRes.data || []) {
    const due = t.due_at ? new Date(t.due_at).getTime() : null;
    const isLate = due !== null && due < nowMs;
    if (isLate) late.push(t);
    else if (due !== null && due >= fromMs && due < toMs) dueToday += 1;
    const p = people[t.assigned_to];
    if (p) {
      p.open += 1;
      if (isLate) p.late += 1;
    }
  }
  late.sort((a, b) => new Date(a.due_at) - new Date(b.due_at));

  let rates = null;
  if (await isFeatureOn(owner_user_id, "systems")) {
    const scheme = await getScheme(owner_user_id);
    if (scheme) rates = await currentValues(owner_user_id, scheme.settings);
  }

  return {
    today,
    timezone: tz,
    counts: {
      open: (openRes.data || []).length,
      late: late.length,
      due_today: dueToday,
      done_today: doneRes.count || 0,
    },
    late_tasks: late.slice(0, 3).map((t) => ({
      task_id: t.task_id,
      title: t.title,
      due_at: t.due_at,
      staff_id: t.assigned_to,
      staff_name: names.get(t.assigned_to) || null,
    })),
    waiting: staff
      .filter((s) => s.status === "invited")
      .map((s) => ({
        staff_id: s.staff_id,
        name: s.name,
        invited_at: s.created_at,
      })),
    people,
    rates,
  };
}
