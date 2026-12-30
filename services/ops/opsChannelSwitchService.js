// services/ops/opsChannelSwitchService.js
//
// Phase 8: moving a business's team to its own WhatsApp number, and back.
//
//   1. chooseNumber    the owner picks a number of their connected WhatsApp
//                      account: a second, team-only number (2a) or the number
//                      customers use (2b)                       status: draft
//   2. submitTemplates the standard Team templates go to their account
//                                                  status: templates_pending
//                      ... Meta approves them (webhook / "Check now") -> ready
//   3. goLive          the team moves: everyone linked today gets a
//                      "Reply YES to continue" message from the new number
//                      (status: live). Until a person replies YES their old
//                      link on the shared number keeps working, so nobody
//                      misses a reminder. YES = their fresh consent for the
//                      new number; STOP = leave the team.
//   4. switchBack      back to the shared number (also automatic when the
//                      business's Meta connection stops working)    status: off
//
// The owner's own Samvaadik assistant (campaigns, templates ...) stays on the
// shared number: their owner link there is never closed. Team messages for
// the owner move with the team once the owner replies YES on the new number.
//
// Only for businesses with the own_channel feature (switched on by us).

import axios from "axios";
import { supabase } from "../../config/supabase.js";
import {
  SHARED_CHANNEL_ID,
  sharedChannel,
  getChannelRow,
  hydrate,
  forgetChannel,
  prettyNumber,
} from "./opsChannelService.js";
import {
  provisionTemplates,
  syncTemplates,
  templateProgress,
  recomputeChannel,
} from "./opsTemplateRegistryService.js";
import { cancelOutboxFor, waitingFor } from "./opsOutboxService.js";
import { isFeatureOn } from "./opsFeatureService.js";
import { getWhatsappAccount } from "../waAccountService.js";
import {
  sendAssistantTemplate,
  sendAssistantWhatsAppText,
  clearSession,
  normalizeWaId,
} from "../samvaadikWaService.js";
import { isBsuid } from "../waIdentityService.js";
import { firstName, reachNumber, reachOwner } from "./opsNotifyService.js";
import { recordTemplateSend } from "./opsMetaFeeService.js";
import { getBusinessName, getStaffById, removeStaffMember } from "./opsService.js";
import { OPS_TEMPLATE_LANGUAGE } from "../../config/opsTemplates.js";

const GRAPH = "https://graph.facebook.com/v21.0";
const TOKEN_MARGIN_DAYS = 14; // don't go live on a Meta connection that ends soon
const TOKEN_WARN_DAYS = 7;

const YES_RE =
  /^\s*(yes|y|yeah|yep|ok|okay|i agree|agree|agreed|sure|haan|han|ha|continue)\s*[.!]?\s*$/i;
const STOP_RE = /^\s*(stop|leave|opt ?out|unsubscribe|remove me|leave team|no)\s*[.!]?\s*$/i;

