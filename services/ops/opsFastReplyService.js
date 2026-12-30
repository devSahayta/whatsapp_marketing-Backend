// services/ops/opsFastReplyService.js
//
// Team (Operations Assistant), Phase 5: fast replies.
// Very simple messages are answered straight from the database, WITHOUT the
// AI, so they cost the owner no credits and reply instantly:
//
//   Team member / manager
//     "tasks", "my tasks", "mere tasks", "kaam" ...  -> their open tasks
//     "team tasks"  (manager)                        -> the team's open tasks
//     "done 2", "2 done", "ho gaya 2" ...            -> marks task no. 2 of the
//                                                      last list they were sent
//   Owner (only when Team is switched on)
//     "tasks", "team tasks"                          -> the team's open tasks
//     "summary", "aaj ka summary" ...                -> today's team summary
//
// Anything else, or anything we are not sure about, returns null and the
// message goes to the AI exactly as before. Same replies as the template
// buttons (opsButtonService), so both always agree.

import { listTasks } from "./opsTaskService.js";
import { markDoneFromButton } from "./opsReminderService.js";
import { summaryData } from "./opsDigestService.js";
import { weeklyData, weeklyText } from "./opsWeeklyReportService.js";
import { isFeatureOn } from "./opsFeatureService.js";
import { getScheme } from "./opsSchemeService.js";
import { rateText } from "./opsDailyValueService.js";
import { getLedgerView, LedgerError } from "./opsLedgerService.js";
import { can } from "./opsPermissionService.js";
import {
  myTasksText,
  teamTasksText,
  timezoneOf,
  needsPhotoText,
} from "./opsButtonService.js";

const MY_TASKS = new Set([
  "task",
  "tasks",
  "my task",
  "my tasks",
  "show my tasks",
  "show tasks",
  "task list",
  "my task list",
  "list",
  "pending",
  "pending tasks",
  "open tasks",
  "mere tasks",
  "mere task",
  "mera task",
  "meri tasks",
  "mera kaam",
  "mere kaam",
  "kaam",
  "kya kaam hai",
  "aaj ka kaam",
]);
const TEAM_TASKS = new Set([
  "team tasks",
  "team task",
  "show team tasks",
  "all tasks",
  "team ke tasks",
  "team ka kaam",
  "sabke tasks",
]);
const SUMMARY = new Set([
  "summary",
  "team summary",
  "daily summary",
  "today summary",
  "todays summary",
  "today's summary",
  "aaj ka summary",
  "summary today",
]);
// Phase 4: the weekly numbers. Owner and managers only.
const WEEK = new Set([
  "week",
  "report",
  "weekly",
  "weekly report",
  "week report",
  "this week",
  "team report",
  "team week",
  "is hafte",
  "is hafte ka report",
  "hafte ka report",
]);
const LAST_WEEK = new Set([
  "last week",
  "last week report",
  "pichla hafta",
  "pichle hafte",
]);
// Phase 7: today's gold rate, for everyone (only when the business has the
// gold scheme on). Free: no AI.
const RATE = new Set([
  "rate",
  "rates",
  "gold rate",
  "gold rates",
  "aaj ka rate",
  "aaj ka gold rate",
  "aaj ka sone ka rate",
  "today rate",
  "todays rate",
  "today's rate",
  "today's gold rate",
  "todays gold rate",
  "gold rate today",
  "rate today",
  "rate kya hai",
  "show rate",
  "22k rate",
  "24k rate",
  "sona rate",
]);
// The owner's chat is also the marketing assistant, where words like "list"
// or "pending" can mean contacts or campaigns. Only clearly-team words here.
const OWNER_TASKS = new Set([
  "task",
  "tasks",
  "my tasks",
  "team tasks",
  "team task",
  "show team tasks",
  "all tasks",
  "open tasks",
  "pending tasks",
  "task list",
  "team ke tasks",
  "team ka kaam",
  "sabke tasks",
]);
const DONE_WORD =
  "(?:done|ho gaya|ho gya|hogaya|hogya|ho gyi|ho gayi|complete|completed|finished|finish|khatam|kar diya|kr diya)";
