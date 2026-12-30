// tests/opsLedgerTest.js
//
// Test for Phase 9 (the gold ledger). Run by hand, like the Phase 7 one:
//
//   node tests/opsLedgerTest.js
//
// It creates its OWN two test businesses (p9test_a_*, p9test_b_*) and their
// rows, and deletes all of them at the end. It never reads or changes any
// real business's data. Run migrations/phase9_gold_ledger.sql first.
// Needs the same .env as the backend (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY).

import dotenv from "dotenv";
dotenv.config();

if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error("Supabase credentials missing in .env");
  process.exit(1);
}
// No real WhatsApp message is sent by this test.
process.env.ASSISTANT_DRY_RUN = "1";

const { supabase } = await import("../config/supabase.js");
const { scoped } = await import("../utils/scoped.js");
const Vals = await import("../services/ops/opsDailyValueService.js");
const Scheme = await import("../services/ops/opsSchemeService.js");
const Features = await import("../services/ops/opsFeatureService.js");
const Fast = await import("../services/ops/opsFastReplyService.js");
const Ledger = await import("../services/ops/opsLedgerService.js");
const Tools = await import("../agents/opsTools.js");
const Api = await import("../controllers/opsSchemeController.js");
const Wa = await import("../services/samvaadikWaService.js");
const Pending = await import("../services/ops/opsPendingService.js");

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
const dbErr = async (p) => {
  const { error } = await p;
  return error?.message || "";
};

const tag = Date.now().toString(36);
const A = `p9test_a_${tag}`;
const B = `p9test_b_${tag}`;
const OWNER_WA = `9199${String(Date.now()).slice(-8)}`;
const ids = {};
const betaBefore = process.env.OPS_BETA_USER_IDS;
let turn = 0;
const nextTurn = () => `t${++turn}`;

