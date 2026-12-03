// services/opsSettingsService.js
//
// On/off switch for the Team (Operations Assistant) feature.
// Kept in its own tiny file so both the WhatsApp linking service and the
// ops service can use it without importing each other.
//
// Three layers of protection, so existing clients never see this feature
// until we choose to turn it on for them:
//   1. OPS_BETA_USER_IDS (env)  – only these accounts may switch Team on.
//   2. ops_settings.enabled     – per-account flag, OFF by default.
//   3. OPS_KILL_SWITCH=1 (env)  – turns the feature off for everyone at once.

import { supabase } from "../config/supabase.js";

export function isOpsKilled() {
  return process.env.OPS_KILL_SWITCH === "1";
}

/** True when this account is allowed to use Team during the beta. */
export function isOpsBetaUser(user_id) {
  if (!user_id) return false;
  const list = (process.env.OPS_BETA_USER_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.includes(user_id);
}

export async function isOpsEnabled(owner_user_id) {
  if (isOpsKilled()) return false;
  const { data, error } = await supabase
    .from("ops_settings")
    .select("enabled")
    .eq("owner_user_id", owner_user_id)
    .maybeSingle();
  if (error) throw error;
  return !!data?.enabled;
}

export async function setOpsEnabled(owner_user_id, enabled) {
  const { error } = await supabase.from("ops_settings").upsert(
    {
      owner_user_id,
      enabled: !!enabled,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "owner_user_id" },
  );
  if (error) throw error;
  return !!enabled;
}
