// services/ops/opsReminderService.js
//
// Team (Operations Assistant) – Phase 3 reminders.
//
// Everything that goes out on a schedule is a row in ops_reminders:
//   kind "reminder"   – a reminder someone set ("remind Ravi at 4 pm to ...")
//   kind "escalation" – the reminder was ignored and the task is still open:
//                       tell whoever gave the task (or the owner)
//   kind "morning" / "evening" / "summary" – daily messages, planned by
//                       opsDigestService.planDigests() and sent here
//   kind "held"       – (Phase 6) a message that could not go when it was
//                       made (quiet hours / daily cap); payload holds it
//
// Phase 6: a row whose person is in quiet hours or over today's cap is not
// sent: it goes back to "pending" with remind_at = when it may go (and does
// not use up a retry). A morning list or evening check-in that would arrive
// on another day is dropped instead; the next day's list replaces it.
// Escalations, the owner summary and the weekly report go at once (urgent:
// the owner asked for them, or chose that time).
//
// The scheduler (Render) calls POST /api/ops/cron/reminders every minute.
// processDueReminders() claims a small batch with the claim_ops_reminders()
// database function (two runs can never take the same row), sends each one
// (text inside the 24-hour window, template outside it), and records the
// result. A failed send is retried up to 3 times.
//
// No AI is used here, so nothing is charged to the owner's credits.

import { supabase } from "../../config/supabase.js";
import { isOpsKilled } from "./opsSettingsService.js";
import { getBusinessName } from "./opsService.js";
import { taskHasPhoto } from "./opsPhotoStore.js";
import { buildWeekly } from "./opsWeeklyReportService.js";
import {
  OpsInputError,
  dueLabel,
  resolveTask,
  notifyTaskCreator,
} from "./opsTaskService.js";
import {
  reachStaff,
  reachOwner,
  reachNumber,
  firstName,
  OPS_PAYLOAD,
} from "./opsNotifyService.js";
import {
  buildMorning,
  buildEvening,
  buildSummary,
  whenLabel,
  safeTz,
  localNow,
} from "./opsDigestService.js";

export { whenLabel };

const MESSAGE_MIN = 2;
const MESSAGE_MAX = 300;
const MAX_AHEAD_DAYS = 60;
const MAX_PENDING_PER_PERSON = 25;
const DUPLICATE_WINDOW_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const ESCALATE_MIN = 15;
const ESCALATE_MAX = 24 * 60;
// A message that is this late (scheduler was down) is dropped, not sent.
const TOO_LATE_MS = {
  reminder: 3 * 60 * 60 * 1000,
  escalation: 3 * 60 * 60 * 1000,
  morning: 2 * 60 * 60 * 1000,
  evening: 2 * 60 * 60 * 1000,
  summary: 3 * 60 * 60 * 1000,
  weekly: 3 * 60 * 60 * 1000,
  held: 12 * 60 * 60 * 1000,
};
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

// ── Time ───────────────────────────────────────────────────────────────────

/** ISO time with offset, or a local time without one (treated as IST). */
export function parseRemindAt(raw, now = Date.now()) {
  let s = String(raw ?? "").trim();
  if (!s) throw new OpsInputError("When should I send the reminder?");
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s = `${s}T09:30:00+05:30`;
  else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(s)) s = `${s}+05:30`;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) {
    throw new OpsInputError("I couldn't understand that reminder time.");
  }
  if (d.getTime() < now - 60 * 1000) {
    throw new OpsInputError("That time has already passed.");
  }
  if (d.getTime() > now + MAX_AHEAD_DAYS * 24 * 60 * 60 * 1000) {
    throw new OpsInputError(
      `Reminders can be set up to ${MAX_AHEAD_DAYS} days ahead.`,
    );
  }
  return d.toISOString();
}

