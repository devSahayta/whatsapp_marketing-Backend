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
  getPendingAction,
  getMediaAttachment,
} from "../services/samvaadikWaService.js";
import { runOpsAssistant } from "../services/ops/opsAiService.js";
import { alertOwnerTeamPaused } from "../services/ops/opsPausedService.js";
import {
  fastReplyForTeam,
  matchFastCommand,
  normalizeCommand,
} from "../services/ops/opsFastReplyService.js";
import { listTasks } from "../services/ops/opsTaskService.js";
import {
  imageOf,
  handleTeamPhoto,
  resolvePendingPhoto,
  photoChatLine,
} from "../services/ops/opsPhotoService.js";
import {
  activeRunForStaff,
  advanceChecklistRun,
} from "../services/ops/opsChecklistService.js";
import { getOpsBalance } from "../services/ops/opsBillingService.js";
import {
  transcribeWhatsAppAudio,
  voiceFailureMessage,
  VoiceError,
} from "../services/voiceTranscribeService.js";
import {
  opsPayloadOf,
  buttonLabelOf,
  handleOpsButton,
} from "../services/ops/opsButtonService.js";
import { isOpsEnabled } from "../services/ops/opsSettingsService.js";
import { isFeatureOn } from "../services/ops/opsFeatureService.js";
import {
  getStaffById,
  getBusinessName,
  recordConsent,
  removeStaffMember,
} from "../services/ops/opsService.js";

const YES_RE =
  /^\s*(yes|y|yeah|yep|ok|okay|i agree|agree|agreed|sure|haan|han|ha)\s*[.!]?\s*$/i;
