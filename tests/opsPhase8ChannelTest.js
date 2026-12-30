// tests/opsPhase8ChannelTest.js
//
// Phase 8 checks: per-business WhatsApp channel.
//
//   node tests/opsPhase8ChannelTest.js
//
// Part 1 needs nothing (no database changes, no messages).
// Part 2 needs the Phase 8 SQL and OPS_TEST_OWNER_A / OPS_TEST_OWNER_B (two
// test accounts). It creates two fake "own number" channels, test links and
// outbox rows, and deletes all of it at the end. Nothing is sent to WhatsApp:
// ASSISTANT_DRY_RUN is forced on.

import dotenv from "dotenv";
dotenv.config();
process.env.ASSISTANT_DRY_RUN = "1";

const { supabase } = await import("../config/supabase.js");
const ch = await import("../services/ops/opsChannelService.js");
const wa = await import("../services/samvaadikWaService.js");
const { OPS_TEMPLATE_SET, metaComponents } = await import("../config/opsTemplates.js");
const { isWindowOpen } = await import("../services/ops/opsWindowRule.js");

let failed = 0;
const check = (ok, msg) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`);
  if (!ok) failed++;
};
const out = wa.getDryRunOutbox();
const last = () => out[out.length - 1];

// ── Part 1 ────────────────────────────────────────────────────────────────
console.log("\n— Part 1: channel context and templates —");

const fakeOwn = {
  channel_id: "11111111-1111-1111-1111-111111111111",
  mode: "own",
  isShared: false,
  phone_number_id: "test-pnid",
  token: "test-token",
  display_number: "919800000001",
  status: "live",
};

await wa.sendAssistantWhatsAppText("919800000099", "hello shared");
check(last().channel_id === ch.SHARED_CHANNEL_ID, "no context = the shared Samvaadik number");

await ch.runWithChannel(fakeOwn, async () => {
  await new Promise((r) => setTimeout(r, 5));
  await wa.sendAssistantWhatsAppText("919800000099", "hello own");
});
check(last().channel_id === fakeOwn.channel_id, "inside runWithChannel (after an await) = that number");

await ch.runWithChannel(fakeOwn, () =>
  wa.sendAssistantTemplate("919800000099", "ops_reminder", { bodyParams: ["a", "b", "c"], channel: ch.sharedChannel() }),
);
check(last().channel_id === ch.SHARED_CHANNEL_ID, "an explicit channel wins over the context");

await wa.sendAssistantWhatsAppText("919800000099", "after");
check(last().channel_id === ch.SHARED_CHANNEL_ID, "the context does not leak after runWithChannel");

check(ch.waMeFor(fakeOwn, "LINK ABC123") === "https://wa.me/919800000001?text=LINK%20ABC123", "wa.me link opens the business's number");
check(isWindowOpen(new Date(Date.now() - 60 * 60 * 1000)) && !isWindowOpen(new Date(Date.now() - 24 * 60 * 60 * 1000)) && !isWindowOpen(null), "24-hour window rule");

// The standard set must match what the code sends: same names, the same
// number of values and buttons as the templates approved on the shared number.
const placeholders = (t) => new Set(t.match(/\{\{\d+\}\}/g) || []).size;
let live = null;
try {
  const r = await fetch(
    `https://graph.facebook.com/v21.0/${process.env.ASSISTANT_WABA_ID}/message_templates?limit=200&fields=name,language,components`,
    { headers: { Authorization: `Bearer ${process.env.ASSISTANT_WA_TOKEN}` } },
  );
  const j = await r.json();
  live = new Map((j.data || []).filter((t) => t.name.startsWith("ops_")).map((t) => [t.name, t]));
} catch {
  live = null;
}
for (const def of OPS_TEMPLATE_SET) {
  const comps = metaComponents(def, { headerHandle: "h" });
  const body = comps.find((c) => c.type === "BODY");
  check(placeholders(body.text) === def.example.length, `${def.key}: example has one value per {{n}}`);
  if (!live) continue;
  const shared = live.get(def.key);
  if (!shared) {
    check(def.key === "ops_channel_switch", `${def.key}: new in Phase 8 (not on the shared number)`);
    continue;
  }
  const sBody = shared.components.find((c) => c.type === "BODY");
  const sButtons = shared.components.find((c) => c.type === "BUTTONS")?.buttons || [];
  check(placeholders(sBody.text) === placeholders(body.text), `${def.key}: same number of values as on the shared number`);
  check(sButtons.length === (def.buttons || []).length, `${def.key}: same number of buttons as on the shared number`);
  check(
    !!shared.components.find((c) => c.type === "HEADER") === (def.header === "IMAGE"),
    `${def.key}: same header as on the shared number`,
  );
}

