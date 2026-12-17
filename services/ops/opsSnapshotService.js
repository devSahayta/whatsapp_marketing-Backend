// services/ops/opsSnapshotService.js
//
// A small, fresh "what is true right now" note that is put in front of the
// Team assistant on EVERY message. It is read from the database by the
// server, so the assistant never has to guess from old chat lines (which was
// causing false "my earlier message was wrong" replies and answers about old
// tasks). It also saves AI calls: "what are my tasks?" needs no tool.

import { listTasks, listActiveStaff } from "./opsTaskService.js";

const MAX_TASKS_SHOWN = 20;
const DETAILS_MAX = 300;

function line(t) {
  const due = t.due ? ` — due ${t.due}` : "";
  const state = t.status === "in_progress" ? " (in progress)" : "";
  const photo = t.photo_needed ? " (photo needed)" : "";
  return `${t.title}${due}${state}${photo}`;
}

/** One of the person's OWN tasks, with who gave it and what it asks for. */
function ownLine(t, i, actorName) {
  const from =
    t.given_by && t.given_by !== actorName ? ` (given by ${t.given_by})` : "";
  let out = `${i + 1}. ${line(t)}${from}`;
  const details = String(t.details || "").replace(/\s+/g, " ").trim();
  if (details) {
    const short =
      details.length > DETAILS_MAX ? `${details.slice(0, DETAILS_MAX)}...` : details;
    out += `\n   Asked for: ${short}`;
  }
  return out;
}

export async function buildSnapshot({ owner_user_id, actor }) {
  try {
    const mine = await listTasks(owner_user_id, {
      assignedTo: actor.staff_id,
      limit: MAX_TASKS_SHOWN,
    });

    const out = [];
    out.push(
      mine.length
        ? `${actor.name}'s open tasks (${mine.length}):\n` +
            mine.map((t, i) => ownLine(t, i, actor.name)).join("\n")
        : `${actor.name} has no open tasks.`,
    );

    if (actor.role === "manager" || actor.role === "owner") {
      const [team, all] = await Promise.all([
        listActiveStaff(owner_user_id),
        listTasks(owner_user_id, { limit: 40 }),
      ]);
      const people = team
        .filter((s) => s.staff_id !== actor.staff_id)
        .map((s) => s.name);
      out.push(
        people.length
          ? `Team members who can be given tasks: ${people.join(", ")}.`
          : "There are no other active team members yet.",
      );
      const others = all.filter((t) => t.assigned_to !== actor.name);
      if (others.length) {
        const by = new Map();
        for (const t of others) {
          if (!by.has(t.assigned_to)) by.set(t.assigned_to, []);
          by.get(t.assigned_to).push(t);
        }
        const rows = [];
        for (const [who, list] of by) {
          rows.push(
            `- ${who} (${list.length}): ${list
              .slice(0, 5)
              .map((t) => line(t))
              .join(
                "; ",
              )}${list.length > 5 ? `; and ${list.length - 5} more` : ""}`,
          );
        }
        out.push(`Open tasks of the team:\n${rows.join("\n")}`);
      } else {
        out.push("Nobody else has an open task right now.");
      }
    }
    return out.join("\n\n");
  } catch (err) {
    console.error("[OpsSnapshot] failed:", err);
    return ""; // the assistant can still use its tools
  }
}
