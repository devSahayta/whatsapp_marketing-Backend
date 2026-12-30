// services/ops/opsChannelService.js
//
// Phase 8: which WhatsApp number does the team assistant use?
//
//   shared  the Samvaadik (Sahayta) number from the ASSISTANT_* env vars.
//           Every business, unless it switched to its own number.
//   own     a number in the business's own WhatsApp account (whatsapp_accounts):
//             2a  a second number used only by the team
//             2b  the number customers already write to (shares_customer_number);
//                 only known team members reach the team assistant, everyone
//                 else goes to the customer chatbot as before
//
// A "channel" object carries everything needed to send from it:
//   { channel_id, mode, isShared, owner_user_id, phone_number_id, token,
//     waba_id, app_id, app_secret, display_number, display_name,
//     shares_customer_number, status }
//
// The CURRENT channel: while one inbound message is handled, every send and
// every link lookup must use the number that message arrived on. That is kept
// in an AsyncLocalStorage (runWithChannel), so the many send calls in the
// controllers need no extra argument. Messages we start on our own
// (reminders, summaries) pass the channel explicitly (opsNotifyService).
// Outside any context the shared channel is used: exactly the old behaviour.
//
// This file must stay light (only supabase): samvaadikWaService imports it.

import { AsyncLocalStorage } from "node:async_hooks";
import { supabase } from "../../config/supabase.js";

export const SHARED_CHANNEL_ID = "00000000-0000-0000-0000-000000000001";

const store = new AsyncLocalStorage();
const TTL_MS = 30 * 1000;
const byOwner = new Map(); // owner -> { at, channel }
const byNumber = new Map(); // phone_number_id -> { at, channel|null }

export function sharedChannel() {
  return {
    channel_id: SHARED_CHANNEL_ID,
    mode: "shared",
    isShared: true,
    owner_user_id: null,
    phone_number_id: process.env.ASSISTANT_PHONE_NUMBER_ID || null,
    token: process.env.ASSISTANT_WA_TOKEN || null,
    waba_id: process.env.ASSISTANT_WABA_ID || null,
    app_id: null,
    app_secret:
      process.env.ASSISTANT_WEBHOOK_APP_SECRET || process.env.META_APP_SECRET || null,
    display_number: process.env.ASSISTANT_WHATSAPP_BUSINESS_NUMBER || null,
    display_name: "Sahayta",
    shares_customer_number: false,
    status: "live",
  };
}

/** Runs fn with `channel` as the current channel (for all sends and lookups inside). */
export function runWithChannel(channel, fn) {
  return store.run(channel || sharedChannel(), fn);
}

/** The channel of the message being handled, or the shared one. */
export function currentChannel() {
  return store.getStore() || sharedChannel();
}

/** Picks the given channel, else the current one. */
export function pickChannel(channel) {
  return channel || currentChannel();
}

/** Adds "this channel only" to a samvaadik_wa_links query. */
export function onChannel(query, channel) {
  return query.eq("channel_id", pickChannel(channel).channel_id);
}

export function forgetChannel(owner_user_id) {
  byOwner.delete(owner_user_id);
  byNumber.clear();
}

const CHANNEL_FIELDS =
  "channel_id, owner_user_id, mode, wa_account_id, phone_number_id, display_number, display_name, shares_customer_number, status, templates_status, last_error, owner_told_at, activated_at, switched_back_at, created_at, updated_at";

/** The business's channel row (any status), or null. */
export async function getChannelRow(owner_user_id) {
  const { data, error } = await supabase
    .from("ops_channels")
    .select(CHANNEL_FIELDS)
    .eq("owner_user_id", owner_user_id)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

/** A channel row + the business's WhatsApp account = something we can send from. */
export async function hydrate(row) {
  if (!row) return null;
  if (row.channel_id === SHARED_CHANNEL_ID) return sharedChannel();
  let account = null;
  if (row.wa_account_id) {
    const { data, error } = await supabase
      .from("whatsapp_accounts")
      .select(
        "wa_id, app_id, app_secret, waba_id, system_user_access_token, access_token_expires_at",
      )
      .eq("wa_id", row.wa_account_id)
      .maybeSingle();
    if (error) throw error;
    account = data;
  }
  return {
    ...row,
    isShared: false,
    token: account?.system_user_access_token || null,
    token_expires_at: account?.access_token_expires_at || null,
    waba_id: account?.waba_id || null,
    app_id: account?.app_id || process.env.META_APP_ID || null,
    app_secret: account?.app_secret || process.env.META_APP_SECRET || null,
  };
}

/**
 * The number this business's TEAM uses right now: its own channel once it is
 * live, otherwise the shared one. Kept 30 seconds.
 */
export async function getTeamChannel(owner_user_id) {
  if (!owner_user_id) return sharedChannel();
  const hit = byOwner.get(owner_user_id);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.channel;
  let channel = sharedChannel();
  try {
    const row = await getChannelRow(owner_user_id);
    if (row && row.mode === "own" && row.status === "live") {
      const own = await hydrate(row);
      if (own?.token && own.phone_number_id) channel = own;
    }
  } catch (err) {
    // e.g. the Phase 8 SQL has not run yet: behave as before
    console.error("[OpsChannel] team channel lookup failed:", err.message || err);
  }
  byOwner.set(owner_user_id, { at: Date.now(), channel });
  return channel;
}

/** Same as runWithChannel, with this business's team channel. */
export async function withTeamChannel(owner_user_id, fn) {
  return runWithChannel(await getTeamChannel(owner_user_id), fn);
}

/**
 * Which channel an inbound webhook belongs to, by the number it arrived on.
 *   shared env number   -> the shared channel
 *   a business's number -> its channel, when the team assistant should answer
 *                          there: live, or (dedicated numbers only) set up /
 *                          switched back, so people get a clear reply
 *   anything else       -> null (normal customer handling)
 */
export async function channelForInbound(phone_number_id) {
  if (!phone_number_id) return null;
  if (
    process.env.ASSISTANT_PHONE_NUMBER_ID &&
    phone_number_id === process.env.ASSISTANT_PHONE_NUMBER_ID
  ) {
    return sharedChannel();
  }
  const hit = byNumber.get(phone_number_id);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.channel;
  let channel = null;
  try {
    const { data, error } = await supabase
      .from("ops_channels")
      .select(CHANNEL_FIELDS)
      .eq("phone_number_id", phone_number_id)
      .eq("mode", "own")
      .maybeSingle();
    if (error) throw error;
    if (
      data &&
      (data.status === "live" ||
        (!data.shares_customer_number && ["ready", "off", "error"].includes(data.status)))
    ) {
      channel = await hydrate(data);
    }
  } catch (err) {
    console.error("[OpsChannel] inbound channel lookup failed:", err.message || err);
  }
  byNumber.set(phone_number_id, { at: Date.now(), channel });
  return channel;
}

/** wa.me link to a channel's number, optionally with text filled in. */
export function waMeFor(channel, text = null) {
  const number = String(pickChannel(channel).display_number || "").replace(/\D/g, "");
  if (!number) return null;
  return `https://wa.me/${number}${text ? `?text=${encodeURIComponent(text)}` : ""}`;
}

/** "+91 98765 43210"-ish for messages. */
export function prettyNumber(channel) {
  const d = String(pickChannel(channel).display_number || "").replace(/\D/g, "");
  if (!d) return "the team number";
  if (d.length === 12 && d.startsWith("91")) return `+91 ${d.slice(2, 7)} ${d.slice(7)}`;
  return `+${d}`;
}
