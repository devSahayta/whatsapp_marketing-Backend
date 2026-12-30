// config/opsFeatures.js
//
// The feature registry (Phase 6). Every Team / OS feature a business can
// have, its default, and what it needs. A business's own choices are rows in
// ops_features; no row = the default below. A feature that is OFF does not
// exist for that business: its tools are not offered to the AI, its fast
// replies do not answer, its jobs do not run and its menu items are hidden.
//
//   key          : stored in ops_features.feature_key
//   label / help : what the owner sees on Team -> Settings -> Features
//   phase        : the plan phase that builds it
//   default      : on or off when the business has no row
//   built        : false = not built yet. Hidden from owners and the AI,
//                  always OFF unless we (Samvaadik) switch it on in the
//                  database for a test business
//   locked       : the owner cannot switch it off (the core of the assistant)
//   needs        : features that must be ON for this one to work
//   tools        : assistant tools that exist only while this is ON

export const FEATURES = [
  // ── Starter set (built, ON by default) ────────────────────────────────────
  {
    key: "tasks",
    label: "Tasks and reminders",
    help: "Give tasks, get updates and set reminders on WhatsApp. This is the core of the team assistant.",
    phase: 0,
    default: true,
    built: true,
    locked: true,
  },
  {
    key: "recurring",
    label: "Repeating tasks",
    help: "Tasks that create themselves on a schedule, e.g. every morning at 9.",
    phase: 2,
    default: true,
    built: true,
    needs: ["tasks"],
    tools: [
      "ops_create_recurring_task",
      "ops_list_recurring_tasks",
      "ops_pause_recurring_task",
    ],
  },
  {
    key: "checklists",
    label: "Checklists",
    help: "Saved lists of steps (like an opening checklist) that staff tick off one by one.",
    phase: 2,
    default: true,
    built: true,
    needs: ["tasks"],
    tools: ["ops_create_checklist", "ops_list_checklists"],
  },
  {
    key: "escalation",
    label: "Overdue follow-ups",
    help: "When a task is overdue: remind the person, then tell their manager, then you.",
    phase: 2,
    default: true,
    built: true,
    needs: ["tasks"],
  },
  {
    key: "photo_proof",
    label: "Photo proof",
    help: "Ask for a photo when a task is done. Photos are kept for 30 days.",
    phase: 3,
    default: true,
    built: true,
    needs: ["tasks"],
  },
  {
    key: "weekly_report",
    label: "Weekly report",
    help: "How the team's week went: sent every week and available on request.",
    phase: 4,
    default: true,
    built: true,
    needs: ["tasks"],
    tools: ["ops_weekly_report"],
  },

  // Phase 8: the team on the business's own WhatsApp number. Built, but
  // `built: false` on purpose: owners can't switch it themselves. We turn it
  // on per business with a row in ops_features (see
  // migrations/phase8_channels.sql); then Team -> Settings shows the
  // "WhatsApp number" section.
  {
    key: "own_channel",
    label: "Your own WhatsApp number for the team",
    help: "Your team talks to the assistant on your own WhatsApp number instead of the Samvaadik number.",
    phase: 8,
    default: false,
    built: false,
  },

  // ── Later phases (not built yet: hidden, OFF) ─────────────────────────────
  {
    key: "systems",
    label: "Gold scheme (Swarna Sanchay)",
    help: "Run a savings scheme: add members on WhatsApp or the dashboard, get each member's instalment calendar, set the daily gold rate (kept with history), and keep each member's gold ledger in grams.",
    phase: 7,
    default: false,
    built: true,
    needs: ["tasks"],
    tools: [
      "ops_record_create",
      "ops_record_find",
      "ops_value_set",
      "ops_value_get",
      "ops_ledger_get",
      "ops_ledger_test_payment",
      "ops_ledger_correct",
      "ops_ledger_opening",
    ],
  },
  {
    key: "followup_tasks",
    label: "Customer follow-up tasks",
    phase: 10,
    default: false,
    built: false,
    needs: ["tasks"],
  },
  {
    key: "scheme_payments",
    label: "Online payments into your Razorpay",
    phase: 11,
    default: false,
    built: false,
    needs: ["systems"],
  },
  {
    key: "hr_holidays",
    label: "Holiday calendar",
    phase: 14,
    default: false,
    built: false,
  },
  {
    key: "hr_leave",
    label: "Leave requests",
    phase: 14,
    default: false,
    built: false,
  },
  {
    key: "hr_attendance",
    label: "Attendance",
    phase: 14,
    default: false,
    built: false,
  },
  {
    key: "hr_policy",
    label: "HR policy answers",
    phase: 14,
    default: false,
    built: false,
  },
  {
    key: "capture_expenses",
    label: "Bills and expenses",
    phase: 19,
    default: false,
    built: false,
  },
  {
    key: "capture_payments",
    label: "Payment screenshots",
    phase: 19,
    default: false,
    built: false,
  },
  {
    key: "capture_visits",
    label: "Visits",
    phase: 19,
    default: false,
    built: false,
  },
  {
    key: "approvals",
    label: "Approvals",
    phase: 20,
    default: false,
    built: false,
  },
  {
    key: "cash_book",
    label: "Cash book",
    phase: 20,
    default: false,
    built: false,
  },
  {
    key: "receivables",
    label: "Money owed",
    phase: 20,
    default: false,
    built: false,
  },
  {
    key: "enquiries",
    label: "Walk-ins and follow-up messages",
    phase: 21,
    default: false,
    built: false,
  },
  {
    key: "memory",
    label: "Business memory",
    phase: 22,
    default: false,
    built: false,
  },
  { key: "exports", label: "Exports", phase: 22, default: false, built: false },
  {
    key: "alerts",
    label: "Alerts and scorecards",
    phase: 23,
    default: false,
    built: false,
  },
  {
    key: "dashboards",
    label: "Build your own dashboards",
    phase: 24,
    default: false,
    built: false,
  },
  {
    key: "automations",
    label: "Automations",
    phase: 24,
    default: false,
    built: false,
  },
  {
    key: "integrations",
    label: "Sheets / Tally / payment links",
    phase: 25,
    default: false,
    built: false,
  },
  {
    key: "voice_replies",
    label: "Voice replies and more languages",
    phase: 26,
    default: false,
    built: false,
  },
  {
    key: "pack",
    label: "Industry pack",
    phase: 27,
    default: false,
    built: false,
  },
];

export const FEATURE_BY_KEY = new Map(FEATURES.map((f) => [f.key, f]));

/** Tool name -> the feature it belongs to (tools not listed need only "tasks"). */
export const TOOL_FEATURE = new Map(
  FEATURES.flatMap((f) => (f.tools || []).map((t) => [t, f.key])),
);

/** Features the owner may switch on/off (built and not locked). */
export function ownerSwitchable(key) {
  const f = FEATURE_BY_KEY.get(key);
  return !!f && f.built && !f.locked;
}
