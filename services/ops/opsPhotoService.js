// services/ops/opsPhotoService.js
//
// Team (Operations Assistant) – photo proof on WhatsApp.
//
// A team member sends a photo (or an image file). We work out which of their
// open tasks it is for, WITHOUT the AI:
//   - one task that needs a photo (or only one open task)  -> that task
//   - several possible tasks -> "Which task is this photo for? Reply 1 or 2"
//     (the photo waits in the chat session for 30 minutes; "2" picks it)
//   - no open task -> say so, nothing is saved
// Then the photo is stored (opsPhotoStore) and:
//   - a task that needs a photo is marked done, and whoever gave it gets the
//     photo (opsTaskService.notifyTaskCreator)
//   - any other task: the photo is kept with it as a work update
//   - a caption with real words (a note), or a task with instructions to
//     check, goes to the AI as a normal message, with the photo already saved
//
// Returns what the controller should do: { reply } (send this text),
// { aiText } (run the AI with this text) or { ignore: true }.

import {
  downloadAssistantMedia,
  getMediaAttachment,
  setMediaAttachment,
  clearMediaAttachment,
} from "../samvaadikWaService.js";
import { listTasks, addUpdate } from "./opsTaskService.js";
import { markDoneFromButton } from "./opsReminderService.js";
import { matchFastCommand, normalizeCommand } from "./opsFastReplyService.js";
import { needsPhotoText } from "./opsButtonService.js";
import {
  PHOTO_MAX_BYTES,
  baseMime,
  isAllowedImage,
  photoSavedForWamid,
  savePhoto,
} from "./opsPhotoStore.js";

const CHOICES_MAX = 9;
const PENDING_KIND = "ops_photo";

// The same delivery arriving twice at the same moment is handled once.
const inFlight = new Set();

// A caption that only says "done" is not a note.
const DONE_ONLY = new Set([
  "done", "ho gaya", "ho gya", "hogaya", "hogya", "ho gayi", "ho gyi",
  "complete", "completed", "finished", "task done", "kaam ho gaya", "kar diya",
  "kr diya", "khatam",
]);

/**
 * The image in a WhatsApp message (a photo, or an image sent as a file), or
 * null. { mediaId, mimeType, caption }
 */
export function imageOf(message) {
  if (message?.type === "image" && message.image?.id) {
    return {
      mediaId: message.image.id,
      mimeType: message.image.mime_type || "image/jpeg",
      caption: String(message.image.caption || "").trim(),
    };
  }
  if (
    message?.type === "document" &&
    message.document?.id &&
    baseMime(message.document.mime_type).startsWith("image/")
  ) {
    return {
      mediaId: message.document.id,
      mimeType: message.document.mime_type,
      caption: String(message.document.caption || "").trim(),
    };
  }
  return null;
}

/** How a photo turn is written in the saved chat. */
export function photoChatLine(caption) {
  return caption ? `[sent a photo] ${caption}` : "[sent a photo]";
}

function choiceList(tasks) {
  return tasks.map((t, i) => `${i + 1}. *${t.title}*`).join("\n");
}

