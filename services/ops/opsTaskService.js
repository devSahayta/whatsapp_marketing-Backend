// services/ops/opsTaskService.js
//
// Team (Operations Assistant) – tasks and work updates. Every function takes
// the OWNER's user_id first and filters by it, so a business can only ever
// see its own tasks, updates and people. Who is acting (and their role) is
// decided by the server from the WhatsApp number, never by the AI.

import { supabase } from "../../config/supabase.js";
import {
  getSessionMessages,
  saveSessionMessages,
} from "../samvaadikWaService.js";
import {
  reachStaff,
  reachOwner,
  firstName,
  OPS_PAYLOAD,
  routeFor,
  ownerWaIds,
} from "./opsNotifyService.js";
import { getTeamChannel, runWithChannel } from "./opsChannelService.js";
import { latestPhotoForTask, metaMediaIdForPhoto } from "./opsPhotoStore.js";

export const TASK_STATUSES = ["open", "in_progress", "done", "cancelled"];
export const PRIORITIES = ["low", "normal", "high"];

const DUPLICATE_WINDOW_MS = 15 * 60 * 1000;
const TITLE_MIN = 3;
const TITLE_MAX = 200;
const TEXT_MAX = 1000;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class OpsInputError extends Error {}

const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

export function formatIst(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(d);
}

const istDayKey = (d) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(d);
const istClock = (d) =>
  new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  })
    .format(d)
    .replace(/[\u202f\u00a0]/g, " ")
    .toLowerCase();

/**
 * A due time the way a person says it: "today 4:00 pm", "tomorrow 6:00 pm",
 * "5 Dec, 6:00 pm", or "overdue (was today, 4:00 pm)". IST.
 */
export function dueLabel(iso, now = new Date()) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const clock = istClock(d);
  const day = istDayKey(d);
  const today = istDayKey(now);
  const tomorrow = istDayKey(new Date(now.getTime() + 24 * 60 * 60 * 1000));
  const dm = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
  }).format(d);
  if (d.getTime() < now.getTime()) {
    return `overdue (was ${day === today ? "today" : dm}, ${clock})`;
  }
  if (day === today) return `today ${clock}`;
  if (day === tomorrow) return `tomorrow ${clock}`;
  return `${dm}, ${clock}`;
}

/** Accepts an ISO time (with offset) or a plain date (treated as 6 pm IST). */
export function parseDue(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "")
    return null;
  let s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s = `${s}T18:00:00+05:30`;
  else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(s)) s = `${s}+05:30`;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) {
    throw new OpsInputError("I couldn't understand that due time.");
  }
  if (d.getTime() < Date.now() - 5 * 60 * 1000) {
    throw new OpsInputError("That due time is in the past.");
  }
  return d.toISOString();
}

// ── People ──────────────────────────────────────────────────────────────────

/** Team members who have agreed and can be given work. */
export async function listActiveStaff(owner_user_id) {
  const { data, error } = await supabase
    .from("ops_staff")
    .select("staff_id, name, phone, role")
    .eq("owner_user_id", owner_user_id)
    .eq("status", "active")
    .order("created_at", { ascending: true });
  if (error) throw error;
  return data || [];
}

/** Finds one person by (part of) a name. */
export function matchStaffByName(staffList, query) {
  const q = norm(query);
  if (!q) return { none: true };
  const tiers = [
    (s) => norm(s.name) === q,
    (s) =>
      norm(s.name)
        .split(" ")
        .some((w) => w === q),
    (s) =>
      norm(s.name)
        .split(" ")
        .some((w) => w.startsWith(q)),
    (s) => norm(s.name).includes(q),
  ];
  for (const test of tiers) {
    const hits = staffList.filter(test);
    if (hits.length === 1) return { staff: hits[0] };
    if (hits.length > 1) return { ambiguous: hits };
  }
  return { none: true };
}

