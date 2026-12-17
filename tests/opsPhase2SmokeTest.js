// tests/opsPhase2SmokeTest.js
//
// Manual smoke test for Phase 2 (recurring tasks + checklists), in the same
// style as the scheduler repo's testDigest.js: a plain script you run by
// hand against your real (or staging) Supabase, not a mocked unit test.
//
// It only ever touches rows IT creates (deleted again at the end), and
// never writes to ops_tasks, ops_staff or anything else that already
// exists — so it's safe to run against the same database your backend uses.
//
// Run:
//   OPS_TEST_OWNER_USER_ID=<a real user_id with the Team feature on> \
//   OPS_TEST_STAFF_ID=<an ACTIVE ops_staff.staff_id for that owner> \
//   node tests/opsPhase2SmokeTest.js
//
// Needs the same .env as the rest of the backend (SUPABASE_URL,
// SUPABASE_SERVICE_ROLE_KEY, ...).

import dotenv from "dotenv";
dotenv.config();

const OWNER = process.env.OPS_TEST_OWNER_USER_ID;
const STAFF_ID = process.env.OPS_TEST_STAFF_ID;

if (!OWNER || !STAFF_ID) {
  console.error(
    "Set OPS_TEST_OWNER_USER_ID and OPS_TEST_STAFF_ID (an existing, ACTIVE staff member for that owner) before running this.",
  );
  process.exit(1);
}
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error("Supabase credentials missing in .env");
  process.exit(1);
}

const { supabase } = await import("../config/supabase.js");
const { getStaffById } = await import("../services/ops/opsService.js");
const recurringSvc = await import("../services/ops/opsRecurringTaskService.js");
const checklistSvc = await import("../services/ops/opsChecklistService.js");

let passed = 0;
let failed = 0;
function ok(label, cond) {
  if (cond) {
    console.log(`  ✅ ${label}`);
    passed++;
  } else {
    console.log(`  ❌ ${label}`);
    failed++;
  }
}

console.log("════════════════════════════════════════");
console.log("🧪 Ops Phase 2 smoke test");
console.log("════════════════════════════════════════");

const staff = await getStaffById(STAFF_ID);
if (!staff || staff.owner_user_id !== OWNER || staff.status !== "active") {
  console.error(
    "OPS_TEST_STAFF_ID is not an active staff member for OPS_TEST_OWNER_USER_ID. Stopping.",
  );
  process.exit(1);
}
console.log(`Using staff: ${staff.name} (${staff.role})\n`);

const createdRecurringIds = [];
const createdChecklistIds = [];

