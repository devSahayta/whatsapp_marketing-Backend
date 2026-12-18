// services/ops/opsEscalationService.js
//
// Team (Operations Assistant) – Phase 2: AUTOMATIC overdue escalation. This
// is different from the EXISTING manual escalation (an ops_reminders row
// with kind "escalation", set only when someone explicitly asks "remind
// Ravi at 5, tell me if he hasn't done it by 5:30" — see
// opsReminderService.js's deliverEscalation). This one runs for EVERY open
// task that has a due date, whether or not anyone asked to be told, as a
// ladder of up to three nudges, each sent at most once per task:
//
//   rung 1 (staff)   – the assignee, as soon as the task is seen overdue
//   rung 2 (manager) – whoever assigned it, if they're an active manager,
//                      once ops_settings.escalation_manager_after_minutes
//                      has passed since the due time
//   rung 3 (owner)   – the owner, once
//                      ops_settings.escalation_owner_after_minutes has passed
//
// Each rung is "claimed" with an insert into ops_task_escalations, which has
// a UNIQUE(task_id, rung) constraint — so if the cron overlaps itself or
// restarts mid-sweep, the duplicate insert fails harmlessly (Postgres error
// 23505, the same pattern already used in opsService.js for a duplicate
// staff number) and that rung is simply skipped, never sent twice.
//
// Rungs 2 and 3 reuse the ops_task_escalation Meta template that is ALREADY
// approved and already wired into the manual escalation path above, and
// rung 1 reuses the ops_reminder template — so this feature needs no new
// WhatsApp template submission.
//
// No AI is used here, so nothing is charged to the owner's credits.

import { supabase } from "../../config/supabase.js";
import { isOpsKilled } from "./opsSettingsService.js";
import { isFeatureOn } from "./opsFeatureService.js";
import { getStaffById, getBusinessName } from "./opsService.js";
import { dueLabel } from "./opsTaskService.js";
import { reachStaff, reachOwner, firstName } from "./opsNotifyService.js";

const DEFAULT_MANAGER_GAP_MIN = 30;
const DEFAULT_OWNER_GAP_MIN = 120;
// Overdue tasks scanned per tick. Generous for this scale; raise later if needed.
const SWEEP_LIMIT = 300;

const RUNG = { STAFF: 1, MANAGER: 2, OWNER: 3 };

/** Tries to claim a rung for a task. Returns true only if this call may send it. */
async function claimRung(task_id, owner_user_id, rung) {
  const { error } = await supabase
    .from("ops_task_escalations")
    .insert({ task_id, owner_user_id, rung, status: "pending" });
  if (!error) return true;
  if (error.code === "23505") return false; // already claimed
  throw error;
}

async function finishRung(task_id, rung, outcome) {
  const patch = outcome.ok
    ? { status: "sent", sent_at: new Date().toISOString() }
    : {
        status: outcome.skip ? "skipped" : "failed",
        last_error: String(outcome.error || outcome.skip || "").slice(0, 300),
      };
  const { error } = await supabase
    .from("ops_task_escalations")
    .update(patch)
    .eq("task_id", task_id)
    .eq("rung", rung);
  if (error) console.error("[OpsEscalation] could not record outcome:", error);
}

async function stillOpen(task_id) {
  const { data } = await supabase
    .from("ops_tasks")
    .select("status")
    .eq("task_id", task_id)
    .maybeSingle();
  return !!data && ["open", "in_progress"].includes(data.status);
}

async function sendStaffRung(task, staff, business) {
  const text = `Hi ${firstName(staff.name)}, *${task.title}* is now overdue (was due ${dueLabel(task.due_at)}). Please finish it or send me an update.`;
  const r = await reachStaff(staff, {
    text,
    template: {
      name: "ops_reminder",
      params: [firstName(staff.name), business, `${task.title} is now overdue`],
    },
  });
  return r.ok ? { ok: true } : { error: r.error };
}

async function sendLadderRung({
  task,
  staff,
  owner_user_id,
  business,
  recipient,
  isOwner,
}) {
  const dueWhen = task.due_at ? dueLabel(task.due_at) : "no fixed time";
  const text = `${staff.name} hasn't finished *${task.title}* yet (due ${dueWhen}).\n\nYou may want to check with them.`;
  const paramsFor = (name) => [name, staff.name, task.title, dueWhen];
  if (isOwner) {
    // Phase 6: escalations to a manager / the owner are urgent (not held
    // by quiet hours or the daily cap).
    const r = await reachOwner(
      owner_user_id,
      {
        text,
        template: { name: "ops_task_escalation", params: paramsFor("there") },
      },
      { urgent: true },
    );
    return r.ok ? { ok: true } : { error: r.error };
  }
  const r = await reachStaff(
    recipient,
    {
      text,
      template: {
        name: "ops_task_escalation",
        params: paramsFor(firstName(recipient.name)),
      },
    },
    { urgent: true },
  );
  return r.ok ? { ok: true } : { error: r.error };
}