async function staffNameMap(owner_user_id) {
  const { data, error } = await supabase
    .from("ops_staff")
    .select("staff_id, name")
    .eq("owner_user_id", owner_user_id);
  if (error) throw error;
  return new Map((data || []).map((s) => [s.staff_id, s.name]));
}

// ── Tasks ───────────────────────────────────────────────────────────────────

function shapeTask(t, names) {
  return {
    task_id: t.task_id,
    title: t.title,
    details: t.details || undefined,
    status: t.status,
    priority: t.priority,
    assigned_to: names.get(t.assigned_to) || "someone",
    given_by: t.created_by ? names.get(t.created_by) || "someone" : "the owner",
    due: dueLabel(t.due_at) || undefined,
    photo_needed: t.proof_required ? true : undefined,
  };
}

export async function createTask(
  owner_user_id,
  { title, details, assignee, createdBy = null, due, priority, proofRequired = false },
) {
  const cleanTitle = String(title || "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleanTitle.length < TITLE_MIN) {
    throw new OpsInputError("The task needs a short title.");
  }
  const due_at = parseDue(due);

  // The same task for the same person in the last 15 minutes is a repeat
  // (the AI or a re-sent message), not a new task.
  const recentSince = new Date(Date.now() - DUPLICATE_WINDOW_MS).toISOString();
  const { data: recent, error: recentErr } = await supabase
    .from("ops_tasks")
    .select("*")
    .eq("owner_user_id", owner_user_id)
    .eq("assigned_to", assignee.staff_id)
    .in("status", ["open", "in_progress"])
    .gte("created_at", recentSince);
  if (recentErr) throw recentErr;
  const same = (recent || []).find((t) => norm(t.title) === norm(cleanTitle));
  if (same) {
    const names = await staffNameMap(owner_user_id);
    return { raw: same, task: shapeTask(same, names), duplicate: true };
  }

  const { data, error } = await supabase
    .from("ops_tasks")
    .insert({
      owner_user_id,
      title: cleanTitle.slice(0, TITLE_MAX),
      details: details ? String(details).trim().slice(0, TEXT_MAX) : null,
      assigned_to: assignee.staff_id,
      created_by: createdBy,
      priority: PRIORITIES.includes(priority) ? priority : "normal",
      due_at,
      proof_required: !!proofRequired,
    })
    .select("*")
    .single();
  if (error) throw error;
  const names = await staffNameMap(owner_user_id);
  return { raw: data, task: shapeTask(data, names) };
}

/**
 * Lists tasks. `assignedTo` limits to one person's tasks. Default statuses
 * are the unfinished ones.
 */
export async function listTasks(
  owner_user_id,
  { assignedTo = null, statuses = ["open", "in_progress"], limit = 30 } = {},
) {
  let q = supabase
    .from("ops_tasks")
    .select("*")
    .eq("owner_user_id", owner_user_id)
    .in("status", statuses)
    .order("created_at", { ascending: false })
    .limit(Math.min(limit, 50));
  if (assignedTo) q = q.eq("assigned_to", assignedTo);
  const { data, error } = await q;
  if (error) throw error;
  const names = await staffNameMap(owner_user_id);
  return (data || []).map((t) => shapeTask(t, names));
}

/**
 * Finds ONE task from an id or a few words of its title.
 * `onlyAssignedTo` (staff) restricts the search to that person's own tasks.
 */
