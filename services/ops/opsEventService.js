// services/ops/opsEventService.js
//
// The timeline: one row in ops_events for every change worth remembering.
// Services call logEvent() right after they change something. A problem
// writing the event is logged but never stops the change itself.

import { scoped } from "../../utils/scoped.js";

const SUMMARY_MAX = 300;

/** How an actor is written in the timeline: "owner", "manager:<id>", "system". */
export function actorLabel(actor) {
  if (!actor) return "system";
  if (typeof actor === "string") return actor;
  if (actor.role === "owner")
    return actor.staff_id ? `owner:${actor.staff_id}` : "owner";
  if (actor.staff_id) return `${actor.role || "staff"}:${actor.staff_id}`;
  return actor.role || "system";
}

export async function logEvent(owner_user_id, event) {
  try {
    const row = {
      kind: String(event.kind || "event").slice(0, 60),
      summary: String(event.summary || event.kind || "").slice(0, SUMMARY_MAX),
      actor: actorLabel(event.actor),
      ref_table: event.ref_table || null,
      ref_id: event.ref_id ? String(event.ref_id) : null,
      contact_id: event.contact_id || null,
      staff_id: event.staff_id || null,
      system_id: event.system_id || null,
      rule_key: event.rule_key || null,
      record_id: event.record_id || null,
    };
    const { data, error } = await scoped(owner_user_id)
      .insert("ops_events", row)
      .select("event_id")
      .single();
    if (error) throw error;
    return data?.event_id || null;
  } catch (err) {
    console.error("[OpsEvents] could not write event:", err?.message || err);
    return null;
  }
}

/** Newest first. Filters: kind, contact_id, staff_id, system_id, since (ISO). */
export async function listEvents(owner_user_id, f = {}) {
  let q = scoped(owner_user_id)
    .select("ops_events", "*")
    .order("occurred_at", { ascending: false })
    .limit(Math.min(Number(f.limit) || 50, 200));
  if (f.kind) q = q.eq("kind", f.kind);
  if (f.contact_id) q = q.eq("contact_id", f.contact_id);
  if (f.staff_id) q = q.eq("staff_id", f.staff_id);
  if (f.system_id) q = q.eq("system_id", f.system_id);
  if (f.since) q = q.gte("occurred_at", f.since);
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}
