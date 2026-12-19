// tests/opsPhase5SmokeTest.js
//
// Smoke test for Phase 5 (scoped access, contacts, events, permissions,
// systems). Run by hand, like the Phase 2 one:
//
//   node tests/opsPhase5SmokeTest.js
//
// It creates its OWN two test businesses (p5test_a_*, p5test_b_*) and their
// rows, and deletes all of them at the end. It never reads or changes any
// real business's data. Run migrations/phase5.sql first.
// Needs the same .env as the backend (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY).

import dotenv from "dotenv";
dotenv.config();

if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error("Supabase credentials missing in .env");
  process.exit(1);
}

const { supabase } = await import("../config/supabase.js");
const { scoped } = await import("../utils/scoped.js");
const Contacts = await import("../services/ops/opsContactService.js");
const Events = await import("../services/ops/opsEventService.js");
const Perm = await import("../services/ops/opsPermissionService.js");
const Systems = await import("../services/ops/opsSystemService.js");
const Tools = await import("../agents/opsTools.js");
const Buttons = await import("../services/ops/opsButtonService.js");

let passed = 0;
let failed = 0;
const ok = (label, cond, extra = "") => {
  if (cond) {
    console.log(`  ✅ ${label}`);
    passed++;
  } else {
    console.log(`  ❌ ${label}${extra ? "  -> " + extra : ""}`);
    failed++;
  }
};
const rejects = async (fn) => {
  try {
    await fn();
    return null;
  } catch (e) {
    return e;
  }
};

const tag = Date.now().toString(36);
const A = `p5test_a_${tag}`;
const B = `p5test_b_${tag}`;
const ids = {};
const betaBefore = process.env.OPS_BETA_USER_IDS;

async function cleanup() {
  for (const o of [A, B]) {
    await supabase.from("ops_events").delete().eq("owner_user_id", o);
    const { data: sys } = await supabase
      .from("ops_systems")
      .select("system_id")
      .eq("owner_user_id", o);
    for (const s of sys || [])
      await supabase
        .from("ops_system_versions")
        .delete()
        .eq("system_id", s.system_id);
    await supabase.from("ops_systems").delete().eq("owner_user_id", o);
    await supabase.from("ops_contacts").delete().eq("owner_user_id", o);
    await supabase.from("group_contacts").delete().eq("user_id", o);
    await supabase.from("ops_staff").delete().eq("owner_user_id", o);
    await supabase.from("users").delete().eq("user_id", o);
  }
  if (betaBefore === undefined) delete process.env.OPS_BETA_USER_IDS;
  else process.env.OPS_BETA_USER_IDS = betaBefore;
}

console.log("════════════════════════════════════════");
console.log("🧪 Ops Phase 5 smoke test");
console.log("════════════════════════════════════════");