export class ChannelError extends Error {
  constructor(message, code = "CHANNEL_ERROR", status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const digits = (v) => String(v || "").replace(/\D/g, "");

async function requireFeature(owner_user_id) {
  if (!(await isFeatureOn(owner_user_id, "own_channel"))) {
    throw new ChannelError(
      "Using your own WhatsApp number for the team isn't switched on for your account yet. Please contact Samvaadik.",
      "FEATURE_OFF",
      403,
    );
  }
}

async function account(owner_user_id) {
  try {
    return await getWhatsappAccount(owner_user_id);
  } catch {
    throw new ChannelError(
      "Connect your WhatsApp Business account first (Integrations > WhatsApp).",
      "NO_ACCOUNT",
      409,
    );
  }
}

function tokenEndsSoon(expiresAt, days) {
  if (!expiresAt) return false; // unknown / never
  return new Date(expiresAt).getTime() < Date.now() + days * 24 * 60 * 60 * 1000;
}

// ── 0. What the Settings page shows ───────────────────────────────────────

export async function getChannelView(owner_user_id) {
  const available = await isFeatureOn(owner_user_id, "own_channel");
  const shared = sharedChannel();
  const base = {
    available,
    shared_number: prettyNumber(shared),
    using: "shared",
    channel: null,
  };
  const row = await getChannelRow(owner_user_id);
  if (!row) return base;

  const [progress, waiting, links, ch] = await Promise.all([
    templateProgress(row.channel_id),
    waitingFor(owner_user_id),
    supabase
      .from("samvaadik_wa_links")
      .select("status, role")
      .eq("channel_id", row.channel_id)
      .eq("user_id", owner_user_id)
      .in("status", ["active", "pending"]),
    hydrate(row),
  ]);
  const moved = { active: 0, pending: 0 };
  for (const l of links.data || []) moved[l.status] += 1;
  return {
    ...base,
    using: row.status === "live" ? "own" : "shared",
    channel: {
      ...row,
      number: prettyNumber(ch),
      layout: row.shares_customer_number ? "same_as_customers" : "team_only",
      token_expires_at: ch?.token_expires_at || null,
      token_ends_soon: tokenEndsSoon(ch?.token_expires_at, TOKEN_WARN_DAYS),
    },
    templates: progress,
    waiting,
    moved,
  };
}

// ── 1. Choosing the number ────────────────────────────────────────────────

/** The numbers in the business's WhatsApp account, for the picker. */
export async function listNumbers(owner_user_id) {
  await requireFeature(owner_user_id);
  const acc = await account(owner_user_id);
  let numbers;
  try {
    const res = await axios.get(`${GRAPH}/${acc.waba_id}/phone_numbers`, {
      params: {
        fields: "id,display_phone_number,verified_name,status,quality_rating,code_verification_status,platform_type",
        access_token: acc.system_user_access_token,
      },
      timeout: 15000,
    });
    numbers = res.data?.data || [];
  } catch (err) {
    const e = err.response?.data?.error;
    if (Number(e?.code) === 190) {
      throw new ChannelError(
        "Your WhatsApp connection to Meta has expired. Reconnect WhatsApp (Integrations), then try again.",
        "TOKEN",
        409,
      );
    }
    throw new ChannelError(e?.message || err.message, "META", 502);
  }
  const { data: taken } = await supabase
    .from("ops_channels")
    .select("phone_number_id, owner_user_id")
    .in("phone_number_id", numbers.map((n) => n.id));
  const takenBy = new Map((taken || []).map((t) => [t.phone_number_id, t.owner_user_id]));
  // The Samvaadik (shared) number can never be a business's own team number:
  // inbound on it always routes to the shared channel.
  const sharedId = sharedChannel().phone_number_id;
  return numbers.map((n) => {
    const is_samvaadik = !!sharedId && n.id === String(sharedId);
    return {
      phone_number_id: n.id,
      number: n.display_phone_number,
      name: n.verified_name || null,
      status: n.status || null,
      quality: n.quality_rating || null,
      same_as_customers: n.id === acc.phone_number_id,
      is_samvaadik,
      usable: !is_samvaadik && (!takenBy.has(n.id) || takenBy.get(n.id) === owner_user_id),
      connected: !n.status || n.status === "CONNECTED",
    };
  });
}

export async function chooseNumber(owner_user_id, phone_number_id) {
  await requireFeature(owner_user_id);
  const current = await getChannelRow(owner_user_id);
  if (current?.status === "live") {
    throw new ChannelError(
      "Your team is on this number now. Switch back to the Samvaadik number first.",
      "LIVE",
      409,
    );
  }
  const numbers = await listNumbers(owner_user_id);
  const pick = numbers.find((n) => n.phone_number_id === String(phone_number_id));
  if (!pick) throw new ChannelError("That number is not in your WhatsApp account.", "BAD_NUMBER", 404);
  if (!pick.usable) throw new ChannelError("That number is already used by another account.", "TAKEN", 409);
  const acc = await account(owner_user_id);

  const now = new Date().toISOString();
  const fields = {
    owner_user_id,
    mode: "own",
    wa_account_id: acc.wa_id,
    phone_number_id: pick.phone_number_id,
    display_number: digits(pick.number),
    display_name: pick.name,
    shares_customer_number: pick.same_as_customers,
    last_error: null,
    updated_at: now,
  };
  let row;
  if (current) {
    // A different WhatsApp account = its templates must be submitted again.
    if (current.wa_account_id && current.wa_account_id !== acc.wa_id) {
      await supabase.from("ops_template_registry").delete().eq("channel_id", current.channel_id);
    }
    const { data, error } = await supabase
      .from("ops_channels")
      .update({ ...fields, status: "draft" })
      .eq("channel_id", current.channel_id)
      .select("*")
      .single();
    if (error) throw error;
    row = data;
  } else {
    const { data, error } = await supabase
      .from("ops_channels")
      .insert({ ...fields, status: "draft", templates_status: "none" })
      .select("*")
      .single();
    if (error) throw error;
    row = data;
  }
  forgetChannel(owner_user_id);
  // Templates belong to the account, not the number: approved ones count.
  const progress = await recomputeChannel(row.channel_id);
  if (progress.templates_status === "approved") {
    await supabase.from("ops_channels").update({ status: "ready" }).eq("channel_id", row.channel_id);
  }
  return getChannelView(owner_user_id);
}

// ── 2. Templates ──────────────────────────────────────────────────────────

async function ownChannel(owner_user_id) {
  const row = await getChannelRow(owner_user_id);
  if (!row || row.mode !== "own") {
    throw new ChannelError("Choose your number first.", "NO_CHANNEL", 409);
  }
  const ch = await hydrate(row);
  if (!ch.token || !ch.waba_id) {
    throw new ChannelError("Connect your WhatsApp Business account first.", "NO_ACCOUNT", 409);
  }
  return ch;
}

export async function submitTemplates(owner_user_id) {
  await requireFeature(owner_user_id);
  const ch = await ownChannel(owner_user_id);
  if (ch.status === "draft" || ch.status === "off" || ch.status === "error") {
    await supabase
      .from("ops_channels")
      .update({ status: "templates_pending", updated_at: new Date().toISOString() })
      .eq("channel_id", ch.channel_id);
  }
  const result = await provisionTemplates(ch);
  if (result.templates_status === "approved" && ch.status !== "live") {
    await supabase.from("ops_channels").update({ status: "ready" }).eq("channel_id", ch.channel_id);
  }
  forgetChannel(owner_user_id);
  return { ...(await getChannelView(owner_user_id)), errors: result.errors || [] };
}

export async function refreshTemplates(owner_user_id) {
  const ch = await ownChannel(owner_user_id);
  await syncTemplates(ch);
  return getChannelView(owner_user_id);
}

// ── 3. Going live ─────────────────────────────────────────────────────────

/** Everyone linked to this business on the shared number, to move. */
async function sharedLinksOf(owner_user_id) {
  const { data, error } = await supabase
    .from("samvaadik_wa_links")
    .select("link_id, wa_id, role, staff_id, user_id")
    .eq("user_id", owner_user_id)
    .eq("channel_id", SHARED_CHANNEL_ID)
    .eq("status", "active");
  if (error) throw error;
  return data || [];
}

async function sendSwitchMessage(ch, link, name, business) {
  const r = await sendAssistantTemplate(link.wa_id, "ops_channel_switch", {
    bodyParams: [firstName(name), business].map((p) => String(p).slice(0, 60)),
    buttonPayloads: ["SWITCH:YES", "SWITCH:STOP"],
    language: OPS_TEMPLATE_LANGUAGE,
    channel: ch,
  });
  if (r.ok) {
    await recordTemplateSend({
      link: { user_id: link.user_id, staff_id: link.staff_id || null },
      wa_id: link.wa_id,
      template_name: "ops_channel_switch",
      wamid: r.wamid,
      channel: ch,
    });
  }
  return r;
}

export async function goLive(owner_user_id) {
  await requireFeature(owner_user_id);
  const ch = await ownChannel(owner_user_id);
  if (ch.status === "live") throw new ChannelError("Your team is already on this number.", "LIVE", 409);
  const progress = await recomputeChannel(ch.channel_id);
  if (progress.templates_status !== "approved") {
    throw new ChannelError(
      `WhatsApp has approved ${progress.approved} of ${progress.total} team messages on your number so far. Your team can move once all are approved.`,
      "TEMPLATES",
      409,
    );
  }
  if (tokenEndsSoon(ch.token_expires_at, TOKEN_MARGIN_DAYS)) {
    throw new ChannelError(
      "Your WhatsApp connection to Meta ends soon. Reconnect WhatsApp (Integrations) first, then move your team.",
      "TOKEN",
      409,
    );
  }

  const now = new Date().toISOString();
  await supabase
    .from("ops_channels")
    .update({ status: "live", activated_at: now, last_error: null, updated_at: now })
    .eq("channel_id", ch.channel_id);
  forgetChannel(owner_user_id);
  const live = { ...ch, status: "live" };

  const business = await getBusinessName(owner_user_id);
  const { data: owner } = await supabase
    .from("users")
    .select("name")
    .eq("user_id", owner_user_id)
    .maybeSingle();
  const channelNumber = digits(ch.display_number);
  const result = { asked: 0, failed: 0, skipped: 0 };

  for (const link of await sharedLinksOf(owner_user_id)) {
    let wa_id = link.wa_id;
    let name = owner?.name || "there";
    if (link.staff_id) {
      const staff = await getStaffById(link.staff_id);
      if (!staff || staff.status !== "active") {
        if (link.role !== "owner") {
          result.skipped += 1;
          continue;
        }
      } else {
        name = staff.name;
        // a BSUID belongs to one business's number: use their phone number
        if (isBsuid(wa_id)) wa_id = normalizeWaId(staff.phone);
      }
    }
    // the owner using the business number on their own phone can't message it
    if (!wa_id || isBsuid(wa_id) || digits(wa_id) === channelNumber) {
      result.skipped += 1;
      continue;
    }
    const { data: pending, error } = await supabase
      .from("samvaadik_wa_links")
      .upsert(
        {
          channel_id: ch.channel_id,
          wa_id,
          user_id: owner_user_id,
          role: link.role,
          staff_id: link.staff_id || null,
          status: "pending",
          linked_at: now,
          unlinked_at: null,
          last_inbound_at: null,
        },
        { onConflict: "channel_id,wa_id" },
      )
      .select("link_id, wa_id, user_id, staff_id, role")
      .single();
    if (error) {
      console.error("[OpsChannel] pending link failed:", error.message);
      result.failed += 1;
      continue;
    }
    await clearSession(pending.link_id);
    const r = await sendSwitchMessage(live, pending, name, business);
    if (r.ok) result.asked += 1;
    else result.failed += 1;
  }

  // New invites from now on open the new number.
  await supabase
    .from("samvaadik_wa_link_codes")
    .update({ used_at: now })
    .eq("user_id", owner_user_id)
    .neq("role", "owner")
    .is("used_at", null);

  return { ...(await getChannelView(owner_user_id)), result };
}

/**
 * A message on a business's own number from someone asked to move there
 * (their link is 'pending'). Returns true when handled.
 */
export async function handleSwitchReply(channel, from, message) {
  if (channel.isShared) return false;
  const { data: link } = await supabase
    .from("samvaadik_wa_links")
    .select("link_id, wa_id, user_id, role, staff_id, status")
    .eq("channel_id", channel.channel_id)
    .eq("wa_id", from)
    .eq("status", "pending")
    .maybeSingle();
  if (!link) return false;

  const text =
    message.type === "text"
      ? message.text?.body || ""
      : message.type === "button"
        ? message.button?.text || ""
        : message.type === "interactive"
          ? message.interactive?.button_reply?.title || ""
          : "";
  const business = await getBusinessName(link.user_id);
  const staff = link.staff_id ? await getStaffById(link.staff_id) : null;
  const name = staff?.name || "";

  if (YES_RE.test(text)) {
    const now = new Date().toISOString();
    await supabase
      .from("samvaadik_wa_links")
      .update({ status: "active", linked_at: now, last_inbound_at: now })
      .eq("link_id", link.link_id);
    // Team members leave the shared number. The owner keeps it: their own
    // Samvaadik assistant (campaigns etc.) stays there.
    if (link.role !== "owner") {
      const { data: old } = await supabase
        .from("samvaadik_wa_links")
        .update({ status: "unlinked", unlinked_at: now })
        .eq("channel_id", SHARED_CHANNEL_ID)
        .eq("user_id", link.user_id)
        .eq("staff_id", link.staff_id)
        .eq("status", "active")
        .select("link_id");
      for (const o of old || []) await clearSession(o.link_id);
    }
    await sendAssistantWhatsAppText(
      from,
      link.role === "owner"
        ? `Done${name ? `, ${name}` : ""}. Team updates for ${business} (summaries, follow-ups) now come to this number. ` +
            `Your Samvaadik assistant for campaigns stays on the Samvaadik number.`
        : `Thank you${name ? ` ${name}` : ""}! You're now connected to ${business}'s team on this number. ` +
            `Your tasks and reminders will come from here. Send *STOP* any time to leave.`,
      channel,
    );
    return true;
  }

  if (STOP_RE.test(text)) {
    if (link.role !== "owner" && link.staff_id) {
      await removeStaffMember(link.staff_id);
      await sendAssistantWhatsAppText(
        from,
        `You've been removed from ${business}'s team. You won't get any more messages. ` +
          `If you want to rejoin, ask your manager for a new invite.`,
        channel,
      );
    } else {
      await supabase
        .from("samvaadik_wa_links")
        .update({ status: "unlinked", unlinked_at: new Date().toISOString() })
        .eq("link_id", link.link_id);
      await sendAssistantWhatsAppText(
        from,
        "OK. Team updates will keep coming to you on the Samvaadik number.",
        channel,
      );
    }
    return true;
  }

  await sendAssistantWhatsAppText(
    from,
    `Namaste${name ? ` ${name}` : ""}! The ${business} team assistant is now on this number. ` +
      `Reply *YES* to continue here, or *STOP* to leave the team.`,
    channel,
  );
  return true;
}

// ── 4. Switching back ─────────────────────────────────────────────────────

export async function switchBack(owner_user_id, { reason = "owner", notify = true } = {}) {
  const row = await getChannelRow(owner_user_id);
  if (!row || row.mode !== "own" || row.status !== "live") {
    throw new ChannelError("Your team already uses the Samvaadik number.", "NOT_LIVE", 409);
  }
  const now = new Date().toISOString();
  await supabase
    .from("ops_channels")
    .update({
      status: reason === "owner" ? "off" : "error",
      switched_back_at: now,
      last_error: reason === "owner" ? null : reason,
      updated_at: now,
    })
    .eq("channel_id", row.channel_id);
  forgetChannel(owner_user_id);

  const { data: links } = await supabase
    .from("samvaadik_wa_links")
    .select("link_id, wa_id, role, staff_id, status")
    .eq("channel_id", row.channel_id)
    .eq("user_id", owner_user_id)
    .in("status", ["active", "pending"]);

  const result = { back: 0, need_invite: 0 };
  const business = await getBusinessName(owner_user_id);
  for (const l of links || []) {
    await supabase
      .from("samvaadik_wa_links")
      .update({ status: "unlinked", unlinked_at: now })
      .eq("link_id", l.link_id);
    await clearSession(l.link_id);
    if (l.role === "owner" || l.status !== "active" || !l.staff_id) continue;

    // Their old link on the shared number (they agreed to it before).
    const staff = await getStaffById(l.staff_id);
    if (!staff || staff.status !== "active") continue;
    const { data: back } = await supabase
      .from("samvaadik_wa_links")
      .update({ status: "active", unlinked_at: null })
      .eq("channel_id", SHARED_CHANNEL_ID)
      .eq("user_id", owner_user_id)
      .eq("staff_id", l.staff_id)
      .eq("status", "unlinked")
      .select("wa_id");
    if (!back?.length) {
      result.need_invite += 1; // joined after the move: needs a new invite
      continue;
    }
    result.back += 1;
    if (notify) {
      await reachNumber(
        back[0].wa_id,
        {
          text: `Hi ${firstName(staff.name)}, the ${business} team assistant is back on this number. Your tasks and reminders will come from here again.`,
          template: {
            name: "ops_reminder",
            params: [firstName(staff.name), business, "the team assistant is back on this number. Your tasks and reminders will come from here again"],
          },
        },
        { urgent: true, owner_user_id },
      );
    }
  }
  await cancelOutboxFor(row.channel_id, "switched back to the Samvaadik number");
  return { ...(await getChannelView(owner_user_id)), result };
}

/** The business's Meta connection stopped working: back to the shared number, owner told. */
export async function autoSwitchBack(owner_user_id, why = "token") {
  const row = await getChannelRow(owner_user_id);
  if (!row || row.status !== "live") return null;
  const reason =
    why === "token"
      ? "Your WhatsApp connection to Meta stopped working (it has expired or was removed)."
      : String(why);
  const out = await switchBack(owner_user_id, { reason, notify: true });
  await reachOwner(
    owner_user_id,
    {
      text:
        `${reason} So your team is back on the Samvaadik number for now, and nobody misses a reminder. ` +
        `Reconnect WhatsApp in Integrations, then move the team again from Team > Settings > WhatsApp number.`,
    },
    { urgent: true },
  );
  return out;
}

/** 10:00-10:10 IST: the once-a-day connection check. */
export function isTokenCheckTime(now = new Date()) {
  const ist = new Date(now.getTime() + 330 * 60 * 1000);
  return ist.getUTCHours() === 10 && ist.getUTCMinutes() < 10;
}

/**
 * Digests job. Every run: read template status for channels still waiting
 * (backup for a missed webhook). With `tokens` (once a day): watch the Meta
 * connection of live channels, warn the owner a week before it ends, switch
 * back once it has.
 */
export async function dailyChannelCheck({ tokens = true } = {}) {
  const out = { synced: 0, warned: 0, switched_back: 0 };
  let rows;
  try {
    const { data, error } = await supabase
      .from("ops_channels")
      .select("*")
      .eq("mode", "own")
      .in("status", tokens ? ["templates_pending", "live"] : ["templates_pending"]);
    if (error) throw error;
    rows = data || [];
  } catch (err) {
    return { ...out, skipped: err.message };
  }
  const today = new Date().toISOString().slice(0, 10);
  for (const row of rows) {
    try {
      const ch = await hydrate(row);
      if (row.status === "templates_pending" || row.templates_status !== "approved") {
        await syncTemplates(ch);
        out.synced += 1;
      }
      if (!tokens || row.status !== "live" || !ch.token_expires_at) continue;
      if (new Date(ch.token_expires_at).getTime() < Date.now()) {
        await autoSwitchBack(row.owner_user_id, "token");
        out.switched_back += 1;
      } else if (
        tokenEndsSoon(ch.token_expires_at, TOKEN_WARN_DAYS) &&
        row.last_error !== `token_warned:${today}`
      ) {
        await supabase
          .from("ops_channels")
          .update({ last_error: `token_warned:${today}` })
          .eq("channel_id", row.channel_id);
        const ends = new Date(ch.token_expires_at).toLocaleDateString("en-IN", {
          day: "numeric",
          month: "short",
        });
        await reachOwner(
          row.owner_user_id,
          {
            text:
              `Your WhatsApp connection to Meta ends on ${ends}. Please reconnect WhatsApp in Integrations before then, ` +
              `otherwise your team moves back to the Samvaadik number.`,
          },
          { urgent: true },
        );
        out.warned += 1;
      }
    } catch (err) {
      console.error("[OpsChannel] daily check failed for", row.owner_user_id, err.message || err);
    }
  }
  return out;
}

/** Plain text for a number this business no longer uses for the team (2a, not live). */
export function notLiveText(channel) {
  return channel.status === "off" || channel.status === "error"
    ? "This team assistant has moved back to the Samvaadik number. Please message your team there."
    : "This number isn't used for the team assistant yet. Please ask your manager.";
}