/**
 * Scans open/in-progress tasks with a past due date, for every business
 * with the Team feature on, and sends whichever rung is next due for each.
 */
export async function runOverdueEscalationSweep({ now = new Date() } = {}) {
  if (isOpsKilled()) return { skipped: "kill switch on" };

  const { data: settings, error: setErr } = await supabase
    .from("ops_settings")
    .select(
      "owner_user_id, escalation_manager_after_minutes, escalation_owner_after_minutes",
    )
    .eq("enabled", true);
  if (setErr) throw setErr;
  // Phase 6: only businesses with "Overdue follow-ups" switched on.
  const on = [];
  for (const s of settings || []) {
    try {
      if (await isFeatureOn(s.owner_user_id, "escalation")) on.push(s);
    } catch (err) {
      console.error("[OpsEscalation] feature check failed:", err.message);
    }
  }
  settings.splice(0, settings.length, ...on);
  if (!settings?.length) return { escalated: 0, failed: 0 };

  const ownerIds = settings.map((s) => s.owner_user_id);
  const gapsByOwner = new Map(
    settings.map((s) => [
      s.owner_user_id,
      {
        manager: s.escalation_manager_after_minutes ?? DEFAULT_MANAGER_GAP_MIN,
        owner: s.escalation_owner_after_minutes ?? DEFAULT_OWNER_GAP_MIN,
      },
    ]),
  );

  const { data: tasks, error } = await supabase
    .from("ops_tasks")
    .select(
      "task_id, owner_user_id, title, details, assigned_to, created_by, due_at, status",
    )
    .in("owner_user_id", ownerIds)
    .in("status", ["open", "in_progress"])
    .not("due_at", "is", null)
    .lt("due_at", now.toISOString())
    .limit(SWEEP_LIMIT);
  if (error) throw error;

  let escalated = 0;
  let failed = 0;
  const businessNameCache = new Map();
  const businessNameFor = async (id) => {
    if (!businessNameCache.has(id))
      businessNameCache.set(id, await getBusinessName(id));
    return businessNameCache.get(id);
  };

  for (const task of tasks || []) {
    try {
      const overdueMinutes = Math.floor(
        (now.getTime() - new Date(task.due_at).getTime()) / 60000,
      );
      const gaps = gapsByOwner.get(task.owner_user_id) || {
        manager: DEFAULT_MANAGER_GAP_MIN,
        owner: DEFAULT_OWNER_GAP_MIN,
      };
      const staff = await getStaffById(task.assigned_to);
      if (!staff || staff.status !== "active") continue; // nobody to notify about
      const business = await businessNameFor(task.owner_user_id);

      // Rung 1: the assignee, as soon as it's seen overdue.
      if (await claimRung(task.task_id, task.owner_user_id, RUNG.STAFF)) {
        if (!(await stillOpen(task.task_id))) {
          await finishRung(task.task_id, RUNG.STAFF, { skip: "task closed" });
        } else {
          const outcome = await sendStaffRung(task, staff, business);
          await finishRung(task.task_id, RUNG.STAFF, outcome);
          outcome.ok ? escalated++ : failed++;
        }
      }

      // Rung 2: whoever assigned it, if they're an active manager other
      // than the assignee themselves, once the manager gap has passed.
      if (overdueMinutes >= gaps.manager) {
        if (await claimRung(task.task_id, task.owner_user_id, RUNG.MANAGER)) {
          if (!(await stillOpen(task.task_id))) {
            await finishRung(task.task_id, RUNG.MANAGER, {
              skip: "task closed",
            });
          } else {
            const manager = task.created_by
              ? await getStaffById(task.created_by)
              : null;
            const eligible =
              manager &&
              manager.role === "manager" &&
              manager.status === "active" &&
              manager.staff_id !== staff.staff_id;
            if (eligible) {
              const outcome = await sendLadderRung({
                task,
                staff,
                owner_user_id: task.owner_user_id,
                business,
                recipient: manager,
                isOwner: false,
              });
              await finishRung(task.task_id, RUNG.MANAGER, outcome);
              outcome.ok ? escalated++ : failed++;
            } else {
              await finishRung(task.task_id, RUNG.MANAGER, {
                skip: "no active manager to notify",
              });
            }
          }
        }
      }

      // Rung 3: the owner, once the owner gap has passed.
      if (overdueMinutes >= gaps.owner) {
        if (await claimRung(task.task_id, task.owner_user_id, RUNG.OWNER)) {
          if (!(await stillOpen(task.task_id))) {
            await finishRung(task.task_id, RUNG.OWNER, { skip: "task closed" });
          } else {
            const outcome = await sendLadderRung({
              task,
              staff,
              owner_user_id: task.owner_user_id,
              business,
              recipient: null,
              isOwner: true,
            });
            await finishRung(task.task_id, RUNG.OWNER, outcome);
            outcome.ok ? escalated++ : failed++;
          }
        }
      }
    } catch (err) {
      failed++;
      console.error(`[OpsEscalation] task ${task.task_id} failed:`, err);
    }
  }
  return { escalated, failed };
}
