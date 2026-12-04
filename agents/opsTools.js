// agents/opsTools.js
//
// The tools the Team assistant may use. WHO is acting is decided by the
// server (from the WhatsApp number) and passed in as `ctx`; the AI can never
// choose the business, the person or the role. Each role gets its own list,
// and the executor re-checks it, so a tool that was not offered cannot run
// even if the AI asks for it.
//
//   staff    : see their own tasks, log work updates, mark their tasks done
//   manager  : all of the above + assign tasks, see team tasks and updates
//   owner    : (through the main assistant) assign, see team tasks/updates,
//              change any task. Owners have no tasks or updates of their own.

import {
  OpsInputError,
  PRIORITIES,
  createTask,
  listTasks,
  listActiveStaff,
  matchStaffByName,
  resolveTask,
  setTaskStatus,
  addUpdate,
  listUpdates,
  notifyStaffMember,
  notifyTaskCreator,
  formatIst,
  dueLabel,
} from "../services/opsTaskService.js";

const TASK_REF = {
  type: "string",
  description:
    "The task: a few words of its title, or its task_id from a list. Never invent an id.",
};

const DEFS = {
  ops_my_tasks: {
    name: "ops_my_tasks",
    description:
      "List the tasks assigned to the person you are talking to. By default only unfinished ones.",
    input_schema: {
      type: "object",
      properties: {
        include_done: {
          type: "boolean",
          description: "Also include finished tasks. Default false.",
        },
      },
      required: [],
    },
  },
  ops_log_update: {
    name: "ops_log_update",
    description:
      "Save a work update the person just described (what they did, progress), or a blocker (something stopping them). Call this whenever they report work.",
    input_schema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description:
            "The update in clear words, in the person's own meaning. Do not add facts they did not say.",
        },
        kind: {
          type: "string",
          enum: ["update", "blocker"],
          description: "blocker = something is stopping or delaying the work.",
        },
        task: {
          ...TASK_REF,
          description: "Optional: the task this update is about.",
        },
      },
      required: ["text"],
    },
  },
  ops_update_task: {
    name: "ops_update_task",
    description:
      "Change a task's status. Staff can set in_progress or done on their own tasks. Managers and owners can also set cancelled or open on any task.",
    input_schema: {
      type: "object",
      properties: {
        task: TASK_REF,
        status: {
          type: "string",
          enum: ["open", "in_progress", "done", "cancelled"],
        },
      },
      required: ["task", "status"],
    },
  },
  ops_list_staff: {
    name: "ops_list_staff",
    description:
      "List the team members who can be given tasks (names and roles).",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  ops_assign_task: {
    name: "ops_assign_task",
    description:
      "Give a task to a team member. The person is told on WhatsApp if they can be reached. Only call it when the request clearly names who and what.",
    input_schema: {
      type: "object",
      properties: {
        assignee: {
          type: "string",
          description: "The team member's name (or first name).",
        },
        title: { type: "string", description: "Short task title." },
        details: { type: "string", description: "Optional extra detail." },
        due: {
          type: "string",
          description:
            "Optional deadline as ISO 8601 with the IST offset, e.g. 2026-12-04T17:00:00+05:30, or a date YYYY-MM-DD. Work it out from the current time given to you.",
        },
        priority: { type: "string", enum: PRIORITIES },
      },
      required: ["assignee", "title"],
    },
  },
  ops_team_tasks: {
    name: "ops_team_tasks",
    description:
      "List the team's tasks, optionally for one person. By default only unfinished ones.",
    input_schema: {
      type: "object",
      properties: {
        assignee: {
          type: "string",
          description: "Optional: a team member's name.",
        },
        include_done: { type: "boolean" },
      },
      required: [],
    },
  },
  ops_team_updates: {
    name: "ops_team_updates",
    description:
      "Read the work updates and blockers the team sent recently, optionally for one person.",
    input_schema: {
      type: "object",
      properties: {
        person: {
          type: "string",
          description: "Optional: a team member's name.",
        },
        days: {
          type: "integer",
          description:
            "How many days back, 1 to 7. Default 1 (today and yesterday's last 24 hours).",
        },
      },
      required: [],
    },
  },
};

const BY_ROLE = {
  staff: ["ops_my_tasks", "ops_log_update", "ops_update_task"],
  manager: [
    "ops_my_tasks",
    "ops_log_update",
    "ops_update_task",
    "ops_list_staff",
    "ops_assign_task",
    "ops_team_tasks",
    "ops_team_updates",
  ],
  owner: [
    "ops_update_task",
    "ops_list_staff",
    "ops_assign_task",
    "ops_team_tasks",
    "ops_team_updates",
  ],
};

export function opsToolNamesFor(role) {
  return BY_ROLE[role] || [];
}

export function opsToolsFor(role) {
  return opsToolNamesFor(role).map((n) => DEFS[n]);
}

const isPrivileged = (role) => role === "manager" || role === "owner";

