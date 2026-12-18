// services/ops/opsDocumentService.js
//
// Phase 6: the business's policy documents (HR policy, price list, rules).
// Later phases read them (e.g. the HR assistant answers leave questions from
// the HR policy). Every read and write goes through scoped(), so one business
// can never see or change another's documents.
//
// visible_to: "all" (everyone in the team), "managers" (managers + owner),
// "owner" (owner only). Saving a document again bumps its version.

import { scoped } from "../../utils/scoped.js";

export const DOC_KINDS = ["hr_policy", "price_list", "rules", "other"];
export const DOC_VISIBILITY = ["all", "managers", "owner"];
const MAX_TITLE = 120;
const MAX_BODY = 50000;

const FIELDS =
  "doc_id, kind, title, body_text, source, visible_to, version, updated_by, created_at, updated_at";

export class DocumentError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Which visibility levels a role may read. */
function visibleFor(role) {
  if (role === "owner") return DOC_VISIBILITY;
  if (role === "manager") return ["all", "managers"];
  return ["all"];
}

export async function listDocuments(owner_user_id, { role = "owner", kind = null } = {}) {
  let q = scoped(owner_user_id)
    .select("ops_documents", FIELDS)
    .is("deleted_at", null)
    .in("visible_to", visibleFor(role))
    .order("updated_at", { ascending: false });
  if (kind) q = q.eq("kind", kind);
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}

export async function getDocument(owner_user_id, doc_id, { role = "owner" } = {}) {
  const { data, error } = await scoped(owner_user_id)
    .select("ops_documents", FIELDS)
    .eq("doc_id", doc_id)
    .is("deleted_at", null)
    .in("visible_to", visibleFor(role))
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

function clean({ kind, title, body_text, visible_to }) {
  const out = {};
  if (kind !== undefined) {
    if (!DOC_KINDS.includes(kind)) throw new DocumentError("Unknown document kind.");
    out.kind = kind;
  }
  if (title !== undefined) {
    const t = String(title || "").trim();
    if (!t) throw new DocumentError("A document needs a title.");
    out.title = t.slice(0, MAX_TITLE);
  }
  if (body_text !== undefined) {
    const b = String(body_text || "");
    if (b.length > MAX_BODY) throw new DocumentError("The document is too long.");
    out.body_text = b;
  }
  if (visible_to !== undefined) {
    if (!DOC_VISIBILITY.includes(visible_to)) throw new DocumentError("Unknown visibility.");
    out.visible_to = visible_to;
  }
  return out;
}

/** Create (no doc_id) or update (doc_id) a typed document. */
export async function saveDocument(owner_user_id, input, { by = null } = {}) {
  const fields = clean(input);
  const db = scoped(owner_user_id);
  if (!input.doc_id) {
    if (!fields.title) throw new DocumentError("A document needs a title.");
    const { data, error } = await db
      .insert("ops_documents", { ...fields, source: "typed", updated_by: by })
      .select(FIELDS)
      .single();
    if (error) throw error;
    return data;
  }
  const current = await getDocument(owner_user_id, input.doc_id);
  if (!current) throw new DocumentError("Document not found.", 404);
  const { data, error } = await db
    .update("ops_documents", {
      ...fields,
      version: (current.version || 1) + 1,
      updated_by: by,
      updated_at: new Date().toISOString(),
    })
    .eq("doc_id", input.doc_id)
    .is("deleted_at", null)
    .select(FIELDS)
    .single();
  if (error) throw error;
  return data;
}

export async function deleteDocument(owner_user_id, doc_id) {
  const { data, error } = await scoped(owner_user_id)
    .update("ops_documents", { deleted_at: new Date().toISOString() })
    .eq("doc_id", doc_id)
    .is("deleted_at", null)
    .select("doc_id");
  if (error) throw error;
  if (!data?.length) throw new DocumentError("Document not found.", 404);
  return { deleted: true };
}
