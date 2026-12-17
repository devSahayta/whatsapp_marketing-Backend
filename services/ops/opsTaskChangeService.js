// services/ops/opsTaskChangeService.js
//
// Phase 4: move a task to someone else, change its due time, or cancel it.
// Like opsTaskService, every function takes the OWNER's user_id first and
// filters by it. The people involved are told on WhatsApp.
//
// A change is written with a conditional update (the task must still look the
// way we read it), so two messages arriving together can't both apply.

import { supabase } from "../../config/supabase.js";
import {
  OpsInputError,
  dueLabel,
  parseDue,
  listTasks,
  resolveTask,
  notifyStaffMember,
} from "./opsTaskService.js";
import { reachOwner, firstName, OPS_PAYLOAD } from "./opsNotifyService.js";

const OPEN = ["open", "in_progress"];
const DUPLICATE_WINDOW_MS = 15 * 60 * 1000; // same window as createTask()

const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The open task being talked about: by id / title words, narrowed to one
 * person when named. "Ravi's task" with no title works if Ravi has one task.
 */
export async function findOpenTask(owner_user_id, ref, staff = null) {
  const onlyAssignedTo = staff?.staff_id || null;
  if (String(ref || "").trim()) {
    const r = await resolveTask(owner_user_id, ref, { onlyAssignedTo });
    if (r.error) return r;
    if (!OPEN.includes(r.task.status)) {
      return {
        error: `That task is already ${r.task.status}, so it can't be changed.`,
      };
    }
    return r;
  }
  if (!staff) return { error: "Which task do you mean?" };
  const open = await listTasks(owner_user_id, {
    assignedTo: staff.staff_id,
    limit: 10,
  });
  if (!open.length) return { error: `${staff.name} has no open tasks.` };
  if (open.length > 1) {
    return {
      error: `${staff.name} has more than one open task. Ask which one.`,
      candidates: open,
    };
  }
  return resolveTask(owner_user_id, open[0].task_id, { onlyAssignedTo });
}

