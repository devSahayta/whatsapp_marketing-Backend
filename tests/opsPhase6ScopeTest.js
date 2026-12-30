// tests/opsPhase6ScopeTest.js
//
// Phase 6 test: one business can never see or change another business's
// data, and a feature switched off for one business is still on for another.
// A plain script run by hand against the real (or staging) Supabase, like
// opsPhase2SmokeTest.js. It only touches rows it creates and deletes them
// again at the end. Feature switches it changes are put back.
//
// Run:
//   OPS_TEST_OWNER_A=<user_id of a business with the Team feature on> \
//   OPS_TEST_OWNER_B=<user_id of any OTHER business> \
//   node tests/opsPhase6ScopeTest.js
//
// Every later phase that adds a table should add its table to TABLES below.

import dotenv from "dotenv";
dotenv.config();

const A = process.env.OPS_TEST_OWNER_A;
const B = process.env.OPS_TEST_OWNER_B;
if (!A || !B || A === B) {
  console.error("Set OPS_TEST_OWNER_A and OPS_TEST_OWNER_B (two different user_ids).");
  process.exit(1);
}

const { scoped, ScopeError } = await import("../utils/scoped.js");
const { getToolsFor, executeOpsTool } = await import("../agents/opsTools.js");
const { setFeature, forgetFeatures, getFeatureMap } = await import(
  "../services/ops/opsFeatureService.js"
);
const { saveDocument, listDocuments, getDocument, deleteDocument } = await import(
  "../services/ops/opsDocumentService.js"
);

let failed = 0;
const check = (ok, msg) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`);
  if (!ok) failed++;
};

// Tables reached through scoped(): [table, a test row, the row's key column]
const TABLES = [
  ["ops_features", { feature_key: "zz_scope_test", enabled: true }, "feature_key"],
  ["ops_documents", { title: "zz scope test", kind: "other" }, "title"],
  // Phase 8
  ["ops_outbox", { wa_id: "910000000000", template_key: "zz_scope_test" }, "template_key"],
];

for (const [table, row, keyCol] of TABLES) {
  const key = row[keyCol];
  const ins = await scoped(A).insert(table, row);
  if (ins.error) {
    check(false, `${table}: could not create the test row (${ins.error.message})`);
    continue;
  }
  const read = await scoped(B).select(table, keyCol).eq(keyCol, key);
  check(!read.error && read.data.length === 0, `${table}: B cannot read A's row`);
  const upd = await scoped(B)
    .update(table, { owner_user_id: B })
    .eq(keyCol, key)
    .select(keyCol);
  check(!upd.error && upd.data.length === 0, `${table}: B cannot change or take A's row`);
  const del = await scoped(B).remove(table).eq(keyCol, key).select(keyCol);
  check(!del.error && del.data.length === 0, `${table}: B cannot delete A's row`);
  let threw = false;
  try {
    scoped(B).insert(table, { ...row, owner_user_id: A });
  } catch (e) {
    threw = e instanceof ScopeError;
  }
  check(threw, `${table}: B cannot write a row in A's name`);
  const still = await scoped(A).select(table, keyCol).eq(keyCol, key);
  check(still.data?.length === 1, `${table}: A's row is still there`);
  await scoped(A).remove(table).eq(keyCol, key);
}

// Documents through the service: B's id never finds A's document.
const doc = await saveDocument(A, { title: "zz scope test policy", body_text: "x" });
check(!(await getDocument(B, doc.doc_id)), "documents: B cannot open A's document by id");
check(
  !(await listDocuments(B)).some((d) => d.doc_id === doc.doc_id),
  "documents: A's document is not in B's list",
);
let refused = false;
try {
  await deleteDocument(B, doc.doc_id);
} catch {
  refused = true;
}
check(refused && !!(await getDocument(A, doc.doc_id)), "documents: B cannot delete A's document");
await scoped(A).remove("ops_documents").eq("doc_id", doc.doc_id);

// A feature OFF for A is invisible to A and still works for B.
const before = (await getFeatureMap(A)).get("recurring");
try {
  await setFeature(A, "recurring", false, "scope-test");
  forgetFeatures(A);
  forgetFeatures(B);
  const a = await getToolsFor(A, "owner");
  const b = await getToolsFor(B, "owner");
  check(!a.names.has("ops_create_recurring_task"), "features: recurring tools hidden for A");
  check(b.names.has("ops_create_recurring_task"), "features: recurring tools still there for B");
  const r = await executeOpsTool(
    "ops_list_recurring_tasks",
    {},
    { owner_user_id: A, actor: { role: "owner", staff_id: null } },
  );
  check(/switched off/.test(r.error || ""), "features: A cannot run a recurring tool");
} finally {
  await setFeature(A, "recurring", before !== false, "scope-test");
  forgetFeatures(A);
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed.");
process.exit(failed ? 1 : 0);
