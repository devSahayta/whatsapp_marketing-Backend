// tests/opsPhase7SmokeTest.js
//
// Smoke test for Phase 7 (gold scheme members, instalments, daily gold rate).
// Run by hand, like the Phase 5 one:
//
//   node tests/opsPhase7SmokeTest.js
//
// It creates its OWN two test businesses (p7test_a_*, p7test_b_*) and their
// rows, and deletes all of them at the end. It never reads or changes any
// real business's data. Run migrations/phase7_members_rates.sql first.
// Needs the same .env as the backend (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY).

import dotenv from "dotenv";
dotenv.config();

if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error("Supabase credentials missing in .env");
  process.exit(1);
}

const { supabase } = await import("../config/supabase.js");
const { scoped } = await import("../utils/scoped.js");
const Due = await import("../services/ops/opsDueService.js");
const Vals = await import("../services/ops/opsDailyValueService.js");
const Records = await import("../services/ops/opsRecordService.js");
const Scheme = await import("../services/ops/opsSchemeService.js");
const Perm = await import("../services/ops/opsPermissionService.js");
const Features = await import("../services/ops/opsFeatureService.js");
const Fast = await import("../services/ops/opsFastReplyService.js");
const Tools = await import("../agents/opsTools.js");
const Api = await import("../controllers/opsSchemeController.js");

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
const A = `p7test_a_${tag}`;
const B = `p7test_b_${tag}`;
const ids = {};
const betaBefore = process.env.OPS_BETA_USER_IDS;
let turn = 0;
const nextTurn = () => `t${++turn}`;

async function cleanup() {
  for (const o of [A, B]) {
    // Phase 9: members get gold ledgers, which only this function can remove.
    await supabase.rpc("ops_ledger_purge_business", {
      p_owner: o,
      p_confirm: `${o}:DELETE-ALL-LEDGERS`,
    });
    await supabase.from("ops_events").delete().eq("owner_user_id", o);
    await supabase.from("ops_daily_values").delete().eq("owner_user_id", o);
    await supabase.from("ops_dues").delete().eq("owner_user_id", o);
    await supabase.from("ops_records").delete().eq("owner_user_id", o);
    await supabase.from("ops_record_types").delete().eq("owner_user_id", o);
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
    await supabase.from("ops_features").delete().eq("owner_user_id", o);
    await supabase.from("ops_staff").delete().eq("owner_user_id", o);
    await supabase.from("ops_settings").delete().eq("owner_user_id", o);
    await supabase.from("users").delete().eq("user_id", o);
  }
  if (betaBefore === undefined) delete process.env.OPS_BETA_USER_IDS;
  else process.env.OPS_BETA_USER_IDS = betaBefore;
}

