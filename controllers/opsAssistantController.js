// controllers/opsAssistantController.js
//
// What happens on WhatsApp when a TEAM MEMBER (not the account owner) messages
// the Samvaadik assistant number. Phase 1: joining, agreeing (consent) and
// leaving. Tasks, updates and reminders come in later phases.
//
// IMPORTANT: team members are NEVER passed to the marketing assistant. That
// assistant can send campaigns and spend credits using the owner's account, so
// a team member's message must never reach it. Everything here is fixed,
// scripted replies with no AI call and no credit charge.

import {
  sendAssistantWhatsAppText,
  markReadWithTyping,
  getSessionMessages,
  saveSessionMessages,
  clearSession,
} from "../services/samvaadikWaService.js";
import { runOpsAssistant } from "../services/opsAiService.js";
import { alertOwnerTeamPaused } from "../services/opsPausedService.js";
import { fastReplyForTeam } from "../services/opsFastReplyService.js";
import {
  opsPayloadOf,
  buttonLabelOf,
  handleOpsButton,
} from "../services/opsButtonService.js";
import { isOpsEnabled } from "../services/opsSettingsService.js";
import {
  getStaffById,
  getBusinessName,
  recordConsent,
  removeStaffMember,
} from "../services/opsService.js";

const YES_RE =
  /^\s*(yes|y|yeah|yep|ok|okay|i agree|agree|agreed|sure|haan|han|ha)\s*[.!]?\s*$/i;