const DONE_RE = new RegExp(
  `^(?:${DONE_WORD}\\s*(?:no\\.?|number|#)?\\s*(\\d{1,2})|(?:no\\.?\\s*|#)?(\\d{1,2})\\s*(?:is\\s+)?${DONE_WORD})$`,
);

const LEDGER_RE =
  /^(?:ledger|khata|khaata|passbook|gold ledger)\s+(?:of\s+|for\s+)?(.{2,30})$/;

/** Lower-case, single spaces, no punctuation at the ends. */
export function normalizeCommand(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/\s+/g, " ")
    .replace(/^[\s.!?,*_~-]+|[\s.!?,*_~-]+$/g, "")
    .trim();
}

/**
 * What a message asks for, or null.
 * { kind: "my_tasks" | "team_tasks" | "summary" | "done", n? }
 */
export function matchFastCommand(text) {
  const t = normalizeCommand(text);
  if (!t || t.length > 40) return null;
  if (MY_TASKS.has(t)) return { kind: "my_tasks" };
  if (TEAM_TASKS.has(t)) return { kind: "team_tasks" };
  if (SUMMARY.has(t)) return { kind: "summary" };
  if (RATE.has(t)) return { kind: "rate" };
  // "ledger SS-0014", "khata Sharma", "passbook ss14"
  const lg = t.match(LEDGER_RE);
  if (lg) return { kind: "ledger", ref: lg[1].trim() };
  if (WEEK.has(t)) return { kind: "week", period: "this" };
  if (LAST_WEEK.has(t)) return { kind: "week", period: "last" };
  const m = t.match(DONE_RE);
  if (m) {
    const n = Number(m[1] || m[2]);
    if (n >= 1) return { kind: "done", n };
  }
  return null;
}

const normTitle = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * The numbered task list in the most recent message we sent this person
 * (morning list, "Show my tasks", reminders list, …). Lines look like
 * "2. *Title* - due today 4:00 pm" or "2. Ravi - *Title*".
 * Returns Map(number -> title), or null if no recent list.
 */
export function lastNumberedList(history) {
  const LINE_RE = /^\s*(\d{1,2})\.\s+(?:[^*\n]{1,60}?\s-\s)?\*([^*\n]+)\*/gm;
  for (let i = (history || []).length - 1; i >= 0; i--) {
    const m = history[i];
    if (m?.role !== "assistant" || typeof m.content !== "string") continue;
    const map = new Map();
    for (const x of m.content.matchAll(LINE_RE)) {
      if (!map.has(Number(x[1]))) map.set(Number(x[1]), x[2].trim());
    }
    if (map.size) return map;
  }
  return null;
}

/** Today's gold rate, or null when this business doesn't have the scheme. */
/**
 * A member's gold ledger in one message (Phase 9). Needs the "ledger.view"
 * permission (owners always have it). null = let the AI handle it.
 */
async function ledgerReply(owner_user_id, ref, who) {
  try {
    if (!(await isFeatureOn(owner_user_id, "systems"))) return null;
    const scheme = await getScheme(owner_user_id);
    if (!scheme) return null;
    if (!can(who, "ledger.view"))
      return "You don't have access to scheme ledgers. The owner can give it to you.";
    const v = await getLedgerView(owner_user_id, scheme, ref);
    return v.text;
  } catch (err) {
    if (err instanceof LedgerError) {
      if (err.code === "AMBIGUOUS")
        return `More than one member matches "${ref}": ${err.candidates.join(", ")}. Send *ledger* with the member number, like ledger ${err.candidates[0].split(" ")[0]}.`;
      return err.message;
    }
    console.error("[OpsFastReply] ledger failed:", err?.message || err);
    return null;
  }
}

async function rateReply(owner_user_id) {
  try {
    if (!(await isFeatureOn(owner_user_id, "systems"))) return null;
    const scheme = await getScheme(owner_user_id);
    if (!scheme) return null;
    return await rateText(owner_user_id, scheme.settings);
  } catch (err) {
    console.error("[OpsFastReply] rate failed:", err?.message || err);
    return null;
  }
}

