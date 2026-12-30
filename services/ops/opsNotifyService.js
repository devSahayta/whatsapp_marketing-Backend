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
//
// Phase 8: a business may use its OWN WhatsApp number for the team. Each
// person is reached on the number their business's team uses now; someone
// who was asked to move but hasn't replied YES yet is still reached on the
// shared number. On an own number, a template Meta hasn't approved yet means
// the message waits in ops_outbox (the owner is told once a day).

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
import {
  SHARED_CHANNEL_ID,
  sharedChannel,
  getTeamChannel,
  hydrate,
  forgetChannel,
} from "./opsChannelService.js";
import { templateReady } from "./opsTemplateRegistryService.js";
import { addToOutbox, waitingRows, markOutbox } from "./opsOutboxService.js";
import { isWindowOpen } from "./opsWindowRule.js";
export { isWindowOpen };

// The ops_* templates were approved on Meta as English (US). The language
// code must match exactly or Meta refuses the send.
const TEMPLATE_LANG = process.env.OPS_TEMPLATE_LANG || "en_US";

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
  // Phase 8: sent from a business's own number when the team moves to it.
  ops_channel_switch: {
    text: ([name, business]) =>
      `Namaste ${name}! The ${business} team assistant is now on this number. Reply YES to continue here, or STOP to leave the team.`,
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

const LINK_FIELDS = "link_id, last_inbound_at, user_id, role, staff_id, wa_id, channel_id";

async function activeLinkOn(channel_id, wa_id, owner_user_id = null) {
  let q = supabase
    .from("samvaadik_wa_links")
    .select(LINK_FIELDS)
    .eq("wa_id", wa_id)
    .eq("channel_id", channel_id)
    .eq("status", "active");
  if (owner_user_id) q = q.eq("user_id", owner_user_id);
  const { data, error } = await q.maybeSingle();
  if (error) throw error;
  return data || null;
}

/**
 * Phase 8: the link (and number) to reach this person on.
 *   - the business's own number, when its team is live there and the person
 *     has said YES on it
 *   - otherwise the shared Samvaadik number
 * Without owner_user_id (old callers) only the shared number is used.
 */
export async function routeFor(wa_id, owner_user_id = null) {
  if (owner_user_id) {
    const team = await getTeamChannel(owner_user_id);
    if (!team.isShared) {
      const link = await activeLinkOn(team.channel_id, wa_id, owner_user_id);
      if (link) return { link, channel: team };
    }
  }
  const link = await activeLinkOn(SHARED_CHANNEL_ID, wa_id, owner_user_id);
  return link ? { link, channel: sharedChannel() } : null;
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
  // the image is a media id of one number; it is re-checked when sent
  const { text, template, image } = message;
  const { error } = await supabase.from("ops_reminders").insert({
    owner_user_id: link.user_id,
    staff_id: link.staff_id || null,
    kind: "held",
    remind_at: until,
    held_from: new Date().toISOString(),
    message: String(text || template?.name || "message").slice(0, 300),
    payload: {
      wa_id,
      text: text || null,
      template: template || null,
      image: image || null,
      imageChannelId: message.imageChannelId || null,
    },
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
  { urgent = false, queued = false, owner_user_id = null } = {},
) {
  const { text, template } = message;
  let { image } = message;
  const wa_id = normalizeWaId(rawWaId);
  if (!wa_id) return { ok: false, error: "no phone number" };
  try {
    const route = await routeFor(wa_id, owner_user_id);
    if (!route) return { ok: false, error: "not connected on WhatsApp" };
    const { link, channel } = route;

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

    // A photo is a Meta media id of the number it was uploaded to. If this
    // person is reached on another number, send without it.
    let headerImageId = template?.headerImageId || null;
    if ((image || headerImageId) && message.imageChannelId && message.imageChannelId !== channel.channel_id) {
      image = null;
      headerImageId = null;
    }

    if (text && isWindowOpen(link.last_inbound_at)) {
      const r = image
        ? await sendAssistantImage(wa_id, image, text, channel)
        : await sendAssistantTextStrict(wa_id, text, channel);
      if (r.ok) {
        await rememberSent(link.link_id, image ? `[photo] ${text}` : text);
        return { ok: true, via: image ? "image" : "text", wamid: r.wamid || null };
      }
      await noteTokenProblem(channel, r);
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

    let tpl = template;
    if (template.headerImageId && !headerImageId) {
      // the photo can't go on this number: the plain "task done" template instead
      tpl = photoFallback(template);
      if (!tpl) return { ok: false, error: "photo not available on this number" };
    }
    const def = OPS_TEMPLATES[tpl.name];
    const params = (tpl.params || []).map(cleanParam);

    // Phase 8: on the business's own number the template must be approved there.
    if (!(await templateReady(channel, tpl.name))) {
      await addToOutbox({
        owner_user_id: link.user_id,
        channel_id: channel.channel_id,
        staff_id: link.staff_id || null,
        wa_id,
        template: { ...tpl, params, headerImageId },
        text_twin: def ? def.text(params) : null,
      });
      await tellOwnerWaiting(channel, tpl.name);
      return { ok: true, via: "outbox", waiting: true };
    }

    const r = await sendAssistantTemplate(wa_id, tpl.name, {
      bodyParams: params,
      buttonPayloads: tpl.payloads || [],
      language: TEMPLATE_LANG,
      headerImageId,
      channel,
    });
    if (!r.ok) {
      await noteTokenProblem(channel, r);
      return { ok: false, error: r.error, code: r.code };
    }
    await recordTemplateSend({
      link,
      wa_id,
      template_name: tpl.name,
      wamid: r.wamid,
      channel,
    });
    if (def) await rememberSent(link.link_id, def.text(params));
    return { ok: true, via: "template", wamid: r.wamid || null };
  } catch (err) {
    console.error("[OpsNotify] reachNumber failed:", err);
    return { ok: false, error: err.message };
  }
}

/** ops_task_done_photo without its photo = ops_task_done. */
function photoFallback(template) {
  if (template.name !== "ops_task_done_photo") return null;
  const [name, who, title, note] = template.params || [];
  return {
    name: "ops_task_done",
    params: [name, who, title, note || "no note", "nothing"],
    payloads: template.payloads || [],
  };
}

/**
 * Meta error 190 = the business's access token no longer works. On an own
 * number that means nobody can be reached there: the team goes back to the
 * shared number (opsChannelSwitchService) and the owner is told.
 */
async function noteTokenProblem(channel, r) {
  if (channel.isShared || Number(r?.code) !== 190) return;
  try {
    const { autoSwitchBack } = await import("./opsChannelSwitchService.js");
    await autoSwitchBack(channel.owner_user_id, "token");
  } catch (err) {
    console.error("[OpsNotify] could not switch back after a token error:", err);
  }
}

const OWNER_TOLD_MS = 24 * 60 * 60 * 1000;

/** Tells the owner (once a day) that team messages wait for a template. */
async function tellOwnerWaiting(channel, templateName) {
  try {
    const last = channel.owner_told_at ? new Date(channel.owner_told_at).getTime() : 0;
    if (Date.now() - last < OWNER_TOLD_MS) return;
    const now = new Date().toISOString();
    const { data } = await supabase
      .from("ops_channels")
      .update({ owner_told_at: now })
      .eq("channel_id", channel.channel_id)
      .or(`owner_told_at.is.null,owner_told_at.lt.${new Date(Date.now() - OWNER_TOLD_MS).toISOString()}`)
      .select("channel_id");
    if (!data?.length) return; // told already (another server got there first)
    forgetChannel(channel.owner_user_id);
    await reachOwner(
      channel.owner_user_id,
      {
        text:
          `Some team messages are waiting: WhatsApp has not approved the "${templateName}" message on your number yet. ` +
          `They go out as soon as it is approved (or are dropped after 48 hours). See Team > Settings > WhatsApp number.`,
      },
      { urgent: true },
    );
  } catch (err) {
    console.error("[OpsNotify] could not tell the owner about waiting messages:", err.message);
  }
}

/**
 * Every minute (opsReminderService's job): sends waiting messages whose
 * template is now approved, drops the ones older than 48 hours.
 * Returns { sent, expired, cancelled }.
 */
export async function flushOutbox() {
  const out = { sent: 0, expired: 0, cancelled: 0 };
  let rows;
  try {
    rows = await waitingRows(100);
  } catch (err) {
    // e.g. the Phase 8 SQL has not run yet
    return { ...out, skipped: err.message };
  }
  const channels = new Map();
  for (const row of rows) {
    if (new Date(row.expires_at).getTime() < Date.now()) {
      await markOutbox(row.outbox_id, { status: "expired" });
      out.expired += 1;
      continue;
    }
    if (!channels.has(row.channel_id)) {
      const { data } = await supabase
        .from("ops_channels")
        .select("*")
        .eq("channel_id", row.channel_id)
        .maybeSingle();
      channels.set(row.channel_id, data ? await hydrate(data) : null);
    }
    const channel = channels.get(row.channel_id);
    const team = await getTeamChannel(row.owner_user_id);
    if (!channel || team.channel_id !== row.channel_id) {
      await markOutbox(row.outbox_id, { status: "cancelled", last_error: "the team moved to another number" });
      out.cancelled += 1;
      continue;
    }
    if (!(await templateReady(channel, row.template_key))) continue;
    const link = await activeLinkOn(row.channel_id, row.wa_id, row.owner_user_id);
    if (!link) {
      await markOutbox(row.outbox_id, { status: "cancelled", last_error: "not connected any more" });
      out.cancelled += 1;
      continue;
    }
    const r = await sendAssistantTemplate(row.wa_id, row.template_key, {
      bodyParams: row.params || [],
      buttonPayloads: row.payloads || [],
      language: TEMPLATE_LANG,
      headerImageId: row.header_image_id || null,
      channel,
    });
    if (!r.ok) {
      await markOutbox(row.outbox_id, {
        attempts: (row.attempts || 0) + 1,
        last_error: String(r.error || "").slice(0, 300),
        ...((row.attempts || 0) >= 4 ? { status: "failed" } : {}),
      });
      continue;
    }
    await markOutbox(row.outbox_id, { status: "sent", sent_at: new Date().toISOString(), wamid: r.wamid || null });
    await recordTemplateSend({ link, wa_id: row.wa_id, template_name: row.template_key, wamid: r.wamid, channel });
    if (row.text_twin) await rememberSent(link.link_id, row.text_twin);
    out.sent += 1;
  }
  return out;
}

/** Same as reachNumber, for an ops_staff row (must be active). */
export async function reachStaff(staff, message, opts = {}) {
  if (!staff || staff.status === "removed" || staff.status === "invited") {
    return { ok: false, error: "not an active team member" };
  }
  // Phase 8: the business decides which number the person is reached on.
  let owner_user_id = staff.owner_user_id || opts.owner_user_id || null;
  if (!owner_user_id && staff.staff_id) {
    const { data } = await supabase
      .from("ops_staff")
      .select("owner_user_id")
      .eq("staff_id", staff.staff_id)
      .maybeSingle();
    owner_user_id = data?.owner_user_id || null;
  }
  return reachNumber(staff.phone, message, { ...opts, owner_user_id });
}

/**
 * The owner's linked WhatsApp numbers (owner role only). Phase 8: the ones on
 * the business's own number once the owner moved there, otherwise the ones on
 * the shared number.
 */
export async function ownerWaIds(owner_user_id) {
  const team = await getTeamChannel(owner_user_id);
  const ids = async (channel_id) => {
    const { data, error } = await supabase
      .from("samvaadik_wa_links")
      .select("wa_id")
      .eq("user_id", owner_user_id)
      .eq("role", "owner")
      .eq("channel_id", channel_id)
      .eq("status", "active");
    if (error) throw error;
    return (data || []).map((r) => r.wa_id);
  };
  if (!team.isShared) {
    const own = await ids(team.channel_id);
    if (own.length) return own;
  }
  return ids(SHARED_CHANNEL_ID);
}

/** Sends to every number the owner linked. ok = at least one went out. */
export async function reachOwner(owner_user_id, message, opts) {
  const ids = await ownerWaIds(owner_user_id);
  if (!ids.length) return { ok: false, error: "owner has no linked WhatsApp" };
  let first = null;
  let lastErr = null;
  for (const id of ids) {
    const r = await reachNumber(id, message, { ...opts, owner_user_id });
    if (r.ok && !first) first = r;
    if (!r.ok) lastErr = r;
  }
  return first || lastErr || { ok: false, error: "not sent" };
}