async function cleanup() {
  for (const o of [A, B]) {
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
    await supabase.from("samvaadik_wa_links").delete().eq("user_id", o);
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
const uuid = () => crypto.randomUUID();

console.log("════════════════════════════════════════");
console.log("🧪 Ops Phase 9 (gold ledger) test");
console.log("════════════════════════════════════════");

try {
  // ── Grams maths and dates (no database) ─────────────────────────────────
  console.log("\nGrams and dates");
  const L3 = { unit: "g", decimals: 3, rounding: "down" };
  ok(
    "Rs 5,000 @ 7,250 = 0.689 g (round down)",
    (await Ledger.unitsFor(5000, 7250, L3)) === 0.689,
  );
  ok(
    "Rs 4,000 @ 7,250 = 0.551 g",
    (await Ledger.unitsFor(4000, 7250, L3)) === 0.551,
  );
  ok(
    "Rs 7,250 @ 7,250 = exactly 1.000 g",
    (await Ledger.unitsFor(7250, 7250, L3)) === 1,
  );
  ok(
    "half_up and up rounding work",
    (await Ledger.unitsFor(1000, 7300, { ...L3, rounding: "half_up" })) ===
      0.137 &&
      (await Ledger.unitsFor(1001, 7300, { ...L3, rounding: "up" })) === 0.138,
  );
  ok("unitsText shows 3 decimals", Ledger.unitsText(1, L3) === "1.000 g");
  ok(
    "11:58 pm IST counts as that day; 12:01 am as the next",
    Ledger.paymentDay(new Date("2026-12-20T18:28:00Z"), "Asia/Kolkata") ===
      "2026-12-20" &&
      Ledger.paymentDay(new Date("2026-12-20T18:31:00Z"), "Asia/Kolkata") ===
        "2026-12-21",
  );
  ok(
    "rounding setting comes from the scheme, with safe defaults",
    Ledger.ledgerSettings({}).rounding === "down" &&
      Ledger.ledgerSettings({}).decimals === 3 &&
      Ledger.ledgerSettings({ ledger: { rounding: "half_up" } }).rounding ===
        "half_up",
  );

  // ── Setup: two businesses with the scheme ───────────────────────────────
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
  await supabase.from("samvaadik_wa_links").insert({
    user_id: A,
    wa_id: OWNER_WA,
    role: "owner",
    status: "active",
    last_inbound_at: new Date().toISOString(),
  });
  const mkStaff = async (owner, name, phone, role) => {
    const { data, error } = await supabase
      .from("ops_staff")
      .insert({ owner_user_id: owner, name, phone, role, status: "active" })
      .select("staff_id")
      .single();
    if (error) throw error;
    return data.staff_id;
  };
  ids.meena = await mkStaff(A, "Meena", "919200000001", "manager");
  ids.ravi = await mkStaff(A, "Ravi", "919200000002", "staff");
  const owner = { role: "owner", name: "Owner" };
  const ravi = { role: "staff", staff_id: ids.ravi, name: "Ravi" };
  const meena = { role: "manager", staff_id: ids.meena, name: "Meena" };
  process.env.OPS_BETA_USER_IDS = `${A},${B}`; // the dashboard needs this
  for (const o of [A, B]) {
    await scoped(o).upsert(
      "ops_features",
      { feature_key: "systems", enabled: true },
      { onConflict: "owner_user_id,feature_key" },
    );
    Features.forgetFeatures(o);
    await Scheme.installScheme(o, owner);
  }
  const T = (name, input, actor, turnId, o = A, extra = {}) =>
    Tools.executeOpsTool(name, input, {
      owner_user_id: o,
      actor,
      turnId,
      ...extra,
    });
  const twoStep = async (name, input, actor, o = A, extra = {}) => {
    const first = await T(name, input, actor, nextTurn(), o, extra);
    const second = await T(
      name,
      { ...input, confirmed: true },
      actor,
      nextTurn(),
      o,
      extra,
    );
    return { first, second };
  };

  const today = Vals.todayIn("Asia/Kolkata");
  const D1 = addDays(today, -3); // rate set
  const D2 = addDays(today, -2); // no rate: payments wait
  const join = (name, phone) => ({
    name,
    phone,
    monthly_amount: 5000,
    purity: "22K",
    due_day: 10,
    start_date: today,
    whatsapp_consent: true,
  });
  const m1 = await twoStep(
    "ops_record_create",
    join("Sharma ji", "98765 11111"),
    owner,
  );
  const m2 = await twoStep(
    "ops_record_create",
    join("Gupta ji", "98765 22222"),
    owner,
  );
  const m3 = await twoStep(
    "ops_record_create",
    join("Verma ji", "98765 33333"),
    owner,
  );
  const mB = await twoStep(
    "ops_record_create",
    join("Bose ji", "98765 44444"),
    owner,
    B,
  );
  if (
    !m1.second.saved ||
    !m2.second.saved ||
    !m3.second.saved ||
    !mB.second.saved
  )
    throw new Error(
      "could not create the test members: " + JSON.stringify(m1.second),
    );

  // ── Ledgers for members ────────────────────────────────────────────────
  console.log("\nA ledger for every member");
  const { data: recs } = await scoped(A)
    .select("ops_records", "record_id, record_no")
    .order("record_no");
  ids.r1 = recs[0].record_id;
  ids.r2 = recs[1].record_id;
  ids.r3 = recs[2].record_id;
  const { data: led1 } = await scoped(A)
    .select("ops_ledgers", "*")
    .eq("record_id", ids.r1)
    .maybeSingle();
  ok(
    "a new member gets a ledger at once",
    !!led1 &&
      Number(led1.balance_units) === 0 &&
      led1.decimals === 3 &&
      led1.rounding === "down",
  );
  ok(
    "the ledger reads 22K rates",
    led1?.rate_source === "daily_value:gold_22k",
    led1?.rate_source,
  );
  // A member from before Phase 9: no ledger yet, one is made on first use.
  await supabase.rpc("ops_ledger_purge_business", {
    p_owner: A,
    p_confirm: "wrong",
  });
  const { data: still } = await scoped(A).select("ops_ledgers", "ledger_id");
  ok(
    "purge with the wrong confirm text deletes nothing",
    (still || []).length === 3,
  );
  const schemeA = await Scheme.getScheme(A);
  const schemeB = await Scheme.getScheme(B);
  const v0 = await Ledger.getLedgerView(A, schemeA, "SS-0001");
  ok(
    "ledger of SS-0001: empty, 0.000 g",
    v0.entries.length === 0 && /0\.000 g/.test(v0.text),
    v0.text,
  );
  ok(
    "member number can be typed loosely (ss1)",
    (await Ledger.resolveMember(A, schemeA, "ss1")).record_id === ids.r1,
  );

  // ── Rates ──────────────────────────────────────────────────────────────
  const setRate = async (value, date, o = A) => {
    const r = await twoStep(
      "ops_value_set",
      { values: [{ key: "gold_22k", value }], date },
      owner,
      o,
    );
    return r.second;
  };
  const r1 = await setRate(7250, D1);
  ok("rate for D1 saved", r1.saved === true, JSON.stringify(r1));
  await setRate(9999, D1, B); // business B's own, different rate that day

  // ── Permissions ────────────────────────────────────────────────────────
  console.log("\nWho can do what");
  const staffTools = await Tools.getToolsFor(A, "staff");
  const ownerTools = await Tools.getToolsFor(A, "owner");
  ok(
    "staff are offered the ledger view",
    staffTools.names.has("ops_ledger_get"),
  );
  ok(
    "test payment is offered to the owner only",
    ownerTools.names.has("ops_ledger_test_payment") &&
      !staffTools.names.has("ops_ledger_test_payment"),
  );
  const sv = await T("ops_ledger_get", { member: "SS-0001" }, ravi, nextTurn());
  ok(
    "staff can view a ledger",
    typeof sv.text === "string" && sv.member_no === "SS-0001",
    JSON.stringify(sv),
  );
  const mv = await T(
    "ops_ledger_get",
    { member: "SS-0001" },
    meena,
    nextTurn(),
  );
  ok("manager can view a ledger", mv.member_no === "SS-0001");
  const sc = await T(
    "ops_ledger_correct",
    { member: "SS-0001", line: 1, new_amount: 4000, reason: "x" },
    ravi,
    nextTurn(),
  );
  ok(
    "staff can't correct",
    !!sc.error && !sc.confirmation_required,
    JSON.stringify(sc),
  );
  const so = await T(
    "ops_ledger_opening",
    { member: "SS-0001", grams: 1 },
    meena,
    nextTurn(),
  );
  ok(
    "manager can't add an opening balance",
    !!so.error && !so.confirmation_required,
    JSON.stringify(so),
  );
  const stp = await T(
    "ops_ledger_test_payment",
    { member: "SS-0001", amount: 5000 },
    ravi,
    nextTurn(),
  );
  ok("staff can't record a test payment", !!stp.error, JSON.stringify(stp));

  // ── Test payment with a rate ───────────────────────────────────────────
  console.log("\nTest payment (rate set)");
  const pay1in = { member: "SS-0001", amount: 5000, date: D1 };
  const p1a = await T("ops_ledger_test_payment", pay1in, owner, nextTurn());
  ok(
    "first call only previews",
    p1a.confirmation_required === true &&
      /0\.689 g/.test(p1a.say) &&
      /7,250/.test(p1a.say),
    JSON.stringify(p1a),
  );
  const countEntries = async (o = A) =>
    ((await scoped(o).select("ops_ledger_entries", "entry_id")).data || [])
      .length;
  ok("nothing booked yet", (await countEntries()) === 0);
  // Never shown before, then preview + "confirmed" in one message: refused.
  const fresh = { member: "SS-0001", amount: 4999, date: D1 };
  const t1 = nextTurn();
  await T("ops_ledger_test_payment", fresh, owner, t1);
  const same = await T(
    "ops_ledger_test_payment",
    { ...fresh, confirmed: true },
    owner,
    t1,
  );
  ok(
    "a yes in the SAME message is refused",
    same.confirmation_required === true && (await countEntries()) === 0,
  );
  const voice = await T(
    "ops_ledger_test_payment",
    { ...pay1in, confirmed: true },
    owner,
    nextTurn(),
    A,
    { fromVoice: true },
  );
  ok(
    "a voice-note yes is refused",
    voice.confirmation_required === true &&
      /typed yes/i.test(voice.note) &&
      (await countEntries()) === 0,
    JSON.stringify(voice),
  );
  // What the AI really did: in the "yes" message it showed the preview AGAIN
  // and then confirmed, both in that same message. The yes must still count.
  await T("ops_ledger_test_payment", pay1in, owner, nextTurn());
  const yesTurn = nextTurn();
  const again1 = await T("ops_ledger_test_payment", pay1in, owner, yesTurn);
  const p1 = await T(
    "ops_ledger_test_payment",
    { ...pay1in, confirmed: true },
    owner,
    yesTurn,
  );
  ok(
    "preview shown again in the yes message doesn't cancel the yes",
    again1.confirmation_required === true && p1.saved === true,
    JSON.stringify(p1),
  );
  ok(
    "typed yes later: booked, 0.689 g",
    p1.saved === true && p1.total === "0.689 g",
    JSON.stringify(p1),
  );
  const v1 = await Ledger.getLedgerView(A, schemeA, "SS-0001");
  const e1 = v1.entries[0];
  ok(
    "line 1: payment, Rs 5,000 @ 7,250 = 0.689",
    e1?.seq === 1 &&
      e1.kind === "payment" &&
      e1.money_amount === 5000 &&
      e1.rate === 7250 &&
      e1.units === 0.689,
  );
  ok(
    "instalment 1 is marked paid",
    v1.member.dues_summary?.paid === 1 || /1 of 10 paid/.test(v1.text),
    v1.text,
  );
  ok(
    "ledger text shows the line",
    /Rs 5,000 @ 7,250 = 0\.689 g/.test(v1.text),
    v1.text,
  );

  // ── Append-only ────────────────────────────────────────────────────────
  console.log("\nLines can't be changed");
  ok(
    "UPDATE a line is refused",
    /LEDGER_APPEND_ONLY/.test(
      await dbErr(
        supabase
          .from("ops_ledger_entries")
          .update({ units: 5 })
          .eq("entry_id", e1.entry_id),
      ),
    ),
  );
  ok(
    "DELETE a line is refused",
    /LEDGER_APPEND_ONLY/.test(
      await dbErr(
        supabase
          .from("ops_ledger_entries")
          .delete()
          .eq("entry_id", e1.entry_id),
      ),
    ),
  );
  ok(
    "changing the total directly is refused",
    /LEDGER_PROTECTED/.test(
      await dbErr(
        supabase
          .from("ops_ledgers")
          .update({ balance_units: 100 })
          .eq("ledger_id", v1.ledger.ledger_id),
      ),
    ),
  );
  ok(
    "deleting a ledger is refused",
    /LEDGER_APPEND_ONLY/.test(
      await dbErr(
        supabase
          .from("ops_ledgers")
          .delete()
          .eq("ledger_id", v1.ledger.ledger_id),
      ),
    ),
  );
  ok(
    "rounding can't change once a line exists",
    /LEDGER_PROTECTED/.test(
      await dbErr(
        supabase
          .from("ops_ledgers")
          .update({ rounding: "up" })
          .eq("ledger_id", v1.ledger.ledger_id),
      ),
    ),
  );
  ok(
    "the member's record can't be deleted while it has a ledger",
    !!(await dbErr(
      supabase.from("ops_records").delete().eq("record_id", ids.r1),
    )),
  );
  const shim = await import("../config/supabase.js");
  if (typeof shim.sql === "function") {
    let msg = "";
    try {
      shim.sql("TRUNCATE public.ops_ledger_entries CASCADE");
    } catch (e) {
      msg = String(e.stderr || e.message);
    }
    ok("TRUNCATE is refused", /LEDGER_APPEND_ONLY/.test(msg), msg);
  }
  const after = await Ledger.getLedgerView(A, schemeA, "SS-0001");
  ok(
    "still 0.689 g after all that",
    after.ledger.balance_units === 0.689 && after.entries[0].units === 0.689,
  );

  // ── A typed "yes" counts even if the AI forgets confirmed ─────────────
  console.log("\nA typed yes is enough");
  ok(
    "plain yes words are recognised",
    [
      "yes",
      "Yes!",
      "YES",
      "ok",
      "haan",
      "yes please",
      "  yes. ",
      "confirm",
    ].every(Pending.isTypedYes),
  );
  ok(
    "other messages are not a yes",
    ![
      "yes but 4000",
      "no",
      "yesterday",
      "Record a test payment",
      "",
      "👍",
    ].some(Pending.isTypedYes),
  );
  const mTy = await twoStep(
    "ops_record_create",
    join("Khan ji", "98765 77777"),
    owner,
  );
  const tyIn = { member: mTy.second.member_no, amount: 1000, date: D1 };
  const tyFirst = await T(
    "ops_ledger_test_payment",
    tyIn,
    owner,
    nextTurn(),
    A,
    { userSaidYes: true },
  );
  ok(
    "a yes with no earlier preview saves nothing",
    tyFirst.confirmation_required === true,
  );
  // What the logs showed: preview in one message; in the "yes" message the AI
  // calls the tool again WITHOUT confirmed. The typed yes must still save it.
  await T("ops_ledger_test_payment", tyIn, owner, nextTurn());
  const ty = await T("ops_ledger_test_payment", tyIn, owner, nextTurn(), A, {
    userSaidYes: true,
  });
  ok(
    "typed yes + AI without confirmed: saved",
    ty.saved === true,
    JSON.stringify(ty),
  );
  const tyVoice = await T(
    "ops_ledger_test_payment",
    { ...tyIn, amount: 1500 },
    owner,
    nextTurn(),
  );
  const tyV = await T(
    "ops_ledger_test_payment",
    { ...tyIn, amount: 1500 },
    owner,
    nextTurn(),
    A,
    { userSaidYes: true, fromVoice: true },
  );
  ok(
    "still never by voice note",
    tyVoice.confirmation_required && tyV.confirmation_required === true,
  );

  // A rate far from the last one: the preview shows a warning; a plain typed
  // yes to that preview saves it, even when the AI forgets the flags.
  const bigIn = {
    values: [{ key: "gold_22k", value: 20000 }],
    date: addDays(today, -1),
  };
  const big1 = await T("ops_value_set", bigIn, owner, nextTurn());
  ok(
    "big rate change: preview with a warning",
    big1.confirmation_required && big1.big_change === true,
    JSON.stringify(big1),
  );
  const big2 = await T("ops_value_set", bigIn, owner, nextTurn(), A, {
    userSaidYes: true,
  });
  ok(
    "typed yes to the warning saves the rate",
    big2.saved === true,
    JSON.stringify(big2),
  );
  const big3in = { values: [{ key: "gold_22k", value: 7000 }], date: today };
  await T("ops_value_set", big3in, owner, nextTurn());
  const big3 = await T(
    "ops_value_set",
    { ...big3in, confirmed: true },
    owner,
    nextTurn(),
  );
  ok(
    "AI confirm alone still needs the warning accepted",
    big3.confirmation_required === true,
    JSON.stringify(big3),
  );
  // Adding a member: same rule
  const mjIn = join("Nair ji", "98765 88888");
  await T("ops_record_create", mjIn, owner, nextTurn());
  const mj = await T("ops_record_create", mjIn, owner, nextTurn(), A, {
    userSaidYes: true,
  });
  ok("typed yes saves a new member too", mj.saved === true, JSON.stringify(mj));

  // ── Same key twice / two at once ───────────────────────────────────────
  console.log("\nNo double booking");
  const rate1 = await Vals.valueOnDate(A, "gold_22k", D1);
  const append = (o, ledger_id, key, money) =>
    supabase.rpc("ops_ledger_append", {
      p_owner: o,
      p_ledger_id: ledger_id,
      p_entry: {
        kind: "payment",
        idempotency_key: key,
        entry_date: D1,
        money_amount: money,
        rate: 7250,
        rate_value_id: rate1.value_id,
        created_by: "test",
        confirmed_by: "test",
      },
    });
  const v2 = await Ledger.getLedgerView(A, schemeA, "SS-0002");
  const L2 = v2.ledger.ledger_id;
  const k1 = await append(A, L2, "same-key", 1000);
  const k2 = await append(A, L2, "same-key", 1000);
  ok(
    "same key twice: one line",
    !k1.error &&
      k2.data?.duplicate === true &&
      (await Ledger.getLedgerView(A, schemeA, "SS-0002")).entries.length === 1,
    JSON.stringify(k2.error || k2.data),
  );
  const many = await Promise.all(
    Array.from({ length: 6 }, (_, i) => append(A, L2, `burst-${i}`, 1000)),
  );
  const v2b = await Ledger.getLedgerView(A, schemeA, "SS-0002");
  ok(
    "6 at once: all saved",
    many.every((r) => !r.error),
    JSON.stringify(many.find((r) => r.error)?.error),
  );
  ok(
    "lines numbered 1..7 with no gaps",
    v2b.entries.map((e) => e.seq).join(",") === "1,2,3,4,5,6,7",
  );
  ok(
    "total = 7 x 0.137 = 0.959 g",
    v2b.ledger.balance_units === 0.959 && v2b.ledger.balance_money === 7000,
    `${v2b.ledger.balance_units}`,
  );
  ok(
    "each line's running total is right",
    v2b.entries.every(
      (e, i) => Math.abs(e.balance_units_after - 0.137 * (i + 1)) < 1e-9,
    ),
  );

  // ── Wrong rates ────────────────────────────────────────────────────────
  console.log("\nOnly that day's own rate");
  const rateB = await Vals.valueOnDate(B, "gold_22k", D1);
  const wrongBiz = await supabase.rpc("ops_ledger_append", {
    p_owner: A,
    p_ledger_id: L2,
    p_entry: {
      kind: "payment",
      idempotency_key: "rb",
      entry_date: D1,
      money_amount: 1000,
      rate: 9999,
      rate_value_id: rateB.value_id,
    },
  });
  ok(
    "another business's rate is refused",
    /RATE_MISMATCH/.test(wrongBiz.error?.message || ""),
    wrongBiz.error?.message,
  );
  const wrongDay = await supabase.rpc("ops_ledger_append", {
    p_owner: A,
    p_ledger_id: L2,
    p_entry: {
      kind: "payment",
      idempotency_key: "rd",
      entry_date: D2,
      money_amount: 1000,
      rate: 7250,
      rate_value_id: rate1.value_id,
    },
  });
  ok(
    "another day's rate is refused",
    /RATE_MISMATCH/.test(wrongDay.error?.message || ""),
    wrongDay.error?.message,
  );
  const noRate = await supabase.rpc("ops_ledger_append", {
    p_owner: A,
    p_ledger_id: L2,
    p_entry: {
      kind: "payment",
      idempotency_key: "rn",
      entry_date: D1,
      money_amount: 1000,
    },
  });
  ok(
    "a payment with no rate is refused",
    /RATE_REQUIRED|BAD_RATE/.test(noRate.error?.message || ""),
    noRate.error?.message,
  );

  // ── Business A and B ───────────────────────────────────────────────────
  console.log("\nBusinesses can't see each other");
  const crossRead = await rejects(() =>
    Ledger.getLedgerView(B, schemeB, ids.r1),
  );
  ok("B can't open A's member ledger", !!crossRead);
  const crossAppend = await append(B, L2, "cross", 1000);
  ok(
    "B can't add a line to A's ledger",
    /LEDGER_NOT_FOUND/.test(crossAppend.error?.message || ""),
    crossAppend.error?.message,
  );
  const crossApi = await call(Api.getMemberLedger, B, {
    params: { record_id: ids.r1 },
  });
  ok(
    "dashboard: B gets nothing for A's member",
    crossApi.code >= 400,
    JSON.stringify(crossApi),
  );

  // ── Waiting for a rate ─────────────────────────────────────────────────
  console.log("\nNo rate that day: the payment waits");
  const outbox = Wa.getDryRunOutbox();
  const alertsTo = () =>
    outbox.filter(
      (m) =>
        JSON.stringify(m).includes(OWNER_WA) &&
        /waiting: no 22K/.test(JSON.stringify(m)),
    ).length;
  const before = alertsTo();
  // Two payments for D2 (no rate yet), entered by Meena would need a tool she
  // doesn't have; the owner's are already "told" in the reply, so for the
  // alert check we enter one as a scheduled source (actor system).
  const planW1 = await Ledger.planTestPayment(A, schemeA, owner, {
    member: "SS-0003",
    amount: 5000,
    date: D2,
  });
  ok(
    "preview says it will wait",
    planW1.rate === null && /will wait/.test(planW1.text),
    planW1.text,
  );
  const w1 = await Ledger.recordTestPayment(
    A,
    planW1,
    { role: "system" },
    "w1",
  );
  ok(
    "saved as waiting, not booked",
    w1.waiting === true &&
      (await Ledger.getLedgerView(A, schemeA, "SS-0003")).entries.length === 0,
  );
  const w1again = await Ledger.recordTestPayment(
    A,
    planW1,
    { role: "system" },
    "w1",
  );
  ok(
    "same key again: still one waiting payment",
    (await Ledger.getLedgerView(A, schemeA, "SS-0003")).waiting.length === 1 &&
      w1again.waiting,
  );
  const planW2 = await Ledger.planTestPayment(A, schemeA, owner, {
    member: "SS-0001",
    amount: 2000,
    date: D2,
  });
  await Ledger.recordTestPayment(A, planW2, { role: "system" }, "w2");
  ok(
    "the owner is told once (not once per payment)",
    alertsTo() - before === 1,
    `${alertsTo() - before}`,
  );
  ok(
    "an older rate is never used",
    (await Ledger.getLedgerView(A, schemeA, "SS-0003")).entries.length === 0,
  );
  const fr = await Fast.fastReplyForOwner({
    owner_user_id: A,
    text: "ledger SS-0003",
  });
  ok(
    "ledger shows the waiting payment",
    /wait/i.test(String(fr?.text || fr)),
    JSON.stringify(fr),
  );
  const rD2 = await setRate(7300, D2);
  ok(
    "setting that day's rate books the waiting ones",
    rD2.waiting_payments_booked === 2,
    JSON.stringify(rD2),
  );
  const v3 = await Ledger.getLedgerView(A, schemeA, "SS-0003");
  ok(
    "booked at that day's rate: 5000 @ 7,300 = 0.684 g",
    v3.entries[0]?.rate === 7300 &&
      v3.entries[0]?.units === 0.684 &&
      v3.waiting.length === 0,
    JSON.stringify(v3.entries[0]),
  );
  const { data: pend } = await scoped(A)
    .select("ops_ledger_pending", "status")
    .eq("status", "booked");
  ok("waiting rows are marked booked", (pend || []).length === 2);
  const rD2b = await setRate(7310, D2);
  ok(
    "setting the rate again books nothing twice",
    !rD2b.waiting_payments_booked &&
      (await Ledger.getLedgerView(A, schemeA, "SS-0003")).entries.length === 1,
  );

  // ── Corrections ────────────────────────────────────────────────────────
  console.log("\nCorrections");
  const cIn = {
    member: "SS-0001",
    date: D1,
    new_amount: 4000,
    reason: "amount was 4000",
  };
  const noReason = await T(
    "ops_ledger_correct",
    { ...cIn, reason: "" },
    owner,
    nextTurn(),
  );
  ok(
    "a reason is required",
    /reason/i.test(noReason.error || ""),
    JSON.stringify(noReason),
  );
  const c1 = await T("ops_ledger_correct", cIn, owner, nextTurn());
  ok(
    "preview: reverse 0.689, add 0.551",
    c1.confirmation_required &&
      /reverse/.test(c1.say) &&
      /0\.551 g/.test(c1.say),
    JSON.stringify(c1),
  );
  const cv = await T(
    "ops_ledger_correct",
    { ...cIn, confirmed: true },
    owner,
    nextTurn(),
    A,
    { fromVoice: true },
  );
  ok(
    "voice-note yes refused for a correction",
    cv.confirmation_required === true,
  );
  await T("ops_ledger_correct", cIn, owner, nextTurn());
  const c2 = await T(
    "ops_ledger_correct",
    { ...cIn, confirmed: true },
    owner,
    nextTurn(),
  );
  ok("typed yes: corrected", c2.corrected === true, JSON.stringify(c2));
  const v4 = await Ledger.getLedgerView(A, schemeA, "SS-0001");
  const kinds = v4.entries.map((e) => e.kind).join(",");
  ok(
    "original kept, reversal and new line added",
    kinds === "payment,payment,reversal,payment",
    kinds,
  );
  ok("the original line is marked reversed", v4.entries[0].reversed === true);
  ok(
    "total = 0.551 + 0.273 (D2 payment) = 0.824 g",
    v4.ledger.balance_units === 0.824,
    `${v4.ledger.balance_units}`,
  );
  ok(
    "rupees = 4000 + 2000",
    v4.ledger.balance_money === 6000,
    `${v4.ledger.balance_money}`,
  );
  const again = await rejects(() =>
    Ledger.planCorrection(A, schemeA, owner, {
      member: "SS-0001",
      line: 1,
      new_amount: 3000,
      reason: "again",
    }),
  );
  ok(
    "correcting the same line twice is refused",
    again?.code === "ALREADY_REVERSED",
    again?.code,
  );
  const revRev = await rejects(() =>
    Ledger.planCorrection(A, schemeA, owner, {
      member: "SS-0001",
      line: 3,
      reason: "x",
    }),
  );
  ok(
    "a reversal can't be corrected",
    revRev?.code === "IS_REVERSAL",
    revRev?.code,
  );
  const dbTwice = await supabase.rpc("ops_ledger_correct", {
    p_owner: A,
    p_ledger_id: v4.ledger.ledger_id,
    p_entry_id: v4.entries[0].entry_id,
    p_new: null,
    p_reason: "again",
    p_actor: "test",
    p_key: "again-db",
  });
  ok(
    "the database also refuses a second reversal",
    /ALREADY_REVERSED/.test(dbTwice.error?.message || ""),
    dbTwice.error?.message,
  );
  const neg = await supabase.rpc("ops_ledger_append", {
    p_owner: A,
    p_ledger_id: v4.ledger.ledger_id,
    p_entry: {
      kind: "adjustment",
      idempotency_key: "neg",
      entry_date: today,
      units: -5,
      money_amount: 0,
    },
  });
  ok(
    "a balance below zero is refused",
    /NEGATIVE_BALANCE/.test(neg.error?.message || ""),
    neg.error?.message,
  );

  // ── Opening balance ────────────────────────────────────────────────────
  console.log("\nOpening balance");
  const op1 = await rejects(() =>
    Ledger.planOpening(A, schemeA, owner, { member: "SS-0001", grams: 1 }),
  );
  ok(
    "not on a ledger that already has lines",
    op1?.code === "HAS_ENTRIES",
    op1?.code,
  );
  const { first: o1, second: o2 } = await twoStep(
    "ops_ledger_opening",
    { member: "SS-0002", grams: 1 },
    owner,
  );
  ok("not on SS-0002 either (it has lines)", !!o1.error && !o2.saved);
  // A fresh member for the opening test
  const m4 = await twoStep(
    "ops_record_create",
    join("Iyer ji", "98765 55555"),
    owner,
  );
  const memNo = m4.second.member_no;
  const tooFine = await T(
    "ops_ledger_opening",
    { member: memNo, grams: 1.2345 },
    owner,
    nextTurn(),
  );
  ok(
    "more than 3 decimals is refused",
    !!tooFine.error,
    JSON.stringify(tooFine),
  );
  const opIn = {
    member: memNo,
    grams: 2.067,
    amount: 15000,
    paid_instalments: 3,
    note: "from paper card",
  };
  const op = await twoStep("ops_ledger_opening", opIn, owner);
  ok(
    "preview, then saved: 2.067 g",
    op.first.confirmation_required &&
      op.second.saved === true &&
      op.second.total === "2.067 g",
    JSON.stringify(op.second),
  );
  const v5 = await Ledger.getLedgerView(A, schemeA, memNo);
  ok(
    "first line is the opening balance",
    v5.entries[0]?.kind === "opening" && v5.entries[0]?.seq === 1,
  );
  ok("instalments 1-3 marked paid", /3 of 10 paid/.test(v5.text), v5.text);
  const op3 = await rejects(() => Ledger.planOpening(A, schemeA, owner, opIn));
  ok("a second opening balance is refused", op3?.code === "HAS_ENTRIES");
  const dbOpen = await supabase.rpc("ops_ledger_append", {
    p_owner: A,
    p_ledger_id: v5.ledger.ledger_id,
    p_entry: {
      kind: "opening",
      idempotency_key: "open2",
      entry_date: today,
      units: 1,
      money_amount: 0,
    },
  });
  ok(
    "the database also refuses it",
    /OPENING_NOT_FIRST/.test(dbOpen.error?.message || ""),
    dbOpen.error?.message,
  );
  const fixOpen = await twoStep(
    "ops_ledger_correct",
    {
      member: memNo,
      line: 1,
      new_grams: 2.1,
      new_amount: 15000,
      reason: "paper card said 2.100",
    },
    owner,
  );
  ok(
    "an opening balance can be corrected (2.100 g)",
    fixOpen.second.corrected === true && fixOpen.second.total === "2.100 g",
    JSON.stringify(fixOpen.second),
  );

  // ── Quick reply ────────────────────────────────────────────────────────
  console.log("\nQuick reply on WhatsApp");
  const q1 = await Fast.fastReplyForOwner({
    owner_user_id: A,
    text: "ledger SS-0001",
  });
  ok(
    "owner: 'ledger SS-0001' answers at once",
    /SS-0001/.test(String(q1?.text || q1)) &&
      /0\.824 g/.test(String(q1?.text || q1)),
    JSON.stringify(q1),
  );
  const q2 = await Fast.fastReplyForTeam({
    owner_user_id: A,
    staff: { staff_id: ids.ravi, name: "Ravi", permissions: [] },
    role: "staff",
    history: [],
    text: "khata ss1",
  });
  ok(
    "staff: 'khata ss1' works too",
    /SS-0001/.test(String(q2?.text || q2)),
    JSON.stringify(q2),
  );

  // ── Live mode: no test payments ────────────────────────────────────────
  console.log("\nTest payments only in test mode");
  await supabase
    .from("ops_systems")
    .update({ mode: "live" })
    .eq("system_id", schemeA.system.system_id);
  const schemeLive = await Scheme.getScheme(A);
  const live = await rejects(() =>
    Ledger.planTestPayment(A, schemeLive, owner, {
      member: "SS-0001",
      amount: 100,
    }),
  );
  ok("live mode: test payment refused", !!live, live?.message);
  const liveApi = await call(Api.addTestPayment, A, {
    params: { record_id: ids.r1 },
    body: { amount: 100 },
  });
  ok(
    "live mode: dashboard refuses too",
    liveApi.code >= 400,
    JSON.stringify(liveApi.body),
  );
  await supabase
    .from("ops_systems")
    .update({ mode: "test" })
    .eq("system_id", schemeA.system.system_id);

  // ── Dashboard API ──────────────────────────────────────────────────────
  console.log("\nDashboard");
  const g = await call(Api.getMemberLedger, A, {
    params: { record_id: ids.r1 },
  });
  ok(
    "GET ledger: lines and totals",
    g.code === 200 &&
      g.body.entries.length === 4 &&
      g.body.ledger.balance_units === 0.824 &&
      g.body.test_mode === true,
    JSON.stringify(g.body).slice(0, 200),
  );
  const bad = await call(Api.getMemberLedger, A, {
    params: { record_id: "nope" },
  });
  ok("a bad member id is refused", bad.code === 400);
  const pv = await call(Api.addTestPayment, A, {
    params: { record_id: ids.r2 },
    body: { amount: 7250, date: D1 },
  });
  ok(
    "test payment preview: 1.000 g, nothing saved",
    pv.body.preview === true &&
      pv.body.units === 1 &&
      (await Ledger.getLedgerView(A, schemeA, "SS-0002")).entries.length === 7,
    JSON.stringify(pv.body),
  );
  const noId = await call(Api.addTestPayment, A, {
    params: { record_id: ids.r2 },
    body: { amount: 7250, date: D1, confirm: true },
  });
  ok("saving needs a request id", noId.code === 400);
  const rid = uuid();
  const s1 = await call(Api.addTestPayment, A, {
    params: { record_id: ids.r2 },
    body: { amount: 7250, date: D1, confirm: true, request_id: rid },
  });
  const s2 = await call(Api.addTestPayment, A, {
    params: { record_id: ids.r2 },
    body: { amount: 7250, date: D1, confirm: true, request_id: rid },
  });
  const v6 = await Ledger.getLedgerView(A, schemeA, "SS-0002");
  ok(
    "double click saves once",
    s1.code === 201 &&
      s2.code === 201 &&
      v6.entries.length === 8 &&
      v6.ledger.balance_units === 1.959,
    `${v6.entries.length} ${v6.ledger.balance_units}`,
  );
  const cpv = await call(Api.correctLedgerEntry, A, {
    params: { record_id: ids.r2 },
    body: { line: 8, new_amount: 3625, reason: "half" },
  });
  ok(
    "correction preview",
    cpv.body.preview === true && /0\.500 g/.test(cpv.body.text),
    JSON.stringify(cpv.body),
  );
  const cnr = await call(Api.correctLedgerEntry, A, {
    params: { record_id: ids.r2 },
    body: { line: 8, new_amount: 3625, reason: " " },
  });
  ok(
    "correction without a reason refused",
    cnr.code === 400,
    JSON.stringify(cnr),
  );
  const cs = await call(Api.correctLedgerEntry, A, {
    params: { record_id: ids.r2 },
    body: {
      line: 8,
      new_amount: 3625,
      reason: "half",
      confirm: true,
      request_id: uuid(),
    },
  });
  ok(
    "correction saved: 1.459 g",
    cs.code === 201 &&
      (await Ledger.getLedgerView(A, schemeA, "SS-0002")).ledger
        .balance_units === 1.459,
    JSON.stringify(cs.body),
  );
  const m5 = await twoStep(
    "ops_record_create",
    join("Rao ji", "98765 66666"),
    owner,
  );
  const { data: rec5 } = await scoped(A)
    .select("ops_records", "record_id")
    .eq("record_no", m5.second.member_no)
    .single();
  const opv = await call(Api.addOpeningBalance, A, {
    params: { record_id: rec5.record_id },
    body: { grams: 0.5, amount: 3600, paid_instalments: 1 },
  });
  const ops = await call(Api.addOpeningBalance, A, {
    params: { record_id: rec5.record_id },
    body: {
      grams: 0.5,
      amount: 3600,
      paid_instalments: 1,
      confirm: true,
      request_id: uuid(),
    },
  });
  ok(
    "opening balance from the dashboard",
    opv.body.preview === true &&
      ops.code === 201 &&
      (await Ledger.getLedgerView(A, schemeA, m5.second.member_no)).ledger
        .balance_units === 0.5,
    JSON.stringify(ops.body),
  );
  const ratesApi = await call(Api.setRates, A, {
    body: {
      values: [{ key: "gold_22k", value: 7320 }],
      date: D2,
      confirm: true,
    },
  });
  ok(
    "dashboard rates still save",
    ratesApi.code === 201 && ratesApi.body.waiting_payments_booked === 0,
    JSON.stringify(ratesApi.body),
  );

  // ── Purge (closing a business / test clean-up) ─────────────────────────
  console.log("\nRemoving a whole business");
  const pB = await supabase.rpc("ops_ledger_purge_business", {
    p_owner: B,
    p_confirm: `${B}:DELETE-ALL-LEDGERS`,
  });
  const { data: leftB } = await scoped(B).select("ops_ledgers", "ledger_id");
  const { data: leftA } = await scoped(A).select("ops_ledgers", "ledger_id");
  ok(
    "purging B removes only B's ledgers",
    !pB.error && (leftB || []).length === 0 && (leftA || []).length === 7,
    `${pB.error?.message} ${(leftA || []).length}`,
  );
} catch (err) {
  console.error("💥 Test crashed:", err);
  failed++;
} finally {
  await cleanup();
}

console.log("\n────────────────────────────────────────");
console.log(`${passed} passed, ${failed} failed`);
console.log("────────────────────────────────────────");
process.exit(failed ? 1 : 0);
