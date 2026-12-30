// services/ops/opsMetaFeeService.js
//
// Meta's fee for the templates the Team assistant sends on the shared
// Samvaadik number (Phase 6). Same credit rule as everything else:
// real cost x 2, rounded UP to a whole credit, minimum 1 credit.
//
//   1. reachNumber sends a template  -> recordTemplateSend() adds a row to
//      ops_template_sends (status "sent").
//   2. Meta's status update arrives  -> chargeFromStatuses(). Meta tells us,
//      for THAT message, whether it is billable and its price category
//      (utility / marketing / ...). If Meta moved a template to marketing,
//      the message says "marketing" and is charged at the marketing price.
//      The row is claimed once (status "sent" -> "charged"), so a message is
//      never charged twice. Not billable / never delivered = no charge.
//   3. Every night (~02:00 India time) refreshMetaRates() reads what Meta
//      really charged our WhatsApp account per category and country in the
//      last days (pricing_analytics) and stores the average price per
//      message in ops_meta_rates. The newest price is used for charging.
//
// Template category changes (Meta webhook "template_category_update") are
// written to whatsapp_templates and logged loudly when a Team template is
// affected (staff would then be getting a marketing-priced message).

import axios from "axios";
import { randomUUID } from "crypto";
import { supabase } from "../../config/supabase.js";
import { realRupeesToCredits } from "../../config/creditConfig.js";
import { chargeOpsMetaFee } from "./opsBillingService.js";
import { localNow } from "./opsDigestService.js";

const GRAPH = "https://graph.facebook.com/v23.0";
const RATES_TZ = "Asia/Kolkata";
const CATEGORIES = new Set(["marketing", "utility", "authentication", "service"]);
const DEFAULT_CATEGORY = "utility"; // all ops_* templates are approved as Utility
const DEFAULT_COUNTRY = "IN";

// Calling codes -> ISO country, for the price lookup. Unknown = India price.
const CALLING_CODES = [
  ["971", "AE"], ["966", "SA"], ["974", "QA"], ["968", "OM"], ["965", "KW"],
  ["973", "BH"], ["977", "NP"], ["880", "BD"], ["94", "LK"], ["91", "IN"],
  ["65", "SG"], ["60", "MY"], ["61", "AU"], ["44", "GB"], ["1", "US"],
];

export function countryOf(wa_id) {
  const digits = String(wa_id || "").replace(/\D/g, "");
  for (const [code, iso] of CALLING_CODES) {
    if (digits.startsWith(code)) return iso;
  }
  return DEFAULT_COUNTRY;
}

// ── 1. Record a send ──────────────────────────────────────────────────────

/**
 * Called by reachNumber after a template went out. link = the person's link
 * row (user_id = the business). Never throws.
 */
export async function recordTemplateSend({ link, wa_id, template_name, wamid, channel = null }) {
  try {
    const id = wamid || `dryrun:${randomUUID()}`; // dry run has no wamid
    // Phase 8: from the business's own number Meta bills the business
    // directly, so we never charge the fee (kept for counts only).
    const own = channel && !channel.isShared;
    const row = {
      owner_user_id: link.user_id,
      staff_id: link.staff_id || null,
      wa_id,
      template_name,
      wamid: id,
      country: countryOf(wa_id),
    };
    if (channel) row.channel_id = channel.channel_id;
    if (own) Object.assign(row, { status: "not_billable", billable: false });
    const { error } = await supabase.from("ops_template_sends").insert(row);
    if (error && error.code !== "23505") throw error;
    return id;
  } catch (err) {
    console.error("[OpsMetaFee] send not recorded:", err.message || err);
    return null;
  }
}

// ── 2. Charge from Meta's status updates ──────────────────────────────────