try {
  // ── Recurring tasks ─────────────────────────────────────────────────
  console.log("Recurring tasks:");
  const title = `__smoke_test_recurring_${Date.now()}`;
  const { recurring } = await recurringSvc.createRecurringTask(OWNER, {
    title,
    assignee: staff,
    priority: "normal",
    time: "09:00",
    days: [1, 2, 3, 4, 5],
  });
  createdRecurringIds.push(recurring.recurring_id);
  ok("created a recurring task", !!recurring.recurring_id);
  ok(
    "days label reads 'Mon, Tue, Wed, Thu, Fri'",
    recurring.days === "Mon, Tue, Wed, Thu, Fri",
  );

  const { duplicate } = await recurringSvc.createRecurringTask(OWNER, {
    title,
    assignee: staff,
    time: "09:00",
  });
  ok(
    "creating the exact same recurring task again is a no-op (duplicate guard)",
    duplicate === true,
  );

  const list = await recurringSvc.listRecurringTasks(OWNER, {
    assignedTo: staff.staff_id,
  });
  ok(
    "it shows up in the list",
    list.some((r) => r.recurring_id === recurring.recurring_id),
  );

  const resolved = await recurringSvc.resolveRecurringTask(OWNER, title);
  ok(
    "can be found again by title",
    resolved.recurring?.recurring_id === recurring.recurring_id,
  );

  const paused = await recurringSvc.setRecurringStatus(
    OWNER,
    resolved.recurring,
    "paused",
  );
  ok("can be paused", paused.status === "paused");

  let badTime = false;
  try {
    await recurringSvc.createRecurringTask(OWNER, {
      title: "x",
      assignee: staff,
      time: "9am",
    });
  } catch {
    badTime = true;
  }
  ok("rejects a bad time format", badTime);

  // ── Checklists ──────────────────────────────────────────────────────
  console.log("\nChecklists:");
  const name = `__smoke_test_checklist_${Date.now()}`;
  const { checklist } = await checklistSvc.createChecklist(OWNER, {
    name,
    steps: ["Unlock the shutter", "Turn on the lights", "Check the fridge"],
  });
  createdChecklistIds.push(checklist.checklist_id);
  ok("created a checklist with 3 steps", checklist.step_count === 3);

  const { checklist: updated, replaced } = await checklistSvc.createChecklist(
    OWNER,
    {
      name,
      steps: ["Unlock", "Lights", "Fridge", "Music on"],
    },
  );
  ok(
    "creating one with the same name replaces its steps instead of duplicating",
    replaced === true && updated.step_count === 4,
  );

  const found = await checklistSvc.resolveChecklist(OWNER, name);
  ok(
    "can be found again by name",
    found.checklist?.checklist_id === checklist.checklist_id,
  );

  let tooFewSteps = false;
  try {
    await checklistSvc.createChecklist(OWNER, {
      name: "y",
      steps: ["only one"],
    });
  } catch {
    tooFewSteps = true;
  }
  ok("rejects a checklist with fewer than 2 steps", tooFewSteps);

  // ── Checklist run (needs a real task row, so we make and remove one) ──
  console.log("\nChecklist run:");
  const { data: tempTask, error: taskErr } = await supabase
    .from("ops_tasks")
    .insert({
      owner_user_id: OWNER,
      title: `__smoke_test_task_${Date.now()}`,
      assigned_to: staff.staff_id,
      status: "open",
    })
    .select("task_id")
    .single();
  if (taskErr) throw taskErr;

  const firstStep = await checklistSvc.startChecklistRun(OWNER, {
    task_id: tempTask.task_id,
    checklist: updated,
    staff_id: staff.staff_id,
  });
  ok("starting a run returns the first step's text", firstStep === "Unlock");

  const active = await checklistSvc.activeRunForStaff(OWNER, staff.staff_id);
  ok(
    "the run shows as this person's active run",
    active?.run?.task_id === tempTask.task_id,
  );

  let outcome = await checklistSvc.advanceChecklistRun(active.run.run_id, {
    stepIndex: 0,
    result: "done",
  });
  ok(
    "advancing step 1 returns step 2",
    outcome?.next_step === "Lights" && outcome.step_number === 2,
  );

  outcome = await checklistSvc.advanceChecklistRun(active.run.run_id, {
    stepIndex: 0,
    result: "done",
  });
  ok(
    "replaying step 1 again (stale) is ignored, not double-counted",
    outcome === null,
  );

  await checklistSvc.advanceChecklistRun(active.run.run_id, {
    stepIndex: 1,
    result: "skip",
  });
  outcome = await checklistSvc.advanceChecklistRun(active.run.run_id, {
    stepIndex: 2,
    result: "done",
  });
  ok("the 4th and last step finishes the run", outcome?.finished === true);

  const afterFinish = await checklistSvc.activeRunForStaff(
    OWNER,
    staff.staff_id,
  );
  ok("no active run remains once finished", afterFinish === null);

  // Clean up the temp task + its run.
  await supabase
    .from("ops_checklist_runs")
    .delete()
    .eq("task_id", tempTask.task_id);
  await supabase.from("ops_tasks").delete().eq("task_id", tempTask.task_id);
} catch (err) {
  console.error("\n❌ Smoke test crashed:", err);
  failed++;
} finally {
  // Clean up everything this script created. Nothing else is touched.
  for (const id of createdRecurringIds) {
    await supabase.from("ops_recurring_tasks").delete().eq("recurring_id", id);
  }
  for (const id of createdChecklistIds) {
    await supabase.from("ops_checklists").delete().eq("checklist_id", id);
  }
}

console.log("\n════════════════════════════════════════");
console.log(`${passed} passed, ${failed} failed`);
console.log("════════════════════════════════════════");
process.exit(failed ? 1 : 0);