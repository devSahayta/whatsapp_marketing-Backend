// services/ops/opsButtonService.js
//
// Team (Operations Assistant) – what happens when someone taps a quick-reply
// button on one of our ops_* templates (task list, reminder, check-in,
// owner summary). Every button carries a payload starting with "OPS:" (see
// OPS_PAYLOAD in opsNotifyService.js).
//
// These are fixed replies built from the database: NO AI call, so a tap never
// costs the owner credits. A tap also opens the 24-hour window, so the full
// list can be sent as a normal message right after.

import { supabase } from "../../config/supabase.js";
import { listTasks } from "./opsTaskService.js";
import { markDoneFromButton } from "./opsReminderService.js";
import { summaryData } from "./opsDigestService.js";
import { firstName } from "./opsNotifyService.js";
import { can, DENIED_TEXT, logDenied } from "./opsPermissionService.js";

const LIST_MAX = 15;

/** The OPS: payload of a tapped button, or null for anything else. */
export function opsPayloadOf(message) {
  let p = null;
  if (message?.type === "button") p = message.button?.payload;
  else if (message?.type === "interactive")
    p = message.interactive?.button_reply?.id;
  p = String(p || "");
  return p.startsWith("OPS:") ? p : null;
}

/** What the person tapped, as it should appear in the saved chat. */
export function buttonLabelOf(message) {
  return (
    message?.button?.text ||
    message?.interactive?.button_reply?.title ||
    "(tapped a button)"
  );
}

/** Reply when someone says "done" on a task that needs a photo first. */
export function needsPhotoText(title) {
  return `*${title}* needs a photo. Please send a photo of the finished work here, and I'll mark it done.`;
}

function line(t, i, withPerson = false) {
  const due = t.due
    ? t.due.startsWith("overdue")
      ? ` - ${t.due}`
      : ` - due ${t.due}`
    : "";
  const state = t.status === "in_progress" ? " (in progress)" : "";
  const photo = t.photo_needed ? " - photo needed" : "";
  const who = withPerson ? `${t.assigned_to} - ` : "";
  return `${i + 1}. ${who}*${t.title}*${due}${state}${photo}`;
}

export async function myTasksText(owner_user_id, staff) {
  const tasks = await listTasks(owner_user_id, {
    assignedTo: staff.staff_id,
    limit: 50,
  });
  if (!tasks.length)
    return `You're all caught up, ${firstName(staff.name)}. No open tasks.`;
  const lines = tasks.slice(0, LIST_MAX).map((t, i) => line(t, i));
  if (tasks.length > LIST_MAX)
    lines.push(`...and ${tasks.length - LIST_MAX} more.`);
  return (
    `You have ${tasks.length} open task${tasks.length === 1 ? "" : "s"}:\n${lines.join("\n")}` +
    `\n\nReply *done* when one is finished, or tell me how it's going.`
  );
}

export async function teamTasksText(owner_user_id) {
  const tasks = await listTasks(owner_user_id, { limit: 50 });
  if (!tasks.length) return "Nobody on the team has an open task right now.";
  const lines = tasks.slice(0, LIST_MAX).map((t, i) => line(t, i, true));
  if (tasks.length > LIST_MAX)
    lines.push(`...and ${tasks.length - LIST_MAX} more.`);
  return `${tasks.length} open task${tasks.length === 1 ? "" : "s"} in the team:\n${lines.join("\n")}`;
}

export async function timezoneOf(owner_user_id) {
  const { data } = await supabase
    .from("ops_settings")
    .select("timezone")
    .eq("owner_user_id", owner_user_id)
    .maybeSingle();
  return data?.timezone || "Asia/Kolkata";
}

/**
 * role: "owner" | "manager" | "staff"
 * staff: the ops_staff row (null for the owner)
 * Returns the reply text, or null if the payload isn't one we know.
 */
// A button that needs a permission. The person who tapped is checked here, so
// a forwarded or replayed button never works for someone who may not use it.
// (Add a line here when a new button does something that needs permission.)
export const BUTTON_PERMISSION = {
  PAY_CONFIRM: "payment.confirm",
  RATE_SET: "value.set",
};

export async function handleOpsButton({
  role,
  owner_user_id,
  staff,
  business,
  payload,
}) {
  const [, action, arg] = String(payload).split(":");
  const isTeam = role === "staff" || role === "manager";

  const needs = BUTTON_PERMISSION[action];
  if (needs && role !== "owner" && !can(staff, needs)) {
    await logDenied(
      owner_user_id,
      { role, staff_id: staff?.staff_id },
      needs,
      `button ${action}`,
    );
    return DENIED_TEXT(needs);
  }

  switch (action) {
    case "SHOW_TASKS":
      return isTeam
        ? myTasksText(owner_user_id, staff)
        : teamTasksText(owner_user_id);

    case "TEAM_TASKS":
      return role === "staff"
        ? myTasksText(owner_user_id, staff)
        : teamTasksText(owner_user_id);

    case "GOT_IT":
      return "Great, thanks! Reply *done* when it's finished, or tell me how it's going.";

    case "SEND_UPDATE":
      return "Sure. Type your update here: what you finished today and anything that is stuck.";

    case "DONE": {
      if (!isTeam) return "Noted, thanks.";
      if (!arg) return "Noted, thanks!";
      const r = await markDoneFromButton(owner_user_id, staff, arg);
      if (r.error)
        return "I couldn't find that task any more. Send *my tasks* to see what's open.";
      if (r.already)
        return `*${r.task.title}* is already closed. Nothing more to do.`;
      if (r.needs_photo) return needsPhotoText(r.task.title);
      return (
        `Marked *${r.task.title}* as done.` +
        (r.creator_notified ? " Whoever gave it has been told." : "")
      );
    }

    case "SUMMARY": {
      if (role !== "owner")
        return "Only the business owner gets the team summary.";
      const day = /^\d{4}-\d{2}-\d{2}$/.test(arg || "") ? arg : null;
      const s = await summaryData({
        owner_user_id,
        business,
        timezone: await timezoneOf(owner_user_id),
        day,
      });
      return s.text;
    }

    default:
      return null;
  }
}
