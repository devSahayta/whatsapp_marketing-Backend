// services/ops/opsRecordService.js
//
// Records (members) of a system, Phase 7. A member joins with a name, phone,
// monthly amount, purity, due day, start date and WhatsApp consent. Joining
// is two steps for every caller (chat or dashboard): planJoin() checks every
// rule and shows exactly what would be saved; createMember() saves it, all in
// one go (the member, the contact and every instalment, or nothing).
//
// The rules come from the scheme's settings (allowed amounts, purities, due
// day range, months), not from this file. Nothing here knows about gold.

import { scoped } from "../../utils/scoped.js";
import { supabase } from "../../config/supabase.js";
import { normalizeWaId } from "../samvaadikWaService.js";
import { logEvent } from "./opsEventService.js";
import { findGroupContact } from "./opsContactService.js";
import {
  buildDuesPlan,
  listDues,
  summarizeDues,
  DuePlanError,
  parseDate,
} from "./opsDueService.js";
import {
  money,
  dayLabel,
  todayIn,
  timezoneOfBusiness,
} from "./opsDailyValueService.js";

export class RecordError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

const NAME_MAX = 80;
const PAST_START_DAYS = 31; // a member may have joined up to a month ago
const FUTURE_START_DAYS = 366;
const RECORD_COLS =
  "record_id, record_no, contact_id, status, fields, created_by, created_at, closed_at";

