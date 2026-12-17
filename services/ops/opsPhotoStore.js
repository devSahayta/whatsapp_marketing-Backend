// services/ops/opsPhotoStore.js
//
// Team (Operations Assistant) – photo proof storage.
//
// Photos a team member sends for a task are kept in the PRIVATE Supabase
// bucket "ops-proof" (path: <owner>/<task>/<photo>.<ext>) with one row each
// in ops_task_photos. They are never public: the dashboard gets a short-lived
// signed link, and WhatsApp gets a copy uploaded to Meta when we send it on.
// Every photo expires 30 days after it was sent (expires_at); the cleanup
// below deletes the file and marks the row deleted. The owner can also delete
// a photo at any time from the Tasks tab.
//
// Pure database / storage work: no AI, no credits.

import { randomUUID } from "crypto";
import { supabase } from "../../config/supabase.js";
import { uploadAssistantMedia } from "../samvaadikWaService.js";

export const PROOF_BUCKET = process.env.OPS_PROOF_BUCKET || "ops-proof";
export const PHOTO_MAX_BYTES = 5 * 1024 * 1024; // WhatsApp's own image limit
const SIGNED_URL_SECONDS = 10 * 60;
const CAPTION_MAX = 500;

const EXT_BY_MIME = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

/** "image/jpeg; charset=…" -> "image/jpeg" (lower case). */
export function baseMime(mimeType) {
  return String(mimeType || "").split(";")[0].trim().toLowerCase();
}

export function isAllowedImage(mimeType) {
  return !!EXT_BY_MIME[baseMime(mimeType)];
}

const live = (q) =>
  q.is("deleted_at", null).gt("expires_at", new Date().toISOString());

/** Has this WhatsApp message already been saved as a photo? */
export async function photoSavedForWamid(wamid) {
  if (!wamid) return false;
  const { data, error } = await supabase
    .from("ops_task_photos")
    .select("photo_id")
    .eq("wamid", wamid)
    .maybeSingle();
  if (error) throw error;
  return !!data;
}

/**
 * Stores one photo for a task. Returns { photo } or { duplicate: true } when
 * the same WhatsApp message was already saved (Meta can deliver it twice).
 */
export async function savePhoto({
  owner_user_id,
  task_id,
  staff_id,
  buffer,
  mimeType,
  caption,
  wamid,
}) {
  const mime = baseMime(mimeType);
  const ext = EXT_BY_MIME[mime];
  if (!ext) throw new Error(`unsupported image type ${mime}`);
  const photo_id = randomUUID();
  const storage_path = `${owner_user_id}/${task_id}/${photo_id}.${ext}`;

  const up = await supabase.storage
    .from(PROOF_BUCKET)
    .upload(storage_path, buffer, { contentType: mime, upsert: false });
  if (up.error) throw up.error;

  const { data, error } = await supabase
    .from("ops_task_photos")
    .insert({
      photo_id,
      owner_user_id,
      task_id,
      staff_id: staff_id || null,
      storage_path,
      mime_type: mime,
      size_bytes: buffer.byteLength,
      caption: caption ? String(caption).trim().slice(0, CAPTION_MAX) : null,
      wamid: wamid || null,
    })
    .select("*")
    .single();
  if (error) {
    await supabase.storage.from(PROOF_BUCKET).remove([storage_path]);
    if (error.code === "23505") return { duplicate: true }; // same wamid
    throw error;
  }
  return { photo: data };
}

/** The newest photo of a task that has not expired or been deleted. */
export async function latestPhotoForTask(task_id) {
  const { data, error } = await live(
    supabase.from("ops_task_photos").select("*").eq("task_id", task_id),
  )
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw error;
  return data?.[0] || null;
}

export async function taskHasPhoto(task_id) {
  return !!(await latestPhotoForTask(task_id));
}

/**
 * Puts a stored photo on Meta so it can be sent on WhatsApp (image message or
 * template header). Returns the Meta media id, or null. Never throws.
 */
export async function metaMediaIdForPhoto(photo) {
  try {
    const { data, error } = await supabase.storage
      .from(PROOF_BUCKET)
      .download(photo.storage_path);
    if (error) throw error;
    const buffer = Buffer.from(await data.arrayBuffer());
    const ext = EXT_BY_MIME[photo.mime_type] || "jpg";
    const r = await uploadAssistantMedia(buffer, photo.mime_type, `proof.${ext}`);
    if (!r.ok) {
      console.warn("[OpsPhoto] Meta upload failed:", r.error);
      return null;
    }
    return r.mediaId;
  } catch (err) {
    console.error("[OpsPhoto] could not prepare photo for WhatsApp:", err.message);
    return null;
  }
}

