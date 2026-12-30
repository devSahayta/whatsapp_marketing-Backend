// services/ops/opsTemplateRegistryService.js
//
// Phase 8: the Team templates on a business's OWN WhatsApp account.
//
//   provisionTemplates(channel) submits every template of the standard set
//                               (config/opsTemplates.js) that the business's
//                               account does not have yet
//   syncTemplates(channel)      reads the real status of each from Meta
//   onTemplateStatusWebhook()   Meta's "message_template_status_update"
//   templateReady(channel, key) may this template be sent from this number?
//
// One row per channel + template in ops_template_registry. The shared
// Samvaadik number needs no rows: its templates were made by hand and are
// always treated as approved.
//
// These templates are kept OUT of whatsapp_templates, so they never show up
// in the business's own template list or campaigns.

import axios from "axios";
import zlib from "node:zlib";
import { supabase } from "../../config/supabase.js";
import {
  OPS_TEMPLATE_SET,
  OPS_TEMPLATE_BY_KEY,
  OPS_TEMPLATE_LANGUAGE,
  metaComponents,
} from "../../config/opsTemplates.js";
import {
  createUploadSession,
  uploadBinaryToSession,
} from "../whatsappTemplateService.js";
import { forgetChannel } from "./opsChannelService.js";

const GRAPH = "https://graph.facebook.com/v21.0";
const TTL_MS = 30 * 1000;
const readyCache = new Map(); // channel_id -> { at, map: key -> status }

const META_STATUS = {
  APPROVED: "approved",
  PENDING: "submitted",
  IN_APPEAL: "submitted",
  REJECTED: "rejected",
  PAUSED: "paused",
  DISABLED: "disabled",
  PENDING_DELETION: "disabled",
  DELETED: "disabled",
  LIMIT_EXCEEDED: "failed",
};

function metaError(err) {
  const e = err.response?.data?.error;
  return e?.error_user_msg || e?.message || err.message;
}

// ── Reading ───────────────────────────────────────────────────────────────

export async function listRegistry(channel_id) {
  const { data, error } = await supabase
    .from("ops_template_registry")
    .select(
      "registry_id, template_key, name, language, category, meta_template_id, status, reason, submitted_at, approved_at, updated_at",
    )
    .eq("channel_id", channel_id)
    .eq("active", true);
  if (error) throw error;
  return data || [];
}

async function statusMap(channel_id) {
  const hit = readyCache.get(channel_id);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.map;
  const map = new Map((await listRegistry(channel_id)).map((r) => [r.template_key, r.status]));
  readyCache.set(channel_id, { at: Date.now(), map });
  return map;
}

/** true = this template can be sent from this channel now. */
export async function templateReady(channel, key) {
  if (!channel || channel.isShared) return true;
  try {
    return (await statusMap(channel.channel_id)).get(key) === "approved";
  } catch (err) {
    console.error("[OpsTemplates] status read failed:", err.message || err);
    return false;
  }
}

/** { total, approved, waiting, problems: [{key, status, reason}] } */
export async function templateProgress(channel_id) {
  const rows = new Map((await listRegistry(channel_id)).map((r) => [r.template_key, r]));
  const out = { total: OPS_TEMPLATE_SET.length, approved: 0, waiting: 0, missing: 0, problems: [] };
  for (const def of OPS_TEMPLATE_SET) {
    const r = rows.get(def.key);
    if (!r) out.missing += 1;
    else if (r.status === "approved") out.approved += 1;
    else if (r.status === "submitted") out.waiting += 1;
    else out.problems.push({ key: def.key, status: r.status, reason: r.reason || null });
  }
  return out;
}

/**
 * Puts the channel's overall template state on its row, and moves it from
 * templates_pending to ready once everything is approved.
 */
export async function recomputeChannel(channel_id) {
  readyCache.delete(channel_id);
  const p = await templateProgress(channel_id);
  const templates_status =
    p.approved === p.total
      ? "approved"
      : p.problems.length
        ? "rejected"
        : p.approved + p.waiting > 0
          ? "pending"
          : "none";
  const { data: row, error } = await supabase
    .from("ops_channels")
    .select("status, owner_user_id")
    .eq("channel_id", channel_id)
    .maybeSingle();
  if (error) throw error;
  if (!row) return p;
  const patch = { templates_status, updated_at: new Date().toISOString() };
  if (templates_status === "approved" && row.status === "templates_pending") {
    patch.status = "ready";
  }
  await supabase.from("ops_channels").update(patch).eq("channel_id", channel_id);
  if (row.owner_user_id) forgetChannel(row.owner_user_id);
  return { ...p, templates_status, status: patch.status || row.status };
}

// ── Submitting ────────────────────────────────────────────────────────────

/** A plain 400x200 PNG, used as the example image Meta asks for on photo templates. */
function samplePng(width = 400, height = 200) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set([46, 125, 50], 1 + x * 3); // green
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function sampleHeaderHandle(channel) {
  if (!channel.app_id) throw new Error("no Meta app id for the photo template example");
  const buffer = samplePng();
  const session = await createUploadSession(channel.app_id, channel.token, {
    file_name: "task-photo-example.png",
    file_type: "image/png",
  });
  if (!session?.id) throw new Error("Meta did not start the upload");
  const up = await uploadBinaryToSession(session.id, buffer, "image/png", channel.token);
  if (!up?.h) throw new Error("Meta did not return an image handle");
  return up.h;
}

