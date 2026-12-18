// services/ops/opsNotifyService.js
//
// Team (Operations Assistant) – how we reach a person on WhatsApp on our own
// (new task, reminder, morning list, evening check-in, owner summary).
//
// WhatsApp rule: a normal text message can only be sent to someone who wrote
// to us in the last 24 hours. Outside that window only an approved TEMPLATE
// can be sent. We record every incoming message time on the person's link
// (samvaadik_wa_links.last_inbound_at), so:
//   window open   -> send the full, friendly text
//   window closed -> send the matching ops_* template (short, one line)
//
// Note: Meta usually ACCEPTS a text outside the window and only fails it
// later (webhook error 131047), so we cannot rely on the send error. The
// recorded time is what decides. A link with no recorded time is treated as
// closed (the template always works).
//
// Templates live on the assistant's own WhatsApp account. Button taps come
// back as payloads starting with "OPS:" (see opsButtonService.js).
//
// Phase 6: every message sent here is one the assistant sends ON ITS OWN, so
// it first passes the person's limits (quiet hours, daily cap; see
// opsLimitsService). A message that may not go yet waits as a "held" row in
// ops_reminders and the every-minute job sends it later. Every template sent
// is recorded, so Meta's fee is charged once Meta reports it delivered
// (opsMetaFeeService).

import { supabase } from "../../config/supabase.js";
import {
  sendAssistantTextStrict,
  sendAssistantTemplate,
  sendAssistantImage,
  getSessionMessages,
  saveSessionMessages,
  normalizeWaId,
} from "../samvaadikWaService.js";
import { checkSend } from "./opsLimitsService.js";
import { recordTemplateSend } from "./opsMetaFeeService.js";

// The ops_* templates were approved on Meta as English (US). The language
// code must match exactly or Meta refuses the send.
const TEMPLATE_LANG = process.env.OPS_TEMPLATE_LANG || "en_US";

// One hour of margin so a message is never sent right at the edge.
const WINDOW_MS = 23 * 60 * 60 * 1000;
const PARAM_MAX = 120;

/** Button payloads we put on templates and read back on a tap. */
export const OPS_PAYLOAD = {
  SHOW_TASKS: "OPS:SHOW_TASKS",
  GOT_IT: "OPS:GOT_IT",
  SEND_UPDATE: "OPS:SEND_UPDATE",
  TEAM_TASKS: "OPS:TEAM_TASKS",
  done: (taskId) => (taskId ? `OPS:DONE:${taskId}` : "OPS:DONE"),
  summary: (day) => `OPS:SUMMARY:${day}`,
};

/**
 * The templates (names must match Meta exactly). `text` renders the same
 * words we sent, so the chat history shows what the person really received.
 */
export const OPS_TEMPLATES = {
  ops_task_assigned: {
    text: ([name, from, title, due]) =>
      `Hi ${name}, you have a new task from ${from}: ${title}. Due: ${due}. Reply here if you have any question about it.`,
  },
  ops_daily_tasks: {
    text: ([name, business, summary]) =>
      `Good morning ${name}! Your work at ${business} for today: ${summary}. Tap below to see the full list, or reply with any update.`,
  },
  ops_evening_checkin: {
    text: ([name, business, open]) =>
      `Hi ${name}, how did work go today at ${business}? You still have ${open}. Please reply with a short update on what you finished and anything that is stuck.`,
  },
  ops_reminder: {
    text: ([name, from, what]) =>
      `Hi ${name}, a reminder from ${from}: ${what}. Reply here once it is done or if you need help.`,
  },
  ops_owner_summary: {
    text: ([name, business, done, open, overdue, updated]) =>
      `Hi ${name}, here is today's team summary for ${business}: ${done} tasks done, ${open} still open and ${overdue} overdue. ${updated} of your team sent an update today. Tap below for the details.`,
  },
  // To whoever gave a task, when it is finished (Phase 5).
  ops_task_done: {
    text: ([name, who, title, reply, missing]) =>
      `Hi ${name}, ${who} has finished the task: ${title}. Their reply: ${reply}. Still missing: ${missing}. Tap below to see your team's tasks.`,
  },
  // Same, when the task needed a photo: the photo is the template's header.
  ops_task_done_photo: {
    text: ([name, who, title, note]) =>
      `[photo] Hi ${name}, ${who} has finished the task: ${title} and sent this photo as proof. Their note: ${note}. Tap below to see your team's tasks.`,
  },
  ops_task_escalation: {
    text: ([name, who, title, due]) =>
      `Hi ${name}, ${who} has not finished the task ${title} yet. It was due ${due}. You may want to check with them.`,
  },
};

/**
 * A template variable must be one line: no new lines or tabs, no more than
 * 4 spaces in a row, and never empty (Meta rejects all of these).
 */