function cleanMessage(raw) {
  return String(raw || "")
    .replace(/[\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MESSAGE_MAX);
}

// ── Staff lookups ──────────────────────────────────────────────────────────

async function getStaff(staff_id) {
  if (!staff_id) return null;
  const { data, error } = await supabase
    .from("ops_staff")
    .select("staff_id, owner_user_id, name, phone, role, status")
    .eq("staff_id", staff_id)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

async function staffNames(owner_user_id) {
  const { data, error } = await supabase
    .from("ops_staff")
    .select("staff_id, name")
    .eq("owner_user_id", owner_user_id);
  if (error) throw error;
  return new Map((data || []).map((s) => [s.staff_id, s.name]));
}

// ── Create / list / cancel (used by the AI tools) ──────────────────────────

function shapeReminder(r, names, tasks = new Map()) {
  return {
    reminder_id: r.reminder_id,
    for: names.get(r.staff_id) || "someone",
    when: whenLabel(r.remind_at),
    message: r.message,
    task: r.task_id ? tasks.get(r.task_id) || undefined : undefined,
    set_by: r.created_by ? names.get(r.created_by) || "a manager" : "the owner",
    tells_if_not_done_after_minutes: r.escalate_after_minutes || undefined,
  };
}

/**
 * staff      : the ops_staff row the reminder is FOR (must be active)
 * createdBy  : staff_id of whoever set it, null = the owner
 * task       : optional ops_tasks row it is about
 * escalateAfterMinutes : optional; if the task is still not done this many
 *              minutes after the reminder, whoever set it is told
 */
export async function createReminder(
  owner_user_id,
  { staff, createdBy = null, when, message, task = null, escalateAfterMinutes },
) {
  if (!staff || staff.owner_user_id !== owner_user_id) {
    throw new OpsInputError("I couldn't find that team member.");
  }
  if (staff.status !== "active") {
    throw new OpsInputError(
      `${staff.name} hasn't joined on WhatsApp yet, so they can't get reminders.`,
    );
  }
  const remind_at = parseRemindAt(when);
  let text = cleanMessage(message);
  if (text.length < MESSAGE_MIN && task) text = cleanMessage(task.title);
  if (text.length < MESSAGE_MIN) {
    throw new OpsInputError("What should the reminder say?");
  }

  let escalate = null;
  if (escalateAfterMinutes !== undefined && escalateAfterMinutes !== null) {
    const n = Math.round(Number(escalateAfterMinutes));
    if (!task) {
      throw new OpsInputError(
        "I can only follow up on a reminder that is about a task.",
      );
    }
    if (!Number.isFinite(n) || n < ESCALATE_MIN || n > ESCALATE_MAX) {
      throw new OpsInputError(
        `The follow-up can be between ${ESCALATE_MIN} minutes and 24 hours after the reminder.`,
      );
    }
    if (createdBy && createdBy === staff.staff_id) {
      throw new OpsInputError(
        "A follow-up can only be set on a reminder for someone else.",
      );
    }
    escalate = n;
  }

  const { data: pending, error: pendErr } = await supabase
    .from("ops_reminders")
    .select("*")
    .eq("owner_user_id", owner_user_id)
    .eq("staff_id", staff.staff_id)
    .eq("kind", "reminder")
    .eq("status", "pending");
  if (pendErr) throw pendErr;

  const at = new Date(remind_at).getTime();
  const same = (pending || []).find(
    (r) =>
      norm(r.message) === norm(text) &&
      Math.abs(new Date(r.remind_at).getTime() - at) <= DUPLICATE_WINDOW_MS,
  );
  const names = await staffNames(owner_user_id);
  if (same) {
    return { reminder: shapeReminder(same, names), duplicate: true };
  }
  if ((pending || []).length >= MAX_PENDING_PER_PERSON) {
    throw new OpsInputError(
      `${staff.name} already has ${MAX_PENDING_PER_PERSON} reminders waiting. Cancel some first.`,
    );
  }

  const { data, error } = await supabase
    .from("ops_reminders")
    .insert({
      owner_user_id,
      staff_id: staff.staff_id,
      task_id: task?.task_id || null,
      kind: "reminder",
      remind_at,
      message: text,
      created_by: createdBy,
      escalate_after_minutes: escalate,
    })
    .select("*")
    .single();
  if (error) throw error;
  const tasks = task ? new Map([[task.task_id, task.title]]) : undefined;
  return { reminder: shapeReminder(data, names, tasks) };
}

/** Waiting reminders, optionally for one person. */
export async function listReminders(owner_user_id, { staffId = null } = {}) {
  let q = supabase
    .from("ops_reminders")
    .select("*")
    .eq("owner_user_id", owner_user_id)
    .eq("kind", "reminder")
    .eq("status", "pending")
    .order("remind_at", { ascending: true })
    .limit(30);
  if (staffId) q = q.eq("staff_id", staffId);
  const { data, error } = await q;
  if (error) throw error;
  const rows = data || [];
  const names = await staffNames(owner_user_id);
  const taskIds = [...new Set(rows.map((r) => r.task_id).filter(Boolean))];
  let tasks = new Map();
  if (taskIds.length) {
    const { data: t } = await supabase
      .from("ops_tasks")
      .select("task_id, title")
      .in("task_id", taskIds);
    tasks = new Map((t || []).map((x) => [x.task_id, x.title]));
  }
  return rows.map((r) => shapeReminder(r, names, tasks));
}

/**
 * Cancels one waiting reminder found by id or a few words of its message.
 * onlyFor (staff_id) limits it to reminders for that person.
 */
export async function cancelReminder(
  owner_user_id,
  ref,
  { onlyFor = null } = {},
) {
  const key = String(ref || "").trim();
  if (!key) return { error: "Which reminder do you mean?" };
  let q = supabase
    .from("ops_reminders")
    .select("*")
    .eq("owner_user_id", owner_user_id)
    .eq("kind", "reminder")
    .eq("status", "pending");
  if (onlyFor) q = q.eq("staff_id", onlyFor);
  const { data, error } = await q.limit(100);
  if (error) throw error;
  const rows = data || [];
  let hits;
  if (UUID_RE.test(key)) {
    hits = rows.filter((r) => r.reminder_id === key);
  } else {
    const k = norm(key);
    const words = k.split(" ").filter(Boolean);
    hits = rows.filter((r) => norm(r.message) === k);
    if (!hits.length) {
      hits = rows.filter((r) =>
        words.every((w) => norm(r.message).includes(w)),
      );
    }
  }
  const names = await staffNames(owner_user_id);
  if (hits.length > 1) {
    return {
      error: "More than one reminder matches. Ask which one.",
      candidates: hits.slice(0, 5).map((r) => shapeReminder(r, names)),
    };
  }
  if (!hits.length)
    return { error: "I couldn't find a waiting reminder like that." };

  const { data: done, error: updErr } = await supabase
    .from("ops_reminders")
    .update({ status: "cancelled", last_error: "cancelled by a person" })
    .eq("reminder_id", hits[0].reminder_id)
    .eq("status", "pending")
    .select("*")
    .maybeSingle();
  if (updErr) throw updErr;
  if (!done) return { error: "That reminder was already sent or cancelled." };
  return { cancelled: true, reminder: shapeReminder(done, names) };
}

// ── The worker (called by the scheduler every minute) ──────────────────────

async function finish(row, outcome) {
  const now = new Date().toISOString();
  let patch;
  if (outcome.hold) {
    // Waits for quiet hours / tomorrow's allowance. Not a failed attempt.
    patch = {
      status: "pending",
      claimed_at: null,
      remind_at: outcome.hold,
      held_from: row.held_from || row.remind_at,
      attempts: Math.max(0, (row.attempts || 1) - 1),
      last_error: `held: ${outcome.reason || "limit"}`,
    };
  } else if (outcome.sent) {
    patch = {
      status: "sent",
      sent_at: now,
      sent_via: outcome.via || null,
      wamid: outcome.wamid || null,
      last_error: null,
      claimed_at: null,
    };
  } else if (outcome.cancel) {
    patch = {
      status: "cancelled",
      last_error: outcome.cancel,
      claimed_at: null,
    };
  } else if ((row.attempts || 0) >= MAX_ATTEMPTS) {
    patch = {
      status: "failed",
      last_error: String(outcome.error || "send failed").slice(0, 500),
      claimed_at: null,
    };
  } else {
    // try again in a few minutes
    patch = {
      status: "pending",
      claimed_at: null,
      remind_at: new Date(
        Date.now() + 2 * (row.attempts || 1) * 60 * 1000,
      ).toISOString(),
      last_error: String(outcome.error || "send failed").slice(0, 500),
    };
  }
  const { error } = await supabase
    .from("ops_reminders")
    .update(patch)
    .eq("reminder_id", row.reminder_id)
    .eq("status", "claimed");
  if (error) console.error("[OpsReminders] could not record result:", error);
  return outcome.hold ? "held" : patch.status;
}

/** Gives back rows we claimed but had no time left to send. */
async function release(rows) {
  for (const row of rows) {
    await supabase
      .from("ops_reminders")
      .update({
        status: "pending",
        claimed_at: null,
        attempts: Math.max(0, (row.attempts || 1) - 1),
      })
      .eq("reminder_id", row.reminder_id)
      .eq("status", "claimed");
  }
}

function makeCache() {
  const enabled = new Map();
  const business = new Map();
  return {
    async enabled(owner) {
      if (!enabled.has(owner)) {
        const { data } = await supabase
          .from("ops_settings")
          .select("enabled, timezone")
          .eq("owner_user_id", owner)
          .maybeSingle();
        enabled.set(owner, data || { enabled: false });
      }
      return enabled.get(owner);
    },
    async business(owner) {
      if (!business.has(owner))
        business.set(owner, await getBusinessName(owner));
      return business.get(owner);
    },
  };
}

async function getTask(task_id) {
  if (!task_id) return null;
  const { data, error } = await supabase
    .from("ops_tasks")
    .select("*")
    .eq("task_id", task_id)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

const taskIsOpen = (t) => t && ["open", "in_progress"].includes(t.status);

async function deliverReminder(row, business) {
  const staff = await getStaff(row.staff_id);
  if (!staff || staff.status !== "active")
    return { cancel: "person not active" };

  const task = await getTask(row.task_id);
  if (row.task_id && !taskIsOpen(task))
    return { cancel: "task already closed" };

  let fromLabel = business;
  let fromText = ` from ${business}`;
  if (row.created_by && row.created_by === staff.staff_id) {
    fromLabel = "you";
    fromText = "";
  } else if (row.created_by) {
    const creator = await getStaff(row.created_by);
    if (creator?.name) {
      fromLabel = `${creator.name} at ${business}`;
      fromText = ` from ${creator.name}`;
    }
  }

  const text =
    `Reminder${fromText}: ${row.message}` +
    (task
      ? `\nTask: *${task.title}*${task.due_at ? ` - due ${dueLabel(task.due_at)}` : ""}` +
        `\n\nReply *done* when it's finished.`
      : "");

  const r = await reachStaff(
    staff,
    {
      text,
      template: {
        name: "ops_reminder",
        params: [firstName(staff.name), fromLabel, row.message],
        payloads: [OPS_PAYLOAD.done(task?.task_id), OPS_PAYLOAD.SHOW_TASKS],
      },
    },
    { queued: true },
  );
  if (!r.ok) return asOutcome(r);

  // Follow-up: if the task is still not done later, tell whoever set it.
  if (row.escalate_after_minutes && task) {
    const { error } = await supabase.from("ops_reminders").insert({
      owner_user_id: row.owner_user_id,
      staff_id: staff.staff_id,
      task_id: task.task_id,
      kind: "escalation",
      remind_at: new Date(
        Date.now() + row.escalate_after_minutes * 60 * 1000,
      ).toISOString(),
      message: row.message,
      created_by: row.created_by,
      escalate_after_minutes: row.escalate_after_minutes,
      parent_reminder_id: row.reminder_id,
    });
    if (error) console.error("[OpsReminders] follow-up not planned:", error);
  }
  return { sent: true, via: r.via, wamid: r.wamid };
}

async function deliverEscalation(row) {
  const task = await getTask(row.task_id);
  if (!taskIsOpen(task)) return { cancel: "task already done" };
  const subject = await getStaff(row.staff_id);
  if (!subject || subject.status === "removed")
    return { cancel: "person removed" };

  const dueWhen = task.due_at ? whenLabel(task.due_at) : null;
  // row.created_at = when the reminder went out (this row was made then)
  const remindedWhen = whenLabel(row.created_at);
  const text =
    `${subject.name} hasn't finished *${task.title}* yet` +
    (dueWhen ? ` (due ${dueWhen})` : "") +
    `. They were reminded ${remindedWhen}.\n\nYou may want to check with them.`;
  const template = (name) => ({
    name: "ops_task_escalation",
    params: [name, subject.name, task.title, dueWhen || remindedWhen],
    payloads: [OPS_PAYLOAD.TEAM_TASKS],
  });

  // Whoever set the reminder (a manager), else the owner.
  if (row.created_by) {
    const setter = await getStaff(row.created_by);
    if (setter && setter.status === "active") {
      const r = await reachStaff(
        setter,
        { text, template: template(firstName(setter.name)) },
        { urgent: true },
      );
      return asOutcome(r);
    }
  }
  const r = await reachOwner(
    row.owner_user_id,
    { text, template: template("there") },
    { urgent: true },
  );
  return asOutcome(r);
}

/** Phase 6: a message that had to wait (quiet hours / daily cap). */
async function deliverHeld(row) {
  let payload = row.payload;
  if (payload === undefined) {
    const { data } = await supabase
      .from("ops_reminders")
      .select("payload")
      .eq("reminder_id", row.reminder_id)
      .maybeSingle();
    payload = data?.payload;
  }
  if (!payload?.wa_id) return { cancel: "nothing to send" };
  const r = await reachNumber(
    payload.wa_id,
    {
      text: payload.text || undefined,
      template: payload.template || undefined,
      image: payload.image || undefined,
      imageChannelId: payload.imageChannelId || undefined,
    },
    { queued: true, owner_user_id: row.owner_user_id }, // Phase 8: on the team's number
  );
  return asOutcome(r);
}

// Errors that will not fix themselves by retrying: drop the message.
const PERMANENT_RE =
  /not connected on WhatsApp|owner has no linked WhatsApp|no phone number|not an active team member/i;
const asOutcome = (r) =>
  r.held
    ? { hold: r.until, reason: r.reason }
    : r.ok
    ? { sent: true, via: r.via, wamid: r.wamid }
    : PERMANENT_RE.test(r.error || "")
      ? { cancel: r.error }
      : { error: r.error };

async function deliver(row, cache) {
  const settings = await cache.enabled(row.owner_user_id);
  if (!settings?.enabled) return { cancel: "team feature off" };

  const lateBy = Date.now() - new Date(row.remind_at).getTime();
  if (lateBy > (TOO_LATE_MS[row.kind] || TOO_LATE_MS.reminder)) {
    return { cancel: "too late (scheduler was not running)" };
  }

  const business = await cache.business(row.owner_user_id);
  switch (row.kind) {
    case "reminder":
      return deliverReminder(row, business);
    case "escalation":
      return deliverEscalation(row);
    case "held":
      return deliverHeld(row);
    case "morning":
    case "evening": {
      const staff = await getStaff(row.staff_id);
      if (!staff || staff.status !== "active")
        return { cancel: "person not active" };
      const args = {
        owner_user_id: row.owner_user_id,
        staff,
        business,
        tz: safeTz(settings.timezone),
      };
      const built =
        row.kind === "morning"
          ? await buildMorning(args)
          : await buildEvening(args);
      if (built.skip) return { cancel: built.skip };
      const r = await reachStaff(staff, built, { queued: true });
      // Held until another day: that day's own list replaces this one.
      if (r.held && localNow(safeTz(settings.timezone), new Date(r.until)).day !==
          localNow(safeTz(settings.timezone)).day) {
        return { cancel: `held (${r.reason}) until another day; replaced by the next list` };
      }
      return asOutcome(r);
    }
    case "summary": {
      const built = await buildSummary({
        owner_user_id: row.owner_user_id,
        business,
        timezone: settings.timezone,
      });
      if (built.skip) return { cancel: built.skip };
      // The owner chose this time: not held by quiet hours.
      const r = await reachOwner(row.owner_user_id, built, { urgent: true });
      return asOutcome(r);
    }
    case "weekly": {
      const built = await buildWeekly({
        owner_user_id: row.owner_user_id,
        business,
        timezone: settings.timezone,
      });
      if (built.skip) return { cancel: built.skip };
      // The owner chose this time: not held by quiet hours.
      const r = await reachOwner(row.owner_user_id, built, { urgent: true });
      return asOutcome(r);
    }
    default:
      return { cancel: `unknown kind ${row.kind}` };
  }
}

/**
 * Sends what is due. Small batches and a time budget, because the backend is
 * a serverless function with a short time limit; the scheduler calls again
 * straight away while `more` is true.
 */
export async function processDueReminders({
  limit = 10,
  budgetMs = 7000,
} = {}) {
  if (isOpsKilled()) return { skipped: "kill switch on" };
  const started = Date.now();
  const { data: rows, error } = await supabase.rpc("claim_ops_reminders", {
    p_limit: limit,
  });
  if (error) throw error;
  const claimed = rows || [];
  const result = {
    claimed: claimed.length,
    sent: 0,
    cancelled: 0,
    retry: 0,
    failed: 0,
    held: 0,
    released: 0,
  };
  const cache = makeCache();

  for (let i = 0; i < claimed.length; i++) {
    if (Date.now() - started > budgetMs) {
      const rest = claimed.slice(i);
      await release(rest);
      result.released = rest.length;
      break;
    }
    const row = claimed[i];
    let outcome;
    try {
      outcome = await deliver(row, cache);
    } catch (err) {
      console.error(
        `[OpsReminders] ${row.kind} ${row.reminder_id} failed:`,
        err,
      );
      outcome = { error: err.message };
    }
    const status = await finish(row, outcome);
    if (status === "sent") result.sent++;
    else if (status === "held") result.held++;
    else if (status === "cancelled") result.cancelled++;
    else if (status === "failed") result.failed++;
    else result.retry++;
  }
  result.more = claimed.length === limit || result.released > 0;
  return result;
}

// ── Keeping reminders in step with tasks and people ───────────────────────

/** A task was finished or cancelled: its waiting reminders are not needed. */
export async function cancelPendingForTask(task_id) {
  if (!task_id) return;
  const { error } = await supabase
    .from("ops_reminders")
    .update({ status: "cancelled", last_error: "task closed" })
    .eq("task_id", task_id)
    .eq("status", "pending");
  if (error) console.error("[OpsReminders] cancel for task failed:", error);
}

/** Done from a reminder's button: marks the task done (if it is theirs). */
export async function markDoneFromButton(owner_user_id, staff, taskId) {
  const r = await resolveTask(owner_user_id, taskId, {
    onlyAssignedTo: staff.staff_id,
  });
  if (r.error || !r.task) return { error: "not found" };
  if (!taskIsOpen(r.task)) return { already: true, task: r.task };
  // Photo proof: a task that needs a photo is finished by sending the photo.
  if (r.task.proof_required && !(await taskHasPhoto(r.task.task_id))) {
    return { needs_photo: true, task: r.task };
  }
  const { data, error } = await supabase
    .from("ops_tasks")
    .update({
      status: "done",
      completed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("task_id", r.task.task_id)
    .eq("owner_user_id", owner_user_id)
    .in("status", ["open", "in_progress"])
    .select("*")
    .maybeSingle();
  if (error) throw error;
  if (!data) return { already: true, task: r.task };
  await cancelPendingForTask(data.task_id);
  const n = await notifyTaskCreator(
    owner_user_id,
    data,
    `${staff.name} finished: *${data.title}*`,
    { doer: staff.name },
  );
  return { done: true, task: data, creator_notified: !!n?.ok };
}