export async function resolveTask(
  owner_user_id,
  ref,
  { onlyAssignedTo = null } = {},
) {
  const key = String(ref || "").trim();
  if (!key) return { error: "Which task do you mean?" };

  let q = supabase
    .from("ops_tasks")
    .select("*")
    .eq("owner_user_id", owner_user_id);
  if (onlyAssignedTo) q = q.eq("assigned_to", onlyAssignedTo);

  if (UUID_RE.test(key)) {
    const { data, error } = await q.eq("task_id", key).maybeSingle();
    if (error) throw error;
    return data ? { task: data } : { error: "I couldn't find that task." };
  }

  const { data, error } = await q
    .in("status", ["open", "in_progress"])
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) throw error;
  const rows = data || [];
  const k = norm(key);
  const words = k.split(" ").filter(Boolean);
  let hits = rows.filter((t) => norm(t.title) === k);
  if (!hits.length) {
    hits = rows.filter((t) => words.every((w) => norm(t.title).includes(w)));
  }
  if (hits.length === 1) return { task: hits[0] };
  const names = await staffNameMap(owner_user_id);
  if (hits.length > 1) {
    return {
      error: "More than one task matches. Ask which one.",
      candidates: hits.slice(0, 5).map((t) => shapeTask(t, names)),
    };
  }
  return { error: "I couldn't find an open task like that." };
}