async function staffRow(owner_user_id, staff_id) {
  if (!staff_id) return null;
  const { data, error } = await supabase
    .from("ops_staff")
    .select("staff_id, name, phone, role, status")
    .eq("owner_user_id", owner_user_id)
    .eq("staff_id", staff_id)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function assigneeName(owner_user_id, task) {
  return (await staffRow(owner_user_id, task.assigned_to))?.name || "nobody";
}

const changed = () =>
  new OpsInputError(
    "That task was changed by someone else just now. Check it and try again.",
  );

/** Automatic overdue nudges are sent once per rung; deleting a rung re-arms it. */
async function resetEscalations(task_id, rungs) {
  const { error } = await supabase
    .from("ops_task_escalations")
    .delete()
    .eq("task_id", task_id)
    .in("rung", rungs);
  if (error) console.error("[OpsTaskChange] escalation reset failed:", error);
}

/** Tell one team member. Returns their name if it went out, else null. */
async function tellStaff(person, text, template) {
  // rows from listActiveStaff() carry no status: they are active already
  if (!person || (person.status && person.status !== "active")) return null;
  const r = await notifyStaffMember(person, text, template);
  return r.ok ? person.name : null;
}

// Outside the 24-hour window "moved away" and "cancelled" go out on the
// approved ops_reminder template ("a reminder from {from}: {what}").
const noticeTemplate = (person, from, what) => ({
  name: "ops_reminder",
  params: [firstName(person?.name), from, what],
  payloads: [],
});

const assignedTemplate = (person, from, task) => ({
  name: "ops_task_assigned",
  params: [
    firstName(person.name),
    from,
    task.proof_required
      ? `${task.title} (send a photo here when it is done)`
      : task.title,
    task.due_at ? dueLabel(task.due_at) : "no fixed deadline",
  ],
  payloads: [OPS_PAYLOAD.GOT_IT, OPS_PAYLOAD.SHOW_TASKS],
});

/**
 * Whoever gave the task should know when someone ELSE changed it (unless they
 * are already being told as the assignee).
 */
async function tellCreator(
  owner_user_id,
  task,
  actor,
  alreadyTold,
  text,
  what,
) {
  const from = actor.name || "your team";
  if (task.created_by) {
    if (
      task.created_by === actor.staff_id ||
      alreadyTold.includes(task.created_by)
    )
      return null;
    const p = await staffRow(owner_user_id, task.created_by);
    return tellStaff(p, text, noticeTemplate(p, from, what));
  }
  if (actor.role === "owner") return null;
  const r = await reachOwner(owner_user_id, {
    text,
    template: noticeTemplate({ name: "there" }, from, what),
  });
  return r.ok ? "the owner" : null;
}

const byLabel = (actor) =>
  actor.role === "owner" ? "the owner" : actor.name || "your manager";

// ── Reassign ────────────────────────────────────────────────────────────────

export async function reassignTask(owner_user_id, { task, to, actor }) {
  if (task.assigned_to === to.staff_id) {
    return { already: true, title: task.title, assigned_to: to.name };
  }

  // Same duplicate guard as createTask(): the same title, given to this person
  // in the last 15 minutes and still open, means it is already with them.
  const since = new Date(Date.now() - DUPLICATE_WINDOW_MS).toISOString();
  const { data: recent, error: dupErr } = await supabase
    .from("ops_tasks")
    .select("task_id, title")
    .eq("owner_user_id", owner_user_id)
    .eq("assigned_to", to.staff_id)
    .in("status", OPEN)
    .gte("created_at", since);
  if (dupErr) throw dupErr;
  if ((recent || []).some((t) => norm(t.title) === norm(task.title))) {
    throw new OpsInputError(
      `${to.name} was given "${task.title}" a few minutes ago. Nothing was moved. Cancel this copy instead if it isn't needed.`,
    );
  }

  const from = await staffRow(owner_user_id, task.assigned_to);
  let q = supabase
    .from("ops_tasks")
    .update({
      assigned_to: to.staff_id,
      status: "open",
      updated_at: new Date().toISOString(),
    })
    .eq("owner_user_id", owner_user_id)
    .eq("task_id", task.task_id)
    .in("status", OPEN);
  q = task.assigned_to
    ? q.eq("assigned_to", task.assigned_to)
    : q.is("assigned_to", null);
  const { data: row, error } = await q.select("*").maybeSingle();
  if (error) throw error;
  if (!row) throw changed();

  // Everything attached to the task moves with it.
  if (from) {
    // Reminders the old person set for themselves are theirs: drop them.
    const { error: ownErr } = await supabase
      .from("ops_reminders")
      .update({ status: "cancelled", last_error: "task moved to someone else" })
      .eq("task_id", row.task_id)
      .eq("status", "pending")
      .eq("created_by", from.staff_id)
      .eq("staff_id", from.staff_id);
    if (ownErr)
      console.error("[OpsTaskChange] reminder cancel failed:", ownErr);
  }
  const { error: remErr } = await supabase
    .from("ops_reminders")
    .update({ staff_id: to.staff_id })
    .eq("task_id", row.task_id)
    .eq("status", "pending");
  if (remErr) console.error("[OpsTaskChange] reminder move failed:", remErr);
  const { error: runErr } = await supabase
    .from("ops_checklist_runs")
    .update({ staff_id: to.staff_id, updated_at: new Date().toISOString() })
    .eq("task_id", row.task_id)
    .eq("status", "active");
  if (runErr) console.error("[OpsTaskChange] checklist move failed:", runErr);
  await resetEscalations(row.task_id, [1]); // the new person gets their own "overdue" nudge

  const by = byLabel(actor);
  const due = row.due_at ? `\nDue: ${dueLabel(row.due_at)}` : "";
  const told = [];
  if (to.staff_id !== actor.staff_id) {
    told.push(
      await tellStaff(
        to,
        `${by} moved a task to you:\n*${row.title}*${due}` +
          (row.details ? `\n${row.details}` : "") +
          (row.proof_required
            ? `\n\nPhoto needed: when it's finished, send a photo of the work here.`
            : `\n\nReply *done* when it's finished, or tell me how it's going.`),
        assignedTemplate(to, by, row),
      ),
    );
  }
  if (from && from.staff_id !== actor.staff_id) {
    told.push(
      await tellStaff(
        from,
        `*${row.title}* has been moved to ${to.name}. You don't need to do it any more.`,
        noticeTemplate(
          from,
          by,
          `the task ${row.title} has been moved to ${to.name}, so you don't need to do it`,
        ),
      ),
    );
  }
  told.push(
    await tellCreator(
      owner_user_id,
      row,
      actor,
      [to.staff_id, from?.staff_id],
      `${by} moved *${row.title}* from ${from?.name || "nobody"} to ${to.name}.`,
      `the task ${row.title} has been moved to ${to.name}`,
    ),
  );

  return {
    title: row.title,
    from: from?.name || "nobody",
    assigned_to: to.name,
    due: dueLabel(row.due_at) || "no deadline",
    told: told.filter(Boolean),
    could_not_message:
      to.staff_id !== actor.staff_id && !told.includes(to.name)
        ? [to.name]
        : undefined,
  };
}

// ── Reschedule ──────────────────────────────────────────────────────────────

export async function rescheduleTask(owner_user_id, { task, due, actor }) {
  const due_at = parseDue(due);
  if (!due_at) throw new OpsInputError("What should the new due time be?");
  const oldMs = task.due_at ? new Date(task.due_at).getTime() : null;
  const newMs = new Date(due_at).getTime();
  if (oldMs === newMs) {
    return { already: true, title: task.title, due: dueLabel(due_at) };
  }

  const count = task.reschedule_count || 0;
  let q = supabase
    .from("ops_tasks")
    .update({
      due_at,
      reschedule_count: count + 1,
      updated_at: new Date().toISOString(),
    })
    .eq("owner_user_id", owner_user_id)
    .eq("task_id", task.task_id)
    .eq("reschedule_count", count)
    .in("status", OPEN);
  q = task.due_at ? q.eq("due_at", task.due_at) : q.is("due_at", null);
  const { data: row, error } = await q.select("*").maybeSingle();
  if (error) throw error;
  if (!row) throw changed();

  // New deadline, new escalation ladder.
  await resetEscalations(row.task_id, [1, 2, 3]);

  // Reminders and "tell me if it isn't done" checks move by the same amount.
  if (oldMs !== null) {
    const { data: pending, error: pErr } = await supabase
      .from("ops_reminders")
      .select("reminder_id, remind_at")
      .eq("task_id", row.task_id)
      .eq("status", "pending");
    if (pErr) console.error("[OpsTaskChange] reminder read failed:", pErr);
    for (const r of pending || []) {
      const at = new Date(r.remind_at).getTime() + (newMs - oldMs);
      const patch =
        at > Date.now()
          ? { remind_at: new Date(at).toISOString() }
          : { status: "cancelled", last_error: "task rescheduled" };
      const { error: uErr } = await supabase
        .from("ops_reminders")
        .update(patch)
        .eq("reminder_id", r.reminder_id)
        .eq("status", "pending");
      if (uErr) console.error("[OpsTaskChange] reminder move failed:", uErr);
    }
  }

  const by = byLabel(actor);
  const who = await staffRow(owner_user_id, row.assigned_to);
  const told = [];
  if (who && who.staff_id !== actor.staff_id) {
    told.push(
      await tellStaff(
        who,
        `${by} changed the due time of *${row.title}*.\nNew due time: ${dueLabel(row.due_at)}`,
        assignedTemplate(who, by, row),
      ),
    );
  }
  told.push(
    await tellCreator(
      owner_user_id,
      row,
      actor,
      [who?.staff_id],
      `${by} moved the due time of *${row.title}* (${who?.name || "unassigned"}) to ${dueLabel(row.due_at)}.`,
      `the task ${row.title} is now due ${dueLabel(row.due_at)}`,
    ),
  );

  return {
    title: row.title,
    assigned_to: who?.name || "nobody",
    was_due: task.due_at ? dueLabel(task.due_at) : "no deadline",
    due: dueLabel(row.due_at),
    times_rescheduled: row.reschedule_count,
    told: told.filter(Boolean),
    could_not_message:
      who && who.staff_id !== actor.staff_id && !told.includes(who.name)
        ? [who.name]
        : undefined,
  };
}

// ── Cancel ──────────────────────────────────────────────────────────────────

export async function cancelTask(owner_user_id, { task, actor }) {
  const now = new Date().toISOString();
  const { data: row, error } = await supabase
    .from("ops_tasks")
    .update({
      status: "cancelled",
      completed_at: null,
      cancelled_at: now,
      cancelled_by: actor.staff_id || null, // null = the owner
      updated_at: now,
    })
    .eq("owner_user_id", owner_user_id)
    .eq("task_id", task.task_id)
    .in("status", OPEN)
    .select("*")
    .maybeSingle();
  if (error) throw error;
  if (!row) throw changed();

  const { error: remErr } = await supabase
    .from("ops_reminders")
    .update({ status: "cancelled", last_error: "task closed" })
    .eq("task_id", row.task_id)
    .eq("status", "pending");
  if (remErr) console.error("[OpsTaskChange] reminder cancel failed:", remErr);
  // A checklist that was running for it must stop asking for its next step.
  const { error: runErr } = await supabase
    .from("ops_checklist_runs")
    .update({ status: "completed", updated_at: now })
    .eq("task_id", row.task_id)
    .eq("status", "active");
  if (runErr) console.error("[OpsTaskChange] checklist close failed:", runErr);

  const by = byLabel(actor);
  const who = await staffRow(owner_user_id, row.assigned_to);
  const told = [];
  if (who && who.staff_id !== actor.staff_id) {
    told.push(
      await tellStaff(
        who,
        `*${row.title}* was cancelled by ${by}. You don't need to do it.`,
        noticeTemplate(
          who,
          by,
          `the task ${row.title} was cancelled, so you don't need to do it`,
        ),
      ),
    );
  }
  told.push(
    await tellCreator(
      owner_user_id,
      row,
      actor,
      [who?.staff_id],
      `${by} cancelled *${row.title}* (${who?.name || "unassigned"}).`,
      `the task ${row.title} was cancelled`,
    ),
  );

  return {
    title: row.title,
    assigned_to: who?.name || "nobody",
    told: told.filter(Boolean),
    could_not_message:
      who && who.staff_id !== actor.staff_id && !told.includes(who.name)
        ? [who.name]
        : undefined,
  };
}
