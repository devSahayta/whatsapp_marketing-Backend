// services/ops/opsSchemeService.js
//
// The gold scheme (Swarna Sanchay) as a system, Phase 7. Installing it
// creates the system row (settings from config/systems/gold_weight_scheme.json,
// hand-written for Navratna, editable later) and its record type. Everything
// the members and rates code needs to know about the scheme (allowed amounts,
// purities, daily values, the typo guard) is read from the system's settings,
// not from code.

import { readFileSync } from "node:fs";
import { scoped } from "../../utils/scoped.js";
import {
  createSystem,
  getSystem,
  setSystemMode,
  SystemError,
} from "./opsSystemService.js";
import { logEvent } from "./opsEventService.js";

export const SCHEME_KEY = "gold_weight_scheme";

const TEMPLATE = JSON.parse(
  readFileSync(
    new URL("../../config/systems/gold_weight_scheme.json", import.meta.url),
    "utf8",
  ),
);

const TYPE_COLS =
  "type_id, system_id, key, label, fields, statuses, number_prefix, next_no";

/** The installed scheme: { system, settings, type }, or null. */
export async function getScheme(owner_user_id) {
  const system = await getSystem(owner_user_id, SCHEME_KEY); // checks the switch
  if (!system) return null;
  const { data: type, error } = await scoped(owner_user_id)
    .select("ops_record_types", TYPE_COLS)
    .eq("key", TEMPLATE.record_type.key)
    .maybeSingle();
  if (error) throw error;
  if (!type) return null;
  return { system, settings: system.settings || {}, type };
}

/**
 * Installs the scheme for this business (in test mode). Safe to call twice:
 * it never changes a scheme that is already installed.
 * Returns { scheme, created }.
 */
export async function installScheme(owner_user_id, actor) {
  const existing = await getScheme(owner_user_id);
  if (existing) return { scheme: existing, created: false };

  let system = await getSystem(owner_user_id, SCHEME_KEY);
  if (!system) {
    try {
      system = await createSystem(
        owner_user_id,
        { key: SCHEME_KEY, name: TEMPLATE.name, settings: TEMPLATE },
        actor,
      );
    } catch (err) {
      if (!(err instanceof SystemError && err.code === "DUPLICATE")) throw err;
      system = await getSystem(owner_user_id, SCHEME_KEY);
    }
  }
  if (system.mode === "draft")
    system = await setSystemMode(owner_user_id, SCHEME_KEY, "test", actor);

  const rt = TEMPLATE.record_type;
  const { error } = await scoped(owner_user_id).insert("ops_record_types", {
    system_id: system.system_id,
    key: rt.key,
    label: rt.label,
    fields: rt.fields,
    statuses: rt.statuses,
    number_prefix: rt.number_prefix,
  });
  if (error && error.code !== "23505") throw error;

  await logEvent(owner_user_id, {
    kind: "scheme.installed",
    summary: `${TEMPLATE.name} set up (test mode)`,
    actor,
    system_id: system.system_id,
    ref_table: "ops_systems",
    ref_id: system.system_id,
  });
  return { scheme: await getScheme(owner_user_id), created: true };
}

/** Members can't be added or rates set while the scheme is paused. */
export function assertActive(scheme) {
  if (scheme.system.mode === "paused")
    throw new SystemError(
      "PAUSED",
      "The scheme is paused. The owner can switch it on again.",
      409,
    );
}

export const NOT_INSTALLED_TEXT =
  "The gold scheme isn't set up yet. The owner can set it up on the Team page (Scheme tab).";
