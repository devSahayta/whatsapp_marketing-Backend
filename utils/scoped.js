// utils/scoped.js
//
// One door to a business's data (Phase 6; shared with Phase 5 and every
// later phase). The service-role key used by the backend skips the
// database's row-level security, so keeping businesses apart depends on the
// code. Every query made through scoped(owner_user_id) is limited to that
// business, and every row it inserts is stamped with it:
//
//   const db = scoped(owner_user_id);
//   await db.select("ops_features", "feature_key, enabled");
//   await db.insert("ops_documents", { title: "Leave policy" });
//   await db.update("ops_features", { enabled: false }).eq("feature_key", "x");
//   await db.remove("ops_documents").eq("doc_id", id);
//
// The id must come from the verified sender, the login, a webhook route or a
// system row: never from the AI, a setting or the request body.

import { supabase } from "../config/supabase.js";

const OWNER_COL = "owner_user_id";

export class ScopeError extends Error {}

function checkOwner(owner_user_id) {
  if (typeof owner_user_id !== "string" || !owner_user_id.trim()) {
    throw new ScopeError("scoped() needs the business's owner_user_id");
  }
  return owner_user_id;
}

function stamp(rows, owner) {
  const list = Array.isArray(rows) ? rows : [rows];
  for (const r of list) {
    if (r && r[OWNER_COL] !== undefined && r[OWNER_COL] !== owner) {
      throw new ScopeError("a row for another business cannot be written here");
    }
  }
  const out = list.map((r) => ({ ...r, [OWNER_COL]: owner }));
  return Array.isArray(rows) ? out : out[0];
}

export function scoped(owner_user_id) {
  const owner = checkOwner(owner_user_id);
  return {
    owner_user_id: owner,
    /** SELECT limited to this business. Chain more filters as usual. */
    select(table, columns = "*", options) {
      return supabase.from(table).select(columns, options).eq(OWNER_COL, owner);
    },
    /** INSERT; every row gets this business's id. */
    insert(table, rows) {
      return supabase.from(table).insert(stamp(rows, owner));
    },
    /** UPSERT; every row gets this business's id. */
    upsert(table, rows, options) {
      return supabase.from(table).upsert(stamp(rows, owner), options);
    },
    /** UPDATE limited to this business. The patch cannot move a row. */
    update(table, patch) {
      const { [OWNER_COL]: _drop, ...rest } = patch || {};
      return supabase.from(table).update(rest).eq(OWNER_COL, owner);
    },
    /** DELETE limited to this business. */
    remove(table) {
      return supabase.from(table).delete().eq(OWNER_COL, owner);
    },
  };
}
