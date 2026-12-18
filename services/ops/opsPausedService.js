// services/ops/opsPausedService.js
//
// Team (Operations Assistant), Phase 5: tell the OWNER when the team
// assistant stops because their credits have run out.
//
// Staff already get "The team assistant is paused…" (opsAiService). Until now
// the owner was never told. When that happens we:
//   1. add a dashboard notification (bell icon) that opens the top-up page,
//   2. send a short WhatsApp text to the owner's linked number, only if the
//      owner's 24-hour window is open (no template, so no Meta charge).
// At most once per 12 hours per business, so 20 staff messages do not create
// 20 alerts.
//
// No AI is used, so nothing is charged.

import { supabase } from "../../config/supabase.js";
import { reachOwner } from "./opsNotifyService.js";

export const OPS_PAUSED_TYPE = "ops_paused";
const QUIET_MS = 12 * 60 * 60 * 1000;
const SITE_URL = (process.env.FRONTEND_URL || "https://samvaadik.com").replace(/\/+$/, "");

// Same server instance: skip the database check for a while after an alert.
const recentlyAlerted = new Map(); // owner_user_id -> ms

/**
 * Call when a team member was told the assistant is paused. Never throws.
 * Returns { alerted: boolean, reason? }.
 */
export async function alertOwnerTeamPaused({ owner_user_id, staffName }) {
  try {
    if (!owner_user_id) return { alerted: false, reason: "no owner" };
    const now = Date.now();
    const last = recentlyAlerted.get(owner_user_id);
    if (last && now - last < QUIET_MS) return { alerted: false, reason: "recent" };

    const since = new Date(now - QUIET_MS).toISOString();
    const { data: existing, error } = await supabase
      .from("notifications")
      .select("notification_id")
      .eq("user_id", owner_user_id)
      .eq("type", OPS_PAUSED_TYPE)
      .gte("created_at", since)
      .limit(1);
    if (error) throw error;
    if (existing?.length) {
      recentlyAlerted.set(owner_user_id, now);
      return { alerted: false, reason: "recent" };
    }
    recentlyAlerted.set(owner_user_id, now);

    const who = String(staffName || "A team member").trim().slice(0, 60);
    const { error: insErr } = await supabase.from("notifications").insert({
      user_id: owner_user_id,
      type: OPS_PAUSED_TYPE,
      message_type: "text",
      person_name: "Team assistant",
      message_preview: `Paused: credits used up. ${who} couldn't use it. Top up to restart.`.slice(0, 80),
      is_read: false,
    });
    if (insErr) throw insErr;

    const wa = await reachOwner(
      owner_user_id,
      {
        text:
          `Your team assistant is paused because your Samvaadik credits are used up. ` +
          `${who} just tried to use it.\n\nTop up credits to start it again: ${SITE_URL}/pricing`,
      },
      { urgent: true }, // Phase 6: owner alert, never held
    );
    console.log(
      `[OpsPaused] owner=${owner_user_id} dashboard alert added; whatsapp=${wa.ok ? wa.via : `not sent (${wa.error})`}`,
    );
    return { alerted: true };
  } catch (err) {
    console.error("[OpsPaused] could not alert the owner:", err.message || err);
    return { alerted: false, reason: "error" };
  }
}
