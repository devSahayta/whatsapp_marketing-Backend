// config/opsTemplates.js
//
// Phase 8: the standard set of Team / OS WhatsApp templates. On the shared
// Samvaadik number these were created by hand. A business that switches to
// its own number gets this whole set submitted to ITS WhatsApp account
// (opsTemplateRegistryService.provisionTemplates), and the team only moves
// once every one of them is approved.
//
// Names, the number of {{n}} values and the buttons must stay exactly as the
// code sends them (opsNotifyService / opsDigestService / opsReminderService
// ...): a template is sent by name with positional values and one payload per
// quick-reply button.
//
// Adding a template later: add it here, then "Check templates" on the
// Channel settings submits whatever is missing for businesses on their own
// number. Until it is approved there, messages that need it wait in
// ops_outbox.
//
// Not in the set yet: the Phase 5 scheme templates for the team
// (ops_rate_prompt, ops_payment_confirm_request, ops_scheme_alert). Nothing
// sends them yet; add them here when the code that sends them is built.

export const OPS_TEMPLATE_LANGUAGE = "en_US";

// On a business's own number the brand is the business, not "Samvaadik".
const FOOTER = "Team work assistant. Reply STOP to leave.";

const quick = (...labels) => labels.map((text) => ({ type: "QUICK_REPLY", text }));

export const OPS_TEMPLATE_SET = [
  {
    key: "ops_task_assigned",
    category: "UTILITY",
    body: "Hi {{1}}, you have a new task from {{2}}: {{3}}. Due: {{4}}. Reply here if you have any question about it.",
    example: ["Ravi", "Priya", "Pack the 40 Diwali orders", "5 Dec, 6:00 pm"],
    footer: FOOTER,
    buttons: quick("Got it", "Show my tasks"),
  },
  {
    key: "ops_daily_tasks",
    category: "UTILITY",
    body: "Good morning {{1}}! Your work at {{2}} for today: {{3}}. Tap below to see the full list, or reply with any update.",
    example: ["Ravi", "Sharma Traders", "3 open tasks, 1 due today (Pack the 40 Diwali orders)"],
    footer: FOOTER,
    buttons: quick("Show my tasks"),
  },
  {
    key: "ops_evening_checkin",
    category: "UTILITY",
    body: "Hi {{1}}, how did work go today at {{2}}? You still have {{3}}. Please reply with a short update on what you finished and anything that is stuck.",
    example: ["Ravi", "Sharma Traders", "2 open tasks (1 overdue)"],
    footer: FOOTER,
    buttons: quick("Send update", "Show my tasks"),
  },
  {
    key: "ops_reminder",
    category: "UTILITY",
    body: "Hi {{1}}, a reminder from {{2}}: {{3}}. Reply here once it is done or if you need help.",
    example: ["Ravi", "Priya at Sharma Traders", "Call the supplier about the late delivery"],
    footer: FOOTER,
    buttons: quick("Mark done", "Show my tasks"),
  },
  {
    key: "ops_owner_summary",
    category: "UTILITY",
    body: "Hi {{1}}, here is today's team summary for {{2}}: {{3}} tasks done, {{4}} still open and {{5}} overdue. {{6}} of your team sent an update today. Tap below for the details.",
    example: ["Priya", "Sharma Traders", "5", "7", "2", "4 of 6 people"],
    footer: FOOTER,
    buttons: quick("Show details"),
  },
  {
    key: "ops_task_done",
    category: "UTILITY",
    body: "Hi {{1}}, {{2}} has finished the task: {{3}}. Their reply: {{4}}. Still missing: {{5}}. Tap below to see your team's tasks.",
    example: ["Priya", "Ravi", "Send the stock list", "Stock list sent, 40 items", "nothing"],
    buttons: quick("Show team tasks"),
  },
  {
    key: "ops_task_done_photo",
    category: "UTILITY",
    header: "IMAGE",
    body: "Hi {{1}}, {{2}} has finished the task: {{3}} and sent this photo as proof. Their note: {{4}}. Tap below to see your team's tasks.",
    example: ["Priya", "Ravi", "Clean the showcase", "Showcase cleaned and glass polished"],
    buttons: quick("Show team tasks"),
  },
  {
    key: "ops_task_escalation",
    category: "UTILITY",
    body: "Hi {{1}}, {{2}} has not finished the task {{3}} yet. It was due {{4}}. You may want to check with them.",
    example: ["Priya", "Ravi", "Pack the 40 Diwali orders", "today at 6:00 pm"],
    footer: FOOTER,
    buttons: quick("Show team tasks"),
  },
  // Phase 8: sent from the NEW number when the team moves to it. Their answer
  // (YES / STOP) is their fresh consent for this number.
  {
    key: "ops_channel_switch",
    category: "UTILITY",
    body: "Namaste {{1}}! The {{2}} team assistant is now on this number. Reply YES to continue here, or STOP to leave the team.",
    example: ["Ravi", "Navratna"],
    buttons: quick("YES", "STOP"),
  },
];

export const OPS_TEMPLATE_BY_KEY = new Map(OPS_TEMPLATE_SET.map((t) => [t.key, t]));

/** Meta's components for one template (header handle only for IMAGE headers). */
export function metaComponents(def, { headerHandle = null } = {}) {
  const components = [];
  if (def.header === "IMAGE") {
    components.push({
      type: "HEADER",
      format: "IMAGE",
      example: { header_handle: [headerHandle] },
    });
  }
  components.push({
    type: "BODY",
    text: def.body,
    example: { body_text: [def.example] },
  });
  if (def.footer) components.push({ type: "FOOTER", text: def.footer });
  if (def.buttons?.length) components.push({ type: "BUTTONS", buttons: def.buttons });
  return components;
}