// ── Part 2 ────────────────────────────────────────────────────────────────
const A = process.env.OPS_TEST_OWNER_A;
const B = process.env.OPS_TEST_OWNER_B;
const probe = await supabase.from("ops_channels").select("channel_id").limit(1);
if (probe.error || !A || !B || A === B) {
  console.log(
    `\n— Part 2 skipped: ${probe.error ? "run migrations/phase8_channels.sql first" : "set OPS_TEST_OWNER_A and OPS_TEST_OWNER_B"} —`,
  );
  console.log(failed ? `\n${failed} FAILED` : "\nAll checks passed.");
  process.exit(failed ? 1 : 0);
}

console.log("\n— Part 2: two businesses on their own numbers —");
const { isAssistantMessage } = await import("../controllers/whatsappController.js");
const notify = await import("../services/ops/opsNotifyService.js");

const X = "919800000077"; // one person, in both businesses
const CUSTOMER = "919800000078";
const made = { channels: [], links: [] };

const existing = await supabase.from("ops_channels").select("owner_user_id").in("owner_user_id", [A, B]);
if (existing.data?.length) {
  console.log("A test owner already has a channel row; not touching it. Part 2 skipped.");
  process.exit(failed ? 1 : 0);
}
const { data: accA } = await supabase
  .from("whatsapp_accounts")
  .select("wa_id")
  .eq("user_id", A)
  .maybeSingle();

async function makeChannel(owner, pnid, shares, accountId = null) {
  const { data, error } = await supabase
    .from("ops_channels")
    .insert({
      owner_user_id: owner,
      mode: "own",
      phone_number_id: pnid,
      display_number: "91980000" + pnid.slice(-4),
      shares_customer_number: shares,
      status: "live",
      wa_account_id: accountId,
    })
    .select("*")
    .single();
  if (error) throw error;
  made.channels.push(data.channel_id);
  return data;
}
async function makeLink(channel_id, wa_id, user_id, role = "owner") {
  const { data, error } = await supabase
    .from("samvaadik_wa_links")
    .insert({ channel_id, wa_id, user_id, role, status: "active" })
    .select("link_id")
    .single();
  if (error) throw error;
  made.links.push(data.link_id);
  return data;
}

