// services/ops/opsLedgerService.js
//
// Phase 9: the gold ledger. One ledger per scheme member, in grams (or the
// unit in the scheme settings). Money is turned into units ONCE, at the rate
// of the payment day in the business's time zone, and stored; totals are the
// sum of stored units. Lines are never edited or deleted (the database
// refuses it): a mistake is fixed with a reversing line plus a new line.
//
// Every write goes through the Postgres functions in
// migrations/phase9_gold_ledger.sql (ops_ledger_append / ops_ledger_correct),
// which lock the ledger, refuse a repeated idempotency key and keep the
// totals right. This file plans (checks + a preview text) and calls them.
//
// No rate for the payment day -> the payment waits in ops_ledger_pending and
// the owner is told once; bookWaitingAfterRate() books it when that day's
// rate is set. An older rate is never used.
//
// Real payments arrive in Phase 11. Until then the owner can record TEST
// payments, only while the scheme is in test mode.

import { supabase } from "../../config/supabase.js";
import { scoped } from "../../utils/scoped.js";
import { logEvent } from "./opsEventService.js";
import {
  dayLabel,
  money as amountText,
  timezoneOfBusiness,
  todayIn,
  valueOnDate,
} from "./opsDailyValueService.js";
import { getMember, listMembers } from "./opsRecordService.js";
import { parseDate } from "./opsDueService.js";
import { reachOwner } from "./opsNotifyService.js";

/** Rupees as people write them: Rs 5,000. */
const money = (n) => `Rs ${amountText(n)}`;

export class LedgerError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

export const LEDGER_DEFAULTS = {
  unit: "g",
  decimals: 3,
  rounding: "down",
  rate_source: "daily_value:gold_{purity}",
  rate_date: "payment_date",
};

const LEDGER_COLS =
  "ledger_id, owner_user_id, record_id, unit, decimals, rounding, rate_source, rate_date_rule, balance_units, balance_money, last_seq, status, created_at, closed_at";
const ENTRY_COLS =
  "entry_id, ledger_id, seq, kind, money_amount, rate, rate_value_id, units, balance_units_after, balance_money_after, payment_id, due_id, reverses_entry_id, idempotency_key, entry_date, created_by, confirmed_by, note, created_at";
const PENDING_COLS =
  "pending_id, ledger_id, money_amount, entry_date, rate_key, due_id, idempotency_key, created_by, note, status, alerted_at, booked_entry_id, error, created_at, booked_at";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_AMOUNT = 1000000; // Rs 10 lakh per payment
const MAX_BACK_DAYS = 90;

// What the database says -> what the person reads.
const DB_ERRORS = {
  LEDGER_CLOSED: ["CLOSED", "This member's ledger is closed."],
  ALREADY_REVERSED: ["ALREADY_REVERSED", "That entry was already corrected."],
  CANNOT_REVERSE_REVERSAL: [
    "IS_REVERSAL",
    "That line is itself a correction. Correct the newer line instead.",
  ],
  NEGATIVE_BALANCE: ["NEGATIVE", "That would make the balance less than zero."],
  OPENING_NOT_FIRST: [
    "HAS_ENTRIES",
    "An opening balance can only be the first line of a ledger. Use a correction instead.",
  ],
  RATE_MISMATCH: [
    "RATE_MISMATCH",
    "The rate doesn't match the rate set for that day.",
  ],
  RATE_REQUIRED: [
    "RATE_MISMATCH",
    "The rate doesn't match the rate set for that day.",
  ],
  TOO_MANY_DECIMALS: [
    "DECIMALS",
    "That has too many decimal places for this ledger.",
  ],
  BAD_AMOUNT: ["BAD_AMOUNT", "That amount isn't valid."],
  BAD_RATE: ["BAD_RATE", "That rate isn't valid."],
  ENTRY_NOT_FOUND: ["ENTRY_NOT_FOUND", "I couldn't find that ledger entry."],
  LEDGER_NOT_FOUND: ["NOT_FOUND", "I couldn't find that ledger."],
  DUE_NOT_FOUND: ["DUE_NOT_FOUND", "I couldn't find that instalment."],
  REASON_REQUIRED: [
    "REASON_REQUIRED",
    "Please give a reason for the correction.",
  ],
  LEDGER_APPEND_ONLY: [
    "APPEND_ONLY",
    "Ledger lines can't be changed or deleted.",
  ],
};

function dbError(err) {
  const msg = String(err?.message || "");
  for (const [k, [code, text]] of Object.entries(DB_ERRORS)) {
    if (msg.includes(k)) return new LedgerError(code, text, 409);
  }
  return err;
}