const clean = (s) =>
  String(s ?? "")
    .replace(/[\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const ordinal = (n) => {
  const v = n % 100;
  if (v >= 11 && v <= 13) return `${n}th`;
  return `${n}${["th", "st", "nd", "rd"][n % 10 > 3 ? 0 : n % 10] || "th"}`;
};

const utcDay = (s) => {
  const { y, m, d } = parseDate(s);
  return Date.UTC(y, m - 1, d);
};

/** 5000, "5,000", "Rs 5000", "₹5000" -> 5000. Anything else -> NaN. */
function parseAmount(raw) {
  if (typeof raw === "number") return raw;
  const t = String(raw ?? "")
    .toLowerCase()
    .replace(/₹|\brs\.?|\binr\b/g, "")
    .replace(/[,\s]/g, "");
  return /^\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
}

function fieldDef(scheme, key) {
  return (scheme.type.fields || []).find((f) => f.key === key) || {};
}

/** The amount rule from the scheme settings. Throws RecordError. */
function checkAmount(rule, amount) {
  if (!Number.isFinite(amount) || amount <= 0)
    throw new RecordError(
      "BAD_AMOUNT",
      "The monthly amount must be more than 0.",
    );
  const mode = rule?.mode || "any";
  if (mode === "min") {
    const min = Number(rule.min) || 0;
    const step = Number(rule.step) || 1;
    if (amount < min)
      throw new RecordError(
        "BAD_AMOUNT",
        `The monthly amount must be at least Rs ${money(min)}.`,
      );
    if (Math.round((amount - min) * 100) % Math.round(step * 100) !== 0)
      throw new RecordError(
        "BAD_AMOUNT",
        `The monthly amount must go up in steps of Rs ${money(step)} from Rs ${money(min)} (for example Rs ${money(min)}, Rs ${money(min + step)}, Rs ${money(min + 2 * step)}).`,
      );
  } else if (mode === "list") {
    const list = (rule.amounts || []).map(Number);
    if (!list.includes(amount))
      throw new RecordError(
        "BAD_AMOUNT",
        `The monthly amount must be one of: ${list.map((a) => `Rs ${money(a)}`).join(", ")}.`,
      );
  }
}

/**
 * Checks a join request against the scheme's rules and works out the
 * instalments. Nothing is written. Returns
 *   { member, dues, text, signature_input }
 * or throws RecordError.
 */
export async function planJoin(owner_user_id, scheme, input, actor) {
  const s = scheme.settings || {};
  const tz = await timezoneOfBusiness(owner_user_id);
  const today = todayIn(tz);

  const name = clean(input.name).slice(0, NAME_MAX);
  if (!name) throw new RecordError("BAD_NAME", "I need the member's name.");

  if (!input.phone)
    throw new RecordError("BAD_PHONE", "I need the member's phone number.");
  const phone = normalizeWaId(input.phone);
  if (!phone || !/^\d{11,15}$/.test(phone))
    throw new RecordError(
      "BAD_PHONE",
      "That phone number doesn't look right. Please give the 10-digit mobile number.",
    );

  const amount = parseAmount(input.monthly_amount);
  checkAmount(s.allowed_amounts, Math.round(amount * 100) / 100);

  const purityDef = fieldDef(scheme, "purity");
  let purity = null;
  if (purityDef.options?.length) {
    const p = String(input.purity ?? "")
      .trim()
      .toUpperCase();
    purity = purityDef.options.find((o) => o.toUpperCase() === p) || null;
    if (!purity)
      throw new RecordError(
        "BAD_PURITY",
        `Which gold: ${purityDef.options.join(" or ")}?`,
      );
  }

  const dayDef = fieldDef(scheme, "due_day");
  const dueDay = Number(input.due_day);
  const minDay = dayDef.min ?? 1;
  const maxDay = dayDef.max ?? 31;
  if (!Number.isInteger(dueDay) || dueDay < minDay || dueDay > maxDay)
    throw new RecordError(
      "BAD_DUE_DAY",
      `The due day must be a day of the month from ${minDay} to ${maxDay}.`,
    );

  const startDate = input.start_date ? String(input.start_date).trim() : today;
  if (!parseDate(startDate))
    throw new RecordError(
      "BAD_START",
      "The start date must be a real date, like 2027-01-01.",
    );
  const offset = (utcDay(startDate) - utcDay(today)) / 86400000;
  if (offset < -PAST_START_DAYS || offset > FUTURE_START_DAYS)
    throw new RecordError(
      "BAD_START",
      "That start date looks wrong. Please check the date and year.",
    );

  const tenureDef = fieldDef(scheme, "tenure_months");
  const tenure =
    input.tenure_months === undefined ||
    input.tenure_months === null ||
    input.tenure_months === ""
      ? Number(tenureDef.default || 10)
      : Number(input.tenure_months);
  if (
    !Number.isInteger(tenure) ||
    tenure < (tenureDef.min ?? 1) ||
    tenure > (tenureDef.max ?? 36)
  )
    throw new RecordError(
      "BAD_TENURE",
      `The number of months must be between ${tenureDef.min ?? 1} and ${tenureDef.max ?? 36}.`,
    );

  if (input.whatsapp_consent !== true)
    throw new RecordError(
      "CONSENT_REQUIRED",
      "The member must agree to WhatsApp messages before I can save them. Please ask them, then tell me they said yes.",
    );

  let dues;
  try {
    dues = buildDuesPlan({
      start_date: startDate,
      due_day: dueDay,
      tenure,
      amount: Math.round(amount * 100) / 100,
    });
  } catch (err) {
    if (err instanceof DuePlanError)
      throw new RecordError("BAD_PLAN", err.message);
    throw err;
  }

  const joinedBy = actor?.staff_id || null;
  const member = {
    name,
    phone,
    monthly_amount: Math.round(amount * 100) / 100,
    purity,
    due_day: dueDay,
    start_date: startDate,
    tenure_months: tenure,
    joined_by: joinedBy,
    joined_by_name: actor?.name || (actor?.role === "owner" ? "Owner" : null),
  };
  const first = dues[0];
  const last = dues[dues.length - 1];
  const text =
    `New ${s.name || "scheme"} member: ${name} (${phone}), ` +
    `Rs ${money(member.monthly_amount)} a month${purity ? `, ${purity}` : ""}, ` +
    `due on the ${ordinal(dueDay)}, ${tenure} months from ${dayLabel(startDate, tz)}. ` +
    `First due ${dayLabel(first.due_date, tz)}, last ${dayLabel(last.due_date, tz)}. ` +
    `WhatsApp consent: yes.`;
  return { member, dues, text, timezone: tz };
}

/** Saves a plan from planJoin(): member, contact and instalments together. */
export async function createMember(
  owner_user_id,
  scheme,
  plan,
  actor,
  { source = "chat" } = {},
) {
  const { member, dues } = plan;
  const groupContact = await findGroupContact(owner_user_id, member.phone);
  const { data, error } = await supabase.rpc("ops_record_create", {
    p_owner: owner_user_id,
    p_type_id: scheme.type.type_id,
    p_contact: {
      name: member.name,
      phone: member.phone,
      consent_source: `scheme_join_${source}`,
      group_contact_id: groupContact || "",
    },
    p_fields: {
      monthly_amount: member.monthly_amount,
      tenure_months: member.tenure_months,
      purity: member.purity,
      due_day: member.due_day,
      start_date: member.start_date,
      whatsapp_opt_in_at: new Date().toISOString(),
      joined_by: member.joined_by,
    },
    p_dues: dues,
    p_created_by: actor?.staff_id
      ? `${actor.role || "staff"}:${actor.staff_id}`
      : actor?.role || "owner",
  });
  if (error) {
    const msg = String(error.message || "");
    if (msg.includes("CONSENT_REQUIRED"))
      throw new RecordError(
        "CONSENT_REQUIRED",
        "The member must agree to WhatsApp messages first.",
      );
    const dup = msg.match(/DUPLICATE:([A-Za-z0-9-]+)/);
    if (dup)
      throw new RecordError(
        "DUPLICATE",
        `This member is already saved as ${dup[1]} with the same amount and start date. I did not add them again.`,
        409,
        { record_no: dup[1] },
      );
    throw error;
  }
  const out = typeof data === "string" ? JSON.parse(data) : data;
  await logEvent(owner_user_id, {
    kind: "record.created",
    summary: `${out.record_no}: ${member.name} joined (Rs ${money(member.monthly_amount)} x ${member.tenure_months}, consent recorded)`,
    actor,
    staff_id: actor?.staff_id || null,
    system_id: scheme.system.system_id,
    contact_id: out.contact_id,
    record_id: out.record_id,
    ref_table: "ops_records",
    ref_id: out.record_id,
  });
  // Phase 9: open the member's gold ledger now. If this fails the member is
  // still saved, and the ledger is made the first time it is used.
  try {
    const { ensureLedger } = await import("./opsLedgerService.js");
    await ensureLedger(owner_user_id, scheme, {
      record_id: out.record_id,
      fields: { purity: member.purity },
    });
  } catch (err) {
    console.error(
      "[OpsRecord] opening the ledger failed:",
      err?.message || err,
    );
  }
  return {
    record_id: out.record_id,
    record_no: out.record_no,
    contact_id: out.contact_id,
    due_count: out.due_count,
    first_due: dues[0].due_date,
    last_due: dues[dues.length - 1].due_date,
  };
}

// ── reading ─────────────────────────────────────────────────────────────────

async function withContactsAndDues(owner_user_id, records) {
  if (!records.length) return [];
  const contactIds = [
    ...new Set(records.map((r) => r.contact_id).filter(Boolean)),
  ];
  const contacts = new Map();
  if (contactIds.length) {
    const { data, error } = await scoped(owner_user_id)
      .select("ops_contacts", "contact_id, name, phone, opt_in_at, opt_out_at")
      .in("contact_id", contactIds);
    if (error) throw error;
    for (const c of data || []) contacts.set(c.contact_id, c);
  }
  const { data: dues, error: dErr } = await scoped(owner_user_id)
    .select(
      "ops_dues",
      "record_id, seq, due_date, amount_due, amount_paid, status",
    )
    .in(
      "record_id",
      records.map((r) => r.record_id),
    )
    .order("seq", { ascending: true });
  if (dErr) throw dErr;
  const byRecord = new Map();
  for (const d of dues || []) {
    if (!byRecord.has(d.record_id)) byRecord.set(d.record_id, []);
    byRecord.get(d.record_id).push(d);
  }
  return records.map((r) => ({
    ...r,
    contact: contacts.get(r.contact_id) || null,
    dues_summary: summarizeDues(byRecord.get(r.record_id) || []),
  }));
}

/**
 * Members for the dashboard list and for "find Sharma ji".
 * query matches a member number (SS-0014), a name or part of a phone number.
 * Returns { members, total }.
 */
export async function listMembers(
  owner_user_id,
  scheme,
  { query = "", status = null, limit = 50, offset = 0 } = {},
) {
  const q = clean(query);
  let recordIds = null;
  if (q) {
    const safe = q.replace(/[%_,()]/g, "");
    const ids = new Set();
    if (safe) {
      const { data: byNo, error: e1 } = await scoped(owner_user_id)
        .select("ops_records", "record_id")
        .eq("type_id", scheme.type.type_id)
        .ilike("record_no", `%${safe}%`);
      if (e1) throw e1;
      (byNo || []).forEach((r) => ids.add(r.record_id));

      const { data: cs, error: e2 } = await scoped(owner_user_id)
        .select("ops_contacts", "contact_id")
        .or(
          `name.ilike.%${safe}%,phone.ilike.%${safe.replace(/\D/g, "") || "no-digits"}%`,
        );
      if (e2) throw e2;
      const cids = (cs || []).map((c) => c.contact_id);
      if (cids.length) {
        const { data: byContact, error: e3 } = await scoped(owner_user_id)
          .select("ops_records", "record_id")
          .eq("type_id", scheme.type.type_id)
          .in("contact_id", cids);
        if (e3) throw e3;
        (byContact || []).forEach((r) => ids.add(r.record_id));
      }
    }
    recordIds = [...ids];
    if (!recordIds.length) return { members: [], total: 0 };
  }
  let qb = scoped(owner_user_id)
    .select("ops_records", RECORD_COLS, { count: "exact" })
    .eq("type_id", scheme.type.type_id)
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .range(offset, offset + Math.min(Number(limit) || 50, 200) - 1);
  if (status) qb = qb.eq("status", status);
  if (recordIds) qb = qb.in("record_id", recordIds);
  const { data, count, error } = await qb;
  if (error) throw error;
  return {
    members: await withContactsAndDues(owner_user_id, data || []),
    total: count ?? (data || []).length,
  };
}

/** One member with the contact and every instalment. */
export async function getMember(owner_user_id, record_id) {
  const { data, error } = await scoped(owner_user_id)
    .select("ops_records", RECORD_COLS)
    .eq("record_id", record_id)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const [one] = await withContactsAndDues(owner_user_id, [data]);
  return { ...one, dues: await listDues(owner_user_id, record_id) };
}