try {
  for (const o of [A, B]) {
    const { error } = await supabase
      .from("users")
      .insert({ user_id: o, name: `Test ${o}` });
    if (error) throw error;
  }
  const mkStaff = async (owner, name, phone, role) => {
    const { data, error } = await supabase
      .from("ops_staff")
      .insert({ owner_user_id: owner, name, phone, role, status: "active" })
      .select("staff_id")
      .single();
    if (error) throw error;
    return data.staff_id;
  };
  ids.mgr = await mkStaff(A, "Meena", "919100000001", "manager");
  ids.anil = await mkStaff(A, "Anil", "919100000002", "staff");
  ids.bstaff = await mkStaff(B, "Bhanu", "919100000003", "staff");

  // ── Scoped helper ───────────────────────────────────────────────────────
  console.log("\nScoped data access");
  ok("scoped() with no owner is refused", !!(await rejects(() => scoped(""))));
  const dbA = scoped(A);
  const dbB = scoped(B);
  const ins = await dbA
    .insert("ops_contacts", { name: "Raj", phone: "919200000001" })
    .select("contact_id, owner_user_id")
    .single();
  ids.contact = ins.data?.contact_id;
  ok(
    "insert stamps the owner",
    ins.data?.owner_user_id === A,
    JSON.stringify(ins),
  );
  ok(
    "insert for another owner is refused",
    !!(await rejects(() =>
      dbA.insert("ops_contacts", {
        name: "X",
        phone: "919200000009",
        owner_user_id: B,
      }),
    )),
  );
  const peek = await dbB
    .select("ops_contacts", "*")
    .eq("contact_id", ids.contact);
  ok("business B can't read A's contact by id", (peek.data || []).length === 0);
  const all = await dbB.select("ops_contacts", "*");
  ok(
    "business B can't read A's contacts by query",
    (all.data || []).length === 0,
  );
  await dbB
    .update("ops_contacts", { name: "HACKED" })
    .eq("contact_id", ids.contact);
  await dbB.remove("ops_contacts").eq("contact_id", ids.contact);
  const still = await dbA
    .select("ops_contacts", "name")
    .eq("contact_id", ids.contact)
    .single();
  ok("B can't change or delete A's contact", still.data?.name === "Raj");
  await dbA
    .update("ops_contacts", { owner_user_id: B })
    .eq("contact_id", ids.contact);
  const moved = await dbB
    .select("ops_contacts", "*")
    .eq("contact_id", ids.contact);
  ok(
    "an update can't move a row to another owner",
    (moved.data || []).length === 0,
  );
  ok(
    "service: B can't get A's contact",
    (await Contacts.getContact(B, ids.contact)) === null,
  );
  ok(
    "service: B can't update A's contact",
    !!(await rejects(() =>
      Contacts.updateContact(B, ids.contact, { name: "Z" }),
    )),
  );

  // ── Contacts ────────────────────────────────────────────────────────────
  console.log("\nContacts");
  await supabase
    .from("group_contacts")
    .insert({ user_id: A, full_name: "Sita", phone_number: "9300000001" });
  const sita = await Contacts.addContact(
    A,
    {
      name: "Sita",
      phone: "+91 93000 00001",
      consent: { source: "joining form" },
    },
    { role: "owner" },
  );
  ok("phone is saved in one format", sita.phone === "919300000001", sita.phone);
  ok("linked to the customer list by phone", !!sita.group_contact_id);
  ok(
    "consent recorded with its source",
    !!sita.opt_in_at && sita.opt_in_source === "joining form",
  );
  ok(
    "duplicate number refused",
    (
      await rejects(() =>
        Contacts.addContact(A, { name: "Sita 2", phone: "9300000001" }),
      )
    )?.code === "DUPLICATE",
  );
  ok(
    "the same number in business B is a different contact",
    !!(await Contacts.addContact(B, { name: "Sita B", phone: "9300000001" }))
      .contact_id,
  );
  const nophone = await Contacts.addContact(A, {
    name: "Username Uma",
    bsuid: "IN.uma123",
  });
  ok(
    "a person with only a WhatsApp username can be saved",
    nophone.phone === null && nophone.bsuid === "IN.uma123",
  );
  ok(
    "no phone and no username refused",
    (await rejects(() => Contacts.addContact(A, { name: "Nobody" })))?.code ===
      "NO_ADDRESS",
  );
  ok(
    "no consent yet -> may not be messaged",
    Contacts.mayMessage(nophone) === false,
  );
  const optedIn = await Contacts.recordOptIn(
    A,
    nophone.contact_id,
    "whatsapp reply",
    { role: "owner" },
  );
  ok("after opt-in -> may be messaged", Contacts.mayMessage(optedIn) === true);
  const optedOut = await Contacts.recordOptOut(A, nophone.contact_id, {
    role: "owner",
  });
  ok(
    "after opt-out -> may not be messaged",
    Contacts.mayMessage(optedOut) === false,
  );
  ok(
    "found by username",
    (await Contacts.findContact(A, { bsuid: "IN.uma123" }))?.contact_id ===
      nophone.contact_id,
  );
  ok(
    "search by name",
    (await Contacts.listContacts(A, { search: "sita" })).length === 1,
  );
  ok(
    "search never leaks across businesses",
    (await Contacts.listContacts(B, { search: "uma" })).length === 0,
  );

  // ── Permissions ─────────────────────────────────────────────────────────
  console.log("\nPermissions");
  const staffRow = async (id) =>
    (await supabase.from("ops_staff").select("*").eq("staff_id", id).single())
      .data;
  ok(
    "owner can do everything",
    Object.keys(Perm.PERMISSIONS).every((p) => Perm.can({ role: "owner" }, p)),
  );
  ok(
    "manager has task and report permissions by default",
    Perm.can(await staffRow(ids.mgr), "tasks.manage") &&
      Perm.can(await staffRow(ids.mgr), "reports.view"),
  );
  ok(
    "staff can't confirm payments",
    !Perm.can(await staffRow(ids.anil), "payment.confirm"),
  );
  ok(
    "an unknown permission is always refused",
    !Perm.can({ role: "owner" }, "made.up") &&
      !Perm.can(await staffRow(ids.mgr), "made.up"),
  );

  const ownerCtx = {
    owner_user_id: A,
    actor: { staff_id: null, role: "owner", name: "Test" },
  };
  const mgrCtx = {
    owner_user_id: A,
    actor: { staff_id: ids.mgr, role: "manager", name: "Meena" },
  };
  let r = await Tools.executeOpsTool(
    "ops_set_permission",
    { person: "Anil", bundle: "cashier" },
    ownerCtx,
  );
  ok(
    "by chat: first asks to confirm, changes nothing",
    r.confirmation_required &&
      /Anil.*confirm payments/.test(r.summary) &&
      !(await staffRow(ids.anil)).permissions.length,
    JSON.stringify(r),
  );
  r = await Tools.executeOpsTool(
    "ops_set_permission",
    { person: "Anil", bundle: "cashier" },
    { ...ownerCtx, viaVoice: true },
  );
  ok(
    "a voice note can't confirm it either",
    r.confirmation_required && !(await staffRow(ids.anil)).permissions.length,
  );
  r = await Tools.executeOpsTool(
    "ops_set_permission",
    { person: "Anil", bundle: "cashier", confirmed: true },
    ownerCtx,
  );
  ok(
    "after yes: Anil can confirm payments",
    r.changed && Perm.can(await staffRow(ids.anil), "payment.confirm"),
    JSON.stringify(r),
  );
  r = await Tools.executeOpsTool(
    "ops_set_permission",
    { person: "Anil", bundle: "cashier", confirmed: true },
    ownerCtx,
  );
  ok("saying it twice changes nothing", r.changed === false);
  r = await Tools.executeOpsTool(
    "ops_set_permission",
    { person: "Anil", bundle: "cashier" },
    mgrCtx,
  );
  ok(
    "a manager can't change permissions",
    /isn't available/.test(r.error || ""),
  );
  r = await Tools.executeOpsTool(
    "ops_set_permission",
    { person: "Bhanu", bundle: "cashier", confirmed: true },
    ownerCtx,
  );
  ok(
    "can't touch another business's person",
    !!r.error && !(await staffRow(ids.bstaff)).permissions.length,
  );
  r = await Tools.executeOpsTool("ops_list_permissions", {}, ownerCtx);
  ok(
    "owner can list who can do what",
    r.team?.some((t) => t.name === "Anil" && /confirm payments/.test(t.can)),
    JSON.stringify(r),
  );

  const staffCtx = {
    owner_user_id: A,
    actor: { staff_id: ids.anil, role: "staff", name: "Anil" },
  };
  ok(
    "tool: staff still can't use manager tools",
    /isn't available/.test(
      (
        await Tools.executeOpsTool(
          "ops_assign_task",
          { assignee: "Meena", title: "x" },
          staffCtx,
        )
      ).error || "",
    ),
  );
  r = await Tools.executeOpsTool("ops_weekly_report", {}, mgrCtx);
  ok(
    "tool: manager still gets the weekly report (default permission)",
    !!r.report,
    JSON.stringify(r),
  );
  const saved = [...Perm.ROLE_DEFAULTS.manager];
  Perm.ROLE_DEFAULTS.manager.length = 0;
  r = await Tools.executeOpsTool("ops_weekly_report", {}, mgrCtx);
  ok(
    "tool: without reports.view the report is refused and says why",
    r.permission_needed === "reports.view" && /ask the owner/i.test(r.error),
    JSON.stringify(r),
  );
  Perm.ROLE_DEFAULTS.manager.push(...saved);
  r = await Tools.executeOpsTool("ops_weekly_report", {}, ownerCtx);
  ok("tool: owner is never refused", !!r.report);

  const tap = (staff, role, action) =>
    Buttons.handleOpsButton({
      role,
      owner_user_id: A,
      staff,
      business: "T",
      payload: `OPS:${action}:abc`,
    });
  await Perm.setPermissions(
    A,
    ids.anil,
    { revoke: ["payment.confirm"] },
    { role: "owner" },
  );
  const text = await tap(await staffRow(ids.anil), "staff", "PAY_CONFIRM");
  ok(
    "button: staff without payment.confirm is refused",
    /don't have permission to confirm payments/.test(text || ""),
    String(text),
  );
  await Perm.setPermissions(
    A,
    ids.anil,
    { grant: ["payment.confirm"] },
    { role: "owner" },
  );
  ok(
    "button: with payment.confirm it is let through",
    (await tap(await staffRow(ids.anil), "staff", "PAY_CONFIRM")) === null,
  );
  ok(
    "button: owner is let through",
    (await tap(null, "owner", "PAY_CONFIRM")) === null,
  );
  await supabase
    .from("ops_staff")
    .update({ status: "removed" })
    .eq("staff_id", ids.anil);
  ok(
    "a removed person has no permissions",
    (await Perm.canActor(
      A,
      { role: "staff", staff_id: ids.anil },
      "payment.confirm",
    )) === false,
  );
  await supabase
    .from("ops_staff")
    .update({ status: "active" })
    .eq("staff_id", ids.anil);
  ok(
    "another business's staff id has none here",
    (await Perm.canActor(
      B,
      { role: "staff", staff_id: ids.anil },
      "payment.confirm",
    )) === false,
  );

  // ── Systems ─────────────────────────────────────────────────────────────
  console.log("\nSystems");
  delete process.env.OPS_BETA_USER_IDS;
  ok(
    "gate: not enabled for an account outside the beta",
    (await rejects(() => Systems.listSystems(A)))?.code === "NOT_ENABLED",
  );
  process.env.OPS_BETA_USER_IDS = `${A},${B}`;
  const sys = await Systems.createSystem(
    A,
    { key: "scheme", name: "Gold scheme", settings: { months: 11 } },
    { role: "owner" },
  );
  ok(
    "created as a draft, version 1",
    sys.mode === "draft" && sys.version === 1,
  );
  ok(
    "bad key refused",
    (
      await rejects(() =>
        Systems.createSystem(A, { key: "Bad Key", name: "x" }),
      )
    )?.code === "BAD_KEY",
  );
  ok(
    "same key twice refused",
    (
      await rejects(() =>
        Systems.createSystem(A, { key: "scheme", name: "again" }),
      )
    )?.code === "DUPLICATE",
  );
  const s2 = await Systems.updateSystemSettings(
    A,
    "scheme",
    { months: 12 },
    { role: "owner" },
  );
  ok("a change is version 2", s2.version === 2 && s2.settings.months === 12);
  ok(
    "the same settings again is not a new version",
    (
      await Systems.updateSystemSettings(
        A,
        "scheme",
        { months: 12 },
        { role: "owner" },
      )
    ).version === 2,
  );
  ok(
    "history keeps both versions",
    (await Systems.listSystemVersions(A, "scheme")).length === 2,
  );
  ok(
    "draft can't go straight to live",
    (await rejects(() => Systems.setSystemMode(A, "scheme", "live")))?.code ===
      "BAD_TRANSITION",
  );
  await Systems.setSystemMode(A, "scheme", "test", { role: "owner" });
  ok(
    "draft -> test -> live works",
    (await Systems.setSystemMode(A, "scheme", "live", { role: "owner" }))
      .mode === "live",
  );
  ok(
    "business B can't see A's system",
    (await Systems.getSystem(B, "scheme")) === null &&
      (await Systems.listSystems(B)).length === 0,
  );
  ok(
    "business B can't change A's system",
    (await rejects(() => Systems.setSystemMode(B, "scheme", "paused")))
      ?.code === "NOT_FOUND",
  );
  ok(
    "B can't read A's versions",
    (await Systems.listSystemVersions(B, "scheme")).length === 0,
  );

  // ── Events ──────────────────────────────────────────────────────────────
  console.log("\nEvents (every write above left a row)");
  const kinds = new Set(
    (await Events.listEvents(A, { limit: 200 })).map((e) => e.kind),
  );
  for (const k of [
    "contact.added",
    "contact.opt_in",
    "contact.opt_out",
    "permission.changed",
    "permission.denied",
    "system.created",
    "system.updated",
    "system.mode",
  ])
    ok(`event: ${k}`, kinds.has(k));
  ok(
    "events carry who did it",
    (await Events.listEvents(A, { kind: "permission.changed" }))[0]?.actor ===
      "owner",
  );
  ok(
    "business B sees none of A's events",
    (await Events.listEvents(B, { limit: 200 })).filter(
      (e) => e.kind.startsWith("permission") || e.kind.startsWith("system"),
    ).length === 0,
  );
  ok(
    "a failing event write never breaks the caller",
    (await Events.logEvent("no_such_owner_zzz", {
      kind: "x",
      summary: "y",
    })) === null,
  );
} catch (err) {
  console.error("\n💥 Test stopped:", err?.message || err);
  failed++;
} finally {
  await cleanup();
}

console.log("\n════════════════════════════════════════");
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