/** Number of live photos per task, for a list of tasks. Map(task_id -> n). */
export async function photoCounts(owner_user_id, taskIds) {
  const counts = new Map();
  if (!taskIds?.length) return counts;
  const { data, error } = await live(
    supabase
      .from("ops_task_photos")
      .select("task_id")
      .eq("owner_user_id", owner_user_id)
      .in("task_id", taskIds),
  );
  if (error) throw error;
  for (const r of data || []) counts.set(r.task_id, (counts.get(r.task_id) || 0) + 1);
  return counts;
}

/**
 * The photos of one task for the dashboard, newest first, each with a link
 * that works for 10 minutes. Expired / deleted photos are listed without a
 * link so the owner can see one was sent.
 */
export async function listTaskPhotos(owner_user_id, task_id) {
  const { data: task, error: taskErr } = await supabase
    .from("ops_tasks")
    .select("task_id")
    .eq("task_id", task_id)
    .eq("owner_user_id", owner_user_id)
    .maybeSingle();
  if (taskErr) throw taskErr;
  if (!task) {
    const err = new Error("Task not found.");
    err.status = 404;
    throw err;
  }

  const { data, error } = await supabase
    .from("ops_task_photos")
    .select("photo_id, staff_id, storage_path, caption, created_at, expires_at, deleted_at")
    .eq("owner_user_id", owner_user_id)
    .eq("task_id", task_id)
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) throw error;
  const rows = data || [];

  const staffIds = [...new Set(rows.map((r) => r.staff_id).filter(Boolean))];
  const names = new Map();
  if (staffIds.length) {
    const { data: people } = await supabase
      .from("ops_staff")
      .select("staff_id, name")
      .in("staff_id", staffIds);
    for (const p of people || []) names.set(p.staff_id, p.name);
  }

  const now = Date.now();
  const available = rows.filter(
    (r) => !r.deleted_at && new Date(r.expires_at).getTime() > now,
  );
  const urls = new Map();
  if (available.length) {
    const { data: signed, error: signErr } = await supabase.storage
      .from(PROOF_BUCKET)
      .createSignedUrls(
        available.map((r) => r.storage_path),
        SIGNED_URL_SECONDS,
      );
    if (signErr) throw signErr;
    (signed || []).forEach((s, i) => {
      if (s?.signedUrl) urls.set(available[i].photo_id, s.signedUrl);
    });
  }

  return rows.map((r) => {
    const gone = !!r.deleted_at || new Date(r.expires_at).getTime() <= now;
    return {
      photo_id: r.photo_id,
      sent_by: names.get(r.staff_id) || null,
      caption: r.caption,
      created_at: r.created_at,
      expires_at: r.expires_at,
      status: r.deleted_at
        ? new Date(r.deleted_at).getTime() >= new Date(r.expires_at).getTime()
          ? "expired"
          : "deleted"
        : gone
          ? "expired"
          : "available",
      url: gone ? null : urls.get(r.photo_id) || null,
    };
  });
}

/** The owner deletes one photo (file removed, row kept as "deleted"). */
export async function deletePhoto(owner_user_id, photo_id) {
  const { data, error } = await supabase
    .from("ops_task_photos")
    .select("photo_id, storage_path, deleted_at")
    .eq("photo_id", photo_id)
    .eq("owner_user_id", owner_user_id)
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    const err = new Error("Photo not found.");
    err.status = 404;
    throw err;
  }
  if (data.deleted_at) return { deleted: true, already: true };
  const rm = await supabase.storage.from(PROOF_BUCKET).remove([data.storage_path]);
  if (rm.error) throw rm.error;
  const { error: upErr } = await supabase
    .from("ops_task_photos")
    .update({ deleted_at: new Date().toISOString() })
    .eq("photo_id", photo_id)
    .eq("owner_user_id", owner_user_id);
  if (upErr) throw upErr;
  return { deleted: true };
}

/**
 * Deletes photos older than their 30 days (a small batch per call). Called by
 * the scheduler's regular Team job, so no extra cron is needed.
 */
export async function cleanupExpiredPhotos({ limit = 50 } = {}) {
  const { data, error } = await supabase
    .from("ops_task_photos")
    .select("photo_id, storage_path, expires_at")
    .is("deleted_at", null)
    .lte("expires_at", new Date().toISOString())
    .order("expires_at", { ascending: true })
    .limit(limit);
  if (error) throw error;
  const rows = data || [];
  if (!rows.length) return { expired: 0 };
  const rm = await supabase.storage
    .from(PROOF_BUCKET)
    .remove(rows.map((r) => r.storage_path));
  if (rm.error) throw rm.error;
  // deleted_at = expires_at marks "expired" (not deleted by the owner).
  for (const r of rows) {
    const { error: upErr } = await supabase
      .from("ops_task_photos")
      .update({ deleted_at: r.expires_at })
      .eq("photo_id", r.photo_id);
    if (upErr) console.error("[OpsPhoto] mark expired failed:", upErr.message);
  }
  return { expired: rows.length };
}
