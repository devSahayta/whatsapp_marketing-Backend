// services/ops/opsSystemService.js
//
// Systems: a named set of settings with a mode (draft / test / live /
// paused) and a version history. A skeleton in Phase 5; a scheme, a block
// and so on fill it in later. Behind the 'systems' feature gate.
//
// Gate: OPS_BETA_USER_IDS until the feature registry (Phase 6) is merged,
// and never when OPS_KILL_SWITCH is on.

import { readFileSync } from "node:fs";
import { scoped } from "../../utils/scoped.js";
import { supabase } from "../../config/supabase.js";
import { isOpsKilled, isOpsBetaUser } from "./opsSettingsService.js";
import { logEvent } from "./opsEventService.js";
import { isFeatureOn } from "./opsFeatureService.js";

const SCHEMA = JSON.parse(
  readFileSync(
    new URL("../../config/systemSchema.json", import.meta.url),
    "utf8",
  ),
);
export const SYSTEM_MODES = SCHEMA.modes;
const KEY_RE = new RegExp(SCHEMA.key_pattern);
const COLS =
  "system_id, owner_user_id, key, name, schema_version, settings, mode, wa_account_id, version, updated_by, created_at, updated_at";

export class SystemError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// On when the business has the "systems" feature switched on (Phase 6
// feature registry), or while it is still on the beta list. Never when the
// kill switch is on.
export async function isSystemsEnabled(owner_user_id) {
  if (isOpsKilled()) return false;
  if (isOpsBetaUser(owner_user_id)) return true;
  return isFeatureOn(owner_user_id, "systems");
}

async function gate(owner_user_id) {
  if (!(await isSystemsEnabled(owner_user_id)))
    throw new SystemError(
      "NOT_ENABLED",
      "Systems are not switched on for this account.",
      403,
    );
}

function checkSettings(settings) {
  if (
    settings === null ||
    typeof settings !== "object" ||
    Array.isArray(settings)
  )
    throw new SystemError("BAD_SETTINGS", "Settings must be an object.");
  if (Buffer.byteLength(JSON.stringify(settings)) > SCHEMA.settings.max_bytes)
    throw new SystemError("BAD_SETTINGS", "Settings are too large.");
}

export async function getSystem(owner_user_id, key) {
  await gate(owner_user_id);
  const { data, error } = await scoped(owner_user_id)
    .select("ops_systems", COLS)
    .eq("key", key)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function listSystems(owner_user_id) {
  await gate(owner_user_id);
  const { data, error } = await scoped(owner_user_id)
    .select("ops_systems", COLS)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return data || [];
}

export async function createSystem(
  owner_user_id,
  { key, name, settings = {}, wa_account_id = null },
  actor,
) {
  await gate(owner_user_id);
  if (!KEY_RE.test(String(key || "")))
    throw new SystemError(
      "BAD_KEY",
      "The key must be lowercase letters, digits or _ (2-40 characters).",
    );
  const cleanName = String(name || "")
    .trim()
    .slice(0, 80);
  if (!cleanName) throw new SystemError("BAD_NAME", "Please enter a name.");
  checkSettings(settings);

  const label = actor?.role || "system";
  const { data, error } = await scoped(owner_user_id)
    .insert("ops_systems", {
      key,
      name: cleanName,
      schema_version: SCHEMA.schema_version,
      settings,
      mode: "draft",
      wa_account_id,
      version: 1,
      updated_by: label,
    })
    .select(COLS)
    .single();
  if (error) {
    if (error.code === "23505")
      throw new SystemError(
        "DUPLICATE",
        "A system with that key already exists.",
        409,
      );
    throw error;
  }
  await saveVersion(data, label);
  await logEvent(owner_user_id, {
    kind: "system.created",
    summary: `System "${cleanName}" created (draft)`,
    actor,
    system_id: data.system_id,
    ref_table: "ops_systems",
    ref_id: data.system_id,
  });
  return data;
}

async function saveVersion(system, changed_by) {
  const { error } = await supabase.from("ops_system_versions").insert({
    system_id: system.system_id,
    version: system.version,
    settings: system.settings,
    changed_by,
  });
  if (error) throw error;
}

/** Replaces the settings; every change is a new numbered version. */
export async function updateSystemSettings(
  owner_user_id,
  key,
  settings,
  actor,
) {
  await gate(owner_user_id);
  checkSettings(settings);
  const current = await getSystem(owner_user_id, key);
  if (!current) throw new SystemError("NOT_FOUND", "System not found.", 404);
  if (JSON.stringify(current.settings) === JSON.stringify(settings))
    return current;

  const label = actor?.role || "system";
  const { data, error } = await scoped(owner_user_id)
    .update("ops_systems", {
      settings,
      version: current.version + 1,
      updated_by: label,
      updated_at: new Date().toISOString(),
    })
    .eq("system_id", current.system_id)
    .eq("version", current.version) // two edits at once: the second is refused
    .select(COLS)
    .maybeSingle();
  if (error) throw error;
  if (!data)
    throw new SystemError(
      "CONFLICT",
      "Someone else changed this system just now. Please try again.",
      409,
    );
  await saveVersion(data, label);
  await logEvent(owner_user_id, {
    kind: "system.updated",
    summary: `System "${data.name}" settings changed (version ${data.version})`,
    actor,
    system_id: data.system_id,
    ref_table: "ops_systems",
    ref_id: data.system_id,
  });
  return data;
}

export async function setSystemMode(owner_user_id, key, mode, actor) {
  await gate(owner_user_id);
  if (!SYSTEM_MODES.includes(mode))
    throw new SystemError(
      "BAD_MODE",
      `Mode must be one of: ${SYSTEM_MODES.join(", ")}.`,
    );
  const current = await getSystem(owner_user_id, key);
  if (!current) throw new SystemError("NOT_FOUND", "System not found.", 404);
  if (current.mode === mode) return current;
  if (!SCHEMA.transitions[current.mode]?.includes(mode))
    throw new SystemError(
      "BAD_TRANSITION",
      `A ${current.mode} system can't go straight to ${mode}.`,
    );

  const { data, error } = await scoped(owner_user_id)
    .update("ops_systems", {
      mode,
      updated_by: actor?.role || "system",
      updated_at: new Date().toISOString(),
    })
    .eq("system_id", current.system_id)
    .eq("mode", current.mode)
    .select(COLS)
    .maybeSingle();
  if (error) throw error;
  if (!data)
    throw new SystemError(
      "CONFLICT",
      "Someone else changed this system just now. Please try again.",
      409,
    );
  await logEvent(owner_user_id, {
    kind: "system.mode",
    summary: `System "${data.name}": ${current.mode} -> ${mode}`,
    actor,
    system_id: data.system_id,
    ref_table: "ops_systems",
    ref_id: data.system_id,
  });
  return data;
}

export async function listSystemVersions(owner_user_id, key) {
  const system = await getSystem(owner_user_id, key);
  if (!system) return [];
  const { data, error } = await supabase
    .from("ops_system_versions")
    .select("version, settings, changed_by, created_at")
    .eq("system_id", system.system_id)
    .order("version", { ascending: false });
  if (error) throw error;
  return data || [];
}