/**
 * Team member or manager. Returns the reply text, or null to let the AI
 * handle the message.
 */
export async function fastReplyForTeam({
  owner_user_id,
  staff,
  role,
  history,
  text,
}) {
  const cmd = matchFastCommand(text);
  if (!cmd) return null;

  if (cmd.kind === "my_tasks") return myTasksText(owner_user_id, staff);
  if (cmd.kind === "team_tasks") {
    return role === "manager"
      ? teamTasksText(owner_user_id)
      : myTasksText(owner_user_id, staff);
  }
  if (cmd.kind === "week") {
    if (role !== "manager") return null;
    if (!(await isFeatureOn(owner_user_id, "weekly_report"))) return null;
    return weeklyText(await weeklyData(owner_user_id, { period: cmd.period }));
  }
  if (cmd.kind === "rate") return rateReply(owner_user_id);
  if (cmd.kind === "ledger")
    return ledgerReply(owner_user_id, cmd.ref, {
      role: role === "manager" ? "manager" : "staff",
      permissions: staff?.permissions || [],
    });
  if (cmd.kind !== "done") return null; // "summary" from staff: let the AI answer

  const list = lastNumberedList(history);
  if (!list) return null; // no list to point at: the AI asks which task
  const title = list.get(cmd.n);
  if (!title) {
    return `There's no number ${cmd.n} in your last list. Send *tasks* to see your tasks again.`;
  }

  // Find that task among THIS person's open tasks. If it isn't theirs (a
  // manager's team list) or the title matches more than one, the AI decides.
  const open = await listTasks(owner_user_id, {
    assignedTo: staff.staff_id,
    limit: 50,
  });
  const matches = open.filter((t) => normTitle(t.title) === normTitle(title));
  if (matches.length !== 1) {
    if (matches.length === 0 && role !== "manager") {
      const any = await listTasks(owner_user_id, {
        assignedTo: staff.staff_id,
        statuses: ["done", "cancelled"],
        limit: 50,
      });
      if (any.some((t) => normTitle(t.title) === normTitle(title))) {
        return `*${title}* is already closed. Send *tasks* to see what's still open.`;
      }
    }
    return null;
  }

  // A task with instructions ("give the time needed for each task") may ask
  // for something back: the AI checks the reply against it, so let it decide.
  if (String(matches[0].details || "").trim()) return null;

  const r = await markDoneFromButton(owner_user_id, staff, matches[0].task_id);
  if (r.error) return null;
  if (r.already)
    return `*${r.task.title}* is already closed. Nothing more to do.`;
  if (r.needs_photo) return needsPhotoText(r.task.title);
  return (
    `Marked *${r.task.title}* as done.` +
    (r.creator_notified ? " Whoever gave it has been told." : "")
  );
}

/** Owner (Team switched on). Returns the reply text, or null. */
export async function fastReplyForOwner({ owner_user_id, business, text }) {
  const cmd = matchFastCommand(text);
  if (!cmd) return null;
  if (cmd.kind === "my_tasks" || cmd.kind === "team_tasks") {
    if (!OWNER_TASKS.has(normalizeCommand(text))) return null;
    return teamTasksText(owner_user_id);
  }
  if (cmd.kind === "summary") {
    const s = await summaryData({
      owner_user_id,
      business,
      timezone: await timezoneOf(owner_user_id),
    });
    return s.text;
  }
  if (cmd.kind === "week") {
    // A bare "report" from the owner may mean a campaign report: AI decides.
    if (normalizeCommand(text) === "report") return null;
    if (!(await isFeatureOn(owner_user_id, "weekly_report"))) return null;
    return weeklyText(
      await weeklyData(owner_user_id, { period: cmd.period }),
      business,
    );
  }
  if (cmd.kind === "rate") return rateReply(owner_user_id);
  if (cmd.kind === "ledger")
    return ledgerReply(owner_user_id, cmd.ref, { role: "owner" });
  return null; // "done 2" from the owner: the assistant handles it
}
