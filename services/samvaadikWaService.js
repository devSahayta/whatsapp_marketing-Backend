// services/samvaadikWaService.js
//
// Backs the "use the Samvaadik AI Assistant from your own WhatsApp number"
// feature: linking a user's personal WhatsApp number to their Samvaadik
// account, storing the per-number conversation history, and sending the
// assistant's replies back out over WhatsApp.
//
// This talks to Samvaadik's OWN dedicated WhatsApp number (configured via
// ASSISTANT_* env vars below), never to a customer's connected WABA — those
// are a completely separate concept (see whatsapp_accounts / waAccountService.js)
// used only to message a business's own end customers.

import axios from "axios";
import crypto from "crypto";
import { supabase } from "../config/supabase.js";
import { getWhatsappAccount } from "./waAccountService.js";
import {
  createUploadSession,
  uploadBinaryToSession,
  uploadMediaForMessage,
} from "./whatsappTemplateService.js";
import { isOpsEnabled } from "./ops/opsSettingsService.js";
import {
  isBsuid,
  recipientField,
  getLinkByBsuid,
  saveBsuid,
} from "./waIdentityService.js";
import {
  SHARED_CHANNEL_ID,
  pickChannel,
  sharedChannel,
  getTeamChannel,
  waMeFor,
  prettyNumber,
} from "./ops/opsChannelService.js";

const GRAPH_BASE = "https://graph.facebook.com/v21.0";
// Same pattern as whatsappTemplateController.js — Node's built-in globals,
// not a bundler/polyfill import.
const { FormData, Blob } = globalThis;

// A business number cannot send a single WhatsApp text message over 4096
// characters; split on sentence/line boundaries where possible, hard-cut
// otherwise.
const WHATSAPP_TEXT_LIMIT = 4096;

const LINK_CODE_TTL_MINUTES = 10;
const STAFF_CODE_TTL_HOURS = 72; // a team member may take a day or two to tap the invite
const MAX_LINKS_PER_USER = 5;
const SESSION_HISTORY_LIMIT = 20; // mirrors the trim handleSamvaadikChat already applies

/**
 * Digits-only WhatsApp id, matching the convention already used by
 * chatMessagingService.normalizePhone. Duplicated here (rather than
 * imported) to keep this service dependency-free of the customer-messaging
 * path — they solve similar but independently-evolving problems.
 */
export function normalizeWaId(raw, defaultCountryCode = "91") {
  if (!raw) return null;
  if (isBsuid(raw)) return raw; // a person we only know by their BSUID
  let cleaned = String(raw).replace(/[\s\-().]/g, "");
  if (cleaned.startsWith("+")) {
    const digits = cleaned.replace(/\D/g, "");
    return digits.length >= 10 ? digits : null;
  }
  if (cleaned.startsWith("00")) cleaned = cleaned.slice(2);
  else if (cleaned.startsWith("0")) cleaned = cleaned.slice(1);
  cleaned = cleaned.replace(/\D/g, "");
  if (cleaned.length === 10) return defaultCountryCode + cleaned;
  return cleaned.length >= 11 && cleaned.length <= 15 ? cleaned : null;
}

/**
 * The feature is on only when Samvaadik's assistant number is configured.
 * With the env empty, existing clients see no change (webhooks skip the
 * assistant branch, the dashboard card shows as unavailable, no codes).
 */
export function isAssistantConfigured() {
  return !!(
    process.env.ASSISTANT_PHONE_NUMBER_ID &&
    process.env.ASSISTANT_WA_TOKEN &&
    process.env.ASSISTANT_WHATSAPP_BUSINESS_NUMBER
  );
}

// ── Test mode ──────────────────────────────────────────────────────────────
// With ASSISTANT_DRY_RUN=1 no real WhatsApp message is sent: replies are
// logged and kept in memory (see getDryRunOutbox) so the simulator can show
// exactly what each person would have received. Off unless the env is set.
const dryRunOutbox = [];
export function isDryRun() {
  return process.env.ASSISTANT_DRY_RUN === "1";
}
export function getDryRunOutbox() {
  return dryRunOutbox;
}

// Phase 8: which number (and token) a send uses. `channel` given = that one,
// otherwise the channel of the message being handled, otherwise the shared
// Samvaadik number. See services/ops/opsChannelService.js.
function creds(channel) {
  const ch = pickChannel(channel);
  return {
    channel: ch,
    phoneNumberId: ch.phone_number_id,
    token: ch.token,
  };
}

function waMeLink(code, channel = null) {
  return waMeFor(channel, `LINK ${code}`);
}

