// services/ops/opsPermissionService.js
//
// Who may do what. Three layers:
//   1. The role gives a default set (owner: everything, manager: team work,
//      staff: nothing extra).
//   2. ops_staff.permissions adds more to one person ("Anil can confirm
//      payments"). Only the owner can change it.
//   3. can() is the one check used by tools, buttons, API and fast replies.
//
// The list of permissions is fixed on purpose: a typo can never quietly give
// or take away access.

import { getStaffById } from "./opsService.js";
import { scoped } from "../../utils/scoped.js";
import { logEvent } from "./opsEventService.js";

export const PERMISSIONS = {
  "tasks.manage": "give, move, reschedule and cancel tasks",
  "team.manage": "add and remove team members",
  "reports.view": "see the team's reports",
  "payment.confirm": "confirm payments received at the counter",
  "value.set": "set the daily gold rate",
  "contacts.manage": "add and edit customer contacts",
  "record.create": "add scheme members",
  "record.view": "look up scheme members",
  "ledger.view": "see scheme members' gold ledgers",
  "ledger.correct": "correct scheme ledger entries and add opening balances",
  "settings.manage": "change business settings and schedules",
};

export const ROLE_DEFAULTS = {
  owner: Object.keys(PERMISSIONS),
  manager: [
    "tasks.manage",
    "reports.view",
    "contacts.manage",
    "record.create",
    "record.view",
    "ledger.view",
  ],
  // Staff can join and look up scheme members (Phase 7) and read a member's
  // gold ledger at the counter (Phase 9). It only does anything while the
  // business has the scheme switched on. Correcting a ledger is owner-only
  // unless the owner gives "ledger.correct" to someone.
  staff: ["record.create", "record.view", "ledger.view"],
};

// Old name -> new name. "rate.set" was renamed "value.set" in Phase 7; a
// team member who still has the old name stored keeps the ability.
const LEGACY = { "rate.set": "value.set" };

// Friendly names the owner can use. Each one is just a set of permissions.
export const BUNDLES = {
  cashier: ["payment.confirm"],
  rate_setter: ["value.set"],
  supervisor: ["tasks.manage", "reports.view", "contacts.manage"],
};

const BUNDLE_ALIASES = {
  cashier: "cashier",
  "counter cashier": "cashier",
  "rate setter": "rate_setter",
  rate_setter: "rate_setter",
  supervisor: "supervisor",
};

export function bundleByName(name) {
  const k = String(name || "")
    .trim()
    .toLowerCase();
  return BUNDLE_ALIASES[k] || null;
}

export const isPermission = (p) => Object.hasOwn(PERMISSIONS, p);

/** What this person can do: role defaults plus their own extras. */
export function effectivePermissions(staff) {
  const role = staff?.role === "manager" ? "manager" : "staff";
  const extra = (staff?.permissions || [])
    .map((p) => LEGACY[p] || p)
    .filter(isPermission);
  return [...new Set([...ROLE_DEFAULTS[role], ...extra])];
}

/**
 * The one check. `who` is an ops_staff row ({ role, permissions }) or
 * { role: "owner" }. Unknown permission names are always refused.
 */
export function can(who, permission) {
  if (!isPermission(permission)) return false;
  if (!who) return false;
  if (who.role === "owner") return true;
  return effectivePermissions(who).includes(permission);
}

/**
 * Same check for someone acting in a chat: actor = { role, staff_id }.
 * An owner is always allowed. Anyone else is looked up fresh from the
 * database, so a change takes effect on their very next message, and a
 * removed person is refused.
 */
export async function canActor(owner_user_id, actor, permission) {
  if (actor?.role === "owner") return true;
  if (!actor?.staff_id) return false;
  const staff = await getStaffById(actor.staff_id);
  if (
    !staff ||
    staff.owner_user_id !== owner_user_id ||
    staff.status !== "active"
  )
    return false;
  return can(staff, permission);
}

export const DENIED_TEXT = (permission) =>
  `You don't have permission to ${PERMISSIONS[permission] || "do that"}. Please ask the owner.`;

/** A denied attempt is remembered in the timeline. */
export async function logDenied(owner_user_id, actor, permission, what) {
  await logEvent(owner_user_id, {
    kind: "permission.denied",
    summary: `Refused: ${what || "action"} needs ${permission}`,
    actor,
    staff_id: actor?.staff_id || null,
  });
}

/**
 * Owner only (the caller checks that). Gives or takes extra permissions.
 * Takes away only extras: the role's own defaults stay.
 */
export async function setPermissions(
  owner_user_id,
  staff_id,
  { grant = [], revoke = [] },
  actor,
) {
  const staff = await getStaffById(staff_id);
  if (
    !staff ||
    staff.owner_user_id !== owner_user_id ||
    staff.status === "removed"
  )
    return { error: "I couldn't find that team member." };
  const bad = [...grant, ...revoke].filter((p) => !isPermission(p));
  if (bad.length)
    return {
      error: `Unknown permission: ${bad.join(", ")}.`,
      allowed: Object.keys(PERMISSIONS),
    };

  const before = new Set(
    (staff.permissions || []).map((p) => LEGACY[p] || p).filter(isPermission),
  );
  const next = new Set(before);
  grant.forEach((p) => next.add(p));
  revoke.forEach((p) => next.delete(p));
  const list = [...next].sort();

  const changed =
    list.length !== before.size || list.some((p) => !before.has(p));
  if (changed) {
    const { error } = await scoped(owner_user_id)
      .update("ops_staff", {
        permissions: list,
        updated_at: new Date().toISOString(),
      })
      .eq("staff_id", staff_id);
    if (error) throw error;
    await logEvent(owner_user_id, {
      kind: "permission.changed",
      summary:
        `${staff.name}: ` +
        [
          grant.length ? `+${grant.join(", +")}` : "",
          revoke.length ? `-${revoke.join(", -")}` : "",
        ]
          .filter(Boolean)
          .join(" "),
      actor,
      staff_id,
      ref_table: "ops_staff",
      ref_id: staff_id,
    });
  }
  return {
    changed,
    staff: { ...staff, permissions: list },
    abilities: effectivePermissions({ ...staff, permissions: list }),
  };
}

/** Plain-language list, e.g. "confirm payments received at the counter". */
export const abilityText = (perms) =>
  perms.map((p) => PERMISSIONS[p]).join("; ");