export function cleanParam(value) {
  let s = String(value ?? "")
    .replace(/[*_~`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length > PARAM_MAX) s = `${s.slice(0, PARAM_MAX - 1).trim()}…`;
  return s || "-";
}

export function firstName(name) {
  return String(name || "").trim().split(/\s+/)[0] || "there";
}

export function isWindowOpen(lastInboundAt, now = Date.now()) {
  if (!lastInboundAt) return false;
  const t = new Date(lastInboundAt).getTime();
  return Number.isFinite(t) && now - t < WINDOW_MS;
}

async function activeLink(wa_id) {
  const { data, error } = await supabase
    .from("samvaadik_wa_links")
    .select("link_id, last_inbound_at, user_id, role, staff_id, wa_id")
    .eq("wa_id", wa_id)
    .eq("status", "active")
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

/** Adds a message we sent on our own to the person's chat (best effort). */
async function rememberSent(link_id, text) {
  try {
    const history = await getSessionMessages(link_id);
    await saveSessionMessages(link_id, [
      ...history,
      { role: "assistant", content: text, at: new Date().toISOString() },
    ]);
  } catch (err) {
    console.error("[OpsNotify] remember failed:", err.message);
  }
}

/**
 * Keeps a message that may not go now (quiet hours / daily cap) in the queue,
 * to be sent at `until` by the every-minute job (kind "held").
 */
async function holdMessage(link, wa_id, message, until) {
  const { text, template, image } = message;
  const { error } = await supabase.from("ops_reminders").insert({
    owner_user_id: link.user_id,
    staff_id: link.staff_id || null,
    kind: "held",
    remind_at: until,
    held_from: new Date().toISOString(),
    message: String(text || template?.name || "message").slice(0, 300),
    payload: { wa_id, text: text || null, template: template || null, image: image || null },
  });
  if (error) throw error;
}

/**
 * Sends to one WhatsApp number: full text if the 24-hour window is open,
 * otherwise the template. Never throws.
 *
 *   text     : the full message (used when the window is open). Optional:
 *              without it only the template is sent.
 *   template : { name, params: [...], payloads: [...], headerImageId? }.
 *              Optional: without it nothing is sent when the window is closed.
 *   image    : a Meta media id. With the window open the image is sent with
 *              `text` as its caption (instead of a plain text message).
 *
 * Options (Phase 6):
 *   urgent : skip quiet hours and the daily cap (escalations, owner alerts)
 *   queued : the caller is the reminders queue and keeps the row itself; a
 *            message that must wait comes back as { ok:false, held:true, until }
 *            instead of being added to the queue again
 *
 * Returns { ok, via: "text"|"image"|"template", wamid }, { ok:true, held:true,
 * via:"held", until } (waits in the queue) or { ok:false, error }.
 */
export async function reachNumber(
  rawWaId,
  message = {},
  { urgent = false, queued = false } = {},
) {
  const { text, template, image } = message;
  const wa_id = normalizeWaId(rawWaId);
  if (!wa_id) return { ok: false, error: "no phone number" };
  try {
    const link = await activeLink(wa_id);
    if (!link) return { ok: false, error: "not connected on WhatsApp" };

    const limit = await checkSend(link, { urgent });
    if (!limit.allow) {
      if (queued) {
        return { ok: false, held: true, reason: limit.reason, until: limit.until };
      }
      await holdMessage(link, wa_id, message, limit.until);
      console.log(
        `[OpsNotify] held (${limit.reason}) for ${link.staff_id || "owner"} until ${limit.until}`,
      );
      return { ok: true, held: true, via: "held", reason: limit.reason, until: limit.until };
    }

    if (text && isWindowOpen(link.last_inbound_at)) {
      const r = image
        ? await sendAssistantImage(wa_id, image, text)
        : await sendAssistantTextStrict(wa_id, text);
      if (r.ok) {
        await rememberSent(link.link_id, image ? `[photo] ${text}` : text);
        return { ok: true, via: image ? "image" : "text", wamid: r.wamid || null };
      }
      if (!template) return { ok: false, error: r.error, code: r.code };
      // fall through to the template
    }

    if (!template) {
      return {
        ok: false,
        error:
          "WhatsApp only allows a normal message within 24 hours of their last message",
        window_closed: true,
      };
    }

    const def = OPS_TEMPLATES[template.name];
    const params = (template.params || []).map(cleanParam);
    const r = await sendAssistantTemplate(wa_id, template.name, {
      bodyParams: params,
      buttonPayloads: template.payloads || [],
      language: TEMPLATE_LANG,
      headerImageId: template.headerImageId || null,
    });
    if (!r.ok) return { ok: false, error: r.error, code: r.code };
    await recordTemplateSend({
      link,
      wa_id,
      template_name: template.name,
      wamid: r.wamid,
    });
    if (def) await rememberSent(link.link_id, def.text(params));
    return { ok: true, via: "template", wamid: r.wamid || null };
  } catch (err) {
    console.error("[OpsNotify] reachNumber failed:", err);
    return { ok: false, error: err.message };
  }
}

/** Same as reachNumber, for an ops_staff row (must be active). */
export async function reachStaff(staff, message, opts) {
  if (!staff || staff.status === "removed" || staff.status === "invited") {
    return { ok: false, error: "not an active team member" };
  }
  return reachNumber(staff.phone, message, opts);
}

/** The owner's linked WhatsApp numbers (owner role only). */
export async function ownerWaIds(owner_user_id) {
  const { data, error } = await supabase
    .from("samvaadik_wa_links")
    .select("wa_id")
    .eq("user_id", owner_user_id)
    .eq("role", "owner")
    .eq("status", "active");
  if (error) throw error;
  return (data || []).map((r) => r.wa_id);
}

/** Sends to every number the owner linked. ok = at least one went out. */
export async function reachOwner(owner_user_id, message, opts) {
  const ids = await ownerWaIds(owner_user_id);
  if (!ids.length) return { ok: false, error: "owner has no linked WhatsApp" };
  let first = null;
  let lastErr = null;
  for (const id of ids) {
    const r = await reachNumber(id, message, opts);
    if (r.ok && !first) first = r;
    if (!r.ok) lastErr = r;
  }
  return first || lastErr || { ok: false, error: "not sent" };
}