const addDays = (date, n) => {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

// A fake Express response for the dashboard handlers.
function call(handler, user_id, { body, query, params } = {}) {
  return new Promise((resolve) => {
    const res = {
      code: 200,
      status(c) {
        this.code = c;
        return this;
      },
      json(b) {
        resolve({ code: this.code, body: b });
      },
    };
    handler(
      { user: { user_id }, body, query: query || {}, params: params || {} },
      res,
    );
  });
}

console.log("════════════════════════════════════════");
console.log("🧪 Ops Phase 7 smoke test");
console.log("════════════════════════════════════════");

try {
  // ── The instalment calendar (no database) ───────────────────────────────
  console.log("\nInstalment dates");
  const plan = (o) => Due.buildDuesPlan({ amount: 5000, tenure: 3, ...o });
  const dates = (p) => p.map((x) => x.due_date).join(" ");
  ok(
    "start 1 Jan, due day 10: first due 10 Jan",
    dates(plan({ start_date: "2027-01-01", due_day: 10 })) ===
      "2027-01-10 2027-02-10 2027-03-10",
  );
  ok(
    "start 15 Jan, due day 10: first due 10 Feb",
    dates(plan({ start_date: "2027-01-15", due_day: 10 })) ===
      "2027-02-10 2027-03-10 2027-04-10",
  );
  ok(
    "start on the due day itself: that day counts",
    dates(plan({ start_date: "2027-01-10", due_day: 10 })).startsWith(
      "2027-01-10",
    ),
  );
  ok(
    "due day 31 clamps to month end and goes back (31 Jan, 28 Feb, 31 Mar, 30 Apr)",
    dates(plan({ start_date: "2027-01-01", due_day: 31, tenure: 4 })) ===
      "2027-01-31 2027-02-28 2027-03-31 2027-04-30",
  );
  ok(
    "leap year: 29 Feb exists in 2028",
    dates(plan({ start_date: "2028-01-31", due_day: 29 })) ===
      "2028-02-29 2028-03-29 2028-04-29",
  );
  ok(
    "year end rolls over",
    dates(plan({ start_date: "2027-12-20", due_day: 5 })) ===
      "2028-01-05 2028-02-05 2028-03-05",
  );
  ok(
    "a plan has the right count and amounts",
    plan({ start_date: "2027-01-01", due_day: 10, tenure: 10 }).length === 10 &&
      plan({ start_date: "2027-01-01", due_day: 10 }).every(
        (x) => x.amount_due === 5000,
      ),
  );
  ok(
    "31 Feb as a start date is refused",
    !!(await rejects(() => plan({ start_date: "2027-02-31", due_day: 10 }))),
  );
  ok(
    "bad due day / tenure / amount are refused",
    !!(await rejects(() => plan({ start_date: "2027-01-01", due_day: 32 }))) &&
      !!(await rejects(() =>
        plan({ start_date: "2027-01-01", due_day: 10, tenure: 0 }),
      )) &&
      !!(await rejects(() =>
        plan({ start_date: "2027-01-01", due_day: 10, amount: 0 }),
      )),
  );

  // ── Rate values (no database) ───────────────────────────────────────────
  console.log("\nRate values");
  ok(
    "7240, '7,240', 'Rs 7240', 'Rs. 7,240.50' all read right",
    Vals.cleanValue(7240) === 7240 &&
      Vals.cleanValue("7,240") === 7240 &&
      Vals.cleanValue("Rs 7240") === 7240 &&
      Vals.cleanValue("Rs. 7,240.50") === 7240.5,
  );
  ok(
    "words, 0 and negatives are refused",
    !!(await rejects(() => Vals.cleanValue("abc"))) &&
      !!(await rejects(() => Vals.cleanValue(0))) &&
      !!(await rejects(() => Vals.cleanValue("-5"))),
  );

  // ── Setup: two businesses ───────────────────────────────────────────────
  for (const o of [A, B]) {
    const { error } = await supabase
      .from("users")
      .insert({ user_id: o, name: `Test ${o}` });
    if (error) throw error;
    const { error: e2 } = await supabase
      .from("ops_settings")
      .insert({ owner_user_id: o, enabled: true });
    if (e2) throw e2;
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
  ids.meena = await mkStaff(A, "Meena", "919100000001", "manager");
  ids.ravi = await mkStaff(A, "Ravi", "919100000002", "staff");
  ids.bhanu = await mkStaff(B, "Bhanu", "919100000003", "staff");
  const owner = { role: "owner", name: "Owner" };
  const ravi = { role: "staff", staff_id: ids.ravi, name: "Ravi" };
  const meena = { role: "manager", staff_id: ids.meena, name: "Meena" };
  const bhanu = { role: "staff", staff_id: ids.bhanu, name: "Bhanu" };
  delete process.env.OPS_BETA_USER_IDS;
  const T = (name, input, actor, turnId, o = A) =>
    Tools.executeOpsTool(name, input, { owner_user_id: o, actor, turnId });

  // ── The switch ──────────────────────────────────────────────────────────
  console.log("\nThe 'systems' switch");
  const off = await Tools.getToolsFor(A, "staff");
  ok(
    "switch OFF: the scheme tools are not offered",
    !off.names.has("ops_record_create") && !off.names.has("ops_value_set"),
  );
  ok(
    "switch OFF: the tool is refused even if asked for",
    /switched off/i.test(
      (await T("ops_record_create", { name: "X" }, ravi, nextTurn()))?.error ||
        "",
    ),
  );
  ok(
    "switch OFF: the scheme can't be installed",
    !!(await rejects(() => Scheme.installScheme(A, owner))),
  );
  ok(
    "switch OFF: 'rate' is not answered",
    (await Fast.fastReplyForTeam({
      owner_user_id: A,
      staff: { staff_id: ids.ravi, name: "Ravi" },
      role: "staff",
      history: [],
      text: "rate",
    })) === null,
  );
  for (const o of [A, B]) {
    await scoped(o).upsert(
      "ops_features",
      { feature_key: "systems", enabled: true },
      { onConflict: "owner_user_id,feature_key" },
    );
    Features.forgetFeatures(o);
  }
  const on = await Tools.getToolsFor(A, "staff");
  ok(
    "switch ON: staff are offered the scheme tools",
    on.names.has("ops_record_create") &&
      on.names.has("ops_value_get") &&
      on.names.has("ops_record_find"),
  );

  // ── Install ─────────────────────────────────────────────────────────────
  console.log("\nInstall the scheme");
  const noScheme = await T(
    "ops_record_create",
    { name: "X" },
    ravi,
    nextTurn(),
  );
  ok(
    "before install: 'not set up yet'",
    /isn't set up/i.test(noScheme.error || ""),
    JSON.stringify(noScheme),
  );
  const inst = await Scheme.installScheme(A, owner);
  ok(
    "installed, in test mode",
    inst.created && inst.scheme.system.mode === "test",
  );
  ok("record type SS- exists", inst.scheme.type.number_prefix === "SS-");
  const again = await Scheme.installScheme(A, owner);
  ok("installing twice changes nothing", again.created === false);
  const { data: typeRows } = await scoped(A).select(
    "ops_record_types",
    "type_id",
  );
  ok("still one record type", (typeRows || []).length === 1);
  const instB = await Scheme.installScheme(B, owner);
  ok(
    "business B has its own scheme",
    instB.scheme.system.system_id !== inst.scheme.system.system_id,
  );

  // ── Joining a member by chat ────────────────────────────────────────────
  console.log("\nJoin a member (chat)");
  const today = Vals.todayIn("Asia/Kolkata");
  const join = {
    name: "Sharma ji",
    phone: "98765 43210",
    monthly_amount: 5000,
    purity: "22K",
    due_day: 10,
    start_date: today,
    whatsapp_consent: true,
  };
  const countRecords = async (o = A) =>
    ((await scoped(o).select("ops_records", "record_id")).data || []).length;

  let t1 = nextTurn();
  const r1 = await T("ops_record_create", join, ravi, t1);
  ok(
    "first call only asks to confirm",
    r1.confirmation_required === true && /Sharma ji/.test(r1.say),
    JSON.stringify(r1),
  );
  ok(
    "the summary shows amount, purity, due day and months",
    /Rs 5,000/.test(r1.say) &&
      /22K/.test(r1.say) &&
      /10th/.test(r1.say) &&
      /10 months/.test(r1.say),
  );
  ok("nothing saved yet", (await countRecords()) === 0);
  const r1b = await T(
    "ops_record_create",
    { ...join, confirmed: true },
    ravi,
    t1,
  );
  ok(
    "confirming in the SAME message is refused",
    r1b.confirmation_required === true && (await countRecords()) === 0,
  );
  const r2 = await T(
    "ops_record_create",
    { ...join, confirmed: true },
    ravi,
    nextTurn(),
  );
  ok(
    "confirmed in a later message: saved as SS-0001",
    r2.saved === true && r2.member_no === "SS-0001",
    JSON.stringify(r2),
  );
  ok("10 instalments", r2.instalments === 10);

  const { data: rec } = await scoped(A)
    .select("ops_records", "*")
    .eq("record_no", "SS-0001")
    .single();
  ok(
    "record has the fields",
    rec?.fields?.monthly_amount === 5000 &&
      rec?.fields?.purity === "22K" &&
      rec?.fields?.due_day === 10,
  );
  ok("joined by Ravi", rec?.fields?.joined_by === ids.ravi);
  const dues = await Due.listDues(A, rec.record_id);
  ok(
    "10 dues, seq 1..10, 5000 each, upcoming",
    dues.length === 10 &&
      dues[0].seq === 1 &&
      dues[9].seq === 10 &&
      dues.every(
        (d) =>
          Number(d.amount_due) === 5000 &&
          d.status === "upcoming" &&
          Number(d.amount_paid) === 0,
      ),
  );
  ok(
    "first due is on or after the start date, on the 10th",
    dues[0].due_date >= today && dues[0].due_date.endsWith("-10"),
  );
  const { data: contact } = await scoped(A)
    .select("ops_contacts", "*")
    .eq("contact_id", rec.contact_id)
    .single();
  ok(
    "contact saved with phone and consent time",
    contact?.phone === "919876543210" &&
      !!contact?.opt_in_at &&
      /scheme_join/.test(contact?.opt_in_source || ""),
  );
  const { data: ev } = await scoped(A)
    .select("ops_events", "kind, record_id")
    .eq("kind", "record.created");
  ok(
    "an event was written for the join",
    (ev || []).length === 1 && ev[0].record_id === rec.record_id,
  );

  const dup = await T(
    "ops_record_create",
    { ...join, confirmed: true },
    ravi,
    nextTurn(),
  );
  const dup2 = await T(
    "ops_record_create",
    { ...join, confirmed: true },
    ravi,
    nextTurn(),
  );
  ok(
    "the same join sent twice is refused",
    /already saved as SS-0001/.test(dup2.error || ""),
    JSON.stringify([dup, dup2]),
  );
  ok("…and no second member exists", (await countRecords()) === 1);

  console.log("\nJoin rules");
  const bad = async (patch, re, label) => {
    const r = await T(
      "ops_record_create",
      { ...join, name: "Rule test", phone: "9811111111", ...patch },
      ravi,
      nextTurn(),
    );
    ok(label, re.test(r.error || ""), JSON.stringify(r));
  };
  await bad(
    { whatsapp_consent: false },
    /agree to WhatsApp/i,
    "no consent: cannot be saved",
  );
  await bad(
    { whatsapp_consent: undefined },
    /agree to WhatsApp/i,
    "consent not mentioned: cannot be saved",
  );
  await bad(
    { monthly_amount: 500 },
    /at least Rs 1,000/,
    "amount below the minimum is refused",
  );
  await bad(
    { monthly_amount: 1250 },
    /steps of Rs 500/,
    "amount off the step is refused",
  );
  await bad({ purity: "18K" }, /22K or 24K/, "unknown purity is refused");
  await bad(
    { due_day: 29 },
    /1 to 28/,
    "due day 29 is refused (scheme allows 1-28)",
  );
  await bad({ phone: "12345" }, /phone number/, "bad phone is refused");
  await bad(
    { start_date: "2019-01-01" },
    /start date/,
    "a start date years ago is refused",
  );
  await bad({ start_date: "2027-02-31" }, /real date/, "31 Feb is refused");
  await bad(
    { tenure_months: 99 },
    /between 1 and 36/,
    "too many months is refused",
  );
  ok("none of the refused joins saved anything", (await countRecords()) === 1);

  const m24 = await T(
    "ops_record_create",
    {
      ...join,
      name: "Mehta ji",
      phone: "9822222222",
      purity: "24K",
      monthly_amount: 2500,
      due_day: 5,
      tenure_months: 12,
    },
    meena,
    (t1 = nextTurn()),
  );
  const m24b = await T(
    "ops_record_create",
    {
      ...join,
      name: "Mehta ji",
      phone: "9822222222",
      purity: "24K",
      monthly_amount: 2500,
      due_day: 5,
      tenure_months: 12,
      confirmed: true,
    },
    meena,
    nextTurn(),
  );
  ok(
    "a manager can join a member; 12 months works; number goes up",
    m24.confirmation_required &&
      m24b.saved &&
      m24b.member_no === "SS-0002" &&
      m24b.instalments === 12,
    JSON.stringify([m24, m24b]),
  );
  const own = await T(
    "ops_record_create",
    { ...join, name: "Owner member", phone: "9833333333" },
    owner,
    nextTurn(),
  );
  const own2 = await T(
    "ops_record_create",
    { ...join, name: "Owner member", phone: "9833333333", confirmed: true },
    owner,
    nextTurn(),
  );
  ok(
    "the owner can join a member",
    own.confirmation_required && own2.saved && own2.member_no === "SS-0003",
  );

  const sameContact = await T(
    "ops_record_create",
    { ...join, start_date: addDays(today, 3) },
    ravi,
    nextTurn(),
  );
  const sameContact2 = await T(
    "ops_record_create",
    { ...join, start_date: addDays(today, 3), confirmed: true },
    ravi,
    nextTurn(),
  );
  ok(
    "the same person with a different start date is a second membership, same contact",
    sameContact2.saved && sameContact2.member_no === "SS-0004",
  );
  const { data: cs } = await scoped(A)
    .select("ops_contacts", "contact_id")
    .eq("phone", "919876543210");
  ok("…and still one contact for that phone", (cs || []).length === 1);

  // clamp through the database path: a scheme whose due-day range allows 31
  console.log("\nDue day 31 (database path)");
  const { data: typeB } = await scoped(B)
    .select("ops_record_types", "type_id, fields")
    .single();
  await scoped(B)
    .update("ops_record_types", {
      fields: typeB.fields.map((f) =>
        f.key === "due_day" ? { ...f, max: 31 } : f,
      ),
    })
    .eq("type_id", typeB.type_id);
  const bScheme = await Scheme.getScheme(B);
  const p31 = await Records.planJoin(
    B,
    bScheme,
    {
      ...join,
      name: "Month end",
      phone: "9844444444",
      due_day: 31,
      tenure_months: 12,
    },
    owner,
  );
  const made = await Records.createMember(B, bScheme, p31, owner);
  const d31 = await Due.listDues(B, made.record_id);
  ok(
    "every instalment is on the 31st or the month's last day",
    d31.length === 12 &&
      d31.every((d) => {
        const [y, m, day] = d.due_date.split("-").map(Number);
        return day === Math.min(31, lastDay(y, m));
      }),
    d31.map((d) => d.due_date).join(" "),
  );
  ok(
    "business B's numbering starts at SS-0001 on its own",
    made.record_no === "SS-0001",
  );

  // ── Finding members ─────────────────────────────────────────────────────
  console.log("\nFind a member");
  const f1 = await T("ops_record_find", { query: "Sharma" }, ravi, nextTurn());
  ok(
    "by name",
    f1.found >= 1 && f1.members.some((m) => m.member_no === "SS-0001"),
  );
  ok(
    "shows paid of total and next due",
    f1.members[0].instalments_paid === "0 of 10" && !!f1.members[0].next_due,
  );
  const f2 = await T("ops_record_find", { query: "SS-0002" }, ravi, nextTurn());
  ok("by member number", f2.found === 1 && f2.members[0].name === "Mehta ji");
  const f3 = await T("ops_record_find", { query: "98222" }, ravi, nextTurn());
  ok(
    "by part of the phone",
    f3.found === 1 && f3.members[0].member_no === "SS-0002",
  );
  const f4 = await T(
    "ops_record_find",
    { query: "nobody here" },
    ravi,
    nextTurn(),
  );
  ok("no match says so", f4.found === 0);
  const fB = await T(
    "ops_record_find",
    { query: "Sharma" },
    bhanu,
    nextTurn(),
    B,
  );
  ok("business B can't find A's members", fB.found === 0);

  // ── Permissions ─────────────────────────────────────────────────────────
  console.log("\nPermissions");
  ok(
    "staff can join and look up members by default",
    Perm.can({ role: "staff", permissions: [] }, "record.create") &&
      Perm.can({ role: "staff", permissions: [] }, "record.view"),
  );
  ok(
    "staff can NOT set the rate by default",
    !Perm.can({ role: "staff", permissions: [] }, "value.set"),
  );
  ok(
    "a manager can NOT set the rate by default either",
    !Perm.can({ role: "manager", permissions: [] }, "value.set"),
  );
  ok("the owner can", Perm.can({ role: "owner" }, "value.set"));
  ok(
    "the old name rate.set still works for someone who has it stored",
    Perm.can({ role: "staff", permissions: ["rate.set"] }, "value.set"),
  );
  ok(
    "rate.set is no longer a permission name",
    !Perm.isPermission("rate.set") && Perm.isPermission("value.set"),
  );
  ok(
    "the rate_setter role gives value.set",
    Perm.BUNDLES.rate_setter.includes("value.set"),
  );

  // ── The gold rate ───────────────────────────────────────────────────────
  console.log("\nGold rate");
  const rate = {
    values: [
      { key: "gold_22k", value: 7240 },
      { key: "gold_24k", value: 7900 },
    ],
  };
  const denied = await T("ops_value_set", rate, ravi, nextTurn());
  ok(
    "staff without value.set is refused",
    denied.permission_needed === "value.set",
    JSON.stringify(denied),
  );
  const { data: evd } = await scoped(A)
    .select("ops_events", "kind")
    .eq("kind", "permission.denied");
  ok("the refusal is in the timeline", (evd || []).length >= 1);
  const mden = await T("ops_value_set", rate, meena, nextTurn());
  ok(
    "a manager without value.set is refused too",
    mden.permission_needed === "value.set",
  );

  const g = await Perm.setPermissions(
    A,
    ids.ravi,
    { grant: ["value.set"] },
    owner,
  );
  ok(
    "owner gives Ravi value.set",
    g.changed && g.abilities.includes("value.set"),
  );

  const rt1 = nextTurn();
  const s1 = await T("ops_value_set", rate, ravi, rt1);
  ok(
    "first call only asks to confirm; shows both rates",
    s1.confirmation_required &&
      /22K Rs 7,240/.test(s1.say) &&
      /24K Rs 7,900/.test(s1.say),
    JSON.stringify(s1),
  );
  const valCount = async (o = A) =>
    ((await scoped(o).select("ops_daily_values", "value_id")).data || [])
      .length;
  ok("nothing saved yet", (await valCount()) === 0);
  const s1b = await T("ops_value_set", { ...rate, confirmed: true }, ravi, rt1);
  ok(
    "confirming in the SAME message is refused",
    s1b.confirmation_required && (await valCount()) === 0,
  );
  const s2 = await T(
    "ops_value_set",
    { ...rate, confirmed: true },
    ravi,
    nextTurn(),
  );
  ok(
    "confirmed in a later message: saved",
    s2.saved === true && (await valCount()) === 2,
    JSON.stringify(s2),
  );

  const get1 = await T("ops_value_get", {}, ravi, nextTurn());
  ok(
    "anyone can read today's rate",
    /22K Rs 7,240/.test(get1.rate || "") &&
      /24K Rs 7,900/.test(get1.rate || ""),
    JSON.stringify(get1),
  );

  // two rates on one day: both kept, the latest shows
  const rate2 = { values: [{ key: "gold_22k", value: 7250 }] };
  await T("ops_value_set", rate2, ravi, nextTurn());
  const s3 = await T(
    "ops_value_set",
    { ...rate2, confirmed: true },
    ravi,
    nextTurn(),
  );
  ok("a second rate the same day is saved", s3.saved);
  const hist = await Vals.valueHistory(A, { key: "gold_22k" });
  ok("both 22K rows are kept", hist.length === 2);
  const get2 = await T("ops_value_get", {}, ravi, nextTurn());
  ok(
    "'rate' shows the latest (7,250) with its time",
    /22K Rs 7,250/.test(get2.rate || "") && /Set at/.test(get2.rate || ""),
    get2.rate,
  );

  // typo guard
  const typo = { values: [{ key: "gold_22k", value: 724 }] };
  const ty1 = await T("ops_value_set", typo, ravi, nextTurn());
  ok(
    "724 instead of 7240 is flagged with a warning",
    ty1.big_change === true && /WARNING/.test(ty1.say) && /lower/.test(ty1.say),
    JSON.stringify(ty1),
  );
  const ty2 = await T(
    "ops_value_set",
    { ...typo, confirmed: true },
    ravi,
    nextTurn(),
  );
  ok(
    "yes alone is not enough for a flagged rate",
    ty2.confirmation_required && ty2.big_change && (await valCount()) === 3,
  );
  const ty3 = await T(
    "ops_value_set",
    { ...typo, confirmed: true, acknowledge_big_change: true },
    ravi,
    nextTurn(),
  );
  ok(
    "yes + 'I checked the big change' saves it",
    ty3.saved === true && (await valCount()) === 4,
    JSON.stringify(ty3),
  );
  // fixing the typo: 7260 is far from the wrong 724, so it needs the same care
  await T(
    "ops_value_set",
    { values: [{ key: "gold_22k", value: 7260 }] },
    ravi,
    nextTurn(),
  );
  const fix = await T(
    "ops_value_set",
    {
      values: [{ key: "gold_22k", value: 7260 }],
      confirmed: true,
      acknowledge_big_change: true,
    },
    ravi,
    nextTurn(),
  );
  ok(
    "correcting the typo (also a big change) saves with the acknowledgement",
    fix.saved === true && (await valCount()) === 5,
    JSON.stringify(fix),
  );
  const ok5 = await T(
    "ops_value_set",
    { values: [{ key: "gold_22k", value: 7600 }] },
    ravi,
    nextTurn(),
  );
  ok(
    "a normal day-to-day change (under 5%) is not flagged",
    ok5.big_change === false,
  );

  // dates
  const noPerm = await T(
    "ops_value_set",
    { ...rate2, date: addDays(today, -1) },
    ravi,
    nextTurn(),
  );
  ok(
    "staff can't set a rate for another date",
    /Only the owner/.test(noPerm.error || ""),
    JSON.stringify(noPerm),
  );
  const fut = await T(
    "ops_value_set",
    { ...rate2, date: addDays(today, 1) },
    owner,
    nextTurn(),
  );
  ok("a future date is refused", /future/.test(fut.error || ""));
  const old = await T(
    "ops_value_set",
    { ...rate2, date: addDays(today, -200) },
    owner,
    nextTurn(),
  );
  ok("a date over 90 days ago is refused", /90 days/.test(old.error || ""));
  const yday = addDays(today, -1);
  const bd1 = await T(
    "ops_value_set",
    { values: [{ key: "gold_22k", value: 7100 }], date: yday },
    owner,
    nextTurn(),
  );
  const bd2 = await T(
    "ops_value_set",
    { values: [{ key: "gold_22k", value: 7100 }], date: yday, confirmed: true },
    owner,
    nextTurn(),
  );
  ok(
    "the owner can set yesterday's rate",
    bd1.confirmation_required && bd2.saved,
  );
  const todayRow = await Vals.valueOnDate(A, "gold_22k", today);
  ok(
    "back-dating did not touch today's rate",
    Number(todayRow.value) === 7260,
    JSON.stringify(todayRow),
  );
  const unk = await T(
    "ops_value_set",
    { values: [{ key: "gold_18k", value: 5000 }] },
    owner,
    nextTurn(),
  );
  ok(
    "an unknown value name lists the allowed ones",
    /gold_22k/.test(unk.error || ""),
    JSON.stringify(unk),
  );
  const twice = await T(
    "ops_value_set",
    {
      values: [
        { key: "gold_22k", value: 7250 },
        { key: "gold_22k", value: 7251 },
      ],
    },
    owner,
    nextTurn(),
  );
  ok(
    "the same name twice in one request is refused",
    /twice/.test(twice.error || ""),
  );

  // fast reply
  console.log("\nQuick reply 'rate'");
  ok(
    "'rate', 'aaj ka rate', 'gold rate' are recognised",
    ["rate", "aaj ka rate", "Gold rate?", "today's rate"].every(
      (w) => Fast.matchFastCommand(w)?.kind === "rate",
    ),
  );
  ok("other words are not", Fast.matchFastCommand("rate my work") === null);
  const fr = await Fast.fastReplyForTeam({
    owner_user_id: A,
    staff: { staff_id: ids.ravi, name: "Ravi" },
    role: "staff",
    history: [],
    text: "rate",
  });
  ok("staff get today's rate without AI", /Gold rate today/.test(fr || ""), fr);
  const fo = await Fast.fastReplyForOwner({
    owner_user_id: A,
    business: "Test",
    text: "aaj ka rate",
  });
  ok("the owner too", /Gold rate today/.test(fo || ""), fo);
  const frB = await Fast.fastReplyForTeam({
    owner_user_id: B,
    staff: { staff_id: ids.bhanu, name: "Bhanu" },
    role: "staff",
    history: [],
    text: "rate",
  });
  ok(
    "a business with no rate yet says so",
    /No gold rate has been set yet/.test(frB || ""),
    frB,
  );
  await scoped(B).insert("ops_daily_values", {
    key: "gold_22k",
    value: 7000,
    unit: "INR/g",
    value_date: yday,
    set_by: "owner",
  });
  const frB2 = await Fast.fastReplyForTeam({
    owner_user_id: B,
    staff: { staff_id: ids.bhanu, name: "Bhanu" },
    role: "staff",
    history: [],
    text: "rate",
  });
  ok(
    "an old rate is labelled as old, not today's",
    /isn't set yet/.test(frB2 || "") && /7,000/.test(frB2 || ""),
    frB2,
  );

  // ── Isolation ───────────────────────────────────────────────────────────
  console.log("\nTwo businesses");
  ok(
    "B has no members of A",
    (await Records.listMembers(B, instB.scheme, { query: "Sharma" })).members
      .length === 0,
  );
  ok(
    "B can't open A's member by id",
    (await Records.getMember(B, rec.record_id)) === null,
  );
  ok(
    "A can open it, with 10 dues",
    (await Records.getMember(A, rec.record_id))?.dues?.length === 10,
  );
  ok(
    "B can't read A's dues by query",
    (
      (
        await scoped(B)
          .select("ops_dues", "due_id")
          .eq("record_id", rec.record_id)
      ).data || []
    ).length === 0,
  );
  ok("B has no rates of A (only its own one)", (await valCount(B)) === 1);
  const rpcOther = await supabase.rpc("ops_record_create", {
    p_owner: B,
    p_type_id: inst.scheme.type.type_id,
    p_contact: { name: "X", phone: "919855555555", consent_source: "x" },
    p_fields: {},
    p_dues: [{ seq: 1, due_date: today, amount_due: 100 }],
    p_created_by: "test",
  });
  ok(
    "the join function refuses another business's record type",
    !!rpcOther.error && /TYPE_NOT_FOUND/.test(String(rpcOther.error.message)),
  );
  const rpcNoConsent = await supabase.rpc("ops_record_create", {
    p_owner: A,
    p_type_id: inst.scheme.type.type_id,
    p_contact: { name: "X", phone: "919855555556" },
    p_fields: {},
    p_dues: [{ seq: 1, due_date: today, amount_due: 100 }],
    p_created_by: "test",
  });
  ok(
    "the join function itself refuses a member without consent",
    !!rpcNoConsent.error &&
      /CONSENT_REQUIRED/.test(String(rpcNoConsent.error.message)),
  );
  ok(
    "a removed team member can't use the tools",
    await (async () => {
      await supabase
        .from("ops_staff")
        .update({ status: "removed" })
        .eq("staff_id", ids.ravi);
      const r = await T(
        "ops_record_find",
        { query: "Sharma" },
        ravi,
        nextTurn(),
      );
      await supabase
        .from("ops_staff")
        .update({ status: "active" })
        .eq("staff_id", ids.ravi);
      return !!r.error;
    })(),
  );

  // ── Dashboard API ───────────────────────────────────────────────────────
  console.log("\nDashboard API");
  process.env.OPS_BETA_USER_IDS = `${A},${B}`;
  const st = await call(Api.getSchemeStatus, A);
  ok(
    "status: enabled + installed, with the form rules",
    st.body.enabled &&
      st.body.installed &&
      st.body.rules?.purities?.join() === "22K,24K" &&
      st.body.rules.due_day.max === 28,
    JSON.stringify(st.body).slice(0, 200),
  );
  const inst2 = await call(Api.installSchemeHandler, A);
  ok(
    "install again changes nothing",
    inst2.body.success && inst2.body.created === false,
  );
  const body = {
    name: "Gupta ji",
    phone: "9866666666",
    monthly_amount: 3000,
    purity: "24K",
    due_day: 15,
    start_date: today,
    whatsapp_consent: true,
  };
  const pv = await call(Api.addMember, A, { body });
  ok(
    "add member without confirm = preview only",
    pv.body.preview === true &&
      pv.body.dues.length === 10 &&
      (await countRecords()) === 4,
    JSON.stringify(pv.body).slice(0, 200),
  );
  const nc = await call(Api.addMember, A, {
    body: { ...body, whatsapp_consent: false, confirm: true },
  });
  ok(
    "no consent on the form: refused with a reason",
    nc.code === 400 && nc.body.code === "CONSENT_REQUIRED",
  );
  const sv = await call(Api.addMember, A, { body: { ...body, confirm: true } });
  ok(
    "confirm saves it (SS-0005)",
    sv.code === 201 && sv.body.saved.record_no === "SS-0005",
  );
  const lst = await call(Api.getMembers, A, { query: { query: "Gupta" } });
  ok(
    "the list finds it",
    lst.body.members?.length === 1 &&
      lst.body.members[0].contact.name === "Gupta ji" &&
      lst.body.members[0].dues_summary.total === 10,
  );
  const det = await call(Api.getMemberDetail, A, {
    params: { record_id: sv.body.saved.record_id },
  });
  ok("detail has all 10 instalments", det.body.member?.dues?.length === 10);
  const detB = await call(Api.getMemberDetail, B, {
    params: { record_id: sv.body.saved.record_id },
  });
  ok("business B gets 404 for A's member", detB.code === 404);
  const bad1 = await call(Api.getMemberDetail, A, {
    params: { record_id: "not-a-uuid" },
  });
  ok("a bad id is refused", bad1.code === 400);
  const rv = await call(Api.setRates, A, {
    body: { values: [{ key: "gold_22k", value: 7270 }] },
  });
  const before = await valCount();
  ok(
    "rates: preview only, nothing saved",
    rv.body.preview === true && before === 6,
    JSON.stringify([rv.body, before]),
  );
  const rbig = await call(Api.setRates, A, {
    body: { values: [{ key: "gold_22k", value: 727 }], confirm: true },
  });
  ok(
    "a big change without the acknowledgement is refused (409)",
    rbig.code === 409 &&
      rbig.body.code === "BIG_CHANGE" &&
      (await valCount()) === before,
  );
  const rbig2 = await call(Api.setRates, A, {
    body: {
      values: [{ key: "gold_22k", value: 727 }],
      confirm: true,
      acknowledge_big_change: true,
    },
  });
  ok(
    "…and saved with it",
    rbig2.code === 201 && (await valCount()) === before + 1,
  );
  const rg = await call(Api.getRates, A);
  ok(
    "rates page: today's values and the history",
    rg.body.values?.length === 2 && rg.body.history?.length >= 5,
  );
  const rb = await call(Api.getRates, B);
  ok(
    "business B's rates page only has B's data",
    rb.body.history?.every((h) => h.key) && rb.body.history.length === 1,
  );
  const pausedSys = await supabase
    .from("ops_systems")
    .update({ mode: "paused" })
    .eq("owner_user_id", B)
    .select("system_id");
  const pj = await call(Api.addMember, B, { body: { ...body, confirm: true } });
  ok(
    "a paused scheme takes no new members",
    pj.code === 409 && pj.body.code === "PAUSED",
    JSON.stringify(pj),
  );
} catch (err) {
  console.error("\n💥 Test crashed:", err);
  failed++;
} finally {
  await cleanup();
}

console.log("\n════════════════════════════════════════");
console.log(`Result: ${passed} passed, ${failed} failed`);
console.log("════════════════════════════════════════");
process.exit(failed ? 1 : 0);
