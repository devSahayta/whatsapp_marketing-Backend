// services/ops/opsService.js
//
// Team (Operations Assistant) – staff management. Phase 1: add, list,
// re-invite, change role, remove, and the consent steps a team member takes
// on WhatsApp. Tasks, updates and reminders come in later phases.
//
// Every function takes the OWNER's user_id as its first argument and filters
// by it, so one business can never see or change another business's team.

import { supabase } from "../../config/supabase.js";
import {
  normalizeWaId,
  getLinkByWaId,
  createStaffCode,
  clearSession,
} from "../samvaadikWaService.js";

const NAME_MAX = 80;
const MAX_STAFF = Number(process.env.OPS_MAX_STAFF) || 30;
const ROLES = ["manager", "staff"];

function opsError(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function cleanName(raw) {
  return String(raw || "")
    .replace(/[\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NAME_MAX);
}

/** The business name shown to team members (the owner's account name). */
export async function getBusinessName(owner_user_id) {
  const { data } = await supabase
    .from("users")
    .select("name")
    .eq("user_id", owner_user_id)
    .maybeSingle();
  return (data?.name || "").trim() || "your team";
}

export async function getStaffById(staff_id) {
  if (!staff_id) return null;
  const { data, error } = await supabase
    .from("ops_staff")
    .select("*")
    .eq("staff_id", staff_id)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

async function getOwnedStaff(owner_user_id, staff_id) {
  const staff = await getStaffById(staff_id);
  if (!staff || staff.owner_user_id !== owner_user_id) {
    throw opsError("STAFF_NOT_FOUND", "Team member not found.", 404);
  }
  return staff;
}

export async function listStaff(owner_user_id) {
  const { data, error } = await supabase
    .from("ops_staff")
    .select("staff_id, name, phone, role, status, consent_at, created_at")
    .eq("owner_user_id", owner_user_id)
    .neq("status", "removed")
    .order("created_at", { ascending: true });
  if (error) throw error;
  return data || [];
}

function inviteFor(name, businessName, invite) {
  const who = name ? `Hi ${name}` : "Hi";
  return {
    ...invite,
    share_text:
      `${who}, ${businessName} is adding you to Samvaadik, a work assistant on WhatsApp for tasks and daily updates.\n\n` +
      `To join:\n` +
      `1. Tap this link: ${invite.wa_me_link}\n` +
      `2. WhatsApp opens with a message already typed. Just press Send.\n` +
      `3. Reply YES when you are asked.\n\n` +
      `The link works only from this number and expires in ${invite.expires_in_hours} hours.`,
  };
}

export async function addStaff(owner_user_id, { name, phone, role }) {
  const cleanedName = cleanName(name);
  if (!cleanedName) throw opsError("BAD_NAME", "Please enter a name.");
  const wa = normalizeWaId(phone);
  if (!wa) {
    throw opsError(
      "BAD_PHONE",
      "That phone number doesn't look right. Enter a 10-digit mobile number or use the +country code format.",
    );
  }
  const staffRole = ROLES.includes(role) ? role : "staff";

  const current = await listStaff(owner_user_id);
  if (current.length >= MAX_STAFF) {
    throw opsError(
      "STAFF_LIMIT",
      `You can add up to ${MAX_STAFF} team members during the beta.`,
      409,
    );
  }
  if (current.some((s) => normalizeWaId(s.phone) === wa)) {
    throw opsError(
      "DUPLICATE_STAFF",
      "This number is already on your team.",
      409,
    );
  }
  // Never take over a number that is already used by a Samvaadik account
  // (except the owner adding their own number, as a manager)
  const existingLink = await getLinkByWaId(wa);
  const ownerAddingSelf =
    existingLink?.role === "owner" &&
    existingLink.user_id === owner_user_id &&
    !existingLink.staff_id;
  if (ownerAddingSelf && staffRole !== "manager") {
    throw opsError(
      "OWNER_NEEDS_MANAGER",
      "This is your own owner number. Add yourself as a manager.",
      409,
    );
  }
  if (existingLink && !ownerAddingSelf) {
    throw opsError(
      "PHONE_IN_USE",
      "This number is already linked to a Samvaadik account, so it can't be added as a team member.",
      409,
    );
  }

  const { data: staff, error } = await supabase
    .from("ops_staff")
    .insert({
      owner_user_id,
      name: cleanedName,
      phone: wa,
      role: staffRole,
      status: "invited",
    })
    .select("staff_id, name, phone, role, status, consent_at, created_at")
    .single();
  if (error) {
    if (error.code === "23505") {
      throw opsError(
        "DUPLICATE_STAFF",
        "This number is already on your team.",
        409,
      );
    }
    throw error;
  }

  const code = await createStaffCode(owner_user_id, staff.staff_id, staffRole);
  const businessName = await getBusinessName(owner_user_id);
  return { staff, invite: inviteFor(staff.name, businessName, code) };
}

/** New invite link for someone who hasn't joined yet (or lost their link). */
export async function reinviteStaff(owner_user_id, staff_id) {
  const staff = await getOwnedStaff(owner_user_id, staff_id);
  if (staff.status === "removed") {
    throw opsError("STAFF_NOT_FOUND", "Team member not found.", 404);
  }
  const code = await createStaffCode(owner_user_id, staff.staff_id, staff.role);
  const businessName = await getBusinessName(owner_user_id);
  return { staff, invite: inviteFor(staff.name, businessName, code) };
}

export async function updateStaff(owner_user_id, staff_id, { name, role }) {
  const staff = await getOwnedStaff(owner_user_id, staff_id);
  if (staff.status === "removed") {
    throw opsError("STAFF_NOT_FOUND", "Team member not found.", 404);
  }
  const patch = { updated_at: new Date().toISOString() };
  if (name !== undefined) {
    const n = cleanName(name);
    if (!n) throw opsError("BAD_NAME", "Please enter a name.");
    patch.name = n;
  }
  if (role !== undefined) {
    if (!ROLES.includes(role))
      throw opsError("BAD_ROLE", "Role must be manager or staff.");
    patch.role = role;
  }
  const { data, error } = await supabase
    .from("ops_staff")
    .update(patch)
    .eq("staff_id", staff_id)
    .eq("owner_user_id", owner_user_id)
    .select("staff_id, name, phone, role, status, consent_at, created_at")
    .single();
  if (error) throw error;
  if (patch.role) {
    // keep the WhatsApp link's role in step (takes effect on the next message)
    await supabase
      .from("samvaadik_wa_links")
      .update({ role: patch.role })
      .eq("staff_id", staff_id)
      .eq("user_id", owner_user_id)
      .neq("role", "owner") // an owner who is also on the team stays owner
      .eq("status", "active");
  }
  return data;
}

/**
 * Takes a person off the team: marks them removed, closes their WhatsApp
 * link and wipes the conversation kept for that link, and cancels any unused
 * invite. Used by the owner (Remove button) and by the person themselves
 * (replying STOP / NO on WhatsApp).
 */
export async function removeStaffMember(staff_id, owner_user_id = null) {
  const staff = await getStaffById(staff_id);
  if (!staff || (owner_user_id && staff.owner_user_id !== owner_user_id)) {
    throw opsError("STAFF_NOT_FOUND", "Team member not found.", 404);
  }
  const now = new Date().toISOString();

  await supabase
    .from("ops_staff")
    .update({ status: "removed", updated_at: now })
    .eq("staff_id", staff_id);

  // Phase 4: free their BSUID, so the same person can be added again later.
  await supabase
    .from("ops_staff")
    .update({ bsuid: null })
    .eq("staff_id", staff_id);
  await supabase
    .from("samvaadik_wa_links")
    .update({ bsuid: null })
    .eq("staff_id", staff_id);

  // An owner who was also on their own team keeps their owner access.
  await supabase
    .from("samvaadik_wa_links")
    .update({ staff_id: null })
    .eq("staff_id", staff_id)
    .eq("role", "owner");

  const { data: links } = await supabase
    .from("samvaadik_wa_links")
    .update({ status: "unlinked", unlinked_at: now })
    .eq("staff_id", staff_id)
    .eq("status", "active")
    .select("link_id");
  for (const l of links || []) await clearSession(l.link_id);

  await supabase
    .from("samvaadik_wa_link_codes")
    .update({ used_at: now })
    .eq("staff_id", staff_id)
    .is("used_at", null);

  // Nothing more is sent to them (reminders, daily messages, follow-ups).
  await supabase
    .from("ops_reminders")
    .update({ status: "cancelled", last_error: "person removed" })
    .eq("staff_id", staff_id)
    .eq("status", "pending");

  return staff;
}

/** The person replied YES on WhatsApp. */
export async function recordConsent(staff_id) {
  const now = new Date().toISOString();
  const { error } = await supabase
    .from("ops_staff")
    .update({ status: "active", consent_at: now, updated_at: now })
    .eq("staff_id", staff_id)
    .eq("status", "invited");
  if (error) throw error;
}