try {
  const rowA = await makeChannel(A, "test-pnid-a-0001", false, accA?.wa_id || null); // 2a
  const rowB = await makeChannel(B, "test-pnid-b-0002", true); // 2b
  ch.forgetChannel(A);
  ch.forgetChannel(B);
  const chA = await ch.channelForInbound("test-pnid-a-0001");
  const chB = await ch.channelForInbound("test-pnid-b-0002");
  check(chA?.channel_id === rowA.channel_id && chB?.channel_id === rowB.channel_id, "the receiving number picks the business's channel");
  check((await ch.channelForInbound("test-pnid-unknown")) === null, "an unknown number = normal customer handling");

  await makeLink(rowA.channel_id, X, A);
  let second = true;
  try {
    await makeLink(rowB.channel_id, X, B);
  } catch {
    second = false;
  }
  check(second, "the same person can be linked on A's number and on B's number");

  const inA = await ch.runWithChannel(chA, () => wa.getLinkByWaId(X));
  const inB = await ch.runWithChannel(chB, () => wa.getLinkByWaId(X));
  check(inA?.user_id === A && inB?.user_id === B, "recognised as A's on A's number and as B's on B's number");
  check((await wa.getLinkByWaId(X)) === null, "not linked on the shared number (shared-mode lookups unchanged)");

  const msg = (from, body = "hello") => ({ from, type: "text", text: { body } });
  check(await isAssistantMessage(chA, msg(CUSTOMER)), "team-only number (2a): every message goes to the team assistant");
  check(await isAssistantMessage(chB, msg(X)), "same-as-customers number (2b): a team member goes to the team assistant");
  check(!(await isAssistantMessage(chB, msg(CUSTOMER))), "same-as-customers number (2b): a customer goes on to the chatbot");

  if (!accA) {
    console.log("SKIP  outbox checks: test owner A has no connected WhatsApp account");
  } else {
    ch.forgetChannel(A);
    const team = await ch.getTeamChannel(A);
    check(team.channel_id === rowA.channel_id, "A's team uses A's own number");

    const r = await notify.reachNumber(
      X,
      { template: { name: "ops_reminder", params: ["Ravi", "Test", "check the outbox"] } },
      { owner_user_id: A, urgent: true },
    );
    check(r.ok && r.via === "outbox", "template not approved on A's number yet: the message waits in the outbox");
    const { data: waiting } = await supabase
      .from("ops_outbox")
      .select("outbox_id, status")
      .eq("owner_user_id", A)
      .eq("wa_id", X);
    check(waiting?.length === 1 && waiting[0].status === "waiting", "one outbox row, waiting");
    const told = await supabase.from("ops_channels").select("owner_told_at").eq("channel_id", rowA.channel_id).single();
    check(!!told.data?.owner_told_at, "the owner was told (once)");
    await notify.reachNumber(
      X,
      { template: { name: "ops_reminder", params: ["Ravi", "Test", "second one"] } },
      { owner_user_id: A, urgent: true },
    );
    const told2 = await supabase.from("ops_channels").select("owner_told_at").eq("channel_id", rowA.channel_id).single();
    check(told2.data?.owner_told_at === told.data?.owner_told_at, "...and not again for the next waiting message");

    await supabase.from("ops_template_registry").insert({
      owner_user_id: A,
      channel_id: rowA.channel_id,
      template_key: "ops_reminder",
      name: "ops_reminder",
      status: "approved",
    });
    // what Meta's approval webhook does (also clears the 30-second status cache)
    const { recomputeChannel } = await import("../services/ops/opsTemplateRegistryService.js");
    await recomputeChannel(rowA.channel_id);
    const before = out.length;
    const flushed = await notify.flushOutbox();
    console.log("      flush:", JSON.stringify(flushed));
    check(flushed.sent >= 2, "once approved, the waiting messages are sent");
    check(out.slice(before).every((m) => m.channel_id === rowA.channel_id), "...from A's own number");
    const { data: sends } = await supabase
      .from("ops_template_sends")
      .select("status, channel_id")
      .eq("owner_user_id", A)
      .eq("wa_id", X);
    check(sends?.length >= 2 && sends.every((s) => s.status === "not_billable"), "own number: no Meta fee charged");
  }
} catch (err) {
  check(false, `part 2 crashed: ${err.message}`);
} finally {
  await supabase.from("ops_template_sends").delete().eq("wa_id", X);
  await supabase.from("ops_outbox").delete().eq("wa_id", X);
  await supabase.from("ops_msg_counters").delete().eq("wa_id", X);
  for (const id of made.channels) {
    await supabase.from("ops_template_registry").delete().eq("channel_id", id);
  }
  for (const id of made.links) {
    await supabase.from("samvaadik_wa_sessions").delete().eq("link_id", id);
    await supabase.from("samvaadik_wa_links").delete().eq("link_id", id);
  }
  for (const id of made.channels) await supabase.from("ops_channels").delete().eq("channel_id", id);
  console.log("(test rows removed)");
}

console.log(failed ? `\n${failed} FAILED` : "\nAll checks passed.");
process.exit(failed ? 1 : 0);
