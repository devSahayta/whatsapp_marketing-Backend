// services/ops/opsOutboxService.js
//
// Phase 8: messages that wait for a template.
//
// On a business's own number a Team template may not be approved yet (or
// Meta paused it). A message that needs it is not lost: it waits here and the
// every-minute job (opsNotifyService.flushOutbox) sends it once the template
// is approved. After 48 hours it is dropped. The owner is told once per day
// that messages are waiting (opsNotifyService).

import { supabase } from "../../config/supabase.js";

export async function addToOutbox({ owner_user_id, channel_id, staff_id = null, wa_id, template, text_twin = null }) {
  const { data, error } = await supabase
    .from("ops_outbox")
    .insert({
      owner_user_id,
      channel_id,
      staff_id,
      wa_id,
      template_key: template.name,
      params: template.params || [],
      payloads: template.payloads || [],
      header_image_id: template.headerImageId || null,
      text_twin,
    })
    .select("outbox_id")
    .single();
  if (error) throw error;
  return data.outbox_id;
}

export async function waitingRows(limit = 100) {
  const { data, error } = await supabase
    .from("ops_outbox")
    .select("*")
    .eq("status", "waiting")
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) throw error;
  return data || [];
}

export async function markOutbox(outbox_id, patch) {
  const { error } = await supabase.from("ops_outbox").update(patch).eq("outbox_id", outbox_id);
  if (error) console.error("[OpsOutbox] update failed:", error.message);
}

/** How many messages wait, per template, for one business (Settings page). */
export async function waitingFor(owner_user_id) {
  const { data, error } = await supabase
    .from("ops_outbox")
    .select("template_key")
    .eq("owner_user_id", owner_user_id)
    .eq("status", "waiting");
  if (error) throw error;
  const out = {};
  for (const r of data || []) out[r.template_key] = (out[r.template_key] || 0) + 1;
  return out;
}

/** Messages for this channel are no longer wanted (switched back). */
export async function cancelOutboxFor(channel_id, reason) {
  await supabase
    .from("ops_outbox")
    .update({ status: "cancelled", last_error: reason })
    .eq("channel_id", channel_id)
    .eq("status", "waiting");
}
