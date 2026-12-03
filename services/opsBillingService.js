// services/opsBillingService.js
//
// Credit charging for the Team assistant. The business owner pays: every AI
// message a team member (or manager) sends costs the OWNER's credits, one
// charge per message (not per internal step), in quarter-credit steps with a
// 0.25 minimum. Each charge is written to credit_transactions with
// type "deduction", so it shows in the same AI Usage list as everything else.
//
// Uses the atomic database function deduct_credits_atomic, so two messages
// arriving at the same moment can never spend the same credits twice.

import { supabase } from "../config/supabase.js";
import {
  usageToRealRupees,
  USAGE_MARKUP_MULTIPLIER,
} from "../config/creditConfig.js";
import { maybeAutoReloadCredits } from "./autoPayService.js";

export const OPS_MIN_CREDITS = 0.25;
const STEP = 0.25;

/** Credits for one message: real cost x markup, rounded UP to 0.25, min 0.25. */
export function opsCreditsForUsage(usage) {
  const rupees = usageToRealRupees(usage);
  const raw = rupees * USAGE_MARKUP_MULTIPLIER;
  return Math.max(OPS_MIN_CREDITS, Math.ceil(raw / STEP) * STEP);
}

export async function getOpsBalance(owner_user_id) {
  const { data, error } = await supabase
    .from("users")
    .select("credits")
    .eq("user_id", owner_user_id)
    .maybeSingle();
  if (error) throw error;
  return Number(data?.credits) || 0;
}

/**
 * Charges one message. Never throws: a billing problem must not break the
 * reply the person is waiting for (it is logged loudly instead).
 * Returns { charged, balance }.
 */
export async function chargeOpsMessage(
  owner_user_id,
  usage,
  { turnId, tools = [] } = {},
) {
  const wanted = opsCreditsForUsage(usage);
  try {
    let amount = wanted;
    let { data: balance, error } = await supabase.rpc("deduct_credits_atomic", {
      p_user_id: owner_user_id,
      p_amount: amount,
    });
    if (error) throw error;

    if (balance === null || balance === undefined) {
      // Not enough for the full charge: take whatever is left (if anything).
      const left = await getOpsBalance(owner_user_id);
      if (left <= 0) return { charged: 0, balance: left };
      amount = Math.floor(left / STEP) * STEP || left;
      const retry = await supabase.rpc("deduct_credits_atomic", {
        p_user_id: owner_user_id,
        p_amount: amount,
      });
      if (retry.error || retry.data === null || retry.data === undefined) {
        return { charged: 0, balance: left };
      }
      balance = retry.data;
    }

    const toolTag = (tools || []).join(",");
    const { error: ledgerErr } = await supabase
      .from("credit_transactions")
      .insert({
        user_id: owner_user_id,
        type: "deduction",
        status: "completed",
        credits: -amount,
        balance_after: Number(balance),
        description: `Team assistant usage [[t=${turnId || "ops"};s=1;tools=${toolTag}]]`,
      });
    if (ledgerErr) {
      console.error(
        "[OpsBilling] ledger write failed (credits WERE deducted):",
        ledgerErr,
      );
    }

    // Same low-balance auto top-up the rest of the assistant uses.
    Promise.resolve(
      maybeAutoReloadCredits(owner_user_id, Number(balance)),
    ).catch(() => {});

    return { charged: amount, balance: Number(balance) };
  } catch (err) {
    console.error("[OpsBilling] charge failed (NOT charged):", err);
    return { charged: 0, balance: null };
  }
}
