// services/ops/opsBillingService.js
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

import { supabase } from "../../config/supabase.js";
import {
  usageToRealRupees,
  realRupeesToCredits,
  USAGE_MARKUP_MULTIPLIER,
} from "../../config/creditConfig.js";
import { maybeAutoReloadCredits } from "../autoPayService.js";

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
 * Deducts `amount` whole credits from the owner (atomic) and writes one ledger
 * row. Never throws: a billing problem must not break the reply the person is
 * waiting for (it is logged loudly instead).
 * Returns { charged, balance, depleted, realRupees }.
 *   depleted = the owner did not have enough credits for this charge.
 */
async function deductAndLog(
  owner_user_id,
  amount,
  {
    turnId,
    step,
    tools,
    tag,
    realRupees,
    kind = "ai_step",
    staffId = null,
    wamid = null,
    metaRupees = null,
    description = null,
  },
) {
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
      // Not enough for this charge: nothing is deducted (same as the main assistant).
      console.warn(
        `${tag} insufficient credits for this step (needed ${amount}) - nothing deducted, treating as depleted.`,
      );
      return {
        charged: 0,
        balance: await getOpsBalance(owner_user_id),
        depleted: true,
        realRupees,
      };
    }

    // Phase 6: every charge also says what it was for (kind), who caused it
    // and its real cost, so each charge type can be reported on its own.
    const { data: ledgerRow, error: ledgerErr } = await supabase
      .from("credit_transactions")
      .insert({
        user_id: owner_user_id,
        type: "deduction",
        status: "completed",
        credits: -amount,
        balance_after: Number(balance),
        description:
          description ||
          `Team assistant usage [[t=${turnId || "ops"};s=${step};tools=${(tools || []).join(",")}]]`,
        kind,
        staff_id: staffId || null,
        wamid: wamid || null,
        real_cost_rupees:
          kind === "meta_template" ? null : Number(realRupees || 0),
        meta_cost_rupees: metaRupees === null ? null : Number(metaRupees),
      })
      .select("transaction_id")
      .maybeSingle();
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

    console.log(`${tag} balance -> ${Number(balance)} (deducted ${amount})`);
    return {
      charged: amount,
      balance: Number(balance),
      depleted: false,
      realRupees,
      transaction_id: ledgerRow?.transaction_id || null,
    };
  } catch (err) {
    console.error(`${tag} charge failed (NOT charged):`, err);
    return { charged: 0, balance: null, depleted: false, realRupees };
  }
}

/** Charges ONE AI step. Returns { charged, balance, depleted, realRupees }. */
export async function chargeOpsStep(
  owner_user_id,
  usage,
  { turnId, step = 1, tools = [], staffId = null } = {},
) {
  const realRupees = usageToRealRupees(usage);
  const amount = realRupees > 0 ? realRupeesToCredits(realRupees) : 0;
  const tag = `[OpsAI][billing] owner=${owner_user_id} turn=${turnId || "ops"} step=${step}`;
  // Same log shape as the Samvaadik AI Assistant, so the two can be compared in the Vercel logs.
  console.log(
    `${tag} tokens(in=${usage?.input_tokens || 0}, out=${usage?.output_tokens || 0}, ` +
      `cacheWrite=${usage?.cache_creation_input_tokens || 0}, cacheRead=${usage?.cache_read_input_tokens || 0}) ` +
      `realCost=\u20B9${realRupees.toFixed(4)} x${USAGE_MARKUP_MULTIPLIER}=\u20B9${(realRupees * USAGE_MARKUP_MULTIPLIER).toFixed(4)} ` +
      `creditsCharged=${amount} tools=${(tools || []).join(",") || "-"}`,
  );
  if (amount === 0)
    return { charged: 0, balance: null, depleted: false, realRupees };
  return deductAndLog(owner_user_id, amount, {
    turnId,
    step,
    tools,
    tag,
    realRupees,
    kind: "ai_step",
    staffId,
  });
}

/**
 * Charges the speech-to-text cost of ONE voice note. Same rule as an AI step:
 * real cost x 2, rounded UP to a whole credit, minimum 1. It is step 0 of the
 * turn, so the AI Usage list groups it with the AI steps of the same message.
 */
export async function chargeOpsVoice(
  owner_user_id,
  { realRupees, seconds = 0, provider = "", turnId, staffId = null } = {},
) {
  const amount = realRupees > 0 ? realRupeesToCredits(realRupees) : 1;
  const tag = `[OpsAI][billing] owner=${owner_user_id} turn=${turnId || "ops"} step=0`;
  const real = Number(realRupees || 0);
  console.log(
    `${tag} voice provider=${provider} seconds=${Number(seconds).toFixed(1)} ` +
      `realCost=\u20B9${real.toFixed(4)} x${USAGE_MARKUP_MULTIPLIER}=\u20B9${(real * USAGE_MARKUP_MULTIPLIER).toFixed(4)} ` +
      `creditsCharged=${amount} tools=voice_note`,
  );
  return deductAndLog(owner_user_id, amount, {
    turnId,
    step: 0,
    tools: ["voice_note"],
    tag,
    realRupees: real,
    kind: "voice",
    staffId,
  });
}

/**
 * Meta's fee for ONE template the Team assistant sent on the shared number
 * (Phase 6, see opsMetaFeeService). `credits` is already worked out with the
 * same rule (real price x 2, rounded up, min 1). Shows in the same usage list
 * as its own row.
 */
export async function chargeOpsMetaFee(
  owner_user_id,
  { credits, metaRupees, staffId = null, wamid, templateName, category } = {},
) {
  const tag = `[OpsAI][billing] owner=${owner_user_id} meta-fee`;
  console.log(
    `${tag} template=${templateName} category=${category} ` +
      `metaCost=\u20B9${Number(metaRupees || 0).toFixed(4)} x${USAGE_MARKUP_MULTIPLIER} ` +
      `creditsCharged=${credits} wamid=${wamid}`,
  );
  return deductAndLog(owner_user_id, credits, {
    turnId: "tpl",
    step: 0,
    tools: [`template:${templateName}`],
    tag,
    realRupees: 0,
    kind: "meta_template",
    staffId,
    wamid,
    metaRupees,
    description: `Team assistant WhatsApp message fee (${templateName}, ${category}) [[t=tpl-${String(wamid || "").slice(-8)};s=0;tools=template:${templateName}]]`,
  });
}
