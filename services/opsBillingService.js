// services/opsBillingService.js
//
// Credit charging for the Team assistant. It follows EXACTLY the same rule as
// the Samvaadik AI Assistant:
//   * the OWNER pays (every AI step a team member's or manager's message
//     needs is charged to the owner's credits),
//   * each AI step costs: real cost x 2 (USAGE_MARKUP_MULTIPLIER), rounded UP
//     to a whole credit, minimum 1 credit  (realRupeesToCredits),
//   * one row per step is written to credit_transactions as a "deduction", so
//     it shows in the same AI Usage list (steps of one message are grouped).
//
// Uses the atomic database function deduct_credits_atomic, so two messages
// arriving at the same moment can never spend the same credits twice.

import { supabase } from "../config/supabase.js";
import {
  usageToRealRupees,
  realRupeesToCredits,
} from "../config/creditConfig.js";
import { maybeAutoReloadCredits } from "./autoPayService.js";

/** Whole credits for one AI step (same helper the main assistant uses). */
export function opsCreditsForStep(usage) {
  const rupees = usageToRealRupees(usage);
  return rupees > 0 ? realRupeesToCredits(rupees) : 0;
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
 * Charges ONE AI step. Never throws: a billing problem must not break the
 * reply the person is waiting for (it is logged loudly instead).
 * Returns { charged, balance, depleted }.
 *   depleted = the owner did not have enough credits for this step.
 */
export async function chargeOpsStep(
  owner_user_id,
  usage,
  { turnId, step = 1, tools = [] } = {},
) {
  const amount = opsCreditsForStep(usage);
  if (amount === 0) return { charged: 0, balance: null, depleted: false };
  try {
    const { data: balance, error } = await supabase.rpc(
      "deduct_credits_atomic",
      {
        p_user_id: owner_user_id,
        p_amount: amount,
      },
    );
    if (error) throw error;
    if (balance === null || balance === undefined) {
      // Not enough for this step: nothing is deducted (same as the main assistant).
      return {
        charged: 0,
        balance: await getOpsBalance(owner_user_id),
        depleted: true,
      };
    }

    const { error: ledgerErr } = await supabase
      .from("credit_transactions")
      .insert({
        user_id: owner_user_id,
        type: "deduction",
        status: "completed",
        credits: -amount,
        balance_after: Number(balance),
        description: `Team assistant usage [[t=${turnId || "ops"};s=${step};tools=${(tools || []).join(",")}]]`,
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

    return { charged: amount, balance: Number(balance), depleted: false };
  } catch (err) {
    console.error("[OpsBilling] charge failed (NOT charged):", err);
    return { charged: 0, balance: null, depleted: false };
  }
}
