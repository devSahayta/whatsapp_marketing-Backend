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
//
//   Reminders (Phase 3): staff set / see / cancel reminders for THEMSELVES;
//   managers and owners for anyone on the team, and can ask to be told if a
//   task is still not done some time after the reminder (follow-up).
//
//   Phase 6: what a business can use is decided in ONE place, getToolsFor(),
//   from the person's role AND the business's feature switches
//   (config/opsFeatures.js). A tool whose feature is OFF does not exist for
//   that business: it is not offered, and the executor refuses it.
//   Permissions (Phase 5) will plug into the same function.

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
} from "../services/ops/opsTaskService.js";
import {
  createReminder,
  listReminders,
  cancelReminder,
} from "../services/ops/opsReminderService.js";
import { getStaffById } from "../services/ops/opsService.js";
import {
  PERMISSIONS,
  BUNDLES,
  bundleByName,
  isPermission,
  canActor,
  setPermissions,
  effectivePermissions,
  abilityText,
  DENIED_TEXT,
  logDenied,
} from "../services/ops/opsPermissionService.js";
import { firstName, OPS_PAYLOAD } from "../services/ops/opsNotifyService.js";
import { taskHasPhoto } from "../services/ops/opsPhotoStore.js";
import {
  findOpenTask,
  assigneeName,
  reassignTask,
  rescheduleTask,
  cancelTask,
} from "../services/ops/opsTaskChangeService.js";
import {
  weeklyData,
  weeklyText,
} from "../services/ops/opsWeeklyReportService.js";
import * as taskService from "../services/ops/opsTaskService.js";
import {
  createRecurringTask,
  listRecurringTasks,
  resolveRecurringTask,
  setRecurringStatus,
} from "../services/ops/opsRecurringTaskService.js";
import {
  createChecklist,
  listChecklists,
  resolveChecklist,
  startChecklistRun,
} from "../services/ops/opsChecklistService.js";
import {
  getScheme,
  assertActive,
  NOT_INSTALLED_TEXT,
} from "../services/ops/opsSchemeService.js";
import {
  planJoin,
  createMember,
  listMembers,
  RecordError,
} from "../services/ops/opsRecordService.js";
import {
  planSetValues,
  saveSetValues,
  currentValues,
  rateText,
  ValueError,
  dayLabel,
  money,
} from "../services/ops/opsDailyValueService.js";
import { SystemError } from "../services/ops/opsSystemService.js";
import {
  LedgerError,
  getLedgerView,
  planTestPayment,
  recordTestPayment,
  planCorrection,
  applyCorrection,
  planOpening,
  applyOpening,
  unitsText,
  bookWaitingAfterRate,
} from "../services/ops/opsLedgerService.js";
import {
  signature,
  rememberPending,
  takePending,
} from "../services/ops/opsPendingService.js";
import { getFeatureMap } from "../services/ops/opsFeatureService.js";
import { TOOL_FEATURE } from "../config/opsFeatures.js";
import {
  updateSettingByChat,
  currentSettings,
  SETTINGS,
} from "../services/ops/opsSettingChangeService.js";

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
      "Change a task's status. Staff can set in_progress or done on their own tasks. Managers and owners can also set cancelled or open on any task. When marking done, pass what the person delivered in report, and anything the task asked for that they did not give in missing: both are sent to whoever gave the task.",
    input_schema: {
      type: "object",
      properties: {
        task: TASK_REF,
        status: {
          type: "string",
          enum: ["open", "in_progress", "done", "cancelled"],
        },
        report: {
          type: "string",
          description:
            "Only with done: what the person gave for this task (the answer, numbers, list, times), in their own meaning. Do not add anything they did not say.",
        },
        missing: {
          type: "string",
          description:
            "Only with done, and only if they insisted it is finished without giving everything the task asked for: what is still missing, in a few words.",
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
        photo_required: {
          type: "boolean",
          description:
            "true only when the giver asks for a photo as proof (e.g. 'send a photo when done', 'photo bhejna'). The person must then send a photo to finish it. Do not repeat the photo request in details.",
        },
        checklist: {
          type: "string",
          description:
            "Optional: the name of an existing checklist (see ops_list_checklists) to attach, e.g. an opening or closing routine. Only set this when the person clearly asked for a checklist by name. Leave empty otherwise.",
        },
      },
      required: ["assignee", "title"],
    },
  },
  ops_reassign_task: {
    name: "ops_reassign_task",
    description:
      "Move an open task from one team member to another (e.g. 'Ravi ka kaam Thivagar ko de do'). Both people are told. Do not create a new task for this.",
    input_schema: {
      type: "object",
      properties: {
        task: {
          ...TASK_REF,
          description:
            "The task: a few words of its title, or its task_id. Leave empty only if from_person has exactly one open task.",
        },
        from_person: {
          type: "string",
          description: "Optional: the name of the person who has the task now.",
        },
        to_person: {
          type: "string",
          description: "The name of the person who should do it instead.",
        },
      },
      required: ["to_person"],
    },
  },
  ops_reschedule_task: {
    name: "ops_reschedule_task",
    description:
      "Change the due date or time of an open task (e.g. 'push the stock count to Friday 11 am'). The person doing it is told. Do not cancel and recreate the task for this.",
    input_schema: {
      type: "object",
      properties: {
        task: {
          ...TASK_REF,
          description:
            "The task: a few words of its title, or its task_id. Leave empty only if person has exactly one open task.",
        },
        person: {
          type: "string",
          description: "Optional: the name of the person who has the task.",
        },
        due: {
          type: "string",
          description:
            "The new deadline as ISO 8601 with the IST offset, e.g. 2026-12-18T11:00:00+05:30, or a date YYYY-MM-DD. Work it out from the current time given to you.",
        },
      },
      required: ["due"],
    },
  },
  ops_cancel_task: {
    name: "ops_cancel_task",
    description:
      "Cancel an open task that is no longer needed. The person doing it is told.",
    input_schema: {
      type: "object",
      properties: {
        task: {
          ...TASK_REF,
          description:
            "The task: a few words of its title, or its task_id. Leave empty only if person has exactly one open task.",
        },
        person: {
          type: "string",
          description: "Optional: the name of the person who has the task.",
        },
      },
      required: [],
    },
  },
  ops_get_settings: {
    name: "ops_get_settings",
    description:
      "The team assistant's current settings: quiet hours, daily message limit per person, times of the morning list / evening check-in / daily summary / weekly report, and which features are on. Read-only.",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  ops_update_setting: {
    name: "ops_update_setting",
    description:
      "Change ONE team assistant setting (e.g. 'raat 9 ke baad staff ko message mat bhejo' = quiet_hours 21:00-08:00). " +
      "First call it WITHOUT confirmed: nothing is saved; tell the person the change in one line (use `say`) and ask them to reply yes. " +
      "Only after they say yes in their NEXT message, call it again with the same values and confirmed = true. Never set confirmed on the first call.",
    input_schema: {
      type: "object",
      properties: {
        setting: {
          type: "string",
          enum: SETTINGS,
          description:
            "quiet_hours: no automatic messages in this time (value '21:00-08:00', 'off', or 'default' for one person). " +
            "daily_limit: most automatic messages per person per day (value a number, or 'default' for one person). " +
            "morning_time / evening_time / summary_time / weekly_report_time: value 'HH:MM' 24-hour. " +
            "morning_message / evening_message / daily_summary / weekly_report_message: value 'on' or 'off'. " +
            "weekly_report_day: value a day name. feature: value 'on' or 'off' and `feature` = the feature key.",
        },
        value: {
          type: "string",
          description: "The new value, as described for the setting.",
        },
        person: {
          type: "string",
          description:
            "Only for quiet_hours or daily_limit of ONE team member: their name. Leave empty for the whole team.",
        },
        feature: {
          type: "string",
          enum: [
            "recurring",
            "checklists",
            "escalation",
            "photo_proof",
            "weekly_report",
          ],
          description: "Only for setting = feature.",
        },
        confirmed: {
          type: "boolean",
          description:
            "true only when the person said yes to this exact change in their latest message.",
        },
      },
      required: ["setting", "value"],
    },
  },
  ops_set_permission: {
    name: "ops_set_permission",
    description:
      "Give a team member extra abilities, or take them away. Use it for 'make Anil the cashier', 'Anil ko cashier bana do', 'Anil can set the gold rate', 'take payment confirming away from Anil'. Owner only. It changes nothing until the owner has said yes: first call it without confirmed to get the summary, ask the owner 'Confirm?', and only after their yes call it again with confirmed = true.",
    input_schema: {
      type: "object",
      properties: {
        person: { type: "string", description: "The team member's name." },
        bundle: {
          type: "string",
          enum: Object.keys(BUNDLES),
          description:
            "A ready-made role: cashier (confirm payments), rate_setter (set the gold rate), supervisor (manage tasks, reports, contacts).",
        },
        grant: {
          type: "array",
          items: { type: "string", enum: Object.keys(PERMISSIONS) },
          description: "Individual abilities to give.",
        },
        revoke: {
          type: "array",
          items: { type: "string", enum: Object.keys(PERMISSIONS) },
          description:
            "Individual abilities to take away (or, with a bundle, set remove_bundle).",
        },
        remove_bundle: {
          type: "boolean",
          description:
            "True to take away what the bundle gives instead of giving it.",
        },
        confirmed: {
          type: "boolean",
          description: "True only after the owner has said yes to the summary.",
        },
      },
      required: ["person"],
    },
  },
  ops_list_permissions: {
    name: "ops_list_permissions",
    description:
      "Who on the team can do what (confirm payments, set the gold rate, manage tasks...). Owner only. Read-only.",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  ops_record_create: {
    name: "ops_record_create",
    description:
      "Add a new member to the gold scheme (Swarna Sanchay). Use it for 'naya member', 'new member', 'scheme mein jodo'. Needs the member's name, phone, monthly_amount (rupees), purity (22K or 24K), due_day (day of the month) and whatsapp_consent = true ONLY if the person says the member agreed to WhatsApp messages (never assume it). start_date (YYYY-MM-DD) defaults to today; tenure_months only if they say it. Nothing is saved until the person has seen the summary and said yes: first call it WITHOUT confirmed, show them the 'say' text as it is and ask them to reply yes; only after they say yes in their NEXT message call it again with the same details and confirmed = true. Say it is saved only when the result says saved.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The member's name." },
        phone: { type: "string", description: "The member's mobile number." },
        monthly_amount: {
          type: "number",
          description: "Rupees paid every month.",
        },
        purity: { type: "string", enum: ["22K", "24K"] },
        due_day: {
          type: "integer",
          description: "Day of the month the instalment is due (1-31).",
        },
        start_date: {
          type: "string",
          description:
            "YYYY-MM-DD, the day the scheme starts for this member. Default today.",
        },
        tenure_months: {
          type: "integer",
          description: "Number of monthly instalments. Only if they say it.",
        },
        whatsapp_consent: {
          type: "boolean",
          description:
            "True only if the person said the member agreed to get WhatsApp messages.",
        },
        confirmed: {
          type: "boolean",
          description: "True only after the person said yes to the summary.",
        },
      },
      required: ["name", "phone", "monthly_amount", "due_day"],
    },
  },
  ops_record_find: {
    name: "ops_record_find",
    description:
      "Find a gold scheme member by name, phone digits or member number like SS-0014. Shows their status, monthly amount, how many instalments are paid and the next due date. Read-only.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "A name, part of a phone number, or a member number.",
        },
      },
      required: ["query"],
    },
  },
  ops_value_set: {
    name: "ops_value_set",
    description:
      "Set today's gold rate per gram, e.g. 'aaj ka rate 22K 7240, 24K 7900'. values = [{ key, value }] with key gold_22k for 22K and gold_24k for 24K. The owner may also pass date (YYYY-MM-DD) for an earlier day. Nothing is saved until the person has seen the summary and said yes: first call it WITHOUT confirmed, show them the 'say' text as it is and ask them to reply yes; only after they say yes in their NEXT message call it again with the same values and confirmed = true. If the result has big_change = true, the 'say' text has a warning: show it, and when they still say yes, call again with confirmed = true AND acknowledge_big_change = true. Say it is saved only when the result says saved.",
    input_schema: {
      type: "object",
      properties: {
        values: {
          type: "array",
          items: {
            type: "object",
            properties: {
              key: { type: "string", description: "gold_22k or gold_24k" },
              value: { type: "number", description: "Rupees per gram." },
            },
            required: ["key", "value"],
          },
        },
        date: {
          type: "string",
          description: "YYYY-MM-DD. Owner only. Default today.",
        },
        confirmed: {
          type: "boolean",
          description: "True only after the person said yes to the summary.",
        },
        acknowledge_big_change: {
          type: "boolean",
          description:
            "True only when the result warned about a big change and the person still said yes.",
        },
      },
      required: ["values"],
    },
  },
  ops_value_get: {
    name: "ops_value_get",
    description:
      "Today's gold rate (22K and 24K) and when it was set. If today's rate is not set yet it gives the last known rate with its date. Read-only.",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  ops_ledger_get: {
    name: "ops_ledger_get",
    description:
      "A gold scheme member's gold ledger: grams saved, rupees paid, instalments paid, the last payment and any payment waiting for that day's rate, plus the recent lines (line number, date, kind, rupees, rate, grams). Use it for 'ledger SS-0014', 'Sharma ji ka gold kitna hua'. Read-only. Give its 'text' as it is.",
    input_schema: {
      type: "object",
      properties: {
        member: {
          type: "string",
          description: "Member number like SS-0014, a name or phone digits.",
        },
      },
      required: ["member"],
    },
  },
  ops_ledger_test_payment: {
    name: "ops_ledger_test_payment",
    description:
      "OWNER ONLY, and only while the scheme is in TEST MODE: record a test payment for a member, to try the ledger before real payments exist. It pays the member's next unpaid instalment (or the instalment number given) and turns the rupees into grams at that day's gold rate; if no rate is set for that day it waits and is booked when the rate is set. Two steps: first call WITHOUT confirmed, show the 'say' text as it is and ask them to reply yes; only after they say yes in their NEXT message call again with the same details and confirmed = true. Say it is saved only when the result says saved or waiting.",
    input_schema: {
      type: "object",
      properties: {
        member: {
          type: "string",
          description: "Member number like SS-0014, a name or phone digits.",
        },
        amount: { type: "number", description: "Rupees paid." },
        date: {
          type: "string",
          description: "Payment date YYYY-MM-DD. Leave out for today.",
        },
        instalment: {
          type: "number",
          description:
            "Instalment number to pay. Leave out for the next unpaid one.",
        },
        confirmed: { type: "boolean" },
      },
      required: ["member", "amount"],
    },
  },
  ops_ledger_correct: {
    name: "ops_ledger_correct",
    description:
      "Correct a wrong line in a member's gold ledger, e.g. 'SS-0014 ka 10 Mar wala entry galat hai, amount 4000 tha'. Ledger lines are never edited: this adds a reversing line and, if a right amount is given, a new line at the same day's rate. Pick the line by its date (YYYY-MM-DD) or by its line number from ops_ledger_get. For a payment give new_amount (rupees) or leave it out to only reverse; for an opening balance give new_grams (and new_amount). A reason is required. Two steps: first call WITHOUT confirmed, show the 'say' text as it is and ask 'Confirm?'; only after they say yes in their NEXT message (typed, not a voice note) call again with the same details and confirmed = true. Say it is corrected only when the result says corrected.",
    input_schema: {
      type: "object",
      properties: {
        member: {
          type: "string",
          description: "Member number like SS-0014, a name or phone digits.",
        },
        date: {
          type: "string",
          description: "Date of the wrong line, YYYY-MM-DD.",
        },
        line: {
          type: "number",
          description: "Line number of the wrong line (from ops_ledger_get).",
        },
        new_amount: { type: "number", description: "The right rupee amount." },
        new_grams: {
          type: "number",
          description: "The right grams (opening balance lines only).",
        },
        reason: { type: "string", description: "Why, e.g. 'amount was 4000'." },
        confirmed: { type: "boolean" },
      },
      required: ["member", "reason"],
    },
  },
  ops_ledger_opening: {
    name: "ops_ledger_opening",
    description:
      "Add an opening balance for a member who already saved gold before (e.g. on a paper card): the grams already saved, the rupees already paid and how many instalments (from the first) were already paid. Only for a member whose ledger has no lines yet. Two steps: first call WITHOUT confirmed, show the 'say' text as it is and ask them to reply yes; only after they say yes in their NEXT message (typed, not a voice note) call again with the same details and confirmed = true.",
    input_schema: {
      type: "object",
      properties: {
        member: {
          type: "string",
          description: "Member number like SS-0014, a name or phone digits.",
        },
        grams: {
          type: "number",
          description: "Grams already saved, e.g. 2.067.",
        },
        amount: { type: "number", description: "Rupees already paid." },
        paid_instalments: {
          type: "number",
          description: "How many instalments are already paid.",
        },
        note: {
          type: "string",
          description: "Optional note, e.g. 'from paper card'.",
        },
        confirmed: { type: "boolean" },
      },
      required: ["member", "grams"],
    },
  },
  ops_weekly_report: {
    name: "ops_weekly_report",
    description:
      "How the team did in a week: tasks done, done late, pending and on-time rate for each person. Use it for 'how was this week', 'is hafte kaisa raha', 'weekly report'. Read-only.",
    input_schema: {
      type: "object",
      properties: {
        week: {
          type: "string",
          enum: ["this", "last"],
          description:
            "this = Monday up to today (default), last = the previous Monday to Sunday.",
        },
      },
      required: [],
    },
  },
  ops_create_recurring_task: {
    name: "ops_create_recurring_task",
    description:
      "Set up a task that creates and assigns itself automatically on a schedule, e.g. 'every morning at 9, Ravi cleans the showcase'. Only for managers and owners.",
    input_schema: {
      type: "object",
      properties: {
        assignee: {
          type: "string",
          description: "The team member's name (or first name).",
        },
        title: { type: "string", description: "Short task title." },
        details: { type: "string", description: "Optional extra detail." },
        priority: { type: "string", enum: PRIORITIES },
        time: {
          type: "string",
          description: 'Time of day, 24-hour "HH:MM", e.g. "09:00".',
        },
        days: {
          type: "array",
          items: { type: "integer", minimum: 0, maximum: 6 },
          description:
            "Days of the week it repeats on, 0=Sunday to 6=Saturday. Leave empty for every day.",
        },
      },
      required: ["assignee", "title", "time"],
    },
  },
  ops_list_recurring_tasks: {
    name: "ops_list_recurring_tasks",
    description:
      "List the recurring tasks set up for the team, optionally for one person.",
    input_schema: {
      type: "object",
      properties: {
        assignee: {
          type: "string",
          description: "Optional: a team member's name.",
        },
      },
      required: [],
    },
  },
  ops_pause_recurring_task: {
    name: "ops_pause_recurring_task",
    description:
      "Pause or resume a recurring task, so it stops (or starts again) creating new occurrences.",
    input_schema: {
      type: "object",
      properties: {
        recurring: {
          type: "string",
          description:
            "A few words of its title, or its recurring_id from a list. Never invent an id.",
        },
        action: { type: "string", enum: ["pause", "resume"] },
      },
      required: ["recurring", "action"],
    },
  },
  ops_create_checklist: {
    name: "ops_create_checklist",
    description:
      "Save a reusable checklist (a named list of steps), e.g. for opening, closing or a stock count. Give this name to ops_assign_task's `checklist` input to attach it to a task. Only for managers and owners.",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: 'Short name, e.g. "Opening checklist".',
        },
        steps: {
          type: "array",
          items: { type: "string" },
          description: "The steps in order, 2 to 20 short lines.",
        },
      },
      required: ["name", "steps"],
    },
  },
  ops_list_checklists: {
    name: "ops_list_checklists",
    description: "List the saved checklists and their steps.",
    input_schema: { type: "object", properties: {}, required: [] },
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
  ops_set_reminder: {
    name: "ops_set_reminder",
    description:
      "Set a reminder that is sent on WhatsApp at a given time. Use it when someone asks to be reminded, or (managers/owners) asks to remind a team member. It is sent even if the person has not written recently.",
    input_schema: {
      type: "object",
      properties: {
        person: {
          type: "string",
          description:
            "Who gets the reminder: a team member's name. Leave empty when the person you are talking to wants it for themselves.",
        },
        when: {
          type: "string",
          description:
            "When to send it, as ISO 8601 with the +05:30 offset, e.g. 2026-12-04T16:00:00+05:30. Work it out from the current time given to you. If only a day is given and no time, ask what time.",
        },
        message: {
          type: "string",
          description:
            "What the reminder should say, short and clear, e.g. 'Call the supplier about the late delivery'.",
        },
        task: {
          ...TASK_REF,
          description:
            "Optional: the task this reminder is about (must be that person's task).",
        },
        follow_up_after_minutes: {
          type: "integer",
          description:
            "Managers/owners only, and only when they ask to be told if it is still not done (e.g. 'tell me if he hasn't done it by 6'): minutes after the reminder to check the task and tell them. Needs a task. 15 to 1440.",
        },
      },
      required: ["when", "message"],
    },
  },
  ops_list_reminders: {
    name: "ops_list_reminders",
    description:
      "List reminders that are set and not sent yet. Staff see their own; managers/owners can see anyone's.",
    input_schema: {
      type: "object",
      properties: {
        person: {
          type: "string",
          description: "Managers/owners: optional team member's name.",
        },
      },
      required: [],
    },
  },
  ops_cancel_reminder: {
    name: "ops_cancel_reminder",
    description: "Cancel a reminder that has not been sent yet.",
    input_schema: {
      type: "object",
      properties: {
        reminder: {
          type: "string",
          description:
            "A few words of the reminder's message, or its reminder_id from a list. Never invent an id.",
        },
      },
      required: ["reminder"],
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

const REMINDER_TOOLS = [
  "ops_set_reminder",
  "ops_list_reminders",
  "ops_cancel_reminder",
];

// Phase 2: recurring tasks and checklists are a manager/owner setup job
// (like assigning a task), not something a staff member does themselves.
const RECURRING_TOOLS = [
  "ops_create_recurring_task",
  "ops_list_recurring_tasks",
  "ops_pause_recurring_task",
];
const CHECKLIST_TOOLS = ["ops_create_checklist", "ops_list_checklists"];

// Phase 4: fixing tasks after they were given, and the weekly numbers.
const MANAGE_TOOLS = [
  "ops_reassign_task",
  "ops_reschedule_task",
  "ops_cancel_task",
  "ops_weekly_report",
];

// Phase 6: settings by chat (owner and managers; always confirmed first).
const SETTING_TOOLS = ["ops_get_settings", "ops_update_setting"];

// Phase 7: gold scheme members and the daily gold rate. Offered to everyone
// (when the business has the scheme switched on); who may actually use each
// one is decided by TOOL_PERMISSION below.
const SCHEME_TOOLS = [
  "ops_record_create",
  "ops_record_find",
  "ops_value_set",
  "ops_value_get",
  // Phase 9: the gold ledger
  "ops_ledger_get",
  "ops_ledger_correct",
  "ops_ledger_opening",
];

// Phase 9: test payments are the owner's, and only in test mode.
const OWNER_SCHEME_TOOLS = ["ops_ledger_test_payment"];

// Only the owner may change who can do what.
const OWNER_ONLY_TOOLS = ["ops_set_permission", "ops_list_permissions"];

// A tool that needs a permission on top of the role. Managers have these by
// default, so nothing changes for them; the owner has everything.
const TOOL_PERMISSION = {
  ops_assign_task: "tasks.manage",
  ops_reassign_task: "tasks.manage",
  ops_reschedule_task: "tasks.manage",
  ops_cancel_task: "tasks.manage",
  ops_create_recurring_task: "tasks.manage",
  ops_pause_recurring_task: "tasks.manage",
  ops_create_checklist: "tasks.manage",
  ops_weekly_report: "reports.view",
  ops_record_create: "record.create",
  ops_record_find: "record.view",
  ops_value_set: "value.set",
  ops_ledger_get: "ledger.view",
  ops_ledger_correct: "ledger.correct",
  ops_ledger_opening: "ledger.correct",
};

const BY_ROLE = {
  staff: [
    "ops_my_tasks",
    "ops_log_update",
    "ops_update_task",
    ...REMINDER_TOOLS,
    ...SCHEME_TOOLS,
  ],
  manager: [
    "ops_my_tasks",
    "ops_log_update",
    "ops_update_task",
    "ops_list_staff",
    "ops_assign_task",
    "ops_team_tasks",
    "ops_team_updates",
    ...MANAGE_TOOLS,
    ...REMINDER_TOOLS,
    ...RECURRING_TOOLS,
    ...CHECKLIST_TOOLS,
    ...SETTING_TOOLS,
    ...SCHEME_TOOLS,
  ],
  owner: [
    ...OWNER_ONLY_TOOLS,
    "ops_update_task",
    "ops_list_staff",
    "ops_assign_task",
    "ops_team_tasks",
    "ops_team_updates",
    ...MANAGE_TOOLS,
    ...REMINDER_TOOLS,
    ...RECURRING_TOOLS,
    ...CHECKLIST_TOOLS,
    ...SETTING_TOOLS,
    ...SCHEME_TOOLS,
    ...OWNER_SCHEME_TOOLS,
  ],
};

// An owner who is also on their own team has tasks and updates of their own.
const OWNER_SELF_TOOLS = ["ops_my_tasks", "ops_log_update"];

/** Every tool a role could ever have (before the business's switches). */
export function opsToolNamesFor(role, { self = false } = {}) {
  const names = BY_ROLE[role] || [];
  return role === "owner" && self ? [...OWNER_SELF_TOOLS, ...names] : names;
}

export function opsToolsFor(role, opts) {
  return opsToolNamesFor(role, opts).map((n) => DEFS[n]);
}

/**
 * THE one place that decides what this person may use in this business.
 * Asked by the AI prompt, the executor, fast replies and the dashboard.
 *   role        : "owner" | "manager" | "staff"
 *   opts.self   : the owner is also on their own team (own tasks/updates)
 *   permissions : (Phase 5, not used yet) the person's extra permissions
 * Returns { names: Set, tools: [definitions], features: Map }.
 */
export async function getToolsFor(
  owner_user_id,
  role,
  { self = false, permissions = null } = {},
) {
  // eslint-disable-line no-unused-vars
  const features = await getFeatureMap(owner_user_id);
  if (!features.get("tasks")) return { names: new Set(), tools: [], features };
  const names = opsToolNamesFor(role, { self }).filter((n) => {
    const f = TOOL_FEATURE.get(n);
    return !f || features.get(f);
  });
  const tools = names.map((n) => {
    const def = DEFS[n];
    if (n !== "ops_assign_task") return def;
    // Inputs of a switched-off feature are taken out of the task tool.
    const props = { ...def.input_schema.properties };
    if (!features.get("photo_proof")) delete props.photo_required;
    if (!features.get("checklists")) delete props.checklist;
    return { ...def, input_schema: { ...def.input_schema, properties: props } };
  });
  return { names: new Set(names), tools, features };
}

const isPrivileged = (role) => role === "manager" || role === "owner";

/** A deadline / reminder time the way a person says it, for "please confirm" answers. */
/** One clean line of what someone reported, or "" (WhatsApp formatting removed). */
function cleanReport(value, max) {
  const t = String(value || "")
    .replace(/[*_~`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

function whenLabel(value) {
  if (!value) return "no deadline";
  try {
    const iso = taskService.parseDue
      ? taskService.parseDue(value)
      : new Date(value).toISOString();
    return (iso && dueLabel(iso)) || String(value);
  } catch (err) {
    if (err instanceof OpsInputError) throw err; // e.g. a time in the past
    return String(value);
  }
}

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
 * ctx = { owner_user_id, actor: { staff_id|null, role, name }, viaVoice? }
 * (viaVoice: the message was a voice note; things that message someone else
 * then need a "yes" first)
 * Returns a plain object the AI reads. Errors are returned, never thrown, so
 * the AI can explain them kindly.
 */
export async function executeOpsTool(name, input = {}, ctx) {
  const { owner_user_id, actor } = ctx;
  if (!opsToolNamesFor(actor.role, { self: !!actor.staff_id }).includes(name)) {
    return { error: "That action isn't available to you." };
  }
  let features;
  try {
    const allowed = await getToolsFor(owner_user_id, actor.role, {
      self: actor.role === "owner" && !!actor.staff_id,
    });
    if (!allowed.names.has(name)) {
      return { error: "That feature is switched off for this business." };
    }
    features = allowed.features;
  } catch (err) {
    console.error("[OpsTools] feature check failed:", err);
    return { error: "Something went wrong. Please try again." };
  }
  if (name === "ops_assign_task") {
    if (!features.get("photo_proof"))
      input = { ...input, photo_required: false };
    if (!features.get("checklists")) input = { ...input, checklist: undefined };
  }
  const needs = TOOL_PERMISSION[name];
  if (needs && !(await canActor(owner_user_id, actor, needs))) {
    await logDenied(owner_user_id, actor, needs, name);
    return { error: DENIED_TEXT(needs), permission_needed: needs };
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
        // Cancelling always goes through the one path that confirms on voice,
        // records who cancelled and tells the person doing it.
        if (status === "cancelled") {
          return executeOpsTool(
            "ops_cancel_task",
            { task: r.task.task_id },
            ctx,
          );
        }
        // Photo proof: the person doing the task finishes it by sending the
        // photo. (A manager or the owner closing someone else's task can do
        // so without one.)
        if (
          status === "done" &&
          r.task.proof_required &&
          r.task.assigned_to === actor.staff_id &&
          !(await taskHasPhoto(r.task.task_id))
        ) {
          return {
            error: "photo_needed",
            task: r.task.title,
            note: "NOT marked done: this task needs a photo of the finished work. Ask them to send the photo here (one short line). Once the photo arrives the task is finished.",
          };
        }
        const { raw, task } = await setTaskStatus(
          owner_user_id,
          r.task,
          status,
        );
        let creator_notified;
        let report_saved;
        // (An owner counts as the doer when it is their own task.)
        if (
          status === "done" &&
          (actor.role !== "owner" ||
            (actor.staff_id && raw.assigned_to === actor.staff_id))
        ) {
          const report = cleanReport(input.report, 600);
          const missing = cleanReport(input.missing, 200);
          // Keep what they delivered with the task (shows in reports/summaries).
          if (report) {
            try {
              await addUpdate(owner_user_id, {
                staff_id: actor.staff_id,
                text: report,
                kind: "update",
                task_id: raw.task_id,
              });
              report_saved = true;
            } catch (err) {
              console.error("[OpsTools] saving the task report failed:", err);
            }
          }
          // Whoever gave the task gets the actual answer, not just "finished".
          // Nobody is messaged about a task they gave themselves.
          if (
            raw.created_by !== actor.staff_id &&
            !(actor.role === "owner" && !raw.created_by)
          ) {
            const n = await notifyTaskCreator(
              owner_user_id,
              raw,
              `${actor.name || "A team member"} finished: *${raw.title}*` +
                (report ? `\nTheir reply: "${report}"` : "") +
                (missing ? `\nNot given: ${missing}` : ""),
              { doer: actor.name, report, missing },
            );
            creator_notified = !!n.ok;
          }
        }
        return { updated: true, task, creator_notified, report_saved };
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
        if (ctx.viaVoice) {
          // A voice note can be misheard. Nothing is created or sent until the
          // manager confirms (a typed or spoken "yes" in the next message).
          return {
            confirmation_required: true,
            summary: {
              assignee: p.staff.name,
              title: String(input.title || "").trim(),
              due: whenLabel(input.due),
              photo_needed: input.photo_required ? true : undefined,
              checklist: input.checklist || undefined,
            },
            note: "NOT created yet and nobody was messaged. Tell the manager exactly what you understood (who, what, when, the checklist if any, and whether a photo is needed) and ask them to reply yes to confirm.",
          };
        }
        const { raw, task, duplicate } = await createTask(owner_user_id, {
          title: input.title,
          details: input.details,
          assignee: p.staff,
          createdBy: actor.staff_id || null,
          due: input.due,
          priority: input.priority,
          proofRequired: input.photo_required === true,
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

        // Phase 2: optionally attach a checklist. If the name doesn't match
        // one, the task is still assigned as normal (just without it) —
        // this never blocks the assignment itself.
        let checklistStep = null;
        let checklistNote;
        if (input.checklist) {
          const c = await resolveChecklist(owner_user_id, input.checklist);
          if (c.checklist) {
            checklistStep = await startChecklistRun(owner_user_id, {
              task_id: raw.task_id,
              checklist: c.checklist,
              staff_id: p.staff.staff_id,
            });
          } else {
            checklistNote =
              c.error ||
              "That checklist wasn't found, so the task was assigned without it.";
          }
        }

        const from = actor.name || "your manager";
        // Full text inside the 24-hour window, the ops_task_assigned
        // template outside it (so the person is always told). If the
        // window is closed, the template goes out as usual but the first
        // checklist step only shows once they next message in — WhatsApp
        // templates can't carry it.
        const n = await notifyStaffMember(
          p.staff,
          `New task from ${from}:\n*${raw.title}*` +
            (raw.due_at ? `\nDue: ${dueLabel(raw.due_at)}` : "") +
            (raw.details ? `\n${raw.details}` : "") +
            (checklistStep
              ? `\n\nStep 1: ${checklistStep}\n\nReply *done* or *skip* for each step.` +
                (raw.proof_required
                  ? ` When the whole task is finished, send a photo of the work here.`
                  : "")
              : raw.proof_required
                ? `\n\nPhoto needed: when it's finished, send a photo of the work here.`
                : `\n\nReply *done* when it's finished, or tell me how it's going.`),
          {
            name: "ops_task_assigned",
            params: [
              firstName(p.staff.name),
              from,
              raw.proof_required
                ? `${raw.title} (send a photo here when it is done)`
                : raw.title,
              raw.due_at ? dueLabel(raw.due_at) : "no fixed deadline",
            ],
            payloads: [OPS_PAYLOAD.GOT_IT, OPS_PAYLOAD.SHOW_TASKS],
          },
        );
        return {
          assigned: true,
          task,
          assignee_notified: !!n.ok,
          checklist_attached: checklistStep ? true : undefined,
          note:
            checklistNote ||
            (n.ok
              ? undefined
              : `${p.staff.name} could not be messaged right now. The task is saved and they will see it when they next message.`),
        };
      }

      case "ops_reassign_task": {
        const list = await listActiveStaff(owner_user_id);
        const to = pickStaff(list, input.to_person);
        if (to.error) return to;
        let from = null;
        if (input.from_person) {
          const p = pickStaff(list, input.from_person);
          if (p.error) return p;
          from = p.staff;
        }
        const r = await findOpenTask(owner_user_id, input.task, from);
        if (r.error) return r;
        if (ctx.viaVoice) {
          return {
            confirmation_required: true,
            summary: {
              task: r.task.title,
              due: dueLabel(r.task.due_at) || "no deadline",
              now_with: await assigneeName(owner_user_id, r.task),
              move_to: to.staff.name,
            },
            note: "NOT moved yet and nobody was messaged. Tell them exactly what you understood (which task, who has it now, who gets it) and ask them to reply yes to confirm.",
          };
        }
        const res = await reassignTask(owner_user_id, {
          task: r.task,
          to: to.staff,
          actor,
        });
        return { reassigned: true, ...res };
      }

      case "ops_reschedule_task": {
        let person = null;
        if (input.person) {
          const p = pickStaff(
            await listActiveStaff(owner_user_id),
            input.person,
          );
          if (p.error) return p;
          person = p.staff;
        }
        const r = await findOpenTask(owner_user_id, input.task, person);
        if (r.error) return r;
        if (ctx.viaVoice) {
          return {
            confirmation_required: true,
            summary: {
              task: r.task.title,
              with: await assigneeName(owner_user_id, r.task),
              due_now: dueLabel(r.task.due_at) || "no deadline",
              new_due: whenLabel(input.due),
            },
            note: "NOT changed yet and nobody was messaged. Tell them exactly what you understood (which task, the new day and time) and ask them to reply yes to confirm.",
          };
        }
        const res = await rescheduleTask(owner_user_id, {
          task: r.task,
          due: input.due,
          actor,
        });
        return { rescheduled: true, ...res };
      }

      case "ops_cancel_task": {
        let person = null;
        if (input.person) {
          const p = pickStaff(
            await listActiveStaff(owner_user_id),
            input.person,
          );
          if (p.error) return p;
          person = p.staff;
        }
        const r = await findOpenTask(owner_user_id, input.task, person);
        if (r.error) return r;
        if (ctx.viaVoice) {
          return {
            confirmation_required: true,
            summary: {
              task: r.task.title,
              with: await assigneeName(owner_user_id, r.task),
              due: dueLabel(r.task.due_at) || "no deadline",
            },
            note: "NOT cancelled yet and nobody was messaged. Tell them which task you will cancel and whose it is, and ask them to reply yes to confirm.",
          };
        }
        const res = await cancelTask(owner_user_id, { task: r.task, actor });
        return { cancelled: true, ...res };
      }

      case "ops_list_permissions": {
        const list = await listActiveStaff(owner_user_id);
        const rows = await Promise.all(
          list.map(async (s) => {
            const row = await getStaffById(s.staff_id);
            return {
              name: s.name,
              role: s.role,
              can:
                abilityText(effectivePermissions(row)) ||
                "only their own tasks",
              extra: (row?.permissions || []).filter(isPermission),
            };
          }),
        );
        return { team: rows };
      }

      case "ops_set_permission": {
        const list = await listActiveStaff(owner_user_id);
        const p = pickStaff(list, input.person);
        if (p.error) return p;
        const bundleKey = input.bundle ? bundleByName(input.bundle) : null;
        if (input.bundle && !bundleKey)
          return {
            error: `I don't know the role "${input.bundle}".`,
            roles: Object.keys(BUNDLES),
          };
        const bundlePerms = bundleKey ? BUNDLES[bundleKey] : [];
        let grant = [...(input.grant || [])];
        let revoke = [...(input.revoke || [])];
        if (input.remove_bundle) revoke = [...revoke, ...bundlePerms];
        else grant = [...grant, ...bundlePerms];
        if (!grant.length && !revoke.length)
          return {
            error:
              "Tell me what they should be able to do, for example cashier, or confirm payments.",
          };
        if (![...grant, ...revoke].every(isPermission))
          return {
            error: "Unknown ability.",
            allowed: Object.keys(PERMISSIONS),
          };

        const row = await getStaffById(p.staff.staff_id);
        const word =
          grant.length && !revoke.length ? "will be able to" : "will change:";
        const summary =
          `${p.staff.name} (${p.staff.role}) ` +
          [
            grant.length ? `${word} ${abilityText(grant)}` : "",
            revoke.length
              ? `will no longer be able to ${abilityText(revoke)} (unless their role already allows it)`
              : "",
          ]
            .filter(Boolean)
            .join("; ") +
          ".";
        // Nothing changes without the owner's yes, and never from a voice note.
        if (input.confirmed !== true || ctx.viaVoice) {
          return {
            confirmation_required: true,
            summary,
            note: "Nothing changed yet. Ask the owner to confirm, then call again with confirmed = true.",
          };
        }
        const r = await setPermissions(
          owner_user_id,
          p.staff.staff_id,
          { grant, revoke },
          actor,
        );
        if (r.error) return r;
        return {
          changed: r.changed,
          person: p.staff.name,
          can_now: abilityText(r.abilities) || "only their own tasks",
          summary,
          note: r.changed
            ? undefined
            : "They already had exactly this. Nothing was changed.",
        };
      }

      case "ops_record_create": {
        const scheme = await getScheme(owner_user_id);
        if (!scheme) return { error: NOT_INSTALLED_TEXT };
        assertActive(scheme);
        const plan = await planJoin(owner_user_id, scheme, input, actor);
        const sig = signature(plan.member);
        const ok =
          (input.confirmed === true || ctx.userSaidYes === true) &&
          (await takePending(
            owner_user_id,
            actor,
            "record_create",
            sig,
            ctx.turnId,
          ));
        if (!ok) {
          await rememberPending(
            owner_user_id,
            actor,
            "record_create",
            sig,
            ctx.turnId,
          );
          return {
            confirmation_required: true,
            say: `${plan.text} Confirm? Reply *yes* to save.`,
            note: "Nothing is saved yet. Show the 'say' text, wait for their yes, then call again with the same details and confirmed = true.",
          };
        }
        const r = await createMember(owner_user_id, scheme, plan, actor);
        return {
          saved: true,
          member_no: r.record_no,
          name: plan.member.name,
          instalments: r.due_count,
          first_due: dayLabel(r.first_due, plan.timezone),
          last_due: dayLabel(r.last_due, plan.timezone),
        };
      }

      case "ops_record_find": {
        const scheme = await getScheme(owner_user_id);
        if (!scheme) return { error: NOT_INSTALLED_TEXT };
        const { members, total } = await listMembers(owner_user_id, scheme, {
          query: input.query,
          limit: 5,
        });
        if (!members.length)
          return { found: 0, note: "No member matches that." };
        return {
          found: total,
          members: members.map((m) => ({
            member_no: m.record_no,
            name: m.contact?.name || null,
            phone: m.contact?.phone || null,
            status: m.status,
            monthly_amount: Number(m.fields?.monthly_amount) || null,
            purity: m.fields?.purity || null,
            instalments_paid: `${m.dues_summary.paid} of ${m.dues_summary.total}`,
            next_due: m.dues_summary.next_due_date,
            next_amount: m.dues_summary.next_amount,
          })),
        };
      }

      case "ops_value_set": {
        const scheme = await getScheme(owner_user_id);
        if (!scheme) return { error: NOT_INSTALLED_TEXT };
        assertActive(scheme);
        const plan = await planSetValues(
          owner_user_id,
          { values: input.values, date: input.date },
          actor,
          scheme.settings,
        );
        const sig = signature({
          date: plan.date,
          items: plan.items.map((i) => ({ k: i.key, v: i.value })),
        });
        // A plain typed "yes" to the preview counts, and since that preview
        // already showed the big-change warning, it also accepts the warning.
        const said = ctx.userSaidYes === true;
        const ok =
          (input.confirmed === true || said) &&
          (!plan.big_change || input.acknowledge_big_change === true || said) &&
          (await takePending(
            owner_user_id,
            actor,
            "value_set",
            sig,
            ctx.turnId,
          ));
        if (!ok) {
          await rememberPending(
            owner_user_id,
            actor,
            "value_set",
            sig,
            ctx.turnId,
          );
          return {
            confirmation_required: true,
            big_change: plan.big_change,
            say: `${plan.text} Confirm? Reply *yes* to save.`,
            note: "Nothing is saved yet. Show the 'say' text, wait for their yes, then call again with the same values and confirmed = true.",
          };
        }
        const savedRows = await saveSetValues(owner_user_id, plan, actor);
        // Phase 9: payments that were waiting for this day's rate are booked now.
        let booked = 0;
        try {
          booked = await bookWaitingAfterRate(owner_user_id, savedRows);
        } catch (err) {
          console.error(
            "[OpsTools] booking waiting payments failed:",
            err?.message || err,
          );
        }
        return {
          saved: true,
          date: dayLabel(plan.date, plan.timezone),
          rates: plan.items.map((i) => `${i.label} Rs ${money(i.value)}`),
          ...(booked
            ? {
                waiting_payments_booked: booked,
                note: `Also say that ${booked} payment${booked > 1 ? "s" : ""} waiting for this rate ${booked > 1 ? "were" : "was"} booked into the ledger.`,
              }
            : {}),
        };
      }

      case "ops_value_get": {
        const scheme = await getScheme(owner_user_id);
        if (!scheme) return { error: NOT_INSTALLED_TEXT };
        return { rate: await rateText(owner_user_id, scheme.settings) };
      }

      // ── Phase 9: gold ledger ──────────────────────────────────────────
      case "ops_ledger_get": {
        const scheme = await getScheme(owner_user_id);
        if (!scheme) return { error: NOT_INSTALLED_TEXT };
        const v = await getLedgerView(owner_user_id, scheme, input.member);
        return {
          text: v.text,
          member_no: v.member.record_no,
          total: unitsText(v.ledger.balance_units, v.ledger),
          rupees_paid: v.ledger.balance_money,
          lines: v.entries.slice(-8).map((e) => ({
            line: e.seq,
            date: e.entry_date,
            kind: e.kind_label,
            rupees: e.money_amount,
            rate: e.rate,
            grams: e.units,
            reversed: e.reversed || undefined,
            note: e.note || undefined,
          })),
          waiting_for_rate: v.waiting.map((p) => ({
            date: p.entry_date,
            rupees: p.money_amount,
          })),
        };
      }

      case "ops_ledger_test_payment": {
        const scheme = await getScheme(owner_user_id);
        if (!scheme) return { error: NOT_INSTALLED_TEXT };
        assertActive(scheme);
        const plan = await planTestPayment(owner_user_id, scheme, actor, input);
        const sig = signature({
          m: plan.member.record_id,
          a: plan.amount,
          d: plan.date,
          i: plan.due?.seq || 0,
        });
        // Money: a voice note can be misheard, so the yes must be typed.
        const ok =
          (input.confirmed === true || ctx.userSaidYes === true) &&
          !(ctx.fromVoice || ctx.viaVoice) &&
          (await takePending(
            owner_user_id,
            actor,
            "ledger_payment",
            sig,
            ctx.turnId,
          ));
        if (!ok) {
          await rememberPending(
            owner_user_id,
            actor,
            "ledger_payment",
            sig,
            ctx.turnId,
          );
          return {
            confirmation_required: true,
            say: `${plan.text} Confirm? Reply *yes* to save.`,
            note:
              ctx.fromVoice || ctx.viaVoice
                ? "Nothing is saved yet. Payments are confirmed by a typed yes, not a voice note: show the 'say' text and ask them to type yes."
                : "Nothing is saved yet. Show the 'say' text, wait for their yes, then call again with the same details and confirmed = true.",
          };
        }
        const r = await recordTestPayment(
          owner_user_id,
          plan,
          actor,
          `${sig}:${ctx.turnId || "x"}`,
        );
        return r.booked
          ? {
              saved: true,
              text: r.text,
              total: unitsText(r.balance_units, plan.ledger),
            }
          : { waiting: true, text: r.text };
      }

      case "ops_ledger_correct": {
        const scheme = await getScheme(owner_user_id);
        if (!scheme) return { error: NOT_INSTALLED_TEXT };
        assertActive(scheme);
        const plan = await planCorrection(owner_user_id, scheme, actor, input);
        const sig = signature({
          e: plan.entry.entry_id,
          n: plan.replacement,
          r: plan.reason,
        });
        // Never from a voice note: the yes must be typed.
        const ok =
          (input.confirmed === true || ctx.userSaidYes === true) &&
          !(ctx.fromVoice || ctx.viaVoice) &&
          (await takePending(
            owner_user_id,
            actor,
            "ledger_correct",
            sig,
            ctx.turnId,
          ));
        if (!ok) {
          await rememberPending(
            owner_user_id,
            actor,
            "ledger_correct",
            sig,
            ctx.turnId,
          );
          return {
            confirmation_required: true,
            say: `${plan.text} Confirm? Reply *yes* to correct it.`,
            note:
              ctx.fromVoice || ctx.viaVoice
                ? "Nothing changed yet. Ledger corrections are confirmed by a typed yes, not a voice note: show the 'say' text and ask them to type yes."
                : "Nothing changed yet. Show the 'say' text, wait for their yes, then call again with the same details and confirmed = true.",
          };
        }
        const r = await applyCorrection(
          owner_user_id,
          plan,
          actor,
          `${sig}:${ctx.turnId || "x"}`,
        );
        return {
          corrected: true,
          text: r.text,
          total: unitsText(r.balance_units, plan.view.ledger),
        };
      }

      case "ops_ledger_opening": {
        const scheme = await getScheme(owner_user_id);
        if (!scheme) return { error: NOT_INSTALLED_TEXT };
        assertActive(scheme);
        const plan = await planOpening(owner_user_id, scheme, actor, input);
        const sig = signature({
          m: plan.view.member.record_id,
          u: plan.units,
          a: plan.amount,
          p: plan.paid_due_ids.length,
          n: plan.note,
        });
        const ok =
          (input.confirmed === true || ctx.userSaidYes === true) &&
          !(ctx.fromVoice || ctx.viaVoice) &&
          (await takePending(
            owner_user_id,
            actor,
            "ledger_opening",
            sig,
            ctx.turnId,
          ));
        if (!ok) {
          await rememberPending(
            owner_user_id,
            actor,
            "ledger_opening",
            sig,
            ctx.turnId,
          );
          return {
            confirmation_required: true,
            say: `${plan.text} Confirm? Reply *yes* to save.`,
            note:
              ctx.fromVoice || ctx.viaVoice
                ? "Nothing is saved yet. Opening balances are confirmed by a typed yes, not a voice note: show the 'say' text and ask them to type yes."
                : "Nothing is saved yet. Show the 'say' text, wait for their yes, then call again with the same details and confirmed = true.",
          };
        }
        const r = await applyOpening(
          owner_user_id,
          plan,
          actor,
          `${sig}:${ctx.turnId || "x"}`,
        );
        return {
          saved: true,
          text: r.text,
          total: unitsText(r.balance_units, plan.view.ledger),
        };
      }

      case "ops_weekly_report": {
        const d = await weeklyData(owner_user_id, {
          period: input.week === "last" ? "last" : "this",
        });
        return { report: weeklyText(d) };
      }

      case "ops_create_recurring_task": {
        const list = await listActiveStaff(owner_user_id);
        const p = pickStaff(list, input.assignee);
        if (p.error) return p;
        const { recurring, duplicate } = await createRecurringTask(
          owner_user_id,
          {
            title: input.title,
            details: input.details,
            assignee: p.staff,
            createdBy: actor.staff_id || null,
            priority: input.priority,
            time: input.time,
            days: input.days,
          },
        );
        return {
          recurring_task_created: true,
          already_existed: duplicate || undefined,
          recurring,
        };
      }

      case "ops_list_recurring_tasks": {
        let assignedTo = null;
        if (input.assignee) {
          const p = pickStaff(
            await listActiveStaff(owner_user_id),
            input.assignee,
          );
          if (p.error) return p;
          assignedTo = p.staff.staff_id;
        }
        const recurring_tasks = await listRecurringTasks(owner_user_id, {
          assignedTo,
        });
        return { recurring_tasks, count: recurring_tasks.length };
      }

      case "ops_pause_recurring_task": {
        const r = await resolveRecurringTask(owner_user_id, input.recurring);
        if (r.error) return r;
        const status = input.action === "resume" ? "active" : "paused";
        const recurring = await setRecurringStatus(
          owner_user_id,
          r.recurring,
          status,
        );
        return { updated: true, recurring };
      }

      case "ops_create_checklist": {
        const { checklist, replaced } = await createChecklist(owner_user_id, {
          name: input.name,
          steps: input.steps,
          createdBy: actor.staff_id || null,
        });
        return {
          checklist_saved: true,
          replaced: replaced || undefined,
          checklist,
        };
      }

      case "ops_list_checklists": {
        const checklists = await listChecklists(owner_user_id);
        return { checklists, count: checklists.length };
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

      case "ops_set_reminder": {
        let target;
        const self = actor.staff_id && (await getStaffById(actor.staff_id));
        if (input.person) {
          const p = pickStaff(
            await listActiveStaff(owner_user_id),
            input.person,
          );
          if (p.error) {
            // "me" / their own name for staff
            if (actor.role === "staff" && self) target = self;
            else return p;
          } else {
            target = { ...p.staff, owner_user_id, status: "active" };
          }
        } else if (self) {
          target = self;
        } else {
          return { error: "Who should get the reminder?" };
        }
        if (actor.role === "staff" && target.staff_id !== actor.staff_id) {
          return {
            error:
              "You can only set reminders for yourself. A manager can remind other people.",
          };
        }

        let task = null;
        if (input.task) {
          const r = await resolveTask(owner_user_id, input.task, {
            onlyAssignedTo: target.staff_id,
          });
          if (r.error) return r;
          task = r.task;
        }
        if (ctx.viaVoice && target.staff_id !== actor.staff_id) {
          // A reminder for SOMEONE ELSE set by voice: confirm first (misheard
          // name or time would message the wrong person).
          return {
            confirmation_required: true,
            summary: {
              person: target.name,
              message: String(input.message || "").trim(),
              when: whenLabel(input.when),
            },
            note: "NOT set yet and nobody was messaged. Tell the manager exactly what you understood (who, what, when) and ask them to reply yes to confirm.",
          };
        }
        const { reminder, duplicate } = await createReminder(owner_user_id, {
          staff: target,
          createdBy: actor.staff_id || null,
          when: input.when,
          message: input.message,
          task,
          escalateAfterMinutes: isPrivileged(actor.role)
            ? input.follow_up_after_minutes
            : undefined,
        });
        return {
          reminder_set: true,
          already_existed: duplicate ? true : undefined,
          reminder,
        };
      }

      case "ops_list_reminders": {
        let staffId = null;
        if (actor.role === "staff") staffId = actor.staff_id;
        else if (input.person) {
          const p = pickStaff(
            await listActiveStaff(owner_user_id),
            input.person,
          );
          if (p.error) return p;
          staffId = p.staff.staff_id;
        }
        const reminders = await listReminders(owner_user_id, { staffId });
        return { reminders, count: reminders.length };
      }

      case "ops_cancel_reminder": {
        return await cancelReminder(owner_user_id, input.reminder, {
          onlyFor: actor.role === "staff" ? actor.staff_id : null,
        });
      }

      case "ops_get_settings":
        return await currentSettings(owner_user_id);

      case "ops_update_setting": {
        let person = null;
        if (input.person) {
          const p = pickStaff(
            await listActiveStaff(owner_user_id),
            input.person,
          );
          if (p.error) return p;
          person = p.staff;
        }
        return await updateSettingByChat(ctx, {
          setting: input.setting,
          value: input.value,
          feature: input.feature,
          person,
          confirmed: input.confirmed === true,
        });
      }

      default:
        return { error: "Unknown action." };
    }
  } catch (err) {
    if (err instanceof OpsInputError) return { error: err.message };
    if (
      err instanceof RecordError ||
      err instanceof ValueError ||
      err instanceof SystemError
    )
      return { error: err.message };
    if (err instanceof LedgerError)
      return err.candidates
        ? { error: err.message, candidates: err.candidates }
        : { error: err.message };
    console.error(`[OpsTools] ${name} failed:`, err);
    return { error: "Something went wrong. Please try again." };
  }
}

export { isPrivileged };
