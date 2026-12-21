// services/ops/opsContactService.js
//
// Contacts: the people a business deals with who are not on the team
// (customers, later suppliers). The minimum of Phase 18: a name, a phone
// and/or a BSUID, a link to the customer lists used for campaigns, and the
// consent record (when and how they agreed to be messaged, and when they
// stopped). Every change leaves a row in ops_events.

import { scoped } from "../../utils/scoped.js";
import { supabase } from "../../config/supabase.js";
import { normalizeWaId } from "../samvaadikWaService.js";
import { logEvent } from "./opsEventService.js";

export const CONTACT_TYPES = ["customer", "supplier", "karigar", "other"];
const NAME_MAX = 80;
const COLS =
  "contact_id, owner_user_id, type, name, phone, bsuid, group_contact_id, opt_in_at, opt_in_source, opt_out_at, created_at, updated_at";

export class ContactError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const cleanName = (raw) =>
  String(raw || "")
    .replace(/[\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NAME_MAX);

/** The ways the same number may be written in customer lists. */
function phoneVariants(wa) {
  const out = new Set([wa, `+${wa}`]);
  if (wa.startsWith("91") && wa.length === 12) {
    out.add(wa.slice(2));
    out.add(`+${wa}`);
  }
  return [...out];
}

/** The campaign-list contact (group_contacts) with this phone, if any. */
export async function findGroupContact(owner_user_id, wa) {
  const { data, error } = await supabase
    .from("group_contacts")
    .select("contact_id")
    .eq("user_id", owner_user_id)
    .in("phone_number", phoneVariants(wa))
    .limit(1);
  if (error) throw error;
  return data?.[0]?.contact_id || null;
}

export async function getContact(owner_user_id, contact_id) {
  const { data, error } = await scoped(owner_user_id)
    .select("ops_contacts", COLS)
    .eq("contact_id", contact_id)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function findContact(owner_user_id, { phone, bsuid }) {
  const wa = phone ? normalizeWaId(phone) : null;
  if (wa) {
    const { data, error } = await scoped(owner_user_id)
      .select("ops_contacts", COLS)
      .eq("phone", wa)
      .maybeSingle();
    if (error) throw error;
    if (data) return data;
  }
  if (bsuid) {
    const { data, error } = await scoped(owner_user_id)
      .select("ops_contacts", COLS)
      .eq("bsuid", bsuid)
      .maybeSingle();
    if (error) throw error;
    return data || null;
  }
  return null;
}

export async function listContacts(
  owner_user_id,
  { search, type, limit = 50 } = {},
) {
  let q = scoped(owner_user_id)
    .select("ops_contacts", COLS)
    .order("name", { ascending: true })
    .limit(Math.min(Number(limit) || 50, 200));
  if (type) q = q.eq("type", type);
  if (search) q = q.ilike("name", `%${String(search).replace(/[%_]/g, "")}%`);
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}

/**
 * Adds a contact. `consent` ({ source }) records that they agreed to be
 * messaged (D12: on the joining form); leave it out when they haven't.
 */
export async function addContact(owner_user_id, input, actor) {
  const name = cleanName(input.name);
  if (!name) throw new ContactError("BAD_NAME", "Please enter a name.");
  const type = input.type || "customer";
  if (!CONTACT_TYPES.includes(type))
    throw new ContactError(
      "BAD_TYPE",
      `Type must be one of: ${CONTACT_TYPES.join(", ")}.`,
    );
  const phone = input.phone ? normalizeWaId(input.phone) : null;
  if (input.phone && !phone)
    throw new ContactError(
      "BAD_PHONE",
      "That phone number doesn't look right.",
    );
  const bsuid = input.bsuid ? String(input.bsuid).trim() : null;
  if (!phone && !bsuid)
    throw new ContactError(
      "NO_ADDRESS",
      "A contact needs a phone number or a WhatsApp username id.",
    );

  const existing = await findContact(owner_user_id, { phone, bsuid });
  if (existing)
    throw new ContactError("DUPLICATE", "This contact already exists.", 409);

  const now = new Date().toISOString();
  const row = {
    type,
    name,
    phone,
    bsuid,
    group_contact_id: phone
      ? await findGroupContact(owner_user_id, phone)
      : null,
    opt_in_at: input.consent ? now : null,
    opt_in_source: input.consent
      ? String(input.consent.source || "manual").slice(0, 60)
      : null,
  };
  const { data, error } = await scoped(owner_user_id)
    .insert("ops_contacts", row)
    .select(COLS)
    .single();
  if (error) {
    if (error.code === "23505")
      throw new ContactError("DUPLICATE", "This contact already exists.", 409);
    throw error;
  }
  await logEvent(owner_user_id, {
    kind: "contact.added",
    summary: `${name} added${input.consent ? " (agreed to be messaged)" : ""}`,
    actor,
    contact_id: data.contact_id,
    ref_table: "ops_contacts",
    ref_id: data.contact_id,
  });
  return data;
}

export async function updateContact(owner_user_id, contact_id, patch, actor) {
  const current = await getContact(owner_user_id, contact_id);
  if (!current) throw new ContactError("NOT_FOUND", "Contact not found.", 404);
  const next = { updated_at: new Date().toISOString() };
  if (patch.name !== undefined) {
    const n = cleanName(patch.name);
    if (!n) throw new ContactError("BAD_NAME", "Please enter a name.");
    next.name = n;
  }
  if (patch.type !== undefined) {
    if (!CONTACT_TYPES.includes(patch.type))
      throw new ContactError(
        "BAD_TYPE",
        `Type must be one of: ${CONTACT_TYPES.join(", ")}.`,
      );
    next.type = patch.type;
  }
  if (patch.bsuid !== undefined)
    next.bsuid = patch.bsuid ? String(patch.bsuid).trim() : null;
  if (patch.phone !== undefined) {
    const wa = patch.phone ? normalizeWaId(patch.phone) : null;
    if (patch.phone && !wa)
      throw new ContactError(
        "BAD_PHONE",
        "That phone number doesn't look right.",
      );
    next.phone = wa;
    next.group_contact_id = wa
      ? await findGroupContact(owner_user_id, wa)
      : null;
  }
  const { data, error } = await scoped(owner_user_id)
    .update("ops_contacts", next)
    .eq("contact_id", contact_id)
    .select(COLS)
    .single();
  if (error) {
    if (error.code === "23505")
      throw new ContactError(
        "DUPLICATE",
        "Another contact already has that number.",
        409,
      );
    throw error;
  }
  await logEvent(owner_user_id, {
    kind: "contact.updated",
    summary: `${data.name} updated (${
      Object.keys(next)
        .filter((k) => k !== "updated_at")
        .join(", ") || "no change"
    })`,
    actor,
    contact_id,
    ref_table: "ops_contacts",
    ref_id: contact_id,
  });
  return data;
}

/** They agreed to be messaged. Also clears an earlier opt-out. */
export async function recordOptIn(owner_user_id, contact_id, source, actor) {
  const current = await getContact(owner_user_id, contact_id);
  if (!current) throw new ContactError("NOT_FOUND", "Contact not found.", 404);
  const now = new Date().toISOString();
  const { data, error } = await scoped(owner_user_id)
    .update("ops_contacts", {
      opt_in_at: now,
      opt_in_source: String(source || "manual").slice(0, 60),
      opt_out_at: null,
      updated_at: now,
    })
    .eq("contact_id", contact_id)
    .select(COLS)
    .single();
  if (error) throw error;
  await logEvent(owner_user_id, {
    kind: "contact.opt_in",
    summary: `${data.name} agreed to be messaged (${data.opt_in_source})`,
    actor,
    contact_id,
    ref_table: "ops_contacts",
    ref_id: contact_id,
  });
  return data;
}

/** They asked to stop. */
export async function recordOptOut(owner_user_id, contact_id, actor) {
  const current = await getContact(owner_user_id, contact_id);
  if (!current) throw new ContactError("NOT_FOUND", "Contact not found.", 404);
  const now = new Date().toISOString();
  const { data, error } = await scoped(owner_user_id)
    .update("ops_contacts", { opt_out_at: now, updated_at: now })
    .eq("contact_id", contact_id)
    .select(COLS)
    .single();
  if (error) throw error;
  await logEvent(owner_user_id, {
    kind: "contact.opt_out",
    summary: `${data.name} asked to stop messages`,
    actor,
    contact_id,
    ref_table: "ops_contacts",
    ref_id: contact_id,
  });
  return data;
}

/** True only when they agreed and have not stopped since. */
export const mayMessage = (c) =>
  !!c?.opt_in_at &&
  (!c.opt_out_at || new Date(c.opt_out_at) < new Date(c.opt_in_at));
