// services/waIdentityService.js
//
// Phase 4: who sent this WhatsApp message?
//
// Meta sends a business-scoped user ID (BSUID, e.g. "IN.8341290712345678901")
// with every message in `from_user_id`. The phone number (`from`) can be
// missing when the person uses a WhatsApp username. So we look people up by
// BSUID first and by phone second, and save the BSUID the first time we see it.
//
// The rest of the assistant keeps working with one "address" per person: the
// wa_id on their link. That is their phone number, or their BSUID if a phone
// number was never known.

import { supabase } from "../config/supabase.js";
import { pickChannel } from "./ops/opsChannelService.js";

// Phase 8: a BSUID is scoped to the business that owns the WhatsApp number,
// so on a business's own number the same person has a different BSUID. Every
// lookup here is for the channel of the message being handled.

const BSUID_RE = /^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/;

export function isBsuid(value) {
  return typeof value === "string" && BSUID_RE.test(value);
}

/** Meta takes a phone number in `to` and a BSUID in `recipient`. */
export function recipientField(address) {
  return isBsuid(address) ? { recipient: address } : { to: address };
}

export function bsuidOfMessage(message, value = null) {
  const id = message?.from_user_id || value?.contacts?.[0]?.user_id;
  return isBsuid(id) ? id : null;
}

export async function getLinkByBsuid(bsuid, { channel = null, statuses = ["active"] } = {}) {
  if (!bsuid) return null;
  const { data, error } = await supabase
    .from("samvaadik_wa_links")
    .select("link_id, user_id, wa_id, status, role, staff_id, bsuid, channel_id")
    .eq("bsuid", bsuid)
    .eq("channel_id", pickChannel(channel).channel_id)
    .in("status", statuses)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

/** Puts this BSUID on this link (and its staff row), and nowhere else. */
export async function saveBsuid(link, bsuid) {
  if (!link || !bsuid) return;
  const channel = pickChannel(null);
  try {
    let q = await supabase
      .from("samvaadik_wa_links")
      .update({ bsuid: null })
      .eq("bsuid", bsuid)
      .eq("channel_id", channel.channel_id)
      .neq("link_id", link.link_id);
    if (q.error) throw q.error;
    q = await supabase
      .from("samvaadik_wa_links")
      .update({ bsuid })
      .eq("link_id", link.link_id);
    if (q.error) throw q.error;
    // ops_staff.bsuid is the person's id on the shared Samvaadik number
    if (link.staff_id && channel.isShared) {
      q = await supabase
        .from("ops_staff")
        .update({ bsuid: null })
        .eq("bsuid", bsuid)
        .neq("staff_id", link.staff_id);
      if (q.error) throw q.error;
      q = await supabase
        .from("ops_staff")
        .update({ bsuid })
        .eq("staff_id", link.staff_id);
      if (q.error) throw q.error;
    }
  } catch (err) {
    console.error("[WaIdentity] could not save BSUID:", err.message || err);
  }
}

/** Meta tells us when someone's BSUID changes, as a `system` message. */
async function handleSystemMessage(message) {
  const sys = message.system || {};
  const previous = sys.previous_user_id || message.previous_user_id;
  const next = sys.user_id || message.user_id || message.from_user_id;
  if (!isBsuid(previous) || !isBsuid(next) || previous === next) return;
  const link = await getLinkByBsuid(previous);
  if (!link) return;
  if (sys.type === "user_changed_user_id") {
    await saveBsuid(link, next);
    return;
  }
  // A new phone number: the number we have for them is no longer right. Stop
  // matching this link by BSUID; they connect again with a fresh code.
  await supabase
    .from("samvaadik_wa_links")
    .update({ bsuid: null })
    .eq("link_id", link.link_id);
  if (link.staff_id && pickChannel(null).isShared) {
    await supabase
      .from("ops_staff")
      .update({ bsuid: null })
      .eq("staff_id", link.staff_id);
  }
}

/**
 * Works out the address to use for this inbound message.
 *   { from, bsuid }            carry on as usual
 *   { from, bsuid, mismatch }  the number is linked to a DIFFERENT WhatsApp
 *                              account (e.g. a recycled SIM): don't treat the
 *                              sender as that person
 *   null                       nothing to do (system event, or no sender)
 */
export async function resolveSender(value, normalizePhone) {
  const message = value?.messages?.[0];
  if (!message) return null;
  if (message.type === "system") {
    try {
      await handleSystemMessage(message);
    } catch (err) {
      console.error("[WaIdentity] system message failed:", err.message || err);
    }
    return null;
  }

  const phone = message.from ? normalizePhone(message.from) : null;
  const bsuid = bsuidOfMessage(message, value);
  if (!bsuid) return phone ? { from: phone, bsuid: null } : null;

  try {
    // 'pending' too: someone asked to move to this number, replying YES
    const known = await getLinkByBsuid(bsuid, { statuses: ["active", "pending"] });
    if (known) return { from: known.wa_id, bsuid };
    if (!phone) return { from: bsuid, bsuid };

    const { data: link, error } = await supabase
      .from("samvaadik_wa_links")
      .select("link_id, staff_id, bsuid")
      .eq("wa_id", phone)
      .eq("channel_id", pickChannel(null).channel_id)
      .in("status", ["active", "pending"])
      .maybeSingle();
    if (error) throw error;
    if (link?.bsuid && link.bsuid !== bsuid)
      return { from: phone, bsuid, mismatch: true };
    if (link) await saveBsuid(link, bsuid);
    return { from: phone, bsuid };
  } catch (err) {
    // e.g. the migration hasn't run yet: behave exactly as before Phase 4
    console.error(
      "[WaIdentity] lookup failed, using phone:",
      err.message || err,
    );
    return phone ? { from: phone, bsuid: null } : null;
  }
}