/** Newest price for a category and country, in rupees per message. */
export async function rateFor(category, country = DEFAULT_COUNTRY) {
  for (const c of [country, DEFAULT_COUNTRY]) {
    const { data, error } = await supabase
      .from("ops_meta_rates")
      .select("rate_rupees, source, effective_on")
      .eq("category", category)
      .eq("country", c)
      .order("effective_on", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(5);
    if (error) throw error;
    if (data?.length) {
      // Same day: a measured price beats the rate-card seed.
      const day = data[0].effective_on;
      const best =
        data.find((r) => r.effective_on === day && r.source === "pricing_analytics") ||
        data[0];
      return Number(best.rate_rupees);
    }
  }
  return null;
}

/** Credits for one message at this real price: x2, rounded up, min 1. */
export function creditsForFee(rupees) {
  return realRupeesToCredits(Number(rupees) || 0);
}

function pricingOf(statusObj) {
  const p = statusObj?.pricing || statusObj?.conversation?.pricing || null;
  if (!p) return null;
  const category = String(p.category || "").toLowerCase();
  return {
    billable: p.billable !== false,
    category: CATEGORIES.has(category) ? category : null,
    type: p.type || null,
  };
}

/**
 * Meta status updates for the ASSISTANT number. Only rows we recorded in
 * ops_template_sends are touched; anything else is ignored. Never throws.
 */
export async function chargeFromStatuses(statuses = []) {
  const out = { charged: 0, not_billable: 0, failed: 0 };
  for (const s of statuses || []) {
    try {
      const r = await chargeOne(s);
      if (r) out[r] = (out[r] || 0) + 1;
    } catch (err) {
      console.error("[OpsMetaFee] status not handled:", err.message || err);
    }
  }
  return out;
}

async function claim(wamid, patch) {
  const { data, error } = await supabase
    .from("ops_template_sends")
    .update(patch)
    .eq("wamid", wamid)
    .eq("status", "sent")
    .select("*")
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

async function chargeOne(statusObj) {
  const wamid = statusObj?.id;
  const status = statusObj?.status;
  if (!wamid || !status) return null;

  if (status === "failed") {
    const row = await claim(wamid, { status: "failed" });
    return row ? "failed" : null;
  }
  // Meta charges a template when it is delivered (a "read" means delivered).
  if (status !== "delivered" && status !== "read") return null;

  const pricing = pricingOf(statusObj);
  if (pricing && !pricing.billable) {
    const row = await claim(wamid, {
      status: "not_billable",
      billable: false,
      pricing_category: pricing.category,
    });
    return row ? "not_billable" : null;
  }

  const category = pricing?.category || DEFAULT_CATEGORY;
  const row = await claim(wamid, {
    status: "charged",
    billable: true,
    pricing_category: category,
    charged_at: new Date().toISOString(),
  });
  if (!row) return null; // not ours, or already charged

  const rate = await rateFor(category, row.country);
  if (rate === null) {
    console.error(`[OpsMetaFee] no price for ${category}/${row.country}: ${wamid} NOT charged`);
    await supabase
      .from("ops_template_sends")
      .update({ credits_charged: 0 })
      .eq("send_id", row.send_id);
    return "charged";
  }
  const credits = creditsForFee(rate);
  const r = await chargeOpsMetaFee(row.owner_user_id, {
    credits,
    metaRupees: rate,
    staffId: row.staff_id,
    wamid,
    templateName: row.template_name,
    category,
  });
  await supabase
    .from("ops_template_sends")
    .update({
      rate_rupees: rate,
      credits_charged: r.charged,
      transaction_id: r.transaction_id || null,
    })
    .eq("send_id", row.send_id);
  if (category !== DEFAULT_CATEGORY) {
    console.warn(
      `[OpsMetaFee] ${row.template_name} was charged by Meta as ${category.toUpperCase()} (${wamid})`,
    );
  }
  return "charged";
}

// ── 3. Nightly price refresh ──────────────────────────────────────────────

/**
 * Reads what Meta charged the shared account per day, category and country
 * over the last `days` days and stores the average price per message.
 * Safe to run more than once (one row per category, country and day).
 */
export async function refreshMetaRates({ days = 3, now = new Date() } = {}) {
  const waba = process.env.ASSISTANT_WABA_ID;
  const token = process.env.ASSISTANT_WA_TOKEN;
  if (!waba || !token) return { skipped: "ASSISTANT_WABA_ID or token not set" };

  const end = Math.floor(now.getTime() / 1000);
  const start = end - days * 24 * 60 * 60;
  const fields =
    `pricing_analytics.start(${start}).end(${end}).granularity(DAILY)` +
    `.dimensions(["PRICING_CATEGORY","PRICING_TYPE","COUNTRY"])`;
  const res = await axios.get(`${GRAPH}/${waba}`, {
    params: { fields, access_token: token },
    timeout: 15000,
  });
  const points = (res.data?.pricing_analytics?.data || []).flatMap(
    (d) => d.data_points || [],
  );

  const rows = [];
  for (const p of points) {
    const category = String(p.pricing_category || "").toLowerCase();
    if (!CATEGORIES.has(category)) continue;
    if (String(p.pricing_type || "").toUpperCase() !== "REGULAR") continue;
    const volume = Number(p.volume) || 0;
    const cost = Number(p.cost) || 0;
    if (volume <= 0 || cost <= 0) continue;
    rows.push({
      category,
      country: String(p.country || DEFAULT_COUNTRY).toUpperCase(),
      rate_rupees: Math.round((cost / volume) * 10000) / 10000,
      source: "pricing_analytics",
      effective_on: localNow(RATES_TZ, new Date(Number(p.start) * 1000)).day,
      volume,
    });
  }
  if (rows.length) {
    const { error } = await supabase
      .from("ops_meta_rates")
      .upsert(rows, { onConflict: "category,country,effective_on,source" });
    if (error) throw error;
  }
  return { saved: rows.length };
}

/** Called on every 5-minute cron tick: refreshes prices once, ~02:00 IST. */
export async function maybeRefreshMetaRates(now = new Date()) {
  const local = localNow(RATES_TZ, now);
  if (local.minutes < 120 || local.minutes >= 130) return null;
  try {
    const r = await refreshMetaRates({ now });
    console.log(`[OpsMetaFee] nightly prices: ${r.saved ?? 0} saved${r.skipped ? ` (${r.skipped})` : ""}`);
    return r;
  } catch (err) {
    const e = err.response?.data?.error;
    console.error("[OpsMetaFee] nightly price refresh failed:", e?.message || err.message);
    return { error: e?.message || err.message };
  }
}

// ── Template category changes (webhook "template_category_update") ────────

export async function handleTemplateCategoryUpdate(wabaId, value = {}) {
  const templateId = value.message_template_id ? String(value.message_template_id) : null;
  const name = value.message_template_name || "";
  const next = value.new_category || value.correct_category || null;
  const prev = value.previous_category || null;
  console.warn(
    `[TemplateCategory] ${name || templateId} (WABA ${wabaId}): ${prev || "?"} -> ${next || "?"}`,
  );
  if (templateId && value.new_category) {
    const { error } = await supabase
      .from("whatsapp_templates")
      .update({ category: String(value.new_category).toUpperCase() })
      .eq("template_id", templateId);
    if (error) console.error("[TemplateCategory] not saved:", error.message);
  }
  if (name.startsWith("ops_") && String(next || "").toUpperCase() === "MARKETING") {
    console.error(
      `[TemplateCategory] ATTENTION: Team template ${name} is now MARKETING on Meta. ` +
        `Team members will get marketing-priced messages; redraft it as Utility.`,
    );
  }
}