const NO_RE = /^\s*(no|n|nope|no thanks|dont|don't|do not)\s*[.!]?\s*$/i;
const RESET_RE = /^\s*(reset|new chat|start over|clear)\s*[.!]?\s*$/i;
const STOP_RE =
  /^\s*(stop|leave|opt ?out|unsubscribe|remove me|leave team)\s*[.!]?\s*$/i;

// Phase 2: a checklist step reply is always a BARE "done" or "skip" — never
// with a number attached. That is what keeps it from ever colliding with
// the existing "done 2" / "2 done" fast-reply command in
// opsFastReplyService.js, whose regex always requires a digit.
const CHECKLIST_DONE_RE =
  /^\s*(done|ho gaya|ho gya|hogaya|hogya|ho gyi|ho gayi|complete|completed|finished|finish|khatam|kar diya|kr diya)\s*[.!]?\s*$/i;
const CHECKLIST_SKIP_RE =
  /^\s*(skip|skip this|skip it|chhod do|chod do|baad mein|later)\s*[.!]?\s*$/i;

/**
 * If this person has an active checklist run, a bare "done"/"skip" moves it
 * to the next step — straight from the database, no AI, no credits. Returns
 * null for everything else (including a stale/already-answered step), so
 * the caller falls through to the normal fast-reply/AI path unchanged.
 */
async function checklistStepReply({ owner_user_id, staff, text }) {
  const active = await activeRunForStaff(owner_user_id, staff.staff_id);
  if (!active) return null;

  let result;
  if (CHECKLIST_DONE_RE.test(text)) result = "done";
  else if (CHECKLIST_SKIP_RE.test(text)) result = "skip";
  else return null; // anything else here is a normal chat message

  const outcome = await advanceChecklistRun(active.run.run_id, {
    stepIndex: active.run.step_index,
    result,
  });
  if (!outcome) return null; // stale reply; let the normal path handle it

  if (outcome.finished) {
    return (
      `Nice, that's the last step of *${active.checklist?.name || "the checklist"}* ` +
      `for *${active.task?.title || "the task"}*. Reply *done* on the task itself when it's fully finished.`
    );
  }
  return `Step ${outcome.step_number} of ${outcome.step_count}: ${outcome.next_step}\n\nReply *done* or *skip*.`;
}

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
  return null; // audio, image, document, ... (handled separately or not supported)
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
export function teamInviteProblem(error, info = {}) {
  // Phase 8: the business's team uses another number now
  if (error === "WRONG_CHANNEL") {
    return (
      `Your team uses another WhatsApp number now: ${info.number}. ` +
      (info.wa_me_link
        ? `Tap this link and press Send: ${info.wa_me_link}`
        : "Please send your invite code to that number.")
    );
  }
  const reason =
    {
      NOT_FOUND: "That invite code doesn't match any invite.",
      ALREADY_USED: "That invite has already been used.",
      EXPIRED: "That invite has expired.",
      EMPTY_CODE: "That invite code looks empty.",
      OPS_OFF:
        "The team feature isn't switched on for this business right now.",
      STAFF_NOT_FOUND: "This invite is no longer valid.",
      OWNER_NEEDS_MANAGER:
        "This is the owner's number, so it can only join the team as a manager. Change the role to Manager on the Team page first.",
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

// A spoken "yes" confirms what the assistant just asked (e.g. a voice assignment).
const AFFIRM_RE =
  /^\s*(yes|yeah|yep|yup|ya|haan|haa|han|ok|okay|sure|correct|right|confirm|confirmed|do it|go ahead|seri|aam|हाँ|हां|जी|ठीक है|ஆம்|சரி)[\s.!,]*(please)?[\s.!]*$/i;
const VOICE_BURST_LIMIT = 8; // voice notes per person in 10 minutes
const VOICE_BURST_WINDOW_MS = 10 * 60 * 1000;
const inFlightVoice = new Set(); // wamids being processed right now (this server instance)

const clip = (t, n = 240) =>
  t.length > n ? `${t.slice(0, n).trimEnd()}...` : t;
const pausedText = (business) =>
  `The team assistant is paused right now. Please ask ${business} to top up Samvaadik credits.`;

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
  const isVoice = message.type === "audio";
  const image = imageOf(message); // photo proof (Phase 3 of the next plan)
  // A voice note and a photo are read further below.
  const text = isVoice || image ? "" : textOf(message);

  if (text === null) {
    await sendAssistantWhatsAppText(
      from,
      "I can read text, voice notes and photos here. Could you send that as text or a voice note?",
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
  const payload = isVoice ? null : opsPayloadOf(message);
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
        {
          role: "user",
          content: buttonLabelOf(message),
          wamid: message.id || null,
          at,
        },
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
  if (isVoice) {
    await handleVoiceNote(link, from, message, staff, business);
    return;
  }
  if (image) {
    // Phase 6: the owner can switch photo proof off for the business.
    if (!(await isFeatureOn(link.user_id, "photo_proof"))) {
      await sendAssistantWhatsAppText(
        from,
        "Photos are not used for tasks here. Please send your update as a message.",
      );
      return;
    }
    await handlePhoto(link, from, message, staff, business);
    return;
  }

  // The answer to "Which task is this photo for?" ("2"): no AI.
  if (text) {
    const picked = await resolvePendingPhoto({ link, staff, text });
    if (picked) {
      await finishPhotoTurn({
        link,
        from,
        staff,
        business,
        result: picked,
        userLine: text,
        wamid: message.id,
      });
      return;
    }
  }
  if (!text) {
    await sendAssistantWhatsAppText(from, "Could you say that again as text?");
    return;
  }

  const stored = await getSessionMessages(link.link_id);
  // Meta can deliver the same message twice; never run (or charge) it twice.
  if (message.id && stored.some((m) => m.wamid === message.id)) return;

  await converse({
    link,
    from,
    staff,
    business,
    stored,
    text,
    wamid: message.id,
  });
}

/**
 * For a number that is owner AND manager. Decides whether this message is
 * something only the team side can answer (voice note, proof photo, their own
 * task list, "done 2", a checklist step, a task button). If so it is handled
 * here and true is returned. Everything else returns false and goes to the
 * owner's assistant, which has the campaign tools and the team tools.
 */
export async function handleOwnerAsMember(link, from, message) {
  if (link.role !== "owner" || !link.staff_id) return false;
  if (!(await isOpsEnabled(link.user_id))) return false;
  const staff = await getStaffById(link.staff_id);
  if (!staff || staff.status !== "active") return false;

  const asTeam = async () => {
    await handleTeamMemberMessage(link, from, message);
    return true;
  };

  if (message.type === "audio") return asTeam();

  const payload = opsPayloadOf(message);
  if (payload) return payload.startsWith("OPS:SUMMARY") ? false : asTeam();

  // Something on the marketing side is waiting for an answer: leave it alone.
  if (await getPendingAction(link.link_id)) return false;

  if (imageOf(message)) {
    // A photo is proof only if one of their open tasks asks for a photo;
    // otherwise it is a template image, as before.
    const open = await listTasks(link.user_id, {
      assignedTo: staff.staff_id,
      limit: 50,
    });
    return open.some((t) => t.photo_needed) ? asTeam() : false;
  }

  if (message.type !== "text") return false;
  const text = message.text?.body?.trim() || "";
  if (!text) return false;

  const waiting = await getMediaAttachment(link.link_id);
  if (waiting?.kind === "ops_photo" && /^\D{0,8}\d{1,2}\D{0,12}$/.test(text))
    return asTeam();

  const cmd = matchFastCommand(text);
  if (cmd?.kind === "done") return asTeam();
  if (
    cmd?.kind === "my_tasks" &&
    /^(show )?(my|mere|mera|meri)\b|^aaj ka kaam$/.test(normalizeCommand(text))
  )
    return asTeam();

  if (CHECKLIST_DONE_RE.test(text) || CHECKLIST_SKIP_RE.test(text)) {
    if (await activeRunForStaff(link.user_id, staff.staff_id)) return asTeam();
  }
  return false;
}

/**
 * One turn with the Team assistant for a message that is already text (typed,
 * or a transcribed voice note). `voice` is set only for voice notes.
 */
async function converse({
  link,
  from,
  staff,
  business,
  stored,
  text,
  wamid,
  voice = null,
  skipFast = false,
}) {
  // A chat that has been quiet for hours starts fresh (old lines only cause
  // confusion; LIVE DATA gives the assistant what it needs). Within a chat,
  // only the most recent lines go to the model.
  const history = freshHistory(stored);

  // Phase 2: if this person has an active checklist run, a bare "done" or
  // "skip" advances it, straight from the database — checked BEFORE the
  // normal fast-reply/AI path, and only when there's an active run at all,
  // so it never changes behaviour for anyone not using a checklist. Not for
  // voice notes, same as the fast replies below.
  const checklistReply =
    voice || skipFast || !(await isFeatureOn(link.user_id, "checklists"))
      ? null
      : await checklistStepReply({ owner_user_id: link.user_id, staff, text });
  if (checklistReply) {
    console.log(
      `[OpsChecklist] staff=${staff.staff_id} step reply answered without AI`,
    );
    await sendAssistantWhatsAppText(from, checklistReply);
    const at = new Date().toISOString();
    await saveSessionMessages(link.link_id, [
      ...history,
      { role: "user", content: text, wamid: wamid || null, at },
      { role: "assistant", content: checklistReply, at },
    ]);
    return;
  }

  // Simple typed words ("tasks", "done 2", "ho gaya 2") are answered from
  // the database without the AI: instant, and no credits. Not for voice
  // notes: those go through the AI, which shows "Heard: ..." first, asks for
  // a "yes" when needed, and charges the speech-to-text.
  const fast =
    voice || skipFast
      ? null
      : await fastReplyForTeam({
          owner_user_id: link.user_id,
          staff,
          role: staff.role === "manager" ? "manager" : "staff",
          history,
          text,
        });
  if (fast) {
    console.log(
      `[OpsFast] staff=${staff.staff_id} "${text.slice(0, 30)}" answered without AI`,
    );
    await sendAssistantWhatsAppText(from, fast);
    const at = new Date().toISOString();
    await saveSessionMessages(link.link_id, [
      ...history,
      { role: "user", content: text, wamid: wamid || null, at },
      { role: "assistant", content: fast, at },
    ]);
    return;
  }

  const withUser = [
    ...history,
    {
      role: "user",
      content: text,
      wamid: wamid || null,
      at: new Date().toISOString(),
      ...(voice ? { voice: true } : {}),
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
    voice: voice ? { ...voice, confirms: AFFIRM_RE.test(text) } : null,
  });

  // For a voice note, the person first sees what was heard (so a mistake is
  // obvious), then the answer.
  const reply =
    voice && !result.paused
      ? `_Heard: "${clip(text)}"_\n\n${result.text}`
      : result.text;
  await sendAssistantWhatsAppText(from, reply);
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

/** A photo from an active team member: photo proof for one of their tasks. */
async function handlePhoto(link, from, message, staff, business) {
  const stored = await getSessionMessages(link.link_id);
  if (message.id && stored.some((m) => m.wamid === message.id)) return;
  let result;
  try {
    result = await handleTeamPhoto({ link, staff, message });
  } catch (err) {
    console.error("[OpsPhoto] photo failed:", err);
    result = {
      reply: "Sorry, I couldn't save that photo. Please send it again.",
    };
  }
  await finishPhotoTurn({
    link,
    from,
    staff,
    business,
    result,
    userLine: photoChatLine(imageOf(message)?.caption),
    wamid: message.id,
  });
}

/**
 * Sends the outcome of a photo step: a fixed reply (no AI), or a turn with
 * the AI when there is a note to read or instructions to check.
 */
async function finishPhotoTurn({
  link,
  from,
  staff,
  business,
  result,
  userLine,
  wamid,
}) {
  if (!result || result.ignore) return;
  const stored = await getSessionMessages(link.link_id);
  if (result.aiText) {
    await converse({
      link,
      from,
      staff,
      business,
      stored,
      text: result.aiText,
      wamid,
      skipFast: true,
    });
    return;
  }
  await sendAssistantWhatsAppText(from, result.reply);
  const at = new Date().toISOString();
  await saveSessionMessages(link.link_id, [
    ...freshHistory(stored),
    { role: "user", content: userLine, wamid: wamid || null, at },
    { role: "assistant", content: result.reply, at },
  ]);
}

/** A voice note from an active team member: transcribe, then talk like text. */
async function handleVoiceNote(link, from, message, staff, business) {
  const wamid = message.id || null;
  if (wamid && inFlightVoice.has(wamid)) return; // same delivery arrived twice at once
  if (wamid) inFlightVoice.add(wamid);
  try {
    const stored = await getSessionMessages(link.link_id);
    if (wamid && stored.some((m) => m.wamid === wamid)) return;

    // Too many voice notes in a few minutes: ask them to slow down.
    const recent = stored.filter(
      (m) =>
        m.voice &&
        m.at &&
        Date.now() - new Date(m.at).getTime() < VOICE_BURST_WINDOW_MS,
    );
    if (recent.length >= VOICE_BURST_LIMIT) {
      await sendAssistantWhatsAppText(
        from,
        "That's a lot of voice notes at once. Please give me a minute, or type your message.",
      );
      return;
    }

    // Don't download or transcribe anything if the owner has no credits left.
    if ((await getOpsBalance(link.user_id)) < 1) {
      await sendAssistantWhatsAppText(from, pausedText(business));
      await alertOwnerTeamPaused({
        owner_user_id: link.user_id,
        staffName: staff.name,
      });
      return;
    }

    let heard;
    try {
      heard = await transcribeWhatsAppAudio(message);
    } catch (err) {
      const reason = err instanceof VoiceError ? err.reason : "unavailable";
      if (
        !(err instanceof VoiceError) ||
        reason === "unavailable" ||
        reason === "download_failed"
      ) {
        console.error(
          "[OpsVoice] could not process voice note:",
          err?.message || err,
        );
      }
      await sendAssistantWhatsAppText(from, voiceFailureMessage(reason));
      return;
    }

    await converse({
      link,
      from,
      staff,
      business,
      stored,
      text: heard.text,
      wamid,
      voice: {
        seconds: heard.seconds,
        realRupees: heard.realRupees,
        provider: heard.provider,
      },
    });
  } finally {
    if (wamid) inFlightVoice.delete(wamid);
  }
}
