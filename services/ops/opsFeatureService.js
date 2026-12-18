// services/ops/opsFeatureService.js
//
// Which features are ON for one business (Phase 6). Reads the business's
// rows in ops_features over the defaults in config/opsFeatures.js.
//
//   - A row always wins. That is how we (Samvaadik) switch on a feature that
//     is not built yet for a test business: insert a row by hand.
//   - Owners can only change features that are built and not locked
//     (setFeature below refuses the rest).
//   - A feature whose "needs" are OFF is OFF too.
//
// Results are kept for 30 seconds per business, so one WhatsApp message
// (prompt, tools, fast replies) reads the table once.

import { scoped } from "../../utils/scoped.js";
import {
  FEATURES,
  FEATURE_BY_KEY,
  ownerSwitchable,
} from "../../config/opsFeatures.js";

const TTL_MS = 30 * 1000;
const cache = new Map(); // owner -> { at, map }

export class FeatureError extends Error {
  constructor(message, code = "BAD_FEATURE", status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function resolve(rows) {
  const raw = new Map(FEATURES.map((f) => [f.key, f.default]));
  for (const r of rows || []) {
    if (FEATURE_BY_KEY.has(r.feature_key)) raw.set(r.feature_key, !!r.enabled);
  }
  const on = new Map();
  const visit = (key, seen = new Set()) => {
    if (on.has(key)) return on.get(key);
    if (seen.has(key)) return false; // a loop in "needs" = off
    seen.add(key);
    const f = FEATURE_BY_KEY.get(key);
    let v = !!raw.get(key);
    for (const n of f?.needs || []) if (!visit(n, seen)) v = false;
    on.set(key, v);
    return v;
  };
  for (const f of FEATURES) visit(f.key);
  return on;
}

/** Map of feature_key -> true/false for this business. */
export async function getFeatureMap(owner_user_id) {
  const hit = cache.get(owner_user_id);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.map;
  const { data, error } = await scoped(owner_user_id).select(
    "ops_features",
    "feature_key, enabled",
  );
  if (error) throw error;
  const map = resolve(data);
  cache.set(owner_user_id, { at: Date.now(), map });
  return map;
}

export async function isFeatureOn(owner_user_id, key) {
  return !!(await getFeatureMap(owner_user_id)).get(key);
}

export function forgetFeatures(owner_user_id) {
  cache.delete(owner_user_id);
}

/**
 * What the owner sees on Team -> Settings -> Features: only built features.
 * [{ key, label, help, enabled, locked, needs }]
 */
export async function listFeaturesForOwner(owner_user_id) {
  const map = await getFeatureMap(owner_user_id);
  return FEATURES.filter((f) => f.built).map((f) => ({
    key: f.key,
    label: f.label,
    help: f.help || "",
    enabled: !!map.get(f.key),
    locked: !!f.locked,
    needs: f.needs || [],
  }));
}

/**
 * Switches one feature for one business. `by` = who did it (user id or
 * "staff:<id>"), kept on the row. Returns the new list.
 */
export async function setFeature(owner_user_id, key, enabled, by = null) {
  if (!FEATURE_BY_KEY.has(key)) {
    throw new FeatureError("That feature doesn't exist.", "UNKNOWN_FEATURE", 404);
  }
  if (!ownerSwitchable(key)) {
    throw new FeatureError(
      FEATURE_BY_KEY.get(key).locked
        ? "This feature is always on."
        : "This feature isn't available yet.",
      "FEATURE_LOCKED",
      400,
    );
  }
  const now = new Date().toISOString();
  const { error } = await scoped(owner_user_id).upsert(
    "ops_features",
    {
      feature_key: key,
      enabled: !!enabled,
      enabled_at: enabled ? now : null,
      enabled_by: by,
      updated_at: now,
    },
    { onConflict: "owner_user_id,feature_key" },
  );
  if (error) throw error;
  forgetFeatures(owner_user_id);
  return listFeaturesForOwner(owner_user_id);
}