function pickStaff(list, query) {
  const m = matchStaffByName(list, query);
  if (m.staff) return { staff: m.staff };
  if (m.ambiguous) {
    return {
      error: "More than one person matches that name. Ask which one.",
      candidates: m.ambiguous.map((s) => s.name),
    };
  }
  return {
    error:
      "I couldn't find that team member. Use ops_list_staff to see who is on the team.",
  };
}

/**
 * ctx = { owner_user_id, actor: { staff_id|null, role, name } }
 * Returns a plain object the AI reads. Errors are returned, never thrown, so
 * the AI can explain them kindly.
 */
export async function executeOpsTool(name, input = {}, ctx) {
  const { owner_user_id, actor } = ctx;
  if (!opsToolNamesFor(actor.role).includes(name)) {
    return { error: "That action isn't available to you." };
  }
  try {
    switch (name) {
      case "ops_my_tasks": {
        const statuses = input.include_done
          ? ["open", "in_progress", "done"]
          : ["open", "in_progress"];
        const tasks = await listTasks(owner_user_id, {
          assignedTo: actor.staff_id,
          statuses,
        });
        return { tasks, count: tasks.length };
      }

      case "ops_log_update": {
        let task_id = null;
        if (input.task) {
          const r = await resolveTask(owner_user_id, input.task, {
            onlyAssignedTo: actor.staff_id,
          });
          if (r.error) return r;
          task_id = r.task.task_id;
        }
        const u = await addUpdate(owner_user_id, {
          staff_id: actor.staff_id,
          text: input.text,
          kind: input.kind === "blocker" ? "blocker" : "update",
          task_id,
        });
        return {
          saved: true,
          kind: input.kind === "blocker" ? "blocker" : "update",
          already_saved: u.duplicate ? true : undefined,
        };
      }

      case "ops_update_task": {
        const status = input.status;
        if (
          actor.role === "staff" &&
          !["in_progress", "done"].includes(status)
        ) {
          return { error: "You can only mark a task in progress or done." };
        }
        const r = await resolveTask(owner_user_id, input.task, {
          onlyAssignedTo: actor.role === "staff" ? actor.staff_id : null,
        });
        if (r.error) return r;
        const { raw, task } = await setTaskStatus(
          owner_user_id,
          r.task,
          status,
        );
        let creator_notified;
        if (status === "done" && actor.role !== "owner") {
          const n = await notifyTaskCreator(
            owner_user_id,
            raw,
            `${actor.name || "A team member"} finished: *${raw.title}*`,
          );
          creator_notified = !!n.ok;
        }
        return { updated: true, task, creator_notified };
      }

      case "ops_list_staff": {
        const list = await listActiveStaff(owner_user_id);
        return {
          team: list.map((s) => ({ name: s.name, role: s.role })),
          count: list.length,
        };
      }

      case "ops_assign_task": {
        const list = await listActiveStaff(owner_user_id);
        const p = pickStaff(list, input.assignee);
        if (p.error) return p;
        const { raw, task, duplicate } = await createTask(owner_user_id, {
          title: input.title,
          details: input.details,
          assignee: p.staff,
          createdBy: actor.staff_id || null,
          due: input.due,
          priority: input.priority,
        });
        if (duplicate) {
          // Already given a moment ago: do not create it or message them again.
          return {
            assigned: true,
            already_existed: true,
            task,
            note: "This exact task was already given a moment ago, so nothing new was created and they were not messaged again.",
          };
        }
        const n = await notifyStaffMember(
          p.staff,
          `New task from ${actor.name || "your manager"}:\n*${raw.title}*` +
            (raw.due_at ? `\nDue: ${dueLabel(raw.due_at)}` : "") +
            (raw.details ? `\n${raw.details}` : "") +
            `\n\nReply *done* when it's finished, or tell me how it's going.`,
        );
        return {
          assigned: true,
          task,
          assignee_notified: !!n.ok,
          note: n.ok
            ? undefined
            : `${p.staff.name} could not be messaged right now (WhatsApp only allows a message to someone who wrote in the last 24 hours). The task is saved and they will see it when they next message.`,
        };
      }

      case "ops_team_tasks": {
        let assignedTo = null;
        if (input.assignee) {
          const p = pickStaff(
            await listActiveStaff(owner_user_id),
            input.assignee,
          );
          if (p.error) return p;
          assignedTo = p.staff.staff_id;
        }
        const tasks = await listTasks(owner_user_id, {
          assignedTo,
          statuses: input.include_done
            ? ["open", "in_progress", "done"]
            : ["open", "in_progress"],
        });
        return { tasks, count: tasks.length };
      }

      case "ops_team_updates": {
        let staffId = null;
        if (input.person) {
          const p = pickStaff(
            await listActiveStaff(owner_user_id),
            input.person,
          );
          if (p.error) return p;
          staffId = p.staff.staff_id;
        }
        const updates = await listUpdates(owner_user_id, {
          staffId,
          days: input.days,
        });
        return { updates, count: updates.length };
      }

      default:
        return { error: "Unknown action." };
    }
  } catch (err) {
    if (err instanceof OpsInputError) return { error: err.message };
    console.error(`[OpsTools] ${name} failed:`, err);
    return { error: "Something went wrong. Please try again." };
  }
}

export { isPrivileged };
