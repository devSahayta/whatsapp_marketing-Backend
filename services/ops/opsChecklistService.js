// services/ops/opsChecklistService.js
//
// Team (Operations Assistant) – Phase 2: checklists. A checklist is a
// reusable, named list of steps (an opening routine, a closing routine, a
// stock count). Attaching one to a task (see ops_assign_task's `checklist`
// input in agents/opsTools.js) starts a "run": the person is sent one step
// at a time and replies *done* or *skip* to move to the next one.
//
// Advancing a step is handled in controllers/opsAssistantController.js
// (checklistStepReply, checked before the normal AI turn) directly from the
// database — never through the AI — so it costs nothing and can never be
// confused with the free-form chat. It also can't collide with the existing
// "done 2" / "2 done" fast-reply command (services/ops/opsFastReplyService.js):
// that command's regex always requires a number, while a checklist step
// reply is always the bare word "done" or "skip".

import { supabase } from "../../config/supabase.js";
import { OpsInputError } from "./opsTaskService.js";

const NAME_MIN = 2;
const NAME_MAX = 100;
const STEP_MAX = 200;
const STEPS_MIN = 2;
const STEPS_MAX = 20;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

function cleanSteps(raw) {
  const arr = Array.isArray(raw) ? raw : [];
  const steps = arr
    .map((s) =>
      String(s || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, STEP_MAX),
    )
    .filter(Boolean);
  if (steps.length < STEPS_MIN) {
    throw new OpsInputError(`A checklist needs at least ${STEPS_MIN} steps.`);
  }
  if (steps.length > STEPS_MAX) {
    throw new OpsInputError(`A checklist can have at most ${STEPS_MAX} steps.`);
  }
  return steps;
}

function shapeChecklist(c) {
  return {
    checklist_id: c.checklist_id,
    name: c.name,
    steps: c.steps || [],
    step_count: (c.steps || []).length,
  };
}

export async function createChecklist(
  owner_user_id,
  { name, steps, createdBy = null },
) {
  const cleanName = String(name || "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleanName.length < NAME_MIN) {
    throw new OpsInputError("The checklist needs a short name.");
  }
  const cleanedSteps = cleanSteps(steps);

  const { data: existing, error: exErr } = await supabase
    .from("ops_checklists")
    .select("*")
    .eq("owner_user_id", owner_user_id);
  if (exErr) throw exErr;
  const dup = (existing || []).find((c) => norm(c.name) === norm(cleanName));
  if (dup) {
    // A checklist with this name already exists: update its steps instead
    // of creating a confusing second copy with the same name.
    const { data, error } = await supabase
      .from("ops_checklists")
      .update({ steps: cleanedSteps, updated_at: new Date().toISOString() })
      .eq("checklist_id", dup.checklist_id)
      .select("*")
      .single();
    if (error) throw error;
    return { checklist: shapeChecklist(data), replaced: true };
  }

  const { data, error } = await supabase
    .from("ops_checklists")
    .insert({
      owner_user_id,
      name: cleanName.slice(0, NAME_MAX),
      steps: cleanedSteps,
      created_by: createdBy,
    })
    .select("*")
    .single();
  if (error) throw error;
  return { checklist: shapeChecklist(data) };
}

export async function listChecklists(owner_user_id) {
  const { data, error } = await supabase
    .from("ops_checklists")
    .select("*")
    .eq("owner_user_id", owner_user_id)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return (data || []).map(shapeChecklist);
}