async function rpc(name, args) {
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw dbError(error);
  return data;
}

// ── small helpers ───────────────────────────────────────────────────────────

/** The scheme's ledger settings, with the defaults filled in. */
export function ledgerSettings(settings) {
  return { ...LEDGER_DEFAULTS, ...(settings?.ledger || {}) };
}

/** "daily_value:gold_{purity}" + purity "22K" -> "daily_value:gold_22k" */
export function resolveRateSource(template, fields) {
  if (!template) return null;
  return String(template).replace(/\{(\w+)\}/g, (_, f) =>
    String(fields?.[f] ?? "")
      .trim()
      .toLowerCase(),
  );
}

const rateKeyOf = (ledger) =>
  ledger.rate_source?.startsWith("daily_value:")
    ? ledger.rate_source.slice("daily_value:".length)
    : null;

/** 2.067 -> "2.067 g" */
export function unitsText(units, ledger) {
  const d = Number(ledger?.decimals ?? 3);
  return `${Number(units || 0).toFixed(d)} ${ledger?.unit || "g"}`;
}

/** "Rs. 5,000", "5000", "₹5,000.50" -> 5000.5; anything else -> NaN */
export function parseMoney(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : NaN;
  const s = String(raw ?? "")
    .toLowerCase()
    .replace(/₹|rs\.?|inr|rupees?/g, "")
    .replace(/[,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return NaN;
  return Number(s);
}

/** "2.067", "2.067 g", "2.067gm" -> 2.067; anything else -> NaN */
export function parseUnits(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : NaN;
  const s = String(raw ?? "")
    .toLowerCase()
    .replace(/grams?|gms?|g\b/g, "")
    .replace(/\s/g, "");
  if (!/^\d+(\.\d+)?$/.test(s)) return NaN;
  return Number(s);
}

const decimalsOf = (n) => (String(n).split(".")[1] || "").length;

/** "2026-12-26" -> "2026-12-26" if it is a real date, else null. */
function isoDate(s) {
  const p = parseDate(String(s || "").trim());
  if (!p) return null;
  return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

function daysBetween(a, b) {
  return Math.round(
    (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000,
  );
}

function actorLabel(actor) {
  if (!actor) return "system";
  return actor.staff_id
    ? `${actor.role || "staff"}:${actor.staff_id}`
    : actor.role || "owner";
}

/** The payment's local date: a payment at 11:58 pm IST belongs to that day. */
export function paymentDay(when, tz = "Asia/Kolkata") {
  return todayIn(tz, when instanceof Date ? when : new Date(when));
}

/** Units for this money at this rate, with the ledger's rounding (the database does the maths). */
export async function unitsFor(moneyAmount, rate, ledger) {
  const v = await rpc("ops_ledger_units", {
    p_money: moneyAmount,
    p_rate: rate,
    p_decimals: Number(ledger.decimals),
    p_rounding: ledger.rounding,
  });
  return Number(v);
}

// ── finding the member and the ledger ───────────────────────────────────────

/**
 * A member from a record id, a member number ("SS-14", "ss0014", "SS-0014"),
 * a name or phone digits. Throws NOT_FOUND / AMBIGUOUS.
 */
export async function resolveMember(owner_user_id, scheme, ref) {
  const raw = String(ref ?? "").trim();
  if (!raw)
    throw new LedgerError(
      "NOT_FOUND",
      "Which member? Give a name or a number like SS-0014.",
      404,
    );
  if (UUID_RE.test(raw)) {
    const m = await getMember(owner_user_id, raw);
    if (!m) throw new LedgerError("NOT_FOUND", "Member not found.", 404);
    return m;
  }
  const prefix = String(scheme.type.number_prefix || "").replace(/-$/, "");
  const no = raw.match(/^([a-z]+)\s*-?\s*(\d{1,6})$/i);
  if (no && no[1].toUpperCase() === prefix.toUpperCase()) {
    const record_no = `${scheme.type.number_prefix}${no[2].padStart(4, "0")}`;
    const { data, error } = await scoped(owner_user_id)
      .select("ops_records", "record_id")
      .eq("type_id", scheme.type.type_id)
      .eq("record_no", record_no)
      .is("deleted_at", null)
      .maybeSingle();
    if (error) throw error;
    if (!data)
      throw new LedgerError(
        "NOT_FOUND",
        `There is no member ${record_no}.`,
        404,
      );
    return getMember(owner_user_id, data.record_id);
  }
  const { members } = await listMembers(owner_user_id, scheme, {
    query: raw,
    limit: 6,
  });
  if (!members.length)
    throw new LedgerError("NOT_FOUND", `No member matches "${raw}".`, 404);
  if (members.length > 1)
    throw new LedgerError(
      "AMBIGUOUS",
      "More than one member matches. Which one?",
      409,
      {
        candidates: members.map((m) =>
          `${m.record_no} ${m.contact?.name || ""}`.trim(),
        ),
      },
    );
  return getMember(owner_user_id, members[0].record_id);
}

/** The member's ledger, made on first use with the scheme's settings. */
export async function ensureLedger(owner_user_id, scheme, member) {
  const find = async () => {
    const { data, error } = await scoped(owner_user_id)
      .select("ops_ledgers", LEDGER_COLS)
      .eq("record_id", member.record_id)
      .maybeSingle();
    if (error) throw error;
    return data;
  };
  const existing = await find();
  if (existing) return existing;
  const s = ledgerSettings(scheme.settings);
  const { error } = await scoped(owner_user_id).insert("ops_ledgers", {
    record_id: member.record_id,
    unit: s.unit,
    decimals: s.decimals,
    rounding: s.rounding,
    rate_source: resolveRateSource(s.rate_source, member.fields),
    rate_date_rule: s.rate_date,
  });
  // Two first uses at once: the other one made it; read it.
  if (
    error &&
    error.code !== "23505" &&
    !/duplicate|unique/i.test(error.message || "")
  )
    throw error;
  const made = await find();
  if (!made)
    throw new LedgerError(
      "NOT_FOUND",
      "I couldn't open this member's ledger.",
      500,
    );
  return made;
}

async function entriesOf(owner_user_id, ledger_id) {
  const { data, error } = await scoped(owner_user_id)
    .select("ops_ledger_entries", ENTRY_COLS)
    .eq("ledger_id", ledger_id)
    .order("seq", { ascending: true });
  if (error) throw error;
  return data || [];
}

async function waitingOf(owner_user_id, ledger_id) {
  const { data, error } = await scoped(owner_user_id)
    .select("ops_ledger_pending", PENDING_COLS)
    .eq("ledger_id", ledger_id)
    .eq("status", "waiting")
    .order("created_at", { ascending: true });
  if (error) throw error;
  return data || [];
}

const KIND_LABEL = {
  opening: "Opening balance",
  payment: "Payment",
  reversal: "Correction (reversed)",
  adjustment: "Correction",
  redemption: "Redeemed",
  exit: "Exit",
};

/**
 * Everything the dashboard and WhatsApp show for one member's ledger.
 * Each entry carries reversed = true when a later line reversed it.
 */
export async function getLedgerView(owner_user_id, scheme, ref) {
  const member = await resolveMember(owner_user_id, scheme, ref);
  const ledger = await ensureLedger(owner_user_id, scheme, member);
  const [entries, waiting, tz] = await Promise.all([
    entriesOf(owner_user_id, ledger.ledger_id),
    waitingOf(owner_user_id, ledger.ledger_id),
    timezoneOfBusiness(owner_user_id),
  ]);
  const reversed = new Set(
    entries.map((e) => e.reverses_entry_id).filter(Boolean),
  );
  const dueSeq = new Map((member.dues || []).map((d) => [d.due_id, d.seq]));
  const rows = entries.map((e) => ({
    ...e,
    money_amount: Number(e.money_amount),
    rate: e.rate == null ? null : Number(e.rate),
    units: Number(e.units),
    balance_units_after: Number(e.balance_units_after),
    balance_money_after: Number(e.balance_money_after),
    kind_label: KIND_LABEL[e.kind] || e.kind,
    instalment: e.due_id ? dueSeq.get(e.due_id) || null : null,
    reversed: reversed.has(e.entry_id),
  }));
  return {
    member: {
      record_id: member.record_id,
      record_no: member.record_no,
      name: member.contact?.name || null,
      phone: member.contact?.phone || null,
      purity: member.fields?.purity || null,
      status: member.status,
      dues_summary: member.dues_summary,
    },
    ledger: {
      ...ledger,
      balance_units: Number(ledger.balance_units),
      balance_money: Number(ledger.balance_money),
      rate_key: rateKeyOf(ledger),
    },
    entries: rows,
    waiting: waiting.map((p) => ({
      ...p,
      money_amount: Number(p.money_amount),
    })),
    timezone: tz,
    text: ledgerText(member, ledger, rows, waiting, tz),
  };
}

/** "Sharma ji (SS-0014), 22K. 3 of 10 paid. Total 2.067 g. Last: 10 Mar, Rs 5,000 @ 7,250 = 0.689 g." */
export function ledgerText(member, ledger, entries, waiting, tz) {
  const name = member.contact?.name || "Member";
  const s = member.dues_summary || {};
  const parts = [
    `${name} (${member.record_no})${member.fields?.purity ? `, ${member.fields.purity}` : ""}.`,
  ];
  if (s.total) parts.push(`${s.paid} of ${s.total} paid.`);
  parts.push(
    `Total ${unitsText(ledger.balance_units, ledger)} (${money(ledger.balance_money)} paid).`,
  );
  const last = [...entries]
    .reverse()
    .find((e) => e.kind === "payment" && !e.reversed);
  if (last) {
    parts.push(
      `Last: ${dayLabel(last.entry_date, tz)}, ${money(last.money_amount)} @ ${Number(last.rate).toLocaleString("en-IN")} = ${unitsText(last.units, ledger)}.`,
    );
  } else if (!entries.length) {
    parts.push("No payments yet.");
  }
  if (waiting.length) {
    const w = waiting
      .map((p) => `${money(p.money_amount)} on ${dayLabel(p.entry_date, tz)}`)
      .join(", ");
    parts.push(`Waiting for that day's rate: ${w}.`);
  }
  return parts.join(" ");
}

// ── test payments (until Phase 11) ──────────────────────────────────────────

function assertTestMode(scheme, actor) {
  if (actor?.role !== "owner")
    throw new LedgerError(
      "FORBIDDEN",
      "Only the owner can record test payments.",
      403,
    );
  if (scheme.system.mode !== "test")
    throw new LedgerError(
      "NOT_TEST_MODE",
      "Test payments work only while the scheme is in test mode. Real payments come with online and counter payments.",
      409,
    );
}

function checkDate(raw, tz) {
  const today = todayIn(tz);
  if (raw === undefined || raw === null || raw === "") return today;
  const d = isoDate(raw);
  if (!d)
    throw new LedgerError(
      "BAD_DATE",
      "Give the date as YYYY-MM-DD, like 2026-12-26.",
    );
  if (d > today)
    throw new LedgerError(
      "BAD_DATE",
      "The payment date can't be in the future.",
    );
  if (daysBetween(d, today) > MAX_BACK_DAYS)
    throw new LedgerError(
      "BAD_DATE",
      `The payment date can't be more than ${MAX_BACK_DAYS} days ago.`,
    );
  return d;
}

/**
 * Checks a test payment and builds its preview. Nothing is saved.
 * input: { member, amount, date?, instalment? }
 */
export async function planTestPayment(
  owner_user_id,
  scheme,
  actor,
  input = {},
) {
  assertTestMode(scheme, actor);
  const amount = parseMoney(input.amount);
  if (!(amount > 0) || amount > MAX_AMOUNT)
    throw new LedgerError(
      "BAD_AMOUNT",
      `Give an amount in rupees between 1 and ${money(MAX_AMOUNT)}.`,
    );
  const tz = await timezoneOfBusiness(owner_user_id);
  const date = checkDate(input.date, tz);
  const member = await resolveMember(owner_user_id, scheme, input.member);
  const ledger = await ensureLedger(owner_user_id, scheme, member);
  if (ledger.status !== "open")
    throw new LedgerError("CLOSED", "This member's ledger is closed.", 409);

  const dues = member.dues || [];
  let due = null;
  if (
    input.instalment !== undefined &&
    input.instalment !== null &&
    input.instalment !== ""
  ) {
    due = dues.find((d) => d.seq === Number(input.instalment));
    if (!due)
      throw new LedgerError(
        "DUE_NOT_FOUND",
        `There is no instalment ${input.instalment}.`,
      );
    if (due.status === "paid" || due.status === "waived")
      throw new LedgerError(
        "DUE_PAID",
        `Instalment ${due.seq} is already ${due.status}.`,
        409,
      );
  } else {
    due =
      dues.find((d) => ["upcoming", "due", "partial"].includes(d.status)) ||
      null;
  }

  const key = rateKeyOf(ledger);
  const rate = key ? await valueOnDate(owner_user_id, key, date) : null;
  const units = rate
    ? await unitsFor(amount, Number(rate.value), ledger)
    : null;
  const name = member.contact?.name || "Member";
  const label = key ? key.replace(/^gold_/, "").toUpperCase() : "the";
  let text = `Test payment for ${name} (${member.record_no}): ${money(amount)} on ${dayLabel(date, tz)}`;
  text += due
    ? ` for instalment ${due.seq} (due ${dayLabel(due.due_date, tz)}).`
    : " (no unpaid instalment left).";
  if (rate) {
    const total = Number(ledger.balance_units) + units;
    text += ` Rate ${label} ${money(rate.value)}/${ledger.unit} = ${unitsText(units, ledger)}. New total ${unitsText(total, ledger)}.`;
  } else {
    text += ` No ${label} rate is set for ${dayLabel(date, tz)} yet, so it will wait and be booked as soon as that day's rate is set.`;
  }
  return {
    member,
    ledger,
    amount,
    date,
    due,
    rate,
    rate_key: key,
    units,
    timezone: tz,
    text,
  };
}

/**
 * Saves a planned test payment. key makes it safe to send twice.
 * Returns { booked, waiting, entry?, balance_units?, text }.
 */
export async function recordTestPayment(
  owner_user_id,
  plan,
  actor,
  key,
  { source = "chat" } = {},
) {
  const by = actorLabel(actor);
  const idem = `test:${key}`;
  if (plan.rate) {
    const r = await rpc("ops_ledger_append", {
      p_owner: owner_user_id,
      p_ledger_id: plan.ledger.ledger_id,
      p_entry: {
        kind: "payment",
        idempotency_key: idem,
        entry_date: plan.date,
        money_amount: plan.amount,
        rate: Number(plan.rate.value),
        rate_value_id: plan.rate.value_id,
        due_id: plan.due?.due_id || "",
        created_by: by,
        confirmed_by: by,
        note: `Test payment (${source})`,
      },
    });
    if (!r.duplicate)
      await logEvent(owner_user_id, {
        kind: "ledger.payment",
        summary: `${plan.member.record_no}: ${money(plan.amount)} @ ${plan.rate.value} = ${unitsText(r.units, plan.ledger)} (test)`,
        actor,
        record_id: plan.member.record_id,
        ref_table: "ops_ledger_entries",
        ref_id: r.entry_id,
      });
    return {
      booked: true,
      waiting: false,
      duplicate: !!r.duplicate,
      entry: r,
      balance_units: Number(r.balance_units),
      text: `Saved. ${plan.member.record_no} now has ${unitsText(r.balance_units, plan.ledger)}.`,
    };
  }

  const row = {
    ledger_id: plan.ledger.ledger_id,
    money_amount: plan.amount,
    entry_date: plan.date,
    rate_key: plan.rate_key,
    due_id: plan.due?.due_id || null,
    idempotency_key: idem,
    created_by: by,
    confirmed_by: by,
    note: `Test payment (${source})`,
    // The owner who just entered it is already being told in the reply.
    alerted_at: actor?.role === "owner" ? new Date().toISOString() : null,
  };
  const { data, error } = await scoped(owner_user_id)
    .insert("ops_ledger_pending", row)
    .select(PENDING_COLS)
    .single();
  let pending = data;
  if (error) {
    if (
      error.code !== "23505" &&
      !/duplicate|unique/i.test(error.message || "")
    )
      throw error;
    const { data: again } = await scoped(owner_user_id)
      .select("ops_ledger_pending", PENDING_COLS)
      .eq("ledger_id", plan.ledger.ledger_id)
      .eq("idempotency_key", idem)
      .maybeSingle();
    pending = again;
  } else {
    await logEvent(owner_user_id, {
      kind: "ledger.waiting",
      summary: `${plan.member.record_no}: ${money(plan.amount)} on ${plan.date} waits for the ${plan.rate_key} rate`,
      actor,
      record_id: plan.member.record_id,
      ref_table: "ops_ledger_pending",
      ref_id: pending?.pending_id,
    });
    await alertMissingRate(owner_user_id, plan.rate_key, plan.date);
  }
  return {
    booked: false,
    waiting: true,
    pending,
    text: `Saved as waiting. It will be booked as soon as the rate for ${dayLabel(plan.date, plan.timezone)} is set.`,
  };
}

// ── waiting for the rate ────────────────────────────────────────────────────

/**
 * Tells the owner ONCE per day and rate that payments are waiting for a rate.
 * Marks every waiting payment of that day as alerted.
 */
export async function alertMissingRate(owner_user_id, rate_key, date) {
  const { data, error } = await scoped(owner_user_id)
    .select("ops_ledger_pending", "pending_id, money_amount, alerted_at")
    .eq("status", "waiting")
    .eq("rate_key", rate_key)
    .eq("entry_date", date);
  if (error) throw error;
  const rows = data || [];
  const fresh = rows.filter((r) => !r.alerted_at);
  if (!fresh.length) return { sent: false };
  const alreadyTold = rows.some((r) => r.alerted_at);
  const ids = fresh.map((r) => r.pending_id);
  const { error: e2 } = await scoped(owner_user_id)
    .update("ops_ledger_pending", { alerted_at: new Date().toISOString() })
    .in("pending_id", ids);
  if (e2) throw e2;
  if (alreadyTold) return { sent: false };
  const tz = await timezoneOfBusiness(owner_user_id);
  const label = String(rate_key)
    .replace(/^gold_/, "")
    .toUpperCase();
  const total = rows.reduce((s, r) => s + Number(r.money_amount), 0);
  const text = `${rows.length === 1 ? "A payment" : `${rows.length} payments`} (${money(total)}) for ${dayLabel(date, tz)} ${rows.length === 1 ? "is" : "are"} waiting: no ${label} gold rate is set for that day. Set it (for example "rate ${label} 7250 for ${dayLabel(date, tz)}") and ${rows.length === 1 ? "it" : "they"} will be booked.`;
  try {
    const r = await reachOwner(owner_user_id, { text });
    return { sent: !!r?.ok, text };
  } catch (err) {
    console.error(
      "[OpsLedger] missing-rate alert failed:",
      err?.message || err,
    );
    return { sent: false, text };
  }
}

/**
 * After rates are saved: books every payment that was waiting for those
 * days' rates, at exactly that day's (latest) rate. rows = the saved
 * ops_daily_values rows ({ key, value_date }). Returns the booked count.
 */
export async function bookWaitingAfterRate(owner_user_id, rows = []) {
  let booked = 0;
  const seen = new Set();
  for (const r of rows) {
    const k = `${r.key}|${r.value_date}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const { data, error } = await scoped(owner_user_id)
      .select("ops_ledger_pending", PENDING_COLS)
      .eq("status", "waiting")
      .eq("rate_key", r.key)
      .eq("entry_date", r.value_date)
      .order("created_at", { ascending: true });
    if (error) throw error;
    if (!data?.length) continue;
    const rate = await valueOnDate(owner_user_id, r.key, r.value_date);
    if (!rate) continue;
    for (const p of data) {
      try {
        const e = await rpc("ops_ledger_append", {
          p_owner: owner_user_id,
          p_ledger_id: p.ledger_id,
          p_entry: {
            kind: "payment",
            idempotency_key: p.idempotency_key,
            entry_date: p.entry_date,
            money_amount: Number(p.money_amount),
            rate: Number(rate.value),
            rate_value_id: rate.value_id,
            due_id: p.due_id || "",
            created_by: p.created_by,
            confirmed_by: p.created_by,
            note: p.note
              ? `${p.note}, booked when the rate was set`
              : "Booked when the rate was set",
          },
        });
        await scoped(owner_user_id)
          .update("ops_ledger_pending", {
            status: "booked",
            booked_entry_id: e.entry_id,
            booked_at: new Date().toISOString(),
            error: null,
          })
          .eq("pending_id", p.pending_id);
        booked += 1;
        await logEvent(owner_user_id, {
          kind: "ledger.payment",
          summary: `Waiting payment ${money(p.money_amount)} for ${p.entry_date} booked @ ${rate.value}`,
          actor: { role: "system" },
          ref_table: "ops_ledger_entries",
          ref_id: e.entry_id,
        });
      } catch (err) {
        // e.g. the ledger was closed meanwhile: it stays waiting, with why.
        console.error(
          "[OpsLedger] booking a waiting payment failed:",
          err?.message || err,
        );
        await scoped(owner_user_id)
          .update("ops_ledger_pending", {
            error: String(err?.message || err).slice(0, 300),
          })
          .eq("pending_id", p.pending_id);
      }
    }
  }
  return booked;
}

// ── corrections ─────────────────────────────────────────────────────────────

/** The line to correct: by line number (seq) or by date. */
function pickEntry(view, { line, date }) {
  const open = view.entries.filter(
    (e) =>
      !e.reversed &&
      e.kind !== "reversal" &&
      e.kind !== "redemption" &&
      e.kind !== "exit",
  );
  if (line !== undefined && line !== null && line !== "") {
    const e = view.entries.find((x) => x.seq === Number(line));
    if (!e)
      throw new LedgerError(
        "ENTRY_NOT_FOUND",
        `There is no line ${line} in this ledger.`,
        404,
      );
    if (e.kind === "reversal")
      throw new LedgerError(
        "IS_REVERSAL",
        "That line is itself a correction. Correct the newer line instead.",
        409,
      );
    if (e.reversed)
      throw new LedgerError(
        "ALREADY_REVERSED",
        "That entry was already corrected.",
        409,
      );
    return e;
  }
  if (date) {
    const d = isoDate(date);
    if (!d)
      throw new LedgerError(
        "BAD_DATE",
        "Give the date as YYYY-MM-DD, like 2026-03-10.",
      );
    const on = open.filter((e) => e.entry_date === d);
    if (!on.length)
      throw new LedgerError(
        "ENTRY_NOT_FOUND",
        `There is no entry on ${dayLabel(d, view.timezone)} to correct.`,
        404,
      );
    if (on.length > 1)
      throw new LedgerError(
        "AMBIGUOUS",
        "More than one entry that day. Which line?",
        409,
        {
          candidates: on.map(
            (e) =>
              `line ${e.seq}: ${money(e.money_amount)}, ${unitsText(e.units, view.ledger)}`,
          ),
        },
      );
    return on[0];
  }
  throw new LedgerError(
    "ENTRY_NOT_FOUND",
    "Which entry? Give its date or its line number.",
  );
}

/**
 * Checks a correction and builds its preview. Nothing is saved.
 * input: { member, line?, date?, new_amount?, new_grams?, reason }
 *  - a payment: new_amount = the right rupees (same day, same rate); leave it
 *    out to only reverse it
 *  - an opening balance / correction line: new_grams (+ new_amount)
 */
export async function planCorrection(owner_user_id, scheme, actor, input = {}) {
  const reason = String(input.reason || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  if (!reason)
    throw new LedgerError(
      "REASON_REQUIRED",
      "Please give a reason for the correction.",
    );
  const view = await getLedgerView(owner_user_id, scheme, input.member);
  if (view.ledger.status !== "open")
    throw new LedgerError("CLOSED", "This member's ledger is closed.", 409);
  const e = pickEntry(view, input);
  const L = view.ledger;
  const tz = view.timezone;

  let replacement = null;
  if (e.kind === "payment") {
    if (
      input.new_amount !== undefined &&
      input.new_amount !== null &&
      input.new_amount !== ""
    ) {
      const amt = parseMoney(input.new_amount);
      if (!(amt > 0) || amt > MAX_AMOUNT)
        throw new LedgerError("BAD_AMOUNT", "That amount isn't valid.");
      if (amt === e.money_amount)
        throw new LedgerError("SAME", "That is the amount already recorded.");
      replacement = {
        money_amount: amt,
        units: await unitsFor(amt, e.rate, L),
      };
    }
  } else if (
    input.new_grams !== undefined &&
    input.new_grams !== null &&
    input.new_grams !== ""
  ) {
    const g = parseUnits(input.new_grams);
    const amt =
      input.new_amount === undefined || input.new_amount === ""
        ? 0
        : parseMoney(input.new_amount);
    if (!(g > 0) || !(amt >= 0))
      throw new LedgerError(
        "BAD_AMOUNT",
        "That isn't a valid number of grams or rupees.",
      );
    if (decimalsOf(g) > Number(L.decimals))
      throw new LedgerError(
        "DECIMALS",
        `Use at most ${L.decimals} decimals for ${L.unit}.`,
      );
    replacement = { units: g, money_amount: amt };
  }

  const newTotal = L.balance_units - e.units + (replacement?.units || 0);
  if (newTotal < 0)
    throw new LedgerError(
      "NEGATIVE",
      "That would make the balance less than zero.",
      409,
    );
  const what =
    e.kind === "payment"
      ? `${money(e.money_amount)}, ${unitsText(e.units, L)}`
      : `${unitsText(e.units, L)}${e.money_amount ? `, ${money(e.money_amount)}` : ""}`;
  let text = `I will reverse the ${dayLabel(e.entry_date, tz)} entry (${what})`;
  if (replacement && e.kind === "payment")
    text += ` and add ${money(replacement.money_amount)} @ ${Number(e.rate).toLocaleString("en-IN")} = ${unitsText(replacement.units, L)}`;
  else if (replacement)
    text += ` and add ${unitsText(replacement.units, L)}${replacement.money_amount ? ` (${money(replacement.money_amount)})` : ""}`;
  text += `. New total ${unitsText(newTotal, L)}. Reason: ${reason}.`;
  return { view, entry: e, replacement, reason, new_total: newTotal, text };
}

/** Saves a planned correction (reversal + optional new line, in one go). */
export async function applyCorrection(owner_user_id, plan, actor, key) {
  const by = actorLabel(actor);
  const r = await rpc("ops_ledger_correct", {
    p_owner: owner_user_id,
    p_ledger_id: plan.view.ledger.ledger_id,
    p_entry_id: plan.entry.entry_id,
    p_new: plan.replacement
      ? {
          money_amount: plan.replacement.money_amount,
          units: plan.replacement.units,
        }
      : null,
    p_reason: plan.reason,
    p_actor: by,
    p_key: `correct:${key}`,
  });
  if (!r.reversal?.duplicate)
    await logEvent(owner_user_id, {
      kind: "ledger.correct",
      summary: `${plan.view.member.record_no}: line ${plan.entry.seq} reversed${plan.replacement ? " and replaced" : ""}. ${plan.reason}`,
      actor,
      record_id: plan.view.member.record_id,
      ref_table: "ops_ledger_entries",
      ref_id: r.reversal?.entry_id,
    });
  return {
    corrected: true,
    balance_units: Number(r.balance_units),
    text: `Corrected. ${plan.view.member.record_no} now has ${unitsText(r.balance_units, plan.view.ledger)}.`,
  };
}

// ── opening balance (members who already paid on paper) ─────────────────────

/**
 * Checks an opening balance and builds its preview. Only for a ledger with
 * no lines yet. input: { member, grams, amount?, paid_instalments?, note? }
 * paid_instalments = how many instalments (from the first) to mark paid.
 */
export async function planOpening(owner_user_id, scheme, actor, input = {}) {
  const view = await getLedgerView(owner_user_id, scheme, input.member);
  const L = view.ledger;
  if (L.status !== "open")
    throw new LedgerError("CLOSED", "This member's ledger is closed.", 409);
  if (L.last_seq > 0 || view.waiting.length)
    throw new LedgerError(
      "HAS_ENTRIES",
      "This ledger already has entries, so an opening balance can't be added. Use a correction instead.",
      409,
    );
  const g = parseUnits(input.grams);
  if (!(g > 0))
    throw new LedgerError(
      "BAD_AMOUNT",
      "Give the grams already saved, like 2.067.",
    );
  if (decimalsOf(g) > Number(L.decimals))
    throw new LedgerError(
      "DECIMALS",
      `Use at most ${L.decimals} decimals for ${L.unit}.`,
    );
  const amt =
    input.amount === undefined || input.amount === null || input.amount === ""
      ? 0
      : parseMoney(input.amount);
  if (!(amt >= 0) || amt > MAX_AMOUNT * 100)
    throw new LedgerError("BAD_AMOUNT", "That rupee amount isn't valid.");
  const member = await getMember(owner_user_id, view.member.record_id);
  const n =
    input.paid_instalments === undefined || input.paid_instalments === ""
      ? 0
      : Number(input.paid_instalments);
  const dues = member.dues || [];
  if (!Number.isInteger(n) || n < 0 || n > dues.length)
    throw new LedgerError(
      "BAD_AMOUNT",
      `Instalments already paid must be between 0 and ${dues.length}.`,
    );
  const paid = dues.slice(0, n);
  const note = String(input.note || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  let text = `Opening balance for ${view.member.name || "the member"} (${view.member.record_no}): ${unitsText(g, L)}`;
  if (amt) text += `, ${money(amt)} already paid`;
  if (n) text += `. Instalments 1${n > 1 ? `-${n}` : ""} will be marked paid`;
  text += `.${note ? ` Note: ${note}.` : ""}`;
  return {
    view,
    units: g,
    amount: amt,
    paid_due_ids: paid.map((d) => d.due_id),
    note,
    text,
  };
}

export async function applyOpening(owner_user_id, plan, actor, key) {
  const by = actorLabel(actor);
  const r = await rpc("ops_ledger_append", {
    p_owner: owner_user_id,
    p_ledger_id: plan.view.ledger.ledger_id,
    p_entry: {
      kind: "opening",
      idempotency_key: `opening:${key}`,
      entry_date: todayIn(plan.view.timezone),
      units: plan.units,
      money_amount: plan.amount,
      paid_due_ids: plan.paid_due_ids,
      created_by: by,
      confirmed_by: by,
      note: plan.note ? `Opening balance: ${plan.note}` : "Opening balance",
    },
  });
  if (!r.duplicate)
    await logEvent(owner_user_id, {
      kind: "ledger.opening",
      summary: `${plan.view.member.record_no}: opening ${unitsText(plan.units, plan.view.ledger)}, ${money(plan.amount)}`,
      actor,
      record_id: plan.view.member.record_id,
      ref_table: "ops_ledger_entries",
      ref_id: r.entry_id,
    });
  return {
    saved: true,
    balance_units: Number(r.balance_units),
    text: `Saved. ${plan.view.member.record_no} now has ${unitsText(r.balance_units, plan.view.ledger)}.`,
  };
}