export async function setTaskStatus(owner_user_id, task, status) {
  const patch = {
    status,
    completed_at: status === "done" ? new Date().toISOString() : null,
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await supabase
    .from("ops_tasks")
    .update(patch)
    .eq("task_id", task.task_id)
    .eq("owner_user_id", owner_user_id)
    .select("*")
    .single();
  if (error) throw error;
  if (status === "done" || status === "cancelled") {
    // Its waiting reminders (and follow-ups) are no longer needed.
    const { error: remErr } = await supabase
      .from("ops_reminders")
      .update({ status: "cancelled", last_error: "task closed" })
      .eq("task_id", data.task_id)
      .eq("status", "pending");
    if (remErr) console.error("[OpsTasks] reminder cancel failed:", remErr);
  }
  const names = await staffNameMap(owner_user_id);
  return { raw: data, task: shapeTask(data, names) };
}

// ── Work updates ────────────────────────────────────────────────────────────

export async function addUpdate(
  owner_user_id,
  { staff_id, text, kind = "update", task_id = null, source = "text" },
) {
  const body = String(text || "")
    .trim()
    .slice(0, TEXT_MAX);
  if (!body) throw new OpsInputError("There is nothing to save.");

  // Same words from the same person in the last 15 minutes: already saved.
  const recentSince = new Date(Date.now() - DUPLICATE_WINDOW_MS).toISOString();
  const { data: recent, error: recentErr } = await supabase
    .from("ops_updates")
    .select("update_id, kind, created_at, body")
    .eq("owner_user_id", owner_user_id)
    .eq("staff_id", staff_id)
    .gte("created_at", recentSince);
  if (recentErr) throw recentErr;
  const same = (recent || []).find((u) => norm(u.body) === norm(body));
  if (same) return { ...same, duplicate: true };

  const { data, error } = await supabase
    .from("ops_updates")
    .insert({
      owner_user_id,
      staff_id,
      task_id,
      kind: ["update", "blocker", "note", "checkin"].includes(kind)
        ? kind
        : "update",
      body,
      source: ["text", "voice", "photo"].includes(source) ? source : "text",
    })
    .select("update_id, kind, created_at")
    .single();
  if (error) throw error;
  return data;
}

export async function listUpdates(
  owner_user_id,
  { staffId = null, days = 1, limit = 40 } = {},
) {
  const d = Math.min(Math.max(Number(days) || 1, 1), 7);
  const since = new Date(Date.now() - d * 24 * 60 * 60 * 1000).toISOString();
  let q = supabase
    .from("ops_updates")
    .select("staff_id, kind, body, created_at, task_id")
    .eq("owner_user_id", owner_user_id)
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(Math.min(limit, 60));
  if (staffId) q = q.eq("staff_id", staffId);
  const { data, error } = await q;
  if (error) throw error;
  const names = await staffNameMap(owner_user_id);
  return (data || []).map((u) => ({
    person: names.get(u.staff_id) || "someone",
    kind: u.kind,
    text: String(u.body).slice(0, 300),
    when: formatIst(u.created_at),
  }));
}

// ── Messages to people (best effort) ────────────────────────────────────────

/**
 * WhatsApp only lets us send a free-text message to someone who has written
 * to us in the last 24 hours. Inside that window the text is sent; outside it
 * the template is sent if one is given, otherwise nothing is sent and we
 * report it instead of pretending it worked. (opsNotifyService decides, and
 * also saves what was sent into the person's chat.)
 *
 * template: optional { name, params, payloads } — see opsNotifyService.
 */
export async function notifyStaffMember(staff, text, template = null) {
  return reachStaff(staff, { text, template });
}

/**
 * A message we send on our own (new task, "X finished a task") is part of the
 * conversation. Without saving it, the assistant has no idea it was sent and
 * gets confused when the person replies to it.
 */
export async function rememberInChat(wa_id, text, owner_user_id = null) {
  try {
    // Phase 8: the chat on the number this person is reached on
    const route = await routeFor(wa_id, owner_user_id);
    const link = route?.link || null;
    if (!link) return;
    const history = await getSessionMessages(link.link_id);
    await saveSessionMessages(link.link_id, [
      ...history,
      { role: "assistant", content: text, at: new Date().toISOString() },
    ]);
  } catch (err) {
    console.error("[OpsTasks] rememberInChat failed:", err);
  }
}

export async function waIdsForOwner(owner_user_id) {
  return ownerWaIds(owner_user_id); // Phase 8: on the number the team uses
}

/**
 * Tell whoever created a task that it is done (best effort).
 * Inside their 24-hour window they get `text`. Outside it, when `done` is
 * given ({ doer, report, missing }), the ops_task_done template is sent.
 *
 * Photo proof: if the task has a photo, it goes with the message (an image
 * with `text` as the caption, or the ops_task_done_photo template with the
 * photo as its header). If the photo can't be prepared, the normal message
 * is sent and says the photo is on the Tasks tab.
 */
export async function notifyTaskCreator(owner_user_id, rawTask, text, done = null) {
  let image = null;
  let imageChannelId = null;
  if (done) {
    try {
      const photo = await latestPhotoForTask(rawTask.task_id);
      if (photo) {
        // Phase 8: put the photo on the number the team uses
        const team = await getTeamChannel(owner_user_id);
        imageChannelId = team.channel_id;
        image = await runWithChannel(team, () => metaMediaIdForPhoto(photo));
        if (!image) text += "\nThe photo is on the Tasks tab of your dashboard.";
      }
    } catch (err) {
      console.error("[OpsTasks] photo for creator failed:", err.message);
    }
  }
  const template = (name) => {
    if (!done) return null;
    if (image) {
      return {
        name: "ops_task_done_photo",
        params: [
          firstName(name),
          done.doer || "A team member",
          rawTask.title,
          [done.report, done.missing && `still missing: ${done.missing}`]
            .filter(Boolean)
            .join(". ") || "no note",
        ],
        payloads: [OPS_PAYLOAD.TEAM_TASKS],
        headerImageId: image,
      };
    }
    return {
      name: "ops_task_done",
      params: [
        firstName(name),
        done.doer || "A team member",
        rawTask.title,
        done.report || "no details given",
        done.missing || "nothing",
      ],
      payloads: [OPS_PAYLOAD.TEAM_TASKS],
    };
  };
  try {
    if (rawTask.created_by) {
      const { data } = await supabase
        .from("ops_staff")
        .select("staff_id, owner_user_id, name, phone, status")
        .eq("staff_id", rawTask.created_by)
        .maybeSingle();
      if (data && data.status === "active") {
        return await reachStaff(data, { text, template: template(data.name), image, imageChannelId });
      }
      return { ok: false, error: "creator not active" };
    }
    const { data: owner } = await supabase
      .from("users")
      .select("name")
      .eq("user_id", owner_user_id)
      .maybeSingle();
    return await reachOwner(owner_user_id, {
      text,
      template: template(owner?.name),
      image,
      imageChannelId,
    });
  } catch (err) {
    console.error("[OpsTasks] notifyTaskCreator failed:", err);
    return { ok: false, error: err.message };
  }
}