/** Finds ONE checklist by id or (part of) its name. Returns the raw row. */
export async function resolveChecklist(owner_user_id, ref) {
  const key = String(ref || "").trim();
  if (!key) return { error: "Which checklist do you mean?" };
  const base = () =>
    supabase
      .from("ops_checklists")
      .select("*")
      .eq("owner_user_id", owner_user_id);
  if (UUID_RE.test(key)) {
    const { data, error } = await base().eq("checklist_id", key).maybeSingle();
    if (error) throw error;
    return data
      ? { checklist: data }
      : { error: "I couldn't find that checklist." };
  }
  const { data, error } = await base();
  if (error) throw error;
  const rows = data || [];
  const k = norm(key);
  let hits = rows.filter((c) => norm(c.name) === k);
  if (!hits.length) hits = rows.filter((c) => norm(c.name).includes(k));
  if (hits.length === 1) return { checklist: hits[0] };
  if (hits.length > 1) {
    return {
      error: "More than one checklist matches that name. Ask which one.",
      candidates: hits.slice(0, 5).map(shapeChecklist),
    };
  }
  return {
    error: `I couldn't find a checklist called "${ref}". Use ops_list_checklists to see what's there.`,
  };
}

// ── Runs (at most one active run per task) ────────────────────────────────

/**
 * Starts a run for a task and returns the first step's text, or null if the
 * checklist somehow has no steps, or a run already exists for this task.
 */
export async function startChecklistRun(
  owner_user_id,
  { task_id, checklist, staff_id },
) {
  const steps = checklist.steps || [];
  if (!steps.length) return null;
  const { error } = await supabase.from("ops_checklist_runs").insert({
    owner_user_id,
    task_id,
    checklist_id: checklist.checklist_id,
    staff_id,
    step_index: 0,
  });
  if (error) {
    if (error.code === "23505") return null; // a run already exists for this task
    throw error;
  }
  return steps[0];
}

/** The active checklist run for this person (at most one at a time), or null. */
export async function activeRunForStaff(owner_user_id, staff_id) {
  const { data: run, error } = await supabase
    .from("ops_checklist_runs")
    .select("*")
    .eq("owner_user_id", owner_user_id)
    .eq("staff_id", staff_id)
    .eq("status", "active")
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!run) return null;

  const { data: checklist, error: cErr } = await supabase
    .from("ops_checklists")
    .select("name, steps")
    .eq("checklist_id", run.checklist_id)
    .maybeSingle();
  if (cErr) throw cErr;
  const { data: task, error: tErr } = await supabase
    .from("ops_tasks")
    .select("title")
    .eq("task_id", run.task_id)
    .maybeSingle();
  if (tErr) throw tErr;
  return { run, checklist, task };
}

/**
 * Records "done" or "skip" for the step at stepIndex and moves to the next
 * one. Returns null if the run has already moved on (stale reply — two
 * replies arriving at once, or the browser/WhatsApp retried a delivery), so
 * the caller can fall through instead of acting twice.
 */
export async function advanceChecklistRun(run_id, { stepIndex, result }) {
  const { data: checklist, error: cErr } = await supabase
    .from("ops_checklist_runs")
    .select("checklist_id, step_results")
    .eq("run_id", run_id)
    .eq("status", "active")
    .eq("step_index", stepIndex)
    .maybeSingle();
  if (cErr) throw cErr;
  if (!checklist) return null;

  const { data: steps, error: sErr } = await supabase
    .from("ops_checklists")
    .select("steps")
    .eq("checklist_id", checklist.checklist_id)
    .maybeSingle();
  if (sErr) throw sErr;
  const stepList = steps?.steps || [];

  const results = [
    ...(checklist.step_results || []),
    { step_index: stepIndex, result, at: new Date().toISOString() },
  ];
  const nextIndex = stepIndex + 1;
  const finished = nextIndex >= stepList.length;

  const { data: updated, error: updErr } = await supabase
    .from("ops_checklist_runs")
    .update({
      step_index: nextIndex,
      step_results: results,
      status: finished ? "completed" : "active",
      updated_at: new Date().toISOString(),
    })
    .eq("run_id", run_id)
    .eq("step_index", stepIndex) // optimistic lock: only move on once per step
    .select("run_id");
  if (updErr) throw updErr;
  if (!updated || !updated.length) return null; // someone else already advanced it

  return finished
    ? { finished: true, step_count: stepList.length }
    : {
        next_step: stepList[nextIndex],
        step_number: nextIndex + 1,
        step_count: stepList.length,
      };
}