function generateCode() {
  // 6 chars, uppercase letters + digits, unambiguous (no 0/O/1/I).
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

// ─── Linking ──────────────────────────────────────────────────────────────

/**
 * Starts (or restarts) the link flow for user_id. Returns a fresh code plus
 * the wa.me deep link the dashboard renders as a button/QR — tapping it
 * opens WhatsApp with "LINK XXXXXX" prefilled to Samvaadik's assistant
 * number, so the user only has to hit send.
 */
export async function startLinkCode(user_id) {
  if (!isAssistantConfigured()) {
    const err = new Error(
      "The WhatsApp Assistant is not available yet. Please try again later.",
    );
    err.code = "ASSISTANT_NOT_CONFIGURED";
    throw err;
  }

  const { count, error: countErr } = await supabase
    .from("samvaadik_wa_links")
    .select("link_id", { count: "exact", head: true })
    .eq("user_id", user_id)
    .eq("role", "owner") // team members' links don't use up the owner's 5 slots
    .eq("channel_id", SHARED_CHANNEL_ID) // owner links on the business's own number don't either
    .eq("status", "active");

  if (countErr) throw countErr;
  if ((count || 0) >= MAX_LINKS_PER_USER) {
    const err = new Error(
      `You can link up to ${MAX_LINKS_PER_USER} WhatsApp numbers to the assistant. Unlink one first.`,
    );
    err.code = "LINK_LIMIT_REACHED";
    throw err;
  }

  const code = generateCode();
  const expires_at = new Date(
    Date.now() + LINK_CODE_TTL_MINUTES * 60 * 1000,
  ).toISOString();

  const { error } = await supabase
    .from("samvaadik_wa_link_codes")
    .insert({ code, user_id, expires_at });
  if (error) throw error;

  return {
    code,
    expires_at,
    expires_in_minutes: LINK_CODE_TTL_MINUTES,
    wa_me_link: waMeLink(code, null),
  };
}

/**
 * Invite code for ONE team member. Unlike an owner's code it:
 *  - is tied to a specific staff row, so it can only be used by that person's
 *    phone number (checked in consumeLinkCode),
 *  - lasts 72 hours,
 *  - never counts toward the owner's 5-number limit.
 * Any older unused code for the same person is cancelled.
 */
export async function createStaffCode(owner_user_id, staff_id, role = "staff") {
  // Phase 8: the invite opens the number this business's team uses.
  const teamChannel = await getTeamChannel(owner_user_id);
  if (teamChannel.isShared && !isAssistantConfigured()) {
    const err = new Error(
      "The WhatsApp Assistant is not available yet. Please try again later.",
    );
    err.code = "ASSISTANT_NOT_CONFIGURED";
    throw err;
  }
  const now = new Date().toISOString();
  const { error: cancelErr } = await supabase
    .from("samvaadik_wa_link_codes")
    .update({ used_at: now })
    .eq("staff_id", staff_id)
    .is("used_at", null);
  if (cancelErr) throw cancelErr;

  const code = generateCode();
  const expires_at = new Date(
    Date.now() + STAFF_CODE_TTL_HOURS * 60 * 60 * 1000,
  ).toISOString();
  const { error } = await supabase.from("samvaadik_wa_link_codes").insert({
    code,
    user_id: owner_user_id,
    expires_at,
    role: role === "manager" ? "manager" : "staff",
    staff_id,
  });
  if (error) throw error;
  return {
    code,
    expires_at,
    expires_in_hours: STAFF_CODE_TTL_HOURS,
    wa_me_link: waMeLink(code, teamChannel),
    number: prettyNumber(teamChannel),
  };
}

export async function listLinksForUser(user_id) {
  const { data, error } = await supabase
    .from("samvaadik_wa_links")
    .select("link_id, wa_id, status, linked_at, unlinked_at")
    .eq("user_id", user_id)
    .eq("role", "owner") // team members are shown on the Team page instead
    .eq("channel_id", SHARED_CHANNEL_ID) // the Integrations card is the Samvaadik number
    .order("linked_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function unlinkLink(link_id, user_id) {
  // The owner is also on the team from this number: take away only the owner
  // access. They stay connected as the team member they are.
  const { data: dual, error: dualErr } = await supabase
    .from("samvaadik_wa_links")
    .select("staff_id")
    .eq("link_id", link_id)
    .eq("user_id", user_id)
    .eq("role", "owner")
    .eq("status", "active")
    .maybeSingle();
  if (dualErr) throw dualErr;
  if (dual?.staff_id) {
    const { data: staff, error: staffErr } = await supabase
      .from("ops_staff")
      .select("role, status")
      .eq("staff_id", dual.staff_id)
      .maybeSingle();
    if (staffErr) throw staffErr;
    if (staff?.status === "active") {
      const { error: downErr } = await supabase
        .from("samvaadik_wa_links")
        .update({ role: staff.role })
        .eq("link_id", link_id);
      if (downErr) throw downErr;
      // the chat may hold campaign / account details
      await clearSession(link_id);
      await clearPendingAction(link_id);
      await clearMediaAttachment(link_id);
      return true;
    }
  }

  await supabase
    .from("samvaadik_wa_links")
    .update({ bsuid: null })
    .eq("link_id", link_id)
    .eq("user_id", user_id);
  const { data, error } = await supabase
    .from("samvaadik_wa_links")
    .update({ status: "unlinked", unlinked_at: new Date().toISOString() })
    .eq("link_id", link_id)
    .eq("user_id", user_id) // ownership check — a user can only unlink their own
    .eq("status", "active")
    .select("link_id")
    .maybeSingle();
  if (error) throw error;
  // Drop the conversation too — it may hold account details
  if (data) await clearSession(link_id);
  return !!data;
}

/**
 * Active link for an inbound wa_id ON THIS CHANNEL (Phase 8: the same person
 * can be linked on several numbers), or null if this number isn't linked.
 */
export async function getLinkByWaId(wa_id, channel = null) {
  const { data, error } = await supabase
    .from("samvaadik_wa_links")
    .select("link_id, user_id, wa_id, status, role, staff_id, channel_id")
    .eq("wa_id", wa_id)
    .eq("channel_id", pickChannel(channel).channel_id)
    .eq("status", "active")
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

/**
 * Consumes a "LINK XXXXXX" code sent from wa_id. Creates the link if this
 * is the first time this number has linked, or re-activates it if it was
 * previously unlinked. Returns { user_id, link_id } on success, or
 * { error: "..." } on an invalid/expired/already-used code.
 */
export async function consumeLinkCode(rawCode, wa_id, { bsuid = null } = {}) {
  const code = String(rawCode || "")
    .trim()
    .toUpperCase();
  if (!code) return { error: "EMPTY_CODE" };

  const { data: codeRow, error: codeErr } = await supabase
    .from("samvaadik_wa_link_codes")
    .select("code, user_id, expires_at, used_at, role, staff_id")
    .eq("code", code)
    .maybeSingle();
  if (codeErr) throw codeErr;
  if (!codeRow) return { error: "NOT_FOUND" };
  const codeRole = codeRow.role || "owner";
  if (codeRow.used_at) return { error: "ALREADY_USED", role: codeRole };
  if (new Date(codeRow.expires_at).getTime() < Date.now()) {
    return { error: "EXPIRED", role: codeRole };
  }

  // Phase 8: a code works only on the number it was made for. Checked before
  // the code is used, so the person can still send it to the right number.
  const channel = pickChannel(null);
  if (codeRole === "owner" && !channel.isShared) {
    return { error: "OWNER_CODE_HERE", role: codeRole, number: prettyNumber(sharedChannel()) };
  }
  if (codeRole !== "owner") {
    const teamChannel = await getTeamChannel(codeRow.user_id);
    if (teamChannel.channel_id !== channel.channel_id) {
      return {
        error: "WRONG_CHANNEL",
        role: codeRole,
        number: prettyNumber(teamChannel),
        wa_me_link: waMeLink(code, teamChannel),
      };
    }
  }

  // All safety checks happen BEFORE the code is used up, so a wrong attempt
  // (for example a forwarded invite) never burns the real person's code.
  let { data: existing, error: existingErr } = await supabase
    .from("samvaadik_wa_links")
    .select("link_id, user_id, role, staff_id")
    .eq("wa_id", wa_id)
    .eq("channel_id", channel.channel_id)
    .eq("status", "active")
    .maybeSingle();
  if (existingErr) throw existingErr;
  if (!existing && bsuid) existing = await getLinkByBsuid(bsuid);
  let phoneHidden = false; // team invite accepted without seeing the number
  // Owner and manager can be the same person on the same number. Then the
  // link is role "owner" AND carries their staff_id.
  let linkRole = codeRole;
  let linkStaffId = codeRole === "owner" ? null : codeRow.staff_id;

  if (codeRole !== "owner") {
    // Team-member invite
    if (!(await isOpsEnabled(codeRow.user_id))) {
      return { error: "OPS_OFF", role: codeRole };
    }
    const { data: staff, error: staffErr } = await supabase
      .from("ops_staff")
      .select("staff_id, owner_user_id, phone, status, role")
      .eq("staff_id", codeRow.staff_id)
      .maybeSingle();
    if (staffErr) throw staffErr;
    if (
      !staff ||
      staff.status === "removed" ||
      staff.owner_user_id !== codeRow.user_id
    ) {
      return { error: "STAFF_NOT_FOUND", role: codeRole };
    }
    if (isBsuid(wa_id)) {
      // They use a WhatsApp username and Meta didn't send their number, so
      // there is nothing to compare. The single-use code identifies them, we
      // keep messaging the number the owner saved, and the owner is told.
      wa_id = normalizeWaId(staff.phone);
      if (!wa_id) return { error: "STAFF_NOT_FOUND", role: codeRole };
      phoneHidden = true;
      const { data: onNumber, error: onErr } = await supabase
        .from("samvaadik_wa_links")
        .select("link_id, user_id, role, staff_id")
        .eq("wa_id", wa_id)
        .eq("channel_id", channel.channel_id)
        .eq("status", "active")
        .maybeSingle();
      if (onErr) throw onErr;
      // Never attach to an existing link without seeing the real number.
      if (
        onNumber &&
        (onNumber.role === "owner" || onNumber.staff_id !== codeRow.staff_id)
      ) {
        return { error: "ALREADY_LINKED", role: codeRole };
      }
    } else if (normalizeWaId(staff.phone) !== wa_id) {
      return { error: "WRONG_NUMBER", role: codeRole };
    }
    const ownNumber =
      existing?.role === "owner" &&
      existing.user_id === codeRow.user_id &&
      (!existing.staff_id || existing.staff_id === codeRow.staff_id);
    if (ownNumber && !phoneHidden) {
      // The owner added themselves to their own team: keep owner access.
      if (staff.role !== "manager") {
        return { error: "OWNER_NEEDS_MANAGER", role: codeRole };
      }
      linkRole = "owner";
    } else if (existing && existing.staff_id !== codeRow.staff_id) {
      // This number already belongs to someone else (an account owner or
      // another person's team link) — never take it over.
      return { error: "ALREADY_LINKED", role: codeRole };
    }
  } else if (existing && existing.role && existing.role !== "owner") {
    // An owner code from a number that is on a team. Allowed only for an
    // active manager of this same business: they become owner + manager.
    if (existing.user_id !== codeRow.user_id || !existing.staff_id) {
      return { error: "TEAM_NUMBER", role: codeRole };
    }
    const { data: member, error: memberErr } = await supabase
      .from("ops_staff")
      .select("role, status, owner_user_id")
      .eq("staff_id", existing.staff_id)
      .maybeSingle();
    if (memberErr) throw memberErr;
    if (
      !member ||
      member.status !== "active" ||
      member.owner_user_id !== codeRow.user_id
    ) {
      return { error: "TEAM_NUMBER", role: codeRole };
    }
    if (member.role !== "manager") {
      return { error: "STAFF_NUMBER", role: codeRole };
    }
    linkStaffId = existing.staff_id;
  } else if (
    existing?.role === "owner" &&
    existing.staff_id &&
    existing.user_id === codeRow.user_id
  ) {
    linkStaffId = existing.staff_id; // re-linking keeps them on their team
  }

  // Mark the code used first (best-effort single-use guarantee under
  // concurrent taps — a second request racing here will find used_at set
  // by the UPDATE...WHERE used_at IS NULL below and get zero rows back).
  const { data: claimed, error: claimErr } = await supabase
    .from("samvaadik_wa_link_codes")
    .update({ used_at: new Date().toISOString() })
    .eq("code", code)
    .is("used_at", null)
    .select("code")
    .maybeSingle();
  if (claimErr) throw claimErr;
  if (!claimed) return { error: "ALREADY_USED", role: codeRole };

  const { data: link, error: linkErr } = await supabase
    .from("samvaadik_wa_links")
    .upsert(
      {
        wa_id,
        user_id: codeRow.user_id,
        status: "active",
        linked_at: new Date().toISOString(),
        unlinked_at: null,
        role: linkRole,
        staff_id: linkStaffId,
        channel_id: channel.channel_id,
      },
      { onConflict: "channel_id,wa_id" },
    )
    .select("link_id, user_id, role, staff_id")
    .single();
  if (linkErr) throw linkErr;

  // The upsert keeps the same link_id when a number is re-linked (possibly to
  // a different account), so start with an empty conversation — never carry
  // over history from the previous link.
  await clearSession(link.link_id);
  if (bsuid) await saveBsuid(link, bsuid);

  return {
    user_id: link.user_id,
    link_id: link.link_id,
    role: link.role || "owner",
    staff_id: link.staff_id || null,
    wa_id,
    phone_hidden: phoneHidden,
  };
}

// ─── Session history (per linked number, not per account — see migration) ──

export async function getSessionMessages(link_id) {
  const { data, error } = await supabase
    .from("samvaadik_wa_sessions")
    .select("messages")
    .eq("link_id", link_id)
    .maybeSingle();
  if (error) throw error;
  return data?.messages || [];
}

export async function saveSessionMessages(link_id, messages) {
  const trimmed =
    messages.length > SESSION_HISTORY_LIMIT
      ? messages.slice(-SESSION_HISTORY_LIMIT)
      : messages;
  const { error } = await supabase.from("samvaadik_wa_sessions").upsert({
    link_id,
    messages: trimmed,
    updated_at: new Date().toISOString(),
  });
  if (error) throw error;
  return trimmed;
}

export async function clearSession(link_id) {
  const { error } = await supabase
    .from("samvaadik_wa_sessions")
    .delete()
    .eq("link_id", link_id);
  if (error) console.error("[SamvaadikWA] clearSession error:", error);
}

// ─── Pending actions (CSV group import, template media) ────────────────────
//
// Deterministic sub-flows that never go through the model, same spirit as
// the LINK/RESET handling above: a document or image arrives, we store just
// enough state on this number's session row to understand a plain yes/no (or
// a new group name) on the very next message, and execute with the existing
// group/template services directly. The model never sees raw contact rows
// or an unconfirmed upload.
//
// Two independent slots, because they serve different purposes and can be
// in flight for different reasons at once is not expected, but keeping them
// separate (rather than one "pending" blob with a discriminant) means a
// media upload confirmation never has to worry about clobbering a group
// import that's mid-confirmation, or vice versa — setting one never touches
// the other column.
//   - pending_action: short-lived, needs a yes/no (or a replacement value)
//     on the user's very next text message. Cleared as soon as it's resolved.
//   - media_attachment: longer-lived (mirrors the web dashboard's "pending
//     attachment" chip, which also survives across turns until removed or
//     replaced). Forwarded into every runSamvaadikAssistant call on this
//     link until create_template consumes it, the user cancels it, or it
//     expires.
const PENDING_ACTION_TTL_MINUTES = 30;
const MEDIA_ATTACHMENT_TTL_MINUTES = 30;

function futureIso(minutes) {
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

/** Pending action for this link, or null if there isn't one or it expired. */
export async function getPendingAction(link_id) {
  const { data, error } = await supabase
    .from("samvaadik_wa_sessions")
    .select("pending_action, pending_action_expires_at")
    .eq("link_id", link_id)
    .maybeSingle();
  if (error) throw error;
  if (!data?.pending_action) return null;
  if (
    data.pending_action_expires_at &&
    new Date(data.pending_action_expires_at).getTime() < Date.now()
  ) {
    return null;
  }
  return data.pending_action;
}

export async function setPendingAction(link_id, action) {
  const { error } = await supabase.from("samvaadik_wa_sessions").upsert({
    link_id,
    pending_action: action,
    pending_action_expires_at: futureIso(PENDING_ACTION_TTL_MINUTES),
    updated_at: new Date().toISOString(),
  });
  if (error) throw error;
}

export async function clearPendingAction(link_id) {
  const { error } = await supabase
    .from("samvaadik_wa_sessions")
    .update({ pending_action: null, pending_action_expires_at: null })
    .eq("link_id", link_id);
  if (error) console.error("[SamvaadikWA] clearPendingAction error:", error);
}

/** The session's standing media attachment (for create_template), or null. */
export async function getMediaAttachment(link_id) {
  const { data, error } = await supabase
    .from("samvaadik_wa_sessions")
    .select("media_attachment, media_attachment_expires_at")
    .eq("link_id", link_id)
    .maybeSingle();
  if (error) throw error;
  if (!data?.media_attachment) return null;
  if (
    data.media_attachment_expires_at &&
    new Date(data.media_attachment_expires_at).getTime() < Date.now()
  ) {
    return null;
  }
  return data.media_attachment;
}

export async function setMediaAttachment(link_id, attachment) {
  const { error } = await supabase.from("samvaadik_wa_sessions").upsert({
    link_id,
    media_attachment: attachment,
    media_attachment_expires_at: futureIso(MEDIA_ATTACHMENT_TTL_MINUTES),
    updated_at: new Date().toISOString(),
  });
  if (error) throw error;
}

export async function clearMediaAttachment(link_id) {
  const { error } = await supabase
    .from("samvaadik_wa_sessions")
    .update({ media_attachment: null, media_attachment_expires_at: null })
    .eq("link_id", link_id);
  if (error) console.error("[SamvaadikWA] clearMediaAttachment error:", error);
}

// ─── Inbound media (CSV/Excel documents, template header photos) ───────────

/**
 * Downloads a media object the user sent to Samvaadik's own assistant
 * number. Uses ASSISTANT_WA_TOKEN — the inbound message belongs to the
 * assistant's own WABA inbox, never the customer's connected WABA (see
 * utils/whatsappMedia.js, which uses WHATSAPP_TOKEN for that other case and
 * would be the wrong token here).
 */
export async function downloadAssistantMedia(mediaId, channel = null) {
  // Phase 8: media sent to a business's own number is read with its token.
  const { token } = creds(channel);
  if (!token) throw new Error("assistant number token not configured");

  const metaResp = await axios.get(`${GRAPH_BASE}/${mediaId}`, {
    headers: { Authorization: `Bearer ${token}` },
    timeout: 15000,
  });
  const { url, mime_type, file_size } = metaResp.data || {};
  if (!url) throw new Error("Meta did not return a media URL");

  const fileResp = await axios.get(url, {
    responseType: "arraybuffer",
    headers: { Authorization: `Bearer ${token}` },
    timeout: 30000,
  });

  return {
    buffer: Buffer.from(fileResp.data),
    mimeType:
      mime_type ||
      fileResp.headers["content-type"] ||
      "application/octet-stream",
    sizeBytes: file_size || fileResp.data.byteLength,
  };
}

const EXT_BY_MIME = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "application/pdf": "pdf",
  "text/csv": "csv",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
};

function headerFormatForMime(mimeType) {
  if (mimeType?.startsWith("image/")) return "IMAGE";
  if (mimeType?.startsWith("video/")) return "VIDEO";
  return "DOCUMENT";
}

/**
 * Uploads a buffer the user sent over WhatsApp as a template header, using
 * the CUSTOMER'S OWN connected WABA credentials (app_id + system user access
 * token from whatsapp_accounts) — not the assistant number's. Templates
 * belong to the customer's WABA, so Meta requires the upload session and the
 * /media call to be authenticated as that WABA's own app/token, exactly like
 * the dashboard's prepareMediaHeader flow (whatsappTemplateController.js).
 *
 * Returns the same shape the web dashboard's media_attachment carries, so it
 * can be forwarded straight into runSamvaadikAssistant unchanged.
 */
export async function uploadMediaForTemplateHeader(
  user_id,
  { buffer, mimeType, fileName },
) {
  const account = await getWhatsappAccount(user_id); // throws if not connected
  const ext = EXT_BY_MIME[mimeType] || "bin";
  const resolvedName = fileName || `whatsapp-upload-${Date.now()}.${ext}`;

  const session = await createUploadSession(
    account.app_id,
    account.system_user_access_token,
    { file_name: resolvedName, file_type: mimeType },
  );
  if (!session?.id) throw new Error("Failed to create Meta upload session");

  const binaryResp = await uploadBinaryToSession(
    session.id,
    buffer,
    mimeType,
    account.system_user_access_token,
  );
  const header_handle = binaryResp?.h;
  if (!header_handle) throw new Error("Meta did not return a header handle");

  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", mimeType);
  form.append("file", new Blob([buffer], { type: mimeType }), resolvedName);
  const mediaResp = await uploadMediaForMessage(
    account.phone_number_id,
    account.system_user_access_token,
    form,
  );
  const media_id = mediaResp?.id || null;

  if (media_id) {
    await supabase.from("whatsapp_media_uploads").insert({
      account_id: account.wa_id,
      media_id,
      file_name: resolvedName,
      type: mimeType,
      mime_type: mimeType,
      size_bytes: buffer.byteLength,
    });
  }

  return {
    header_handle,
    header_format: headerFormatForMime(mimeType),
    media_id,
    file_name: resolvedName,
  };
}

/**
 * Attaches a freshly-uploaded media_id to an EXISTING template — the "my
 * template's media expired, here's a new photo" path, same DB write as the
 * dashboard's updateTemplateMediaId endpoint (whatsappTemplateController.js)
 * but called directly rather than over HTTP, since the WhatsApp webhook has
 * no request/response cycle to route through that controller.
 */
export async function attachMediaToExistingTemplate(user_id, wt_id, media_id) {
  const account = await getWhatsappAccount(user_id);
  const { data, error } = await supabase
    .from("whatsapp_templates")
    .update({ media_id })
    .eq("wt_id", wt_id)
    .eq("account_id", account.wa_id)
    .select("wt_id, name, header_format")
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("Template not found");
  return data;
}

// ─── Sending replies back over WhatsApp ────────────────────────────────────

/**
 * Marks the user's message as read (blue ticks) and shows "typing…" while
 * the assistant works — a turn can take several seconds. Best effort only:
 * failures are logged and ignored.
 */
export async function markReadWithTyping(messageId, channel = null) {
  const { phoneNumberId, token } = creds(channel);
  if (isDryRun()) return;
  if (!messageId || !phoneNumberId || !token) return;
  try {
    await axios.post(
      `${GRAPH_BASE}/${phoneNumberId}/messages`,
      {
        messaging_product: "whatsapp",
        status: "read",
        message_id: messageId,
        typing_indicator: { type: "text" },
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        timeout: 8000,
      },
    );
  } catch (err) {
    console.warn(
      "[SamvaadikWA] typing indicator failed:",
      err.response?.data?.error?.message || err.message,
    );
  }
}

function splitForWhatsApp(text) {
  if (text.length <= WHATSAPP_TEXT_LIMIT) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > WHATSAPP_TEXT_LIMIT) {
    // Prefer to break on a paragraph/line boundary near the limit so a
    // sentence doesn't get cut mid-word across two messages.
    let cut = rest.lastIndexOf("\n", WHATSAPP_TEXT_LIMIT);
    if (cut < WHATSAPP_TEXT_LIMIT * 0.5) cut = WHATSAPP_TEXT_LIMIT;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/**
 * Sends the assistant's reply to `to` (wa_id) from Samvaadik's own assistant
 * number — distinct from sendTextToChat in chatMessagingService.js, which
 * sends from a *customer's* connected WABA number. Fire-and-forget safe:
 * failures are logged and swallowed, since by this point the webhook has
 * already returned 200 to Meta and there is no HTTP response left to fail.
 */
export async function sendAssistantWhatsAppText(to, text, channel = null) {
  const { phoneNumberId, token, channel: ch } = creds(channel);
  if (isDryRun()) {
    const body = String(text || "").trim() || "(empty reply)";
    dryRunOutbox.push({ to, text: body, channel_id: ch.channel_id });
    console.log(`[DRY RUN] reply to ${to}:\n${body}\n`);
    return;
  }
  if (!phoneNumberId || !token) {
    console.error(
      `[SamvaadikWA] no number/token for channel ${ch.channel_id} (shared = ASSISTANT_PHONE_NUMBER_ID / ASSISTANT_WA_TOKEN)`,
    );
    return;
  }

  const chunks = splitForWhatsApp(String(text || "").trim() || "(empty reply)");
  for (const chunk of chunks) {
    try {
      await axios.post(
        `${GRAPH_BASE}/${phoneNumberId}/messages`,
        {
          messaging_product: "whatsapp",
          ...recipientField(to),
          type: "text",
          text: { body: chunk },
        },
        {
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          timeout: 15000,
        },
      );
    } catch (err) {
      console.error(
        "[SamvaadikWA] Failed to send assistant reply:",
        err.response?.data || err.message,
      );
    }
  }
}

/**
 * Like sendAssistantWhatsAppText, but tells the caller whether the message
 * was really accepted by WhatsApp (single message, no splitting). Used for
 * messages to team members where we must not pretend a send worked: outside
 * the 24-hour window WhatsApp refuses free-text messages.
 */
export async function sendAssistantTextStrict(to, text, channel = null) {
  const body =
    String(text || "")
      .trim()
      .slice(0, 4000) || "(empty message)";
  const { phoneNumberId, token, channel: ch } = creds(channel);
  if (isDryRun()) {
    dryRunOutbox.push({ to, text: body, channel_id: ch.channel_id });
    console.log(`[DRY RUN] message to ${to}:\n${body}\n`);
    return { ok: true };
  }
  if (!phoneNumberId || !token) {
    return { ok: false, error: "assistant number not configured" };
  }
  try {
    const res = await axios.post(
      `${GRAPH_BASE}/${phoneNumberId}/messages`,
      {
        messaging_product: "whatsapp",
        ...recipientField(to),
        type: "text",
        text: { body },
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        timeout: 15000,
      },
    );
    return { ok: true, wamid: res.data?.messages?.[0]?.id || null };
  } catch (err) {
    const e = err.response?.data?.error;
    console.warn(
      "[SamvaadikWA] strict send failed:",
      e?.code,
      e?.message || err.message,
    );
    return { ok: false, error: e?.message || err.message, code: e?.code };
  }
}

/**
 * Sends an approved template from the ASSISTANT number (the only way to reach
 * someone whose 24-hour window is closed). Template names are the Team
 * (ops_*) templates created on the assistant's own WhatsApp account.
 *
 *   bodyParams     : strings for {{1}}, {{2}}, ... in order
 *   buttonPayloads : one payload per quick-reply button, in button order
 *                    (what we get back when the person taps it)
 *
 * Never throws. Returns { ok, wamid } or { ok:false, error, code }.
 */
export async function sendAssistantTemplate(
  to,
  name,
  {
    bodyParams = [],
    buttonPayloads = [],
    language = "en",
    headerImageId = null, // a Meta media id, for templates with an IMAGE header
    channel = null, // Phase 8: send from this number (default: current / shared)
  } = {},
) {
  const { phoneNumberId, token, channel: ch } = creds(channel);
  const components = [];
  if (headerImageId) {
    components.push({
      type: "header",
      parameters: [{ type: "image", image: { id: String(headerImageId) } }],
    });
  }
  if (bodyParams.length) {
    components.push({
      type: "body",
      parameters: bodyParams.map((p) => ({ type: "text", text: String(p) })),
    });
  }
  buttonPayloads.forEach((payload, index) => {
    if (!payload) return;
    components.push({
      type: "button",
      sub_type: "quick_reply",
      index: String(index),
      parameters: [{ type: "payload", payload: String(payload).slice(0, 256) }],
    });
  });

  if (isDryRun()) {
    const text =
      `[template ${name}]${headerImageId ? ` [image ${headerImageId}]` : ""} ` +
      bodyParams.join(" | ");
    dryRunOutbox.push({
      to,
      text,
      template: name,
      bodyParams,
      buttonPayloads,
      headerImageId,
      channel_id: ch.channel_id,
    });
    console.log(`[DRY RUN] template to ${to}: ${text}\n`);
    return { ok: true, wamid: null };
  }
  if (!phoneNumberId || !token) {
    return { ok: false, error: "assistant number not configured" };
  }
  try {
    const res = await axios.post(
      `${GRAPH_BASE}/${phoneNumberId}/messages`,
      {
        messaging_product: "whatsapp",
        ...recipientField(to),
        type: "template",
        template: { name, language: { code: language }, components },
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        timeout: 15000,
      },
    );
    return { ok: true, wamid: res.data?.messages?.[0]?.id || null };
  } catch (err) {
    const e = err.response?.data?.error;
    console.warn(
      `[SamvaadikWA] template ${name} send failed:`,
      e?.code,
      e?.message || err.message,
      e?.error_data?.details || "",
    );
    return { ok: false, error: e?.message || err.message, code: e?.code };
  }
}

/**
 * Uploads an image to Meta from the ASSISTANT number, so it can be sent by id
 * (an image message, or a template's image header). Meta keeps it 30 days.
 * Returns { ok, mediaId } or { ok:false, error }. Never throws.
 */
export async function uploadAssistantMedia(
  buffer,
  mimeType,
  fileName = "photo",
  channel = null,
) {
  if (isDryRun()) return { ok: true, mediaId: `dry-run-media-${Date.now()}` };
  const { phoneNumberId, token } = creds(channel);
  if (!phoneNumberId || !token) {
    return { ok: false, error: "assistant number not configured" };
  }
  try {
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", mimeType);
    form.append("file", new Blob([buffer], { type: mimeType }), fileName);
    const res = await fetch(`${GRAPH_BASE}/${phoneNumberId}/media`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(20000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.id) {
      return {
        ok: false,
        error: data?.error?.message || `upload ${res.status}`,
      };
    }
    return { ok: true, mediaId: data.id };
  } catch (err) {
    console.warn("[SamvaadikWA] media upload failed:", err.message);
    return { ok: false, error: err.message };
  }
}

/**
 * Sends an image (already uploaded to Meta) with a caption from the
 * ASSISTANT number. Only works inside the 24-hour window, like text.
 * Never throws. Returns { ok, wamid } or { ok:false, error, code }.
 */
export async function sendAssistantImage(to, mediaId, caption = "", channel = null) {
  const text = String(caption || "")
    .trim()
    .slice(0, 1024);
  const { phoneNumberId, token, channel: ch } = creds(channel);
  if (isDryRun()) {
    dryRunOutbox.push({
      to,
      text: `[image ${mediaId}] ${text}`,
      image: mediaId,
      channel_id: ch.channel_id,
    });
    console.log(`[DRY RUN] image to ${to}: [${mediaId}] ${text}\n`);
    return { ok: true };
  }
  if (!phoneNumberId || !token) {
    return { ok: false, error: "assistant number not configured" };
  }
  try {
    const res = await axios.post(
      `${GRAPH_BASE}/${phoneNumberId}/messages`,
      {
        messaging_product: "whatsapp",
        ...recipientField(to),
        type: "image",
        image: { id: String(mediaId), ...(text ? { caption: text } : {}) },
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        timeout: 15000,
      },
    );
    return { ok: true, wamid: res.data?.messages?.[0]?.id || null };
  } catch (err) {
    const e = err.response?.data?.error;
    console.warn(
      "[SamvaadikWA] image send failed:",
      e?.code,
      e?.message || err.message,
    );
    return { ok: false, error: e?.message || err.message, code: e?.code };
  }
}

/**
 * Remembers that this number just wrote to us. WhatsApp allows free-text
 * messages only within 24 hours of the person's last message, so this is what
 * decides between a normal message and a template later. Never throws.
 */
export async function touchLastInbound(wa_id, channel = null) {
  if (!wa_id) return;
  try {
    // Phase 8: the 24-hour window is per number we talk from.
    await supabase
      .from("samvaadik_wa_links")
      .update({ last_inbound_at: new Date().toISOString() })
      .eq("wa_id", wa_id)
      .eq("channel_id", pickChannel(channel).channel_id)
      .in("status", ["active", "pending"]);
  } catch (err) {
    console.warn("[SamvaadikWA] touchLastInbound failed:", err.message);
  }
}