/** Meta's templates on this account with these names: name -> {id, status, category, reason}. */
async function existingOnMeta(channel) {
  const out = new Map();
  let url = `${GRAPH}/${channel.waba_id}/message_templates`;
  let params = {
    fields: "id,name,language,status,category,rejected_reason",
    limit: 200,
    access_token: channel.token,
  };
  for (let page = 0; page < 10 && url; page++) {
    const res = await axios.get(url, { params, timeout: 20000 });
    for (const t of res.data?.data || []) {
      if (t.language === OPS_TEMPLATE_LANGUAGE && OPS_TEMPLATE_BY_KEY.has(t.name)) {
        out.set(t.name, t);
      }
    }
    url = res.data?.paging?.next || null;
    params = undefined; // the next link carries them
  }
  return out;
}

async function saveRow(channel, def, fields) {
  const now = new Date().toISOString();
  const { error } = await supabase.from("ops_template_registry").upsert(
    {
      owner_user_id: channel.owner_user_id || null,
      channel_id: channel.channel_id,
      template_key: def.key,
      name: def.key,
      language: OPS_TEMPLATE_LANGUAGE,
      category: def.category,
      active: true,
      updated_at: now,
      ...fields,
      ...(fields.status === "approved" ? { approved_at: now } : {}),
    },
    { onConflict: "channel_id,template_key,language" },
  );
  if (error) throw error;
}

/**
 * Submits every template this channel's account is missing (or that failed
 * before). Already-existing ones on Meta are only recorded. Returns progress.
 */
export async function provisionTemplates(channel) {
  if (!channel || channel.isShared) throw new Error("only for a business's own number");
  if (!channel.waba_id || !channel.token) throw new Error("WhatsApp account not connected");

  const have = new Map((await listRegistry(channel.channel_id)).map((r) => [r.template_key, r]));
  const onMeta = await existingOnMeta(channel);
  const errors = [];

  for (const def of OPS_TEMPLATE_SET) {
    const known = have.get(def.key);
    if (known && ["approved", "submitted"].includes(known.status)) continue;

    const meta = onMeta.get(def.key);
    if (meta && meta.status !== "REJECTED") {
      await saveRow(channel, def, {
        meta_template_id: String(meta.id),
        status: META_STATUS[meta.status] || "submitted",
        category: meta.category || def.category,
        reason: null,
      });
      continue;
    }

    try {
      const headerHandle = def.header === "IMAGE" ? await sampleHeaderHandle(channel) : null;
      const body = {
        name: def.key,
        language: OPS_TEMPLATE_LANGUAGE,
        category: def.category,
        parameter_format: "POSITIONAL",
        components: metaComponents(def, { headerHandle }),
      };
      let res;
      if (meta) {
        // rejected before: edit it (Meta keeps the name)
        res = await axios.post(`${GRAPH}/${meta.id}`, { components: body.components, category: def.category }, {
          params: { access_token: channel.token },
          timeout: 20000,
        });
        res.data = { id: meta.id, status: "PENDING" };
      } else {
        res = await axios.post(`${GRAPH}/${channel.waba_id}/message_templates`, body, {
          params: { access_token: channel.token },
          timeout: 20000,
        });
      }
      await saveRow(channel, def, {
        meta_template_id: String(res.data?.id || meta?.id || ""),
        status: META_STATUS[res.data?.status] || "submitted",
        category: res.data?.category || def.category,
        reason: null,
        submitted_at: new Date().toISOString(),
      });
    } catch (err) {
      const reason = metaError(err);
      console.error(`[OpsTemplates] ${def.key} not submitted:`, reason);
      errors.push({ key: def.key, reason });
      await saveRow(channel, def, { status: "failed", reason: String(reason).slice(0, 300) });
    }
  }
  const progress = await recomputeChannel(channel.channel_id);
  return { ...progress, errors };
}

/** Reads every template's real status from Meta (the "Check now" button, and a backup for missed webhooks). */
export async function syncTemplates(channel) {
  if (!channel || channel.isShared) return null;
  const onMeta = await existingOnMeta(channel);
  for (const r of await listRegistry(channel.channel_id)) {
    const meta = onMeta.get(r.template_key);
    if (!meta) continue;
    const status = META_STATUS[meta.status] || "submitted";
    if (status === r.status && String(meta.id) === r.meta_template_id) continue;
    await supabase
      .from("ops_template_registry")
      .update({
        status,
        meta_template_id: String(meta.id),
        category: meta.category || r.category,
        reason: meta.rejected_reason && meta.rejected_reason !== "NONE" ? meta.rejected_reason : null,
        updated_at: new Date().toISOString(),
        ...(status === "approved" && r.status !== "approved" ? { approved_at: new Date().toISOString() } : {}),
      })
      .eq("registry_id", r.registry_id);
  }
  return recomputeChannel(channel.channel_id);
}

/**
 * Meta's template status webhook. Returns true when it was one of ours (the
 * caller still runs the normal whatsapp_templates handling; ours are not
 * there, so that part finds nothing).
 */
export async function onTemplateStatusWebhook(value) {
  const id = value?.message_template_id ? String(value.message_template_id) : null;
  if (!id) return false;
  const { data: rows, error } = await supabase
    .from("ops_template_registry")
    .select("registry_id, channel_id, status")
    .eq("meta_template_id", id);
  if (error) throw error;
  if (!rows?.length) return false;
  const status = META_STATUS[String(value.event || "").toUpperCase()] || null;
  if (!status) return true;
  const now = new Date().toISOString();
  for (const r of rows) {
    await supabase
      .from("ops_template_registry")
      .update({
        status,
        reason: status === "approved" ? null : String(value.reason || value.event || "").slice(0, 300) || null,
        updated_at: now,
        ...(status === "approved" ? { approved_at: now } : {}),
      })
      .eq("registry_id", r.registry_id);
    await recomputeChannel(r.channel_id);
  }
  return true;
}