/** "2", "no 2", "done 2", "2 done" -> 2; anything else -> null. */
function choiceNumber(text) {
  const t = normalizeCommand(text).replace(/^(no\.?|number|#)\s*/, "");
  if (/^\d{1,2}$/.test(t)) return Number(t);
  const cmd = matchFastCommand(text);
  return cmd?.kind === "done" ? cmd.n : null;
}

/** Downloads, checks and stores the photo for one task, then decides. */
async function attachToTask({ link, staff, task, image, wamid }) {
  let file;
  try {
    file = await downloadAssistantMedia(image.mediaId);
  } catch (err) {
    console.error("[OpsPhoto] download failed:", err.message);
    return { reply: "I couldn't get that photo. Please send it again." };
  }
  const mime = baseMime(file.mimeType || image.mimeType);
  if (!isAllowedImage(mime)) {
    return { reply: "Please send it as a normal photo (JPG or PNG)." };
  }
  if (file.buffer.byteLength > PHOTO_MAX_BYTES) {
    return {
      reply: "That photo is too big. Please send it as a normal WhatsApp photo (up to 5 MB).",
    };
  }

  const saved = await savePhoto({
    owner_user_id: link.user_id,
    task_id: task.task_id,
    staff_id: staff.staff_id,
    buffer: file.buffer,
    mimeType: mime,
    caption: image.caption,
    wamid,
  });
  if (saved.duplicate) return { ignore: true };

  try {
    await addUpdate(link.user_id, {
      staff_id: staff.staff_id,
      task_id: task.task_id,
      kind: "update",
      source: "photo",
      text: `Photo sent for "${task.title}"${image.caption ? `: ${image.caption}` : ""}`,
    });
  } catch (err) {
    console.error("[OpsPhoto] saving the photo update failed:", err.message);
  }

  const caption = image.caption;
  const isNote = !!caption && !DONE_ONLY.has(normalizeCommand(caption));
  const hasDetails = !!String(task.details || "").trim();

  // A note to read, or instructions to check the work against: the AI decides
  // (normal chat, normal credits). The photo is already saved either way.
  if (isNote || (hasDetails && (task.photo_needed || caption))) {
    return { aiText: `[Photo saved for task "${task.title}"]${caption ? ` ${caption}` : ""}` };
  }

  // Needs a photo (or they wrote "done" with it): the photo finishes it.
  if (task.photo_needed || caption) {
    const r = await markDoneFromButton(link.user_id, staff, task.task_id);
    if (r.already) return { reply: `Photo saved. *${task.title}* was already closed.` };
    if (r.needs_photo) return { reply: needsPhotoText(task.title) }; // should not happen
    if (r.error) return { reply: `Photo saved with *${task.title}*.` };
    return {
      reply:
        `Photo saved. Marked *${task.title}* as done.` +
        (r.creator_notified ? " Whoever gave it has been told." : ""),
    };
  }

  return {
    reply: `Photo saved with *${task.title}*. Reply *done* when it's finished, or send a note about it.`,
  };
}

/**
 * A photo from an active team member (or manager).
 * Returns { reply } | { aiText } | { ignore: true }.
 */
export async function handleTeamPhoto({ link, staff, message }) {
  const image = imageOf(message);
  if (!image) return { ignore: true };
  const wamid = message.id || null;
  if (wamid && inFlight.has(wamid)) return { ignore: true };
  if (wamid) inFlight.add(wamid);
  try {
    if (await photoSavedForWamid(wamid)) return { ignore: true };

    const open = await listTasks(link.user_id, {
      assignedTo: staff.staff_id,
      limit: 50,
    });
    if (!open.length) {
      return {
        reply:
          "You have no open tasks, so I didn't save this photo. Photos are kept as proof for a task.",
      };
    }

    const needPhoto = open.filter((t) => t.photo_needed);
    let task = null;
    if (needPhoto.length === 1) task = needPhoto[0];
    else if (!needPhoto.length && open.length === 1) task = open[0];

    if (task) return await attachToTask({ link, staff, task, image, wamid });

    // Several possible tasks: ask, and keep the photo waiting for the answer.
    const choices = (needPhoto.length > 1 ? needPhoto : open).slice(0, CHOICES_MAX);
    await setMediaAttachment(link.link_id, {
      kind: PENDING_KIND,
      media_id: image.mediaId,
      mime_type: image.mimeType,
      caption: image.caption || "",
      wamid,
      task_ids: choices.map((t) => t.task_id),
      titles: choices.map((t) => t.title),
    });
    return {
      reply: `Which task is this photo for?\n${choiceList(choices)}\n\nReply with the number.`,
    };
  } finally {
    if (wamid) inFlight.delete(wamid);
  }
}

/**
 * The answer to "Which task is this photo for?". Returns null when there is
 * no waiting photo or the message is not a choice (then the waiting photo is
 * dropped and the message is handled normally).
 */
export async function resolvePendingPhoto({ link, staff, text }) {
  let pending;
  try {
    pending = await getMediaAttachment(link.link_id);
  } catch {
    return null;
  }
  if (!pending || pending.kind !== PENDING_KIND) return null;

  const n = choiceNumber(text);
  if (!n) {
    await clearMediaAttachment(link.link_id);
    return null;
  }
  const taskId = pending.task_ids?.[n - 1];
  if (!taskId) {
    return {
      reply: `Please reply with a number from 1 to ${pending.task_ids?.length || 1}.`,
    };
  }

  const open = await listTasks(link.user_id, {
    assignedTo: staff.staff_id,
    limit: 50,
  });
  const task = open.find((t) => t.task_id === taskId);
  await clearMediaAttachment(link.link_id);
  if (!task) {
    return {
      reply: `*${pending.titles?.[n - 1] || "That task"}* is already closed, so the photo wasn't saved.`,
    };
  }
  return attachToTask({
    link,
    staff,
    task,
    image: {
      mediaId: pending.media_id,
      mimeType: pending.mime_type,
      caption: pending.caption || "",
    },
    wamid: pending.wamid || null,
  });
}