const NO_RE = /^\s*(no|n|nope|no thanks|dont|don't|do not)\s*[.!]?\s*$/i;
const RESET_RE = /^\s*(reset|new chat|start over|clear)\s*[.!]?\s*$/i;
const STOP_RE =
  /^\s*(stop|leave|opt ?out|unsubscribe|remove me|leave team)\s*[.!]?\s*$/i;

function textOf(message) {
  if (message.type === "text") return message.text?.body?.trim() || "";
  if (message.type === "button") {
    return message.button?.text || message.button?.payload || "";
  }
  if (message.type === "interactive") {
    return (
      message.interactive?.button_reply?.title ||
      message.interactive?.list_reply?.title ||
      ""
    );
  }
  return null; // audio, image, document, ... (not supported yet)
}

export function consentMessage(name, businessName) {
  return (
    `Hi ${name}! ${businessName} has added you to their team on Samvaadik, a work assistant on WhatsApp.\n\n` +
    `It will be used to send you tasks and to collect your daily work updates. ` +
    `Your owner and managers at ${businessName} can see the updates you send here.\n\n` +
    `Reply *YES* to agree, or *NO* if you don't want this. ` +
    `You can send *STOP* at any time to leave.`
  );
}

/**
 * Called right after a team member's invite code was accepted. Sends the
 * consent request (first time) or a welcome-back (already agreed earlier).
 */
export async function onTeamMemberLinked(result, from) {
  const staff = await getStaffById(result.staff_id);
  if (!staff || staff.status === "removed") {
    await sendAssistantWhatsAppText(
      from,
      "Sorry, this invite is no longer valid. Please ask your manager to send a new one.",
    );
    return;
  }
  const business = await getBusinessName(result.user_id);
  if (staff.status === "invited") {
    await sendAssistantWhatsAppText(from, consentMessage(staff.name, business));
  } else {
    await sendAssistantWhatsAppText(
      from,
      `Welcome back ${staff.name}! You're connected to ${business} on Samvaadik again.`,
    );
  }
}

/** Plain-language messages for a team invite that could not be accepted. */
export function teamInviteProblem(error) {
  const reason =
    {
      NOT_FOUND: "That invite code doesn't match any invite.",
      ALREADY_USED: "That invite has already been used.",
      EXPIRED: "That invite has expired.",
      EMPTY_CODE: "That invite code looks empty.",
      OPS_OFF:
        "The team feature isn't switched on for this business right now.",
      STAFF_NOT_FOUND: "This invite is no longer valid.",
      WRONG_NUMBER:
        "This invite was made for a different phone number. Please open it from the number your manager added.",
      ALREADY_LINKED:
        "This WhatsApp number is already connected to a Samvaadik account.",
    }[error] || "That invite isn't valid.";
  return `${reason} Please ask your manager to send you a new invite.`;
}

/**
 * Any message from someone whose WhatsApp link is a team link. Never throws
 * to the caller for normal problems; the caller also has a last-resort guard.
 */
const IDLE_RESET_MS = 6 * 60 * 60 * 1000; // a quiet chat starts fresh after 6 hours
const MODEL_HISTORY = 10; // lines the model gets (the stored chat can be longer)

function freshHistory(stored) {
  const list = Array.isArray(stored) ? stored : [];
  const lastAt = [...list].reverse().find((m) => m?.at)?.at;
  if (lastAt && Date.now() - new Date(lastAt).getTime() > IDLE_RESET_MS)
    return [];
  return list.slice(-MODEL_HISTORY);
}

export async function handleTeamMemberMessage(link, from, message) {
  await markReadWithTyping(message.id);

  const staff = await getStaffById(link.staff_id);
  if (!staff || staff.status === "removed") {
    // They were removed (or the staff record is gone): close the link.
    if (staff?.staff_id) await removeStaffMember(staff.staff_id);
    await sendAssistantWhatsAppText(
      from,
      "You're no longer part of a team on Samvaadik. If this is a mistake, ask your manager to invite you again.",
    );
    return;
  }

  if (!(await isOpsEnabled(link.user_id))) {
    await sendAssistantWhatsAppText(
      from,
      "The team feature is switched off right now. Please check with your manager.",
    );
    return;
  }

  const business = await getBusinessName(link.user_id);
  const text = textOf(message);

  if (text === null) {
    await sendAssistantWhatsAppText(
      from,
      "I can only read text messages here for now. Voice notes will be supported soon.",
    );
    return;
  }

  // STOP works at any time, whether or not they have agreed yet.
  if (STOP_RE.test(text)) {
    await removeStaffMember(staff.staff_id);
    await sendAssistantWhatsAppText(
      from,
      `You've been removed from ${business}'s team on Samvaadik. You won't get any more messages. ` +
        `If you want to rejoin, ask your manager for a new invite.`,
    );
    return;
  }

  if (staff.status === "invited") {
    if (YES_RE.test(text)) {
      await recordConsent(staff.staff_id);
      await sendAssistantWhatsAppText(
        from,
        `Thank you ${staff.name}! You're now part of ${business}'s team on Samvaadik.\n\n` +
          `Soon you'll get your tasks here and can send your daily work updates. ` +
          `Send *STOP* any time to leave.`,
      );
      return;
    }
    if (NO_RE.test(text)) {
      await removeStaffMember(staff.staff_id);
      await sendAssistantWhatsAppText(
        from,
        `No problem. You haven't been added and you won't get any more messages. ` +
          `If this was a mistake, ask your manager to invite you again.`,
      );
      return;
    }
    // Anything else: ask again, clearly.
    await sendAssistantWhatsAppText(from, consentMessage(staff.name, business));
    return;
  }

  // A tap on one of our template buttons (task list, reminder, check-in):
  // a fixed reply from the database, no AI and no credits.
  const payload = opsPayloadOf(message);
  if (payload) {
    const stored = await getSessionMessages(link.link_id);
    if (message.id && stored.some((m) => m.wamid === message.id)) return;
    const reply = await handleOpsButton({
      role: staff.role === "manager" ? "manager" : "staff",
      owner_user_id: link.user_id,
      staff,
      business,
      payload,
    });
    if (reply) {
      await sendAssistantWhatsAppText(from, reply);
      const at = new Date().toISOString();
      await saveSessionMessages(link.link_id, [
        ...freshHistory(stored),
        { role: "user", content: buttonLabelOf(message), wamid: message.id || null, at },
        { role: "assistant", content: reply, at },
      ]);
      return;
    }
  }

  // Active member: the Team assistant (AI) takes it from here.
  if (RESET_RE.test(text)) {
    await clearSession(link.link_id);
    await sendAssistantWhatsAppText(
      from,
      "Started a fresh chat. What can I help with?",
    );
    return;
  }
  if (!text) {
    await sendAssistantWhatsAppText(from, "Could you say that again as text?");
    return;
  }

  const stored = await getSessionMessages(link.link_id);
  // Meta can deliver the same message twice; never run (or charge) it twice.
  if (message.id && stored.some((m) => m.wamid === message.id)) return;

  // A chat that has been quiet for hours starts fresh (old lines only cause
  // confusion; LIVE DATA gives the assistant what it needs). Within a chat,
  // only the most recent lines go to the model.
  const history = freshHistory(stored);

  // Simple words ("tasks", "done 2", "ho gaya 2") are answered from the
  // database without the AI: instant, and no credits.
  const fast = await fastReplyForTeam({
    owner_user_id: link.user_id,
    staff,
    role: staff.role === "manager" ? "manager" : "staff",
    history,
    text,
  });
  if (fast) {
    console.log(`[OpsFast] staff=${staff.staff_id} "${text.slice(0, 30)}" answered without AI`);
    await sendAssistantWhatsAppText(from, fast);
    const at = new Date().toISOString();
    await saveSessionMessages(link.link_id, [
      ...history,
      { role: "user", content: text, wamid: message.id || null, at },
      { role: "assistant", content: fast, at },
    ]);
    return;
  }

  const withUser = [
    ...history,
    {
      role: "user",
      content: text,
      wamid: message.id || null,
      at: new Date().toISOString(),
    },
  ];
  await saveSessionMessages(link.link_id, withUser);

  const result = await runOpsAssistant({
    owner_user_id: link.user_id,
    actor: {
      staff_id: staff.staff_id,
      role: staff.role === "manager" ? "manager" : "staff",
      name: staff.name,
    },
    businessName: business,
    history: withUser,
  });

  await sendAssistantWhatsAppText(from, result.text);
  if (result.paused) {
    // Out of credits: tell the owner too (dashboard + WhatsApp, once per 12h).
    await alertOwnerTeamPaused({
      owner_user_id: link.user_id,
      staffName: staff.name,
    });
  }
  if (!result.paused) {
    // The saved chat keeps a short record of what was REALLY done (not shown
    // to the person), so the AI never has to guess from its own wording.
    const record = result.actions?.length
      ? `\n\n[system record: ${result.actions.join("; ")}]`
      : "";
    await saveSessionMessages(link.link_id, [
      ...withUser,
      {
        role: "assistant",
        content: result.text + record,
        at: new Date().toISOString(),
      },
    ]);
  }
}
