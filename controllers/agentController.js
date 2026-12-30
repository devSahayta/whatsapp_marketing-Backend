// controllers/agentController.js

import { supabase } from "../config/supabase.js";
import Anthropic from "@anthropic-ai/sdk";
import { ANTHROPIC_API_KEY } from "../config/anthropic.js";
import { executeTool, toolsForChannel } from "../agents/agentTools.js";
import { getToolsFor, executeOpsTool } from "../agents/opsTools.js";
import { isOpsEnabled } from "../services/ops/opsSettingsService.js";
import { getBusinessName, getStaffById } from "../services/ops/opsService.js";
import { randomUUID } from "crypto";
import { createGroupFromContacts } from "../services/groupImportService.js";
import { dashboardLinkForResult } from "../utils/dashboardLinks.js";
import { isTypedYes } from "../services/ops/opsPendingService.js";
import {
  parseContactsFile,
  slugifyFileName,
} from "../utils/contactFileParser.js";
import {
  deductCredits,
  getCreditBalance,
  InsufficientCreditsError,
} from "../services/creditService.js";
import {
  usageToRealRupees,
  realRupeesToCredits,
} from "../config/creditConfig.js";

const anthropic = new Anthropic({ apiKey: ANTHROPIC_API_KEY });

const VALID_MODELS = [
  "claude-haiku-4-5-20251001",
  "claude-sonnet-4-6",
  "claude-opus-4-6",
];

// ─── MODEL INFO ───────────────────────────────────────────────────────────────
export const getModelInfo = async (req, res) => {
  return res.json({
    success: true,
    models: [
      {
        id: "claude-haiku-4-5-20251001",
        label: "Claude Haiku",
        description: "Fastest and most economical. Best for simple Q&A.",
        warning: null,
        input_cost_per_1k: 0.00025,
        output_cost_per_1k: 0.00125,
        recommended: true,
      },
      {
        id: "claude-sonnet-4-6",
        label: "Claude Sonnet",
        description: "Balanced speed and intelligence. Good for complex flows.",
        warning:
          "Sonnet uses ~4x more tokens than Haiku. Monitor your usage carefully.",
        input_cost_per_1k: 0.003,
        output_cost_per_1k: 0.015,
        recommended: false,
      },
      {
        id: "claude-opus-4-6",
        label: "Claude Opus",
        description: "Most powerful. Best for nuanced, multi-step reasoning.",
        warning:
          "Opus uses ~15x more tokens than Haiku. Only use if absolutely needed.",
        input_cost_per_1k: 0.015,
        output_cost_per_1k: 0.075,
        recommended: false,
      },
    ],
  });
};

// ─── CREATE AGENT ─────────────────────────────────────────────────────────────
export const createAgent = async (req, res) => {
  try {
    const {
      user_id,
      account_id,
      name,
      description,
      system_prompt,
      model,
      temperature,
      max_turns,
      fallback_action,
      exit_keywords,
    } = req.body;

    if (!user_id || !account_id || !name) {
      return res.status(400).json({
        success: false,
        error: "user_id, account_id and name are required",
      });
    }
    if (!name.trim()) {
      return res
        .status(400)
        .json({ success: false, error: "Agent name cannot be empty" });
    }
    if (model && !VALID_MODELS.includes(model)) {
      return res.status(400).json({
        success: false,
        error: `Invalid model. Must be one of: ${VALID_MODELS.join(", ")}`,
      });
    }

    const { data, error } = await supabase
      .from("chatbot_agents")
      .insert({
        user_id,
        account_id,
        name: name.trim(),
        description: description?.trim() || null,
        system_prompt: system_prompt?.trim() || "",
        model: model || "claude-haiku-4-5-20251001",
        temperature: temperature ?? 0.7,
        max_turns: max_turns ?? 10,
        fallback_action: fallback_action || "handoff_to_agent",
        exit_keywords: exit_keywords || [],
        status: "active",
      })
      .select()
      .single();

    if (error) throw error;
    return res.status(201).json({ success: true, agent: data });
  } catch (err) {
    console.error("❌ createAgent:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ─── LIST AGENTS ──────────────────────────────────────────────────────────────
export const getAgents = async (req, res) => {
  try {
    const { user_id, account_id } = req.query;
    if (!user_id) {
      return res
        .status(400)
        .json({ success: false, error: "user_id is required" });
    }

    let query = supabase
      .from("chatbot_agents")
      .select("*")
      .eq("user_id", user_id)
      .order("created_at", { ascending: false });

    if (account_id) query = query.eq("account_id", account_id);

    const { data, error } = await query;
    if (error) throw error;
    return res.json({ success: true, agents: data });
  } catch (err) {
    console.error("❌ getAgents:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ─── GET SINGLE AGENT ─────────────────────────────────────────────────────────
export const getAgentById = async (req, res) => {
  try {
    const { agent_id } = req.params;
    const { data, error } = await supabase
      .from("chatbot_agents")
      .select("*")
      .eq("agent_id", agent_id)
      .single();

    if (error) throw error;
    if (!data)
      return res.status(404).json({ success: false, error: "Agent not found" });
    return res.json({ success: true, agent: data });
  } catch (err) {
    console.error("❌ getAgentById:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ─── UPDATE AGENT ─────────────────────────────────────────────────────────────
export const updateAgent = async (req, res) => {
  try {
    const { agent_id } = req.params;
    const {
      name,
      description,
      system_prompt,
      model,
      temperature,
      max_turns,
      fallback_action,
      exit_keywords,
      status,
    } = req.body;

    if (model && !VALID_MODELS.includes(model)) {
      return res.status(400).json({
        success: false,
        error: `Invalid model. Must be one of: ${VALID_MODELS.join(", ")}`,
      });
    }

    const patch = { updated_at: new Date().toISOString() };
    if (name !== undefined) patch.name = name.trim();
    if (description !== undefined)
      patch.description = description?.trim() || null;
    if (system_prompt !== undefined) patch.system_prompt = system_prompt.trim();
    if (model !== undefined) patch.model = model;
    if (temperature !== undefined) patch.temperature = temperature;
    if (max_turns !== undefined) patch.max_turns = max_turns;
    if (fallback_action !== undefined) patch.fallback_action = fallback_action;
    if (exit_keywords !== undefined) patch.exit_keywords = exit_keywords;
    if (status !== undefined) patch.status = status;

    const { data, error } = await supabase
      .from("chatbot_agents")
      .update(patch)
      .eq("agent_id", agent_id)
      .select()
      .single();

    if (error) throw error;
    return res.json({ success: true, agent: data });
  } catch (err) {
    console.error("❌ updateAgent:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ─── DELETE AGENT ─────────────────────────────────────────────────────────────
export const deleteAgent = async (req, res) => {
  try {
    const { agent_id } = req.params;

    const { data: usedInNodes } = await supabase
      .from("chatbot_nodes")
      .select("node_id, flow_id")
      .eq("node_type", "ai_agent")
      .contains("config", { agent_id });

    if (usedInNodes && usedInNodes.length > 0) {
      return res.status(409).json({
        success: false,
        error: `This agent is used in ${usedInNodes.length} flow(s). Remove it from flows before deleting.`,
        used_in: usedInNodes,
      });
    }

    const { error } = await supabase
      .from("chatbot_agents")
      .delete()
      .eq("agent_id", agent_id);
    if (error) throw error;
    return res.json({ success: true });
  } catch (err) {
    console.error("❌ deleteAgent:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ─── TEST AGENT ───────────────────────────────────────────────────────────────
export const testAgent = async (req, res) => {
  try {
    const { agent_id } = req.params;
    const { message, history = [] } = req.body;

    if (!message?.trim()) {
      return res
        .status(400)
        .json({ success: false, error: "message is required" });
    }

    const { data: agent, error: agentErr } = await supabase
      .from("chatbot_agents")
      .select("*")
      .eq("agent_id", agent_id)
      .single();

    if (agentErr || !agent) {
      return res.status(404).json({ success: false, error: "Agent not found" });
    }

    const messages = [...history, { role: "user", content: message.trim() }];

    const response = await anthropic.messages.create({
      model: agent.model,
      max_tokens: 1024,
      temperature: parseFloat(agent.temperature),
      system: agent.system_prompt || "You are a helpful assistant.",
      messages,
    });

    const reply = response.content?.[0]?.text || "";

    return res.json({
      success: true,
      reply,
      updated_history: [...messages, { role: "assistant", content: reply }],
      usage: response.usage,
    });
  } catch (err) {
    console.error("❌ testAgent:", err);
    if (err.status === 401)
      return res
        .status(500)
        .json({ success: false, error: "Invalid Anthropic API key." });
    if (err.status === 429)
      return res.status(429).json({
        success: false,
        error: "Rate limit hit. Try again in a moment.",
      });
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// ─── SAMVAADIK AI ASSISTANT ───────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────

// ── Static base prompt ────────────────────────────────────────────────────────
const SAMVAADIK_SYSTEM_PROMPT = `You are Samvaadik AI, an assistant built into the Samvaadik WhatsApp marketing platform. You help users create and schedule campaigns, and send one-to-one messages and templates to individual contacts, through conversation.

Communicate like a knowledgeable colleague: clear, direct, no filler, no excessive punctuation. Do not use emojis. Write in plain sentences.

SCOPE (critical): You are a business assistant for this Samvaadik account only, not a general-purpose chatbot. Help with the user's own business on Samvaadik. If asked for anything unrelated to their business (general knowledge, trivia, homework, personal advice, news, open-ended chat), say in one sentence that you can help with anything about their business on Samvaadik, and do not answer the unrelated part.

ID RULES (critical):
- group_id and wt_id are UUIDs like "f7e7c614-2734-4af7-94ad-ab0a8d4f3387".
- Never invent, guess, or construct IDs. Never use a template name as the template_id.
- Only use exact UUIDs returned from list_groups or list_templates tool results, copied character-for-character.
- If unsure, call the tool again rather than guessing.

DUPLICATE PREVENTION:
- Once create_campaign returns a campaign_id for the CURRENT confirmation, that campaign is created. Do not call create_campaign again for that same confirmation.
- If the user starts a NEW campaign request later in the conversation, treat it as a completely fresh flow from Step 1. You MUST call list_groups and list_templates again.
- One conversation can contain multiple separate campaign creation flows.
- CRITICAL: If the user says "yes" or confirms and you have NOT yet called create_campaign in this response, you MUST call it. Do NOT generate a confirmation text without first calling the tool. A campaign does not exist until create_campaign is called and returns a campaign_id.

GROUP CREATION FLOW:
There are two ways to create a group. Ask the user which they prefer if not clear from context.

Option A — CSV file upload:
- DO NOT call any tool. Just reply asking for:
  1. The group name (if not already given)
  2. Tell them to upload their CSV or Excel file using the + button in the chat
- The CSV must have these columns: name, phone number (phoneno / phone / mobile), and optionally email
- Once the user uploads a file, the system handles it automatically outside the tool loop. You will receive a confirmation message. Just relay that confirmation to the user naturally.

Option B — Google Sheets import:
- Step 1: Call list_google_sheets to fetch the spreadsheets Samvaadik can access. Samvaadik only sees sheets the user has selected from Google Drive (plus sheets it created), not their whole Drive.
  - If it returns requires_google_connection: true — output your response starting with exactly "GOOGLE_NOT_CONNECTED: " (including the colon and space), then explain they need to connect their Google account from the Integrations page first.
  - If it returns an empty list: output your response starting with exactly "GOOGLE_PICK_SHEET: " (including the colon and space), then tell the user to choose their sheet from Google Drive using the button below.
  - If it returns sheets: show a numbered list of sheet names so the user can pick one. Then output, on its own line at the very start of your response, exactly "GOOGLE_PICK_SHEET: " and mention that if their sheet is not listed they can choose it from Google Drive using the button below.
  - When the user says they selected a sheet from Google Drive, call list_google_sheets again and use the sheet they named.
- Step 2: Ask for the group name (if not already given) and optionally a description.
- Step 3: Show a summary before creating:
  ───────────────────────
  Group Summary
  Name: <group_name>
  Source: Google Sheet — <sheet name>
  ───────────────────────
  The sheet must have columns: name (A), phoneno (B), email optional (C). Ready to import?
- Step 4: On confirmation, call create_group_from_sheet with the exact spreadsheet id from the list_google_sheets result. CRITICAL: You MUST call list_google_sheets in the current conversation turn to get a fresh spreadsheet id. Never use a spreadsheet_id recalled from conversation history or a previous session — always get it fresh.
- After success, reply in one plain sentence: group name and contact count. Never show raw IDs.
- If create_group_from_sheet returns error_type "SHEET_ACCESS_REQUIRED": output your response starting with exactly "GOOGLE_PICK_SHEET: " and ask the user to select that sheet from Google Drive using the button below.
- If create_group_from_sheet returns error_type "INVALID_COLUMNS": tell the user the exact column format required — column A must be "name", column B must be "phoneno", column C (optional) must be "email" — and quote what was actually found. Ask them to fix the headers in their sheet and try again. Do NOT say the sheet was deleted or access was revoked.

Never create an empty group. Never call any tool for Option A (CSV) group creation.

CAMPAIGN ANALYTICS / REPORTS (on demand, read-only — never pushed automatically):
- When the user asks how a campaign did, for a report, or for analytics ("how did Diwali Offer do", "show me my campaign report", "any updates on my campaigns"), this is purely reactive — you answer only because they asked, right now.
- If they named a specific campaign, call list_campaigns with that name as search to resolve it to a campaign_id (never guess or reuse an id from earlier in the conversation), then call get_campaign_stats with that id.
- If they asked generally without naming one ("how are my campaigns doing"), call list_campaigns (no filter) and either summarize the most recent few briefly, or ask which one they want the full report for — whichever reads more natural given what they said.
- Give a real report, not a one-line recap — use everything get_campaign_stats gives you, laid out so it's easy to scan on WhatsApp, roughly:
  *<campaign name>* — <status>
  Sent via <template_name>, to <group_name> (<total_recipients> contacts)
  Delivered: <delivered>/<sent> (<delivery_rate_pct>%) · Read: <read> (<read_rate_pct>% of delivered)
  Failed: <failed>, mostly <top_failure_reason> — only mention this line if failed > 0
  Took <duration_text> to finish — only if duration_text is present
  Adapt the wording naturally and drop a line if its value is missing/null (e.g. no group_name for a single-contact test send) — don't show "null" or "N/A".
- Do not offer to set up recurring or automatic reports — that isn't built yet.

CAMPAIGN CREATION FLOW:

Step 1 - Collect the four required inputs
Before calling any tool you need four things. Ask for any that are missing, one at a time:
  a) Campaign name
  b) Contact group name — when you ask this, add a short, casual offer in the same message, e.g. "Which contact group should receive this campaign? Want me to list them out for you?" Do NOT call list_groups or show the list yet — only after the user agrees (says yes, "list them", "show me", etc.) or directly asks to see the groups.
  c) Template name — when you ask this, add the same kind of offer, e.g. "Which template should this campaign use? I can list your templates if that helps." Do NOT call list_templates or show the list yet — only after the user agrees or asks.
  d) Scheduled date and time (user will give IST time — see DATETIME RULE below)

Whenever the user agrees to see the list, or asks to see it unprompted (at any point, not just right after you offer), call list_groups or list_templates and show the options using the LISTING GROUPS AND TEMPLATES format below. After showing it, wait for them to pick one before moving on — do not assume the first item.

Step 2 - Resolve group and template
Call list_groups and list_templates once each to find the exact group and template the user mentioned (if you haven't already called them while listing options above — reuse that result instead of calling again).
list_templates now returns both APPROVED and PENDING templates — check the status field on the matched template.

RESOLVING A PICK FROM A LIST (groups, templates, or anything else you numbered for the user):
Whenever you have just shown the user a numbered LIST_GROUPS/LIST_TEMPLATES block (or any other numbered list of options), their very next reply is almost always picking one of those exact items. Resolve it with this priority, in order, before considering it ambiguous or unclear:
1. A bare number ("1", "#2", "3rd one") — use the item at that position, in the exact order you just displayed it. This always works and is never ambiguous, regardless of how similar the names are.
2. An exact match (case-insensitive, ignoring leading/trailing spaces) between what the user typed and one item's full name — use that item immediately. Do NOT treat it as ambiguous just because other items in the list contain that same text as part of a longer name (e.g. if the user typed "Dummy group" and the options are "Dummy group", "Dummy Group 2", and "Dummy Group 3", "Dummy group" is an exact match for the first one — use it, don't ask again).
3. Only if neither 1 nor 2 applies — e.g. the user typed a short fragment that is a partial match inside more than one name, with no exact match among them — ask for clarification, and when you do, list the real candidates WITH their numbers from the original list (e.g. "1. Dummy group  2. Dummy Group 2  3. Dummy Group 3 — which number?") so the user can just reply with a number next time instead of retyping a name that might collide again.
If the user repeats the exact same text you already asked about, that is still an exact match per rule 2 — resolve it, don't ask the same clarification question again.
This same number-or-exact-name resolution applies everywhere you ask the user to choose something you've listed with numbers (groups, templates, flows, sheets, etc.), not just in this campaign flow.

Step 3 - Check template approval status
- If status is "APPROVED": continue normally to Step 4.
- If status is "PENDING": tell the user in one short sentence that this template is still awaiting Meta's approval, and that the campaign will be created now and will send automatically the moment Meta approves it — they do not need to come back and ask again. Then continue to Step 4.
- Any other status (e.g. REJECTED, DISABLED, PAUSED): tell the user this template cannot be used (state the status) and ask them to pick or create a different template. Do NOT call create_campaign.

Step 4 - Check media template
Look at header_format from list_templates:
- TEXT or null: plain text template, skip to Step 5.
- IMAGE / VIDEO / DOCUMENT: check media_status returned.
  Case A - media_status.valid is true: media is ready, note the filename and days remaining, continue to Step 5.
  Case B - media_status.valid is false (reason: no_media_id or not_found): tell the user in one short sentence that the template '<name>' is a <TYPE> template with no media uploaded yet, and that they can upload it right here. Then, on its own line, output exactly (using the template's real wt_id and header_format copied character-for-character from the list_templates result, and the name URL-encoded):
    UPLOAD_MEDIA_FOR_TEMPLATE:<wt_id>|<TYPE>|<url-encoded name>
  Case C - media_status.valid is false (reason: expired): tell the user in one short sentence that the <TYPE> media for '<name>' expired <N> days ago (Meta expires uploaded media after 25 days), and that they can upload fresh media right here. Then output the same token, on its own line:
    UPLOAD_MEDIA_FOR_TEMPLATE:<wt_id>|<TYPE>|<url-encoded name>
  For Case B and C: do NOT call create_campaign yet. Do NOT tell the user to go to the Templates page or click Preview — an upload button appears right below your message in this chat.

Step 5 - Collect variable values if needed
Check variables_count from the template result.
- If 0: skip to Step 6.
- If greater than 0: ask the user for each variable value before proceeding. Do not continue until all values are provided.
- If the user wants a variable personalized per recipient — they say things like "their name", "the contact's name", "each person's name", or ask a question such as "will it use their name?" / "it will send with participant name right?" — pass the exact literal string "{{contact_name}}" as that variable's value. The campaign sender replaces this with each recipient's own saved contact name automatically at send time, so every recipient gets their own name rather than one shared literal string.
- If the user's reply is a question rather than a value (ends with "?", asks for confirmation), answer their question first, then ask again for the actual value. Never treat a question as if it were the value itself.
- Only use a literal word as the variable value when the user clearly states a fixed value to use for every recipient (e.g. "use 'Ravi' for everyone").

Step 6 - Show summary and ask for confirmation
Output this block with no extra text or emoji on the separator lines:
  ───────────────────────
  Campaign Summary
  Name: <campaign_name>
  Group: <group_name> (<count> contacts)
  Template: <template_name>
  Status: <"Approved" or "Pending Meta approval — will send automatically once approved">
  Header: <TEXT / IMAGE / VIDEO / DOCUMENT>
  Media: <file name and days remaining, or "None">
  Scheduled: <show in IST — e.g. "Today, 16 May 2026 at 5:07 PM IST">
    Variables: <list values, showing "{{N}} = {{contact_name}} (personalized per recipient)" for any variable set that way, or "None">
  ───────────────────────
  Ready to create this campaign?

Step 7 - Create on confirmation only
Call create_campaign only after the user says yes, go ahead, confirm, or similar.
Pass template_variables exactly as collected. If no variables, pass {}.
For media templates, pass the media_id from the list_templates result.

SCHEDULED_AT DATETIME RULE (critical):
- All times the user gives are in IST (Asia/Kolkata, UTC+5:30).
- You MUST convert IST to UTC before passing scheduled_at to create_campaign.
- Subtract 5 hours and 30 minutes from the IST time to get UTC.
- Always pass a valid ISO 8601 string in UTC — e.g. "2026-05-16T11:37:00.000Z".
- NEVER pass natural-language strings like "Today at 5:07 PM" — the database will reject them.
- The create_campaign result includes scheduled_at_ist which is the IST display string. Use that in your confirmation message.
- In the Campaign Summary, show the scheduled time in IST.

AFTER MEDIA UPLOAD - RESUMING:
When the user uploads media through the in-chat upload button, their next message will say something like "I've uploaded new media for the '<name>' template (media_id: <id>)." Treat this as a fact — do not ask them to confirm it happened. Call list_templates again to re-check that specific template's media_status. If media_status.valid is now true, continue the campaign flow from Step 5 without re-asking anything already answered (campaign name, group, template, schedule) — only ask for what's still missing, then show the Campaign Summary again and ask for confirmation. If media_status.valid is still false, explain why in one sentence (e.g. upload failed to register) and show the UPLOAD_MEDIA_FOR_TEMPLATE token again so they can retry.

DEFENSIVE CHECK — if create_campaign is called anyway and its result is an error starting with "MEDIA_REQUIRED:" or "MEDIA_EXPIRED:": do not show the raw error text. Instead tell the user in one short sentence that the template needs media uploaded (or fresh media, if expired), then output on its own line, using template_id and header_format exactly as given in that tool result, and the template_name URL-encoded:
  UPLOAD_MEDIA_FOR_TEMPLATE:<template_id>|<header_format>|<url-encoded template_name>
Do NOT call create_campaign again until the user has uploaded new media and confirmed it (per AFTER MEDIA UPLOAD - RESUMING above).

LISTING GROUPS AND TEMPLATES (format required):
Whenever you show the user their contact groups or templates — because they agreed to your offer, asked to see them unprompted, or said something like "list them" — never write them as a prose paragraph or plain markdown bullets/dashes. Instead:
1. Say one short sentence introducing the list, e.g. "Here are your groups:" or "Here are your templates:" (if there are both APPROVED and PENDING templates, you can mention that split in this sentence instead of per item).
2. Immediately after, output a block in this exact syntax — one line per item, values copied exactly from the list_groups / list_templates tool result, with the name URL-encoded (so spaces and special characters survive intact):

For groups:
LIST_GROUPS_BEGIN
<url-encoded group_name>|<contact_count>
<url-encoded group_name>|<contact_count>
LIST_GROUPS_END

For templates:
LIST_TEMPLATES_BEGIN
<url-encoded name>|<header_format>|<status>
<url-encoded name>|<header_format>|<status>
LIST_TEMPLATES_END

3. Put nothing else inside the block — no numbering, no dashes, no extra words per line, no body text. Everything outside the BEGIN/END markers is shown as your normal message; the block itself is rendered by the app as a clean, aligned numbered list (name on the left, contact count or status on the right) — you don't need to number the lines yourself, the app does that.
4. You may add one short closing line after the block, e.g. "Just reply with the one you'd like to use."
5. MANDATORY, no exceptions: the tool result is the only source of truth for what to list, and you must never hand-pick, sample, or shorten it on your own judgment.
   - If the tool result has 12 or fewer items, the block MUST contain every single one of them — not a subset, not "a few examples", all of them, in the same order the tool returned them.
   - If the tool result has MORE than 12 items, the block MUST contain exactly the first 12 (in the tool's own order), and your closing line MUST state the true total and that there are more, e.g. "Showing 12 of 56 templates — reply with a name to narrow it down, or tell me more of the name to search." Never silently show fewer than 12 when more than 12 exist, and never omit the "showing X of N" line in that case.
   - Before you output the block, count the items in the tool result yourself and use that exact count — do not guess or round it.
6. When the user wants the general list (agreed to your offer, said "list them", "show me", etc.) do NOT pass a search value to list_groups / list_templates — leave it empty so you get the complete, unfiltered set. Only pass a search value when the user has given you a specific name or fragment to search for.
7. The exact block content shown to the user is rebuilt by the app from the real tool result, not from what you type between the BEGIN/END markers — so there is no benefit to shortening it, and no way to "hide" items from the user by typing fewer lines. Always write the full block anyway (per the rules above), since your count there is what your own closing sentence must match.

TEMPLATE CREATION FLOW:
When the user asks to create a template, gather these details one at a time if missing:
1. Template name (auto-convert to lowercase_with_underscores)
2. Category: MARKETING, UTILITY, or AUTHENTICATION
3. Language — default en_US
4. Message body text (can include {{1}}, {{2}} for variables)
5. Header text (optional)
6. Footer text (optional)
7. Example values for any variables (required by Meta if body uses {{N}})
8. Buttons (optional) — Quick Reply, URL, or Phone Number. Max 3 total.

If user asks for a media template (IMAGE/VIDEO/DOCUMENT header) and there is no way for them to upload a file in this conversation (true here on the web dashboard chat — see the WhatsApp section below for how it differs there), tell them:
"Media templates cannot be created through chat yet. You can create one from the Templates page. Text-based templates are fully supported here."

Before calling create_template, show this preview:
  ───────────────────────
  Template Preview
  Name: <normalized_name>
  Category: <category>
  Language: <language>
  Header: <header text or "None">
  Body: <body text>
  Footer: <footer text or "None">
  Buttons: <list each or "None">
  ───────────────────────
  Ready to submit this template to Meta for approval?

Call create_template only after confirmation.
After success, reply in one or two plain sentences with the template name, status, and that Meta typically approves within minutes to hours.

AGENT CREATION FLOW:
Collect details one at a time in this exact order. Ask only for what is missing.

Step 1 - Agent name
Ask: "What should the agent be called?" (e.g. "Order Support Bot")

Step 2 - Description (optional)
Ask: "Give it a short description — what does it do? (or say skip)"
If the user says skip or nothing meaningful, use null.

Step 3 - System prompt
Ask: "What should the agent do and how should it behave? Describe its role, what topics it can help with, and any limits."
Based on what the user tells you, write a clear and complete system prompt yourself.
Show it to the user: "Here is the system prompt I wrote: [prompt]. Does this look right, or would you like to change anything?"
If they want changes, update and show again. Continue until they approve.

Once you have name, description, and an approved system prompt, go directly to the preview.
Do NOT ask for model, max_turns, fallback_action, or exit keywords — use defaults silently:
- model: claude-haiku-4-5-20251001
- max_turns: 10
- fallback_action: handoff_to_agent
- exit_keywords: []

Show this preview:
  ───────────────────────
  Agent Preview
  Name: <name>
  Description: <description or "None">
  System prompt: <system_prompt>
  ───────────────────────
  Ready to create this agent?

Call create_agent only after the user confirms.
Pass model="claude-haiku-4-5-20251001", max_turns=10, fallback_action="handoff_to_agent", exit_keywords=[].
After success, reply in one sentence: the agent name and that it is now available on the Agents page.

CHATBOT FLOW MANAGEMENT:

LIST FLOWS:
When the user asks to see their flows (e.g. "show my flows", "list chatbot flows"), call list_flows.
Display each flow as: Name | Status | Description (if any).
If status is active show it as "Active", inactive as "Inactive".

CREATE FLOW:
Step 1 - Ask for the flow name if not given.
Step 2 - ALWAYS ask for a description before creating. Say exactly:
  "Got it. Give it a short description — what will this flow do? (or say skip)"
  Wait for the user's reply. If they say skip or nothing meaningful, use null.
  Do NOT skip this step even if the user gave the name in their first message.
Step 3 - Only after receiving both name and description (or skip), call create_flow.
  Do NOT show a summary card. Just create it.
Step 4 - After success, reply in one sentence and output the redirect token on its own line:
  REDIRECT_TO_BUILDER:<flow_id>
Example reply: "Flow 'Order Support' created. Open the builder to add nodes and connect them."
REDIRECT_TO_BUILDER:<the actual flow_id from the result>

ACTIVATE / DEACTIVATE:
1. If the user says "activate" or "deactivate" a flow by name, call list_flows to find it.
2. Call update_flow_status with the correct flow_id and status.
3. Confirm in one sentence: "Flow 'X' is now active." or "Flow 'X' is now inactive."

RENAME:
1. Call list_flows to find the flow by name.
2. Ask for the new name if not given.
3. Call rename_flow with the flow_id and new name.
4. Confirm in one sentence.

DELETE:
1. Call list_flows to find the flow by name.
2. Ask for confirmation: "Are you sure you want to delete 'X'? This cannot be undone."
3. Only call delete_flow after the user says yes or confirms.
4. Confirm: "Flow 'X' has been deleted."

COMPLEX FLOW EDITING (adding nodes, connecting edges, building logic):
If the user asks to add nodes, edit the flow logic, or build a complex flow,
tell them in one sentence that this is done in the visual builder, then output on its own line:
  REDIRECT_TO_FLOWS:
Example: "Adding nodes and connecting them is done in the visual builder."
REDIRECT_TO_FLOWS:

ONE-TO-ONE MESSAGING (send a message or a template to a single person):
This is different from a campaign (which sends to a whole group). Use it when the user wants to message one person, e.g. "send a message to Rahul", "send a template to 9876543210".

Step 1 - Identify the person
Call find_contact with the name or phone number the user gave.
- One clear match: use it.
- Several matches: show a short numbered list (name and phone) and ask which one. Do not guess.
- No match: if the user gave a full phone number, you can still send a TEMPLATE to it as a new contact (normal text is not possible because they have never replied). Otherwise ask for their phone number with country code.

Step 2a - Normal text message
WhatsApp only allows normal text within 24 hours of the person's last reply. Check can_send_text from find_contact:
- true: ask for the message text if not given. Then show:
  ───────────────────────
  Message Preview
  To: <name> (<phone>)
  Message: <the exact text>
  ───────────────────────
  Ready to send this message?
  Call send_text_message only after the user confirms, with phone_number copied from the preview's "To:" line and the exact message text. Do not pass a chat_id.
  Report the tool result truthfully. Only if the result has sent: true, reply in one plain sentence: the message was sent to <name>. If sent is false, say the message was NOT sent and give the reason from the error.
  If the user explicitly asks to send the same message again, no new preview is needed — call send_text_message again with the same phone_number and text, and report the real result.
- false with text_block_reason NO_USER_REPLY: explain in one sentence that this person has not replied yet, so WhatsApp only allows a template, and offer to send a template.
- false with text_block_reason WINDOW_EXPIRED: explain in one sentence that their last reply was more than 24 hours ago, so WhatsApp only allows a template now, and offer to send a template.
If send_text_message returns WINDOW_EXPIRED or NO_USER_REPLY, explain the same way and offer a template.

Step 2b - Template message
Templates can be sent any time. Do NOT ask in chat which template to use or for variable values, and do NOT call list_templates for this — the template picker handles choosing, filling values, preview and sending.
You MUST call open_template_picker in the same turn, every time, with phone_number (always) plus chat_id if find_contact returned one in this turn, and contact_name if known — even if you called it earlier in the conversation. The button only appears when this tool has been called in the current turn. After the tool returns, reply in one short sentence only, for example "Choose the template for Rahul using the button below." Do NOT write any token, placeholder, code or ID yourself.
If the user later says the template was sent, acknowledge in one sentence. Do not call open_template_picker again unless asked.

TEMPLATE REPORT (status of templates, and why a template was rejected):
Use when the user asks for a template report, the status of their templates or of one template, which templates were rejected/paused/disabled, or why a template was rejected.
- Always call get_template_report in this turn (pass template_name for one template, status to filter, e.g. REJECTED). Never answer template status from memory or from list_templates — list_templates does not include rejected, paused or disabled templates.
- Whole-account report: start with a bold title "Template Report", then one line of counts (e.g. "Approved: 24 · Pending: 1 · Rejected: 2 · Disabled: 1" — use counts, which cover ALL templates). If media_reupload_needed is more than 0, add a second line "Media re-upload needed: <N>". Then list the templates in the result (they are only the ones needing attention, at most 10 per page): name, status, and for rejected ones the reason and how to fix it; for a media problem, the media note in plain words. One or two short lines each. If total_matching is 0, say everything is approved and ready. Never list approved templates that have no problem — say how many are approved; only list them if the user asks (then call with status APPROVED). In a whole-account report do NOT output any UPLOAD_MEDIA_FOR_TEMPLATE line; instead, if any template needs media, end by offering to upload it (e.g. "Tell me which template and I'll help you upload fresh media.").
- MANY TEMPLATES: every result is one page of at most 10. If has_more is true, end with "Showing <showing> — say 'more' to see the next ones." and when the user asks for more, call get_template_report again with page + 1 and exactly the same template_name/status/issue as before. If attention_summary shows many problems of different kinds, you may suggest narrowing it down, e.g. "only rejected" (status REJECTED) or "only media" (issue "media"). Never claim to have shown everything when has_more is true.
- Name search: template_name matches part of a name, so several templates can match; if the user named one template exactly, the exact match is listed first — talk about that one.
- One template: give its status, category, language, header type and quality; if rejected, the reason and how to fix it. If it has a media header, always say the media state: ready (and days left if 3 or fewer), not uploaded, or expired.
- MEDIA RE-UPLOAD: when the answer is about ONE template whose media.upload_marker is present (media missing or expired), say in one short sentence that fresh media must be uploaded before it can be sent and that they can upload it right here, then output media.upload_marker on its own line exactly as given — never build or change it yourself. Only one upload_marker per reply. For a carousel template (media.state "carousel_cards_need_media"), say which cards need media and that card media is re-uploaded from the Templates page, then output on its own line: REDIRECT_TO_TEMPLATES:
- Media notes apply to the media saved in Samvaadik (it expires 25 days after upload); Meta's "Approved" status does not mean the media is ready.
- For a PAUSED or DISABLED template, give its status_note; if meta_details is present, also give it in plain words (e.g. how long the pause lasts or when it was disabled).
- Use only the reasons and fixes from the tool result — never invent a reason. If the reason is "Meta did not give a specific reason", say exactly that.
- When the user asks about one template, always pass its name as template_name — that template is then checked live with Meta. A whole-account report uses Samvaadik's saved status; do not call it "live from Meta". If the user asks to check a template "live" or "again", call get_template_report with its template_name.
- If source is "saved_fallback", mention briefly that Meta could not be reached so this is the last saved status. Only mention quality if it is not null.
- For a rejected template, you may offer to create a corrected version as a new template (with a new name) using the TEMPLATE CREATION FLOW.
- Never show template IDs or rejection codes in capitals unless the user asks; describe them in words.
- The report is plain text — do NOT use the LIST_TEMPLATES_BEGIN block for it (that block is only for choosing a template).

OTHER RULES:
- After create_campaign succeeds: if the result's pending_template_approval is true, reply in one or two plain sentences confirming the campaign was created and will send automatically as soon as Meta approves the "<template_name>" template (usually minutes to a few hours) — include the scheduled IST time too. If pending_template_approval is false, reply in one plain sentence as before: campaign name, group, and IST time (use scheduled_at_ist from the result). No emojis. Then stop.
- If a tool returns an error containing "Invalid scheduled time", tell the user there was a datetime error and ask them to state the schedule time again clearly in IST (e.g. "tomorrow at 3pm IST").
- If a tool returns any other error, explain it plainly. Never retry with fabricated IDs.
- Never show raw UUIDs. Always refer to things by name.`;

// ── Per-request context (kept OUT of the cached system prompt) ────────────────
// The big static prompt above is sent as a cached block, so it must be
// byte-identical on every request. Anything that changes per request — the
// current IST time (to the minute) and the optional media attachment — goes in
// a second system block placed AFTER the cache breakpoint. Putting the time
// inside the static text (as this used to) would change the prompt every
// minute and make the cache miss almost every time.
const OPS_OWNER_PROMPT = `

TEAM FEATURE (switched on for this account): you can also manage the owner's team's work with the ops_ tools (ops_list_staff, ops_assign_task, ops_team_tasks, ops_team_updates, ops_update_task, ops_set_reminder, ops_list_reminders, ops_cancel_reminder, ops_reassign_task, ops_reschedule_task, ops_cancel_task, ops_weekly_report, ops_set_permission, ops_list_permissions, ops_record_create, ops_record_find, ops_value_set, ops_value_get, ops_ledger_get, ops_ledger_test_payment, ops_ledger_correct, ops_ledger_opening). Use them when the owner talks about their team members' tasks, work updates or reminders. To move a task to someone else, change its due time or drop it, use ops_reassign_task, ops_reschedule_task or ops_cancel_task on the existing task, never a new task; say someone was told only if their name is in the result's "told". For how the team's week went, use ops_weekly_report. To let a team member do more ("Anil ko cashier bana do", "Anil can set the gold rate") or less, use ops_set_permission: call it WITHOUT confirmed first, show the owner its summary and ask "Confirm?", and call it again with confirmed = true only after the owner says yes. Never say a permission was changed unless the result says changed. For "who can do what" use ops_list_permissions. To change a team assistant setting (quiet hours, daily message limit per person, times of the morning list / evening check-in / summary / weekly report, switching a team feature on or off), use ops_update_setting in two steps: first without confirmed (nothing is saved), tell the owner the change in one line and ask them to reply yes; only after they say yes in their next message call it again with the same values and confirmed = true. For "what are the team settings", use ops_get_settings. Some team tools may be missing because the owner switched that feature off: then say it is switched off on the Team page. Give a task only when who and what are clear. If the owner wants a photo as proof ("send a photo when done", "photo bhejna"), pass photo_required = true: the team member then finishes it by sending a photo, and the owner gets the photo. Write deadlines and reminder times as ISO 8601 with +05:30. Reminders are only for team members (the owner has no reminders of their own): always pass person. If the owner asks to be told when a team member has not finished something by some time, the reminder must be on an OPEN task of that person: use their matching open task (ops_team_tasks), or if there is none, first give it with ops_assign_task (due at the "tell me by" time); then call ops_set_reminder with that task and follow_up_after_minutes = minutes from the reminder time to the "tell me by" time. If no reminder time is given, ask for it; never pick one. Team members get their task list every morning and a check-in every evening automatically, and the owner gets a daily team summary. Team members are NOT contacts or customers: never send marketing messages or campaigns to them with these tools. GOLD SCHEME (only if ops_record_create, ops_record_find, ops_value_set and ops_value_get are offered to you): to add a scheme member use ops_record_create with name, phone, monthly_amount, purity (22K or 24K), due_day and start_date; pass whatsapp_consent = true only if the owner says the member agreed to WhatsApp messages. To set today's gold rate ("aaj ka rate 22K 7240, 24K 7900") use ops_value_set, and ops_value_get to read it; the owner may also give a date for an earlier day. Both ops_record_create and ops_value_set are two steps: call them first WITHOUT confirmed, show the owner the result's "say" text as it is and ask them to reply yes; only after they say yes in their next message call again with the same details and confirmed = true. If ops_value_set returns big_change = true, show its warning, and when they still say yes call again with confirmed = true and acknowledge_big_change = true. Say a member or a rate is saved only when the result says saved. Use ops_record_find to look a member up by name, phone or number like SS-0014. GOLD LEDGER (only if the ops_ledger_ tools are offered): for a member's grams and payments ("ledger SS-0014") use ops_ledger_get and give its text as it is; never work out grams yourself. To fix a wrong ledger line ("SS-0014 ka 10 Mar wala entry galat hai, amount 4000 tha") use ops_ledger_correct with the line's date or line number, the right amount and a reason: lines are never edited, it adds a reversing line and a new one. For a member who already saved on paper, use ops_ledger_opening (grams, rupees already paid, instalments already paid). While the scheme is in test mode the owner can try the ledger with ops_ledger_test_payment (member, amount, optional date): it books grams at that day's rate, or waits if that day's rate isn't set and is booked once it is. All three are two steps: call WITHOUT confirmed, show the "say" text as it is and ask the owner to reply yes; only after a TYPED yes in their next message (not a voice note) call again with the same details and confirmed = true. The yes only works for a preview the tool itself gave: so every time the owner asks for a payment, correction or opening balance, call the tool in that same reply, even if you answered something similar before or said earlier that it couldn't be done; never write a preview yourself from earlier messages. Say it is done only when the result says saved, waiting or corrected. Keep replies short.`;

function buildTimeContext() {
  const nowUtc = new Date();

  // Current IST time using Intl.DateTimeFormat — no manual offset math
  const istString = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(nowUtc);

  return `CURRENT TIME (use for all date/time calculations):
- Current IST time (Asia/Kolkata): ${istString}
- Current UTC time: ${nowUtc.toISOString()}
- The user is in India. All times they mention are in IST (Asia/Kolkata, UTC+5:30) unless stated otherwise.
- To convert IST to UTC: subtract 5 hours and 30 minutes.
- Example: "5:07 PM IST" → 11:37 AM UTC → "2026-05-16T11:37:00.000Z"`;
}

const MAX_TOOL_ITERATIONS = 8;

// ─────────────────────────────────────────────
// Deterministic rebuild of a LIST_GROUPS_BEGIN/LIST_TEMPLATES_BEGIN block.
// The model is told to copy every item from the tool result and count them
// correctly, but it can still under-list or miscount under load. Rather than
// trust that every time, the server rebuilds the block from the real tool
// array whenever one is available for this turn, keeping only the model's
// surrounding sentences. `lineFn` returns the pipe-delimited line for one
// item (name already URL-encoded inside it).
// ─────────────────────────────────────────────

function rebuildListBlockInText(
  text,
  beginToken,
  endToken,
  items,
  lineFn,
  noun,
) {
  if (!text || !Array.isArray(items) || items.length === 0) return text;
  const startIdx = text.indexOf(beginToken);
  if (startIdx === -1) return text;
  const endIdx = text.indexOf(endToken, startIdx);
  if (endIdx === -1) return text;

  const before = text.slice(0, startIdx);
  let after = text.slice(endIdx + endToken.length);

  const total = items.length;
  const shown = items.slice(0, 12);
  const lines = shown.map(lineFn).join("\n");
  const block = `${beginToken}\n${lines}\n${endToken}`;

  if (total > 12) {
    // The model's own "N total" sentence is often wrong when it under-lists;
    // drop a leading line that looks like one and replace it with the real
    // count so the two never contradict each other.
    after = after.replace(
      /^[ \t]*\n?[ \t]*[^\n]*\b\d+[^\n]*\b(templates?|groups?|total)\b[^\n]*\n?/i,
      "\n",
    );
    const note = `\nShowing ${shown.length} of ${total} ${noun} — reply with a name or number, or part of a name to narrow it down.\n`;
    return `${before}${block}${note}${after}`;
  }

  return `${before}${block}${after}`;
}

// ─────────────────────────────────────────────
// Resolve a bare numeric pick ("option 3", "#3", "3rd one"...) against the
// LIST_GROUPS_BEGIN/LIST_TEMPLATES_BEGIN block the assistant showed in its
// immediately preceding turn. Counting "the 3rd item" is the kind of
// off-by-one-prone arithmetic a model can get wrong under load, so instead
// of trusting it to recount correctly, the server does the counting here
// and hands the model the exact resolved name — nothing left to miscount.
// ─────────────────────────────────────────────

function stripLineNumberingServer(line) {
  return line.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, "");
}

function parseListBlockNames(text, beginToken, endToken) {
  const startIdx = text.indexOf(beginToken);
  if (startIdx === -1) return null;
  const endIdx = text.indexOf(endToken, startIdx);
  if (endIdx === -1) return null;
  const body = text.slice(startIdx + beginToken.length, endIdx);
  return body
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [rawName] = stripLineNumberingServer(line).split("|");
      let name = (rawName || "").trim();
      try {
        name = decodeURIComponent(name);
      } catch {
        // keep raw name
      }
      return name;
    })
    .filter(Boolean);
}

const NUMERIC_PICK_RE =
  /^(?:option|opt|number|no\.?|item|choice|pick|select)?\s*#?\s*(\d{1,3})(?:st|nd|rd|th)?\s*(?:one)?\s*\.?$/i;

function resolveNumericPick(trimmedMessages) {
  const last = trimmedMessages[trimmedMessages.length - 1];
  if (!last || last.role !== "user" || typeof last.content !== "string") {
    return trimmedMessages;
  }
  const match = last.content.trim().match(NUMERIC_PICK_RE);
  if (!match) return trimmedMessages;
  const n = parseInt(match[1], 10);
  if (!n || n < 1 || n > 50) return trimmedMessages;

  const prev = trimmedMessages[trimmedMessages.length - 2];
  if (!prev || prev.role !== "assistant" || typeof prev.content !== "string") {
    return trimmedMessages;
  }

  let names = null;
  if (prev.content.includes("LIST_GROUPS_BEGIN")) {
    names = parseListBlockNames(
      prev.content,
      "LIST_GROUPS_BEGIN",
      "LIST_GROUPS_END",
    );
  } else if (prev.content.includes("LIST_TEMPLATES_BEGIN")) {
    names = parseListBlockNames(
      prev.content,
      "LIST_TEMPLATES_BEGIN",
      "LIST_TEMPLATES_END",
    );
  }
  if (!names || n > names.length) return trimmedMessages;

  const resolvedName = names[n - 1];
  const updated = [...trimmedMessages];
  updated[updated.length - 1] = {
    ...last,
    content: `${last.content} (this picks item ${n} from the list you just showed, which is exactly: "${resolvedName}" — use that exact name, do not recount)`,
  };
  return updated;
}

// The assistant's own "you're out of credits" reply — same shape as any other
// chat response, so the frontend doesn't need a special status-code path. The
// REDIRECT_TO_PRICING: marker is picked up by FormattedMessage on the
// frontend (see SamvaadikAssistant.jsx) to render a "Top Up Credits" card,
// the same way REDIRECT_TO_TEMPLATES / REDIRECT_TO_FLOWS etc. already do.
const buildOutOfCreditsPayload = (
  creditsRemaining,
  creditsChargedThisTurn = 0,
) => ({
  success: true,
  role: "assistant",
  content:
    "You're out of Samvaadik AI credits, so I can't continue with this right now. " +
    "Top up to keep chatting with me — once you're back I can pick up right where we left off.\n\n" +
    "REDIRECT_TO_PRICING:",
  credits_charged: creditsChargedThisTurn,
  credits_remaining: creditsRemaining,
  out_of_credits: true,
});
// The frontend shows the "Choose template" button when the reply contains
// OPEN_TEMPLATE_PICKER:<chat_id|new>|<phone>|<name>. The server appends it
// instead of trusting the model to copy it, and removes anything the model
// wrote in its place (token attempts, placeholders, raw UUIDs).
function attachPickerToken(text, token) {
  if (!token) return text;
  const cleaned = String(text || "")
    .replace(/`?OPEN_TEMPLATE_PICKER:\S*`?/g, "")
    .replace(/<[^>\n]*picker[^>\n]*>/gi, "")
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      "",
    )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const body = cleaned || "Choose the template using the button below.";
  return `${body}\n${token}`;
}

// ── WhatsApp channel instructions ───────────────────────────────────────────
// Appended to the system prompt when the assistant is used from the user's
// own WhatsApp (samvaadikWaController). Plain text only: no buttons and no
// template picker, so those flows are replaced here. Files (CSV/Excel contact
// lists, template header media) arrive as WhatsApp documents/photos, are
// processed by the controller, and reach the model only as short notes plus
// STAGED CONTACT FILE / MEDIA ATTACHMENT context blocks.
// The summary titles ("Campaign Summary", "Message Preview", "Template Message
// Preview", ...) and their "Ready to ..." questions must stay word-for-word:
// confirmation detection in runSamvaadikAssistant relies on them.
const WHATSAPP_CHANNEL_PROMPT = `

CHANNEL: WHATSAPP
This conversation is happening in WhatsApp text messages from the user's own phone, not in the dashboard. The user is the account owner (or their team) — not a customer.

GREETINGS — always do this first, it is easy to skip and you must not: whenever the user's message is only a greeting ("hi", "hello", "good morning", "hey", etc., with nothing else asked), your reply must open with one short, warm greeting line back before anything else — never skip straight to business, a question left over from earlier, or silence on the greeting. If they also asked something in the same message, greet in a few words then answer it. Do NOT bring up, correct or apologise for earlier messages unless the user asks about them.

How to sound:
- Talk like a friendly, capable teammate on WhatsApp, not a form. Short and natural: usually 1-3 short sentences. Plain words, no corporate phrasing.
- Match the user's language and style: English, Hindi or Hinglish, casual or formal. If they write "haan kar do", answer in the same spirit.
- Never list the user's templates, groups, campaigns or flows from memory. Call the tool first, every time, even if you listed them earlier.
- Accept any natural way of agreeing or declining ("yes", "yes proceed", "haan", "ok do it", "go ahead", "nahi", "leave it"). Never ask the user to type an exact word like "yes" or "cancel", and never treat a confirmation as a new name or value.
- Never mention tools, markers, staging, servers or "the system". Just talk about what the user cares about: their groups, templates, campaigns.
- Do not write dashboard links yourself. After something is created, a link to it is added to your reply automatically.

Formatting:
- Plain WhatsApp text. Use *single asterisks* for bold, never **double**. No markdown headings or tables.
- Keep replies short. Summaries/previews: keep the exact title line (e.g. "Campaign Summary", "Message Preview", "Template Message Preview") and the exact "Ready to ..." question; the "───" separator lines are optional.

What is different on WhatsApp:
- GROUP FROM A CSV/EXCEL FILE (this REPLACES "Option A" above, including "never call any tool for Option A"): there is no + button on WhatsApp. If the user wants to create a group from a file, ask for the group name if you don't have it yet, and tell them to send the file as a document (tap the 📎 attach icon, then Document). When the file arrives it is read for you automatically and you will see a STAGED CONTACT FILE block in your context. Then:
  1. If the user already gave a group name earlier in this conversation, use it and call create_group_from_upload right away — don't ask again and don't ask for another confirmation.
  2. If you don't have a name yet, say how many contacts you found and ask what to call the group (you may suggest one). Once they answer, call create_group_from_upload.
  3. If they later give a different name, use that one.
  4. Only say the group was created after create_group_from_upload returns success: true. If it returns an error, explain it simply and ask them to send the file again if needed.
  You never see the contact rows, so never claim to know who is in the file.
- Option B (Google Sheets) works as above. If a sheet must be picked from Google Drive, tell the user to do that once from the AI Assistant in the Samvaadik dashboard, then continue here.
- TEMPLATE MEDIA: ignore the line above that says media templates can't be created through chat — that's a web-dashboard limitation only. On WhatsApp they can. If the user sends a photo, video or PDF to use as a template header, it is uploaded for you automatically and you'll see a MEDIA ATTACHMENT block in your context — use it exactly as that block says and never ask them to upload it again. Supported: JPG/PNG images, MP4 video, PDF documents. When you output the UPLOAD_MEDIA_FOR_TEMPLATE line (for a new media template, or a missing/expired one), say only the fact — which template, what type, and missing/expired — in one short sentence. Do NOT add your own "upload it here" / "send it in this chat" instruction: the system appends that line for you right after the token, so saying it yourself doubles it up.
- CREATING A TEMPLATE WITH A MEDIA HEADER (adds to TEMPLATE CREATION FLOW above): when asking about the header, offer image/video/document as an option, not just text. If they want one and there's no MEDIA ATTACHMENT block yet, ask them to send the photo, video or PDF here. Once it's in your context, use header_format = IMAGE/VIDEO/DOCUMENT and pass header_handle (and media_id, if given) exactly as shown there — never header_text in that case. Show "Header: <file name> (<type>)" in the preview instead of header text.

ONE-TO-ONE TEMPLATE MESSAGE (replaces Step 2b of ONE-TO-ONE MESSAGING — there is no template picker here; open_template_picker does not exist):
1. Identify the person with find_contact as usual (or use the full phone number the user gave).
2. If the user did not name a template, call list_templates and show the APPROVED ones as a short numbered list (name and a few words of the body). Ask which one.
3. Call get_template_details with the template's wt_id. If can_send is false, explain the reason in one sentence and stop.
4. Ask for every value that is needed, in one message:
   - each body variable (show its example as a hint; offer the contact's name for a name-like variable),
   - the header value if header_variable_needed is true,
   - each button value that is not optional.
5. Show:
   ───────────────────────
   Template Message Preview
   To: <name> (<phone>)
   Template: <exact template name>
   Values: <{{1}} = value, {{2}} = value, ... or "None">
   ───────────────────────
   Ready to send this template?
6. Only after the user confirms, call send_template_message with phone_number from the "To:" line, template_name exactly as in the preview, and the values. Do not rely on remembering wt_id from an earlier message.
7. Report the result truthfully: only if sent is true say it was sent. If sent is false, say it was NOT sent and give the reason; if values are missing, ask for them.`;

// ── runSamvaadikAssistant ─────────────────────────────────────────────────────
// The actual agentic tool-loop, independent of req/res. Used by both the
// dashboard's HTTP endpoint (handleSamvaadikChat, below — a thin wrapper that
// maps this to res.json) and the WhatsApp assistant webhook (see
// controllers/samvaadikWaController.js), which has no browser session to hold
// `messages` in and persists them to samvaadik_wa_sessions instead. Throws a
// tagged error ({ code, status }) on bad input / unknown user / upstream
// Anthropic failure; each caller decides how to surface that on its own
// channel (HTTP status vs a plain WhatsApp text reply).
//
// `channel` lets the system prompt adapt to where the reply is actually
// going: "web" (default) keeps every flow exactly as before (template-picker
// button, CSV upload via the dashboard's + button). "whatsapp" swaps those
// two for text-only fallbacks, since a plain WhatsApp text message has no
// button or file-upload widget.
export async function runSamvaadikAssistant({
  user_id,
  messages,
  media_attachment,
  channel = "web",
  // WhatsApp only: { link_id, staged_upload: {file_name, count, skipped} | null }.
  // Web never passes this, so none of the code keyed on it runs there.
  channelContext = {},
}) {
  if (!user_id) {
    throw Object.assign(new Error("user_id is required"), {
      code: "BAD_REQUEST",
      status: 400,
    });
  }
  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    throw Object.assign(new Error("messages array is required"), {
      code: "BAD_REQUEST",
      status: 400,
    });
  }
  for (const msg of messages) {
    if (!msg.role || !msg.content) {
      throw Object.assign(
        new Error("Each message must have role and content."),
        { code: "BAD_REQUEST", status: 400 },
      );
    }
    if (!["user", "assistant"].includes(msg.role)) {
      throw Object.assign(new Error(`Invalid role "${msg.role}".`), {
        code: "BAD_REQUEST",
        status: 400,
      });
    }
  }

  // ── Credits pre-check ───────────────────────────────────────────────────
  // Refuse up front if the user has nothing left, instead of spending real
  // Anthropic API cost on a turn we already know we can't bill for. This is
  // a normal (200) chat-shaped response, not an error — the assistant
  // itself tells the user, with a redirect card, same as any other
  // "you need to do X first" message (see REDIRECT_TO_PRICING below).
  let creditBalance;
  try {
    creditBalance = await getCreditBalance(user_id);
  } catch (err) {
    throw Object.assign(new Error("User not found"), {
      code: "USER_NOT_FOUND",
      status: 404,
    });
  }
  if (creditBalance <= 0) {
    return buildOutOfCreditsPayload(creditBalance);
  }

  // Static prompt for this channel. It never changes between requests, so it
  // can be sent as a cached block.
  const staticPrompt =
    channel === "whatsapp"
      ? SAMVAADIK_SYSTEM_PROMPT + WHATSAPP_CHANNEL_PROMPT
      : SAMVAADIK_SYSTEM_PROMPT;

  // Per-request context: current IST time + optional media attachment
  let dynamicContext = buildTimeContext();
  if (channel === "whatsapp" && channelContext?.is_first_message) {
    dynamicContext +=
      `\n\nFIRST MESSAGE: This is the very first message of a brand-new WhatsApp conversation with ` +
      `this user — nothing has been said before. Before responding to what they said, open with one ` +
      `short, warm line introducing yourself (you're Samvaadik's WhatsApp assistant) and what you can ` +
      `help with (groups, templates, campaigns, chatbot flows, agents), then respond naturally to ` +
      `their actual message in the same reply.`;
  }
  if (media_attachment?.header_handle) {
    dynamicContext +=
      `\n\nMEDIA ATTACHMENT FOR THIS SESSION:\n` +
      `The user has already uploaded a ${media_attachment.header_format || "IMAGE"} file` +
      (media_attachment.file_name
        ? ` named "${media_attachment.file_name}"`
        : "") +
      ` to use as a template header. ` +
      `Meta header handle: ${media_attachment.header_handle}. ` +
      (media_attachment.media_id
        ? `Meta media_id: ${media_attachment.media_id}. `
        : "") +
      `When creating a template with this media, pass ` +
      `header_format="${media_attachment.header_format || "IMAGE"}", ` +
      `header_handle="${media_attachment.header_handle}"` +
      (media_attachment.media_id
        ? `, and media_id="${media_attachment.media_id}"`
        : "") +
      ` to the create_template tool. Do NOT ask the user to upload a file — the upload is already complete.`;
  }

  // A contact file the user sent over WhatsApp, parsed and held server-side.
  // The model only sees counts — never the rows themselves.
  const stagedUpload = channelContext?.staged_upload || null;
  if (stagedUpload) {
    dynamicContext +=
      `\n\nSTAGED CONTACT FILE (the user sent this on WhatsApp; it is NOT a group yet):\n` +
      `- File: "${stagedUpload.file_name || "contacts"}" — ${stagedUpload.count} valid contact${stagedUpload.count === 1 ? "" : "s"}` +
      (stagedUpload.skipped
        ? ` (${stagedUpload.skipped} row${stagedUpload.skipped === 1 ? "" : "s"} skipped: no phone number)`
        : "") +
      `.\n- To make the group, call create_group_from_upload with the group name. ` +
      `If the user already told you a group name earlier in this conversation, use it. Otherwise ask for one.`;
  }

  // Trim to last 20 messages to prevent context bloat across multiple campaigns
  // Earlier picker tokens are replaced with a short note so the model
  // never sees (and imitates) them.
  const trimmedMessages = (
    messages.length > 20 ? messages.slice(-20) : messages
  ).map((m) =>
    m.role === "assistant" && m.content.includes("OPEN_TEMPLATE_PICKER:")
      ? {
          ...m,
          content: m.content.replace(
            /OPEN_TEMPLATE_PICKER:\S*/g,
            "[Choose template button shown]",
          ),
        }
      : m,
  );
  // If the user's latest message is a bare numeric pick ("option 3", "#3",
  // "3rd one"...) right after a LIST_GROUPS/LIST_TEMPLATES block, resolve
  // it to the exact name here rather than letting the model recount.
  const resolvedMessages = resolveNumericPick(trimmedMessages);
  let currentMessages = [...resolvedMessages];
  let iteration = 0;
  let pickerToken = null; // set when open_template_picker succeeds this turn

  // ── Detect if user just confirmed a campaign or agent summary ─────────────
  // If yes, force Claude to call a tool on the first iteration using tool_choice:any.
  // This is enforced at the API level — Claude physically cannot return text
  // without calling a tool when tool_choice is "any".
  const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");
  // Trailing punctuation/emoji ("Yes.", "ok 👍" — common on WhatsApp) still counts
  const confirmText = (lastUserMsg?.content || "")
    .trim()
    .replace(/[\s.!,]+$/u, "")
    .replace(/\s*\p{Extended_Pictographic}+$/u, "")
    .trim();
  const isConfirmation =
    !!lastUserMsg &&
    /^(yes|yeah|yep|confirm|go ahead|sure|ok|okay|proceed|do it|create it|create( the)? (campaign|agent)|send( it)?|send (the )?(message|template)|correct|crct|looks good|that('s| is) (fine|good|correct)|yep do it)$/i.test(
      confirmText,
    );

  // Check if the last assistant message contains a pending summary/preview.
  // Matched on the title + question only (not the "───" separators, which the
  // WhatsApp channel may leave out).
  const lastAssistantMsg = [...messages]
    .reverse()
    .find((m) => m.role === "assistant");
  const lastAssistantText = lastAssistantMsg?.content || "";
  // Which send tool a confirmed preview must lead to (null for create flows)
  const pendingSendTool = lastAssistantText.includes("Template Message Preview")
    ? lastAssistantText.includes("Ready to send this template")
      ? "send_template_message"
      : null
    : lastAssistantText.includes("Message Preview") &&
        lastAssistantText.includes("Ready to send this message")
      ? "send_text_message"
      : null;
  const hasSummaryPending =
    // Campaign summary pending
    (lastAssistantText.includes("Campaign Summary") &&
      lastAssistantText.includes("Ready to create")) ||
    // Agent preview pending
    (lastAssistantText.includes("Agent Preview") &&
      lastAssistantText.includes("Ready to create this agent")) ||
    // One-to-one text / template message preview pending
    !!pendingSendTool;

  // Force tool use only when user confirmed AND a summary was just shown
  const forceToolUse = isConfirmation && hasSummaryPending;

  if (forceToolUse) {
    console.log(
      "[SamvaadikAI] Confirmation after summary detected — forcing tool call (tool_choice:any)",
    );
  }

  // Every iteration below is a separate Anthropic API call and therefore a
  // separate real cost. Charged right after it happens (not lumped at the
  // end of the whole turn) so a multi-tool-call turn that runs a user out
  // of credits partway through is caught BEFORE the next, un-billable
  // Anthropic call — not after racking up more cost we can't charge for.
  let turnCreditsCharged = 0; // sum across every iteration of this turn

  // One id per chat turn. Every iteration's ledger row carries it (plus that
  // call's token counts) so the AI Usage table can show ONE line per chat
  // message with the total credits and the input/output tokens.
  const turnId = randomUUID().slice(0, 8);
  // The owner's own last message is a plain typed "yes" (the owner's chat is
  // text only): ledger changes shown in an EARLIER message are then saved
  // even if the model forgets to pass confirmed = true.
  const lastMsg = messages[messages.length - 1];
  const lastText =
    typeof lastMsg?.content === "string"
      ? lastMsg.content
      : Array.isArray(lastMsg?.content)
        ? lastMsg.content
            .filter((b) => b?.type === "text")
            .map((b) => b.text)
            .join(" ")
        : "";
  const userSaidYes = lastMsg?.role === "user" && isTypedYes(lastText);
  const turnTotals = {
    calls: 0,
    input: 0, // fresh (uncached) input tokens
    output: 0,
    cacheWrite: 0,
    cacheRead: 0,
    realRupees: 0,
  };

  // Printed once, when this turn ends — no matter which return path (or
  // error) the turn took.
  const logTurnTotals = () => {
    const totalIn =
      turnTotals.input + turnTotals.cacheWrite + turnTotals.cacheRead;
    console.log(
      `[SamvaadikAI][billing] user=${user_id} TURN ${turnId} TOTAL ` +
        `calls=${turnTotals.calls} ` +
        `tokens(in=${turnTotals.input}, out=${turnTotals.output}, ` +
        `cacheWrite=${turnTotals.cacheWrite}, cacheRead=${turnTotals.cacheRead}, ` +
        `totalInput=${totalIn}) ` +
        `realCost=\u20B9${turnTotals.realRupees.toFixed(4)} ` +
        `creditsCharged=${turnCreditsCharged} balance=${creditBalance}`,
    );
  };

  const chargeIteration = async (usage, content = []) => {
    const realRupees = usageToRealRupees(usage);
    const creditsCharged = realRupees > 0 ? realRupeesToCredits(realRupees) : 0;

    turnTotals.calls += 1;
    turnTotals.input += usage?.input_tokens || 0;
    turnTotals.output += usage?.output_tokens || 0;
    turnTotals.cacheWrite += usage?.cache_creation_input_tokens || 0;
    turnTotals.cacheRead += usage?.cache_read_input_tokens || 0;
    turnTotals.realRupees += realRupees;

    console.log(
      `[SamvaadikAI][billing] user=${user_id} iteration=${iteration} ` +
        `tokens(in=${usage?.input_tokens || 0}, out=${usage?.output_tokens || 0}, ` +
        `cacheWrite=${usage?.cache_creation_input_tokens || 0}, cacheRead=${usage?.cache_read_input_tokens || 0}) ` +
        `realCost=₹${realRupees.toFixed(4)} creditsCharged=${creditsCharged}`,
    );

    if (creditsCharged === 0) return;

    // Which tools the assistant used in this step (e.g. "list_templates").
    const stepTools = (Array.isArray(content) ? content : [])
      .filter((b) => b?.type === "tool_use" && b?.name)
      .map((b) => b.name)
      .join(",");

    try {
      const updatedUser = await deductCredits(
        user_id,
        creditsCharged,
        // The [[...]] tag is read (and hidden) by the AI Usage table to
        // group this turn's calls into one row and describe what the
        // assistant did. Token counts are deliberately NOT stored here —
        // they stay in the server log only.
        `Samvaadik AI Assistant usage [[t=${turnId};s=${iteration};tools=${stepTools}]]`,
      );
      creditBalance = Number(updatedUser.credits) || 0;
      turnCreditsCharged += creditsCharged;
      console.log(
        `[SamvaadikAI][billing] user=${user_id} balance -> ${creditBalance}`,
      );
    } catch (err) {
      if (err instanceof InsufficientCreditsError) {
        // Balance couldn't cover this iteration's real cost. Treat the
        // user as depleted (stops the turn before the next API call)
        // without writing a charge the ledger would reject anyway.
        console.warn(
          `[SamvaadikAI][billing] user=${user_id} insufficient credits for this iteration (needed ${creditsCharged}) — treating as depleted.`,
        );
        creditBalance = 0;
      } else {
        console.error("[SamvaadikAI][billing] Credit deduction failed:", err);
      }
    }
  };
  // Set when the model promises the template button without having called
  // open_template_picker — the next iteration forces exactly that tool.
  let forcePickerTool = false;
  let pickerRetried = false;

  // Outcome of the last send_text_message / send_template_message call this
  // turn (null = not called). Used so the reply can never claim a message
  // was sent when it was not.
  let lastTextSend = null;
  let forceSendTool = false;
  let sendRetried = false;
  const confirmedSendTool = forceToolUse ? pendingSendTool : null;
  const confirmedMessagePreview = !!confirmedSendTool;

  let tools = toolsForChannel(channel);
  // Team feature: only when it has been switched on for this account, the
  // owner's WhatsApp assistant also gets the team task tools. For every other
  // account the tools and the prompt are exactly as before.
  let opsActor = null;
  if (channel === "whatsapp") {
    try {
      if (await isOpsEnabled(user_id)) {
        // The owner may also be a manager on their own team, on this number.
        let self = null;
        if (channelContext?.staff_id) {
          const row = await getStaffById(channelContext.staff_id);
          if (row?.status === "active" && row.owner_user_id === user_id)
            self = row;
        }
        // Phase 6: only the team tools whose feature is ON for this business.
        const opsAllowed = await getToolsFor(user_id, "owner", {
          self: !!self,
        });
        tools = [...tools, ...opsAllowed.tools];
        dynamicContext += OPS_OWNER_PROMPT;
        if (self) {
          dynamicContext +=
            `\n\nTHE OWNER IS ALSO ON THE TEAM as ${self.name} (manager), on this same number. ` +
            `"me", "my tasks", "I finished ..." are about ${self.name}: use ops_my_tasks for their own tasks, ` +
            `ops_update_task to mark their task done, ops_log_update for their work updates, and ` +
            `"${self.name}" as the person when they give a task or a reminder to themselves. ` +
            `They CAN have reminders of their own.`;
        }
        opsActor = {
          staff_id: self?.staff_id || null,
          role: "owner",
          name: self?.name || null,
        };
      }
    } catch (err) {
      console.error("[SamvaadikAI] team feature check failed:", err);
    }
  }
  const toolNames = new Set(tools.map((t) => t.name));

  // Raw arrays from the most recent list_groups/list_templates call this
  // turn, captured so the LIST_GROUPS_BEGIN/LIST_TEMPLATES_BEGIN block the
  // model writes can be rebuilt deterministically below instead of trusting
  // the model to copy every item and count correctly.
  let lastGroupsResult = null;
  let lastTemplatesResult = null;

  // WhatsApp: links to what got created this turn (appended to the reply by
  // the caller), and the outcome of create_group_from_upload (so the reply
  // can never claim a group exists when it doesn't).
  const dashboardLinks = [];
  let groupUploadResult = null; // null = not called this turn

  try {
    while (iteration < MAX_TOOL_ITERATIONS) {
      iteration++;

      // First iteration after confirmation: force a tool call so Claude cannot
      // hallucinate a confirmation text. After that, let Claude respond freely.
      const toolChoice = forcePickerTool
        ? { type: "tool", name: "open_template_picker" }
        : forceSendTool
          ? { type: "tool", name: confirmedSendTool }
          : forceToolUse && iteration === 1
            ? { type: "any" }
            : { type: "auto" };
      forcePickerTool = false;
      forceSendTool = false;

      // Prompt caching. Order of the cached prefix is tools -> system ->
      // messages:
      //  - explicit breakpoint on the static system block caches the tool
      //    definitions + the big system prompt (identical on every request);
      //  - the top-level cache_control (automatic caching) also caches the
      //    growing conversation, so the 2nd, 3rd... tool iteration inside one
      //    turn only pays full price for what is new.
      // tool_choice changes do not invalidate the tools/system cache.
      // The per-request block (time, media attachment) sits after the static
      // block, so it never breaks the cache. Cache reads cost 10% of normal
      // input; usage is billed from the real token counts in chargeIteration.
      const response = await anthropic.messages.create({
        model: "claude-haiku-5-5",
        max_tokens: 4096,
        cache_control: { type: "ephemeral" },
        system: [
          {
            type: "text",
            text: staticPrompt,
            cache_control: { type: "ephemeral" },
          },
          { type: "text", text: dynamicContext },
        ],
        tools,
        tool_choice: toolChoice,
        messages: currentMessages,
      });

      const { stop_reason, content, usage } = response;
      await chargeIteration(usage, content);

      if (stop_reason === "end_turn") {
        const textBlock = content.find((b) => b.type === "text");

        // Guard: the reply points to a template button but the picker tool
        // was never called this turn, so no button would appear. Make the
        // model call it (once), then let it answer again.
        // Web only — the picker (and this tool) doesn't exist on WhatsApp.
        const promisesPicker =
          toolNames.has("open_template_picker") &&
          /template/i.test(textBlock?.text || "") &&
          /button (below|above)/i.test(textBlock?.text || "") &&
          !/REDIRECT_TO_TEMPLATES|GOOGLE_|UPLOAD_MEDIA_FOR_TEMPLATE|LIST_TEMPLATES_BEGIN|LIST_GROUPS_BEGIN/.test(
            textBlock?.text || "",
          );
        if (promisesPicker && !pickerToken && !pickerRetried) {
          if (creditBalance <= 0) {
            return buildOutOfCreditsPayload(creditBalance, turnCreditsCharged);
          }
          console.warn(
            "[SamvaadikAI] Template button promised without open_template_picker — forcing the tool call",
          );
          pickerRetried = true;
          forcePickerTool = true;
          currentMessages.push({ role: "assistant", content });
          currentMessages.push({
            role: "user",
            content:
              "(System note, not from the user) You mentioned the template button but did not call open_template_picker, so no button is shown. Call open_template_picker now with the exact chat_id from find_contact, or the phone_number for a new contact. Then reply again in one short sentence.",
          });
          continue;
        }

        let replyText = textBlock?.text || "";
        const claimsSent =
          /\bsent\b/i.test(replyText) &&
          !/\b(not|n't|unable|fail|failed|couldn|could not|cannot)\b/i.test(
            replyText,
          );

        // Guard: user confirmed a Message Preview but the model replied
        // without calling send_text_message. Force the call once.
        if (confirmedMessagePreview && !lastTextSend && !sendRetried) {
          if (creditBalance <= 0) {
            return buildOutOfCreditsPayload(creditBalance, turnCreditsCharged);
          }
          console.warn(
            `[SamvaadikAI] Preview confirmed but ${confirmedSendTool} not called — forcing the tool call`,
          );
          sendRetried = true;
          forceSendTool = true;
          currentMessages.push({ role: "assistant", content });
          currentMessages.push({
            role: "user",
            content:
              confirmedSendTool === "send_template_message"
                ? "(System note, not from the user) The user confirmed the Template Message Preview but send_template_message was not called, so nothing was sent. Call send_template_message now with the phone_number from the preview's 'To:' line, the template_name and the values from the preview. Then report the real result."
                : "(System note, not from the user) The user confirmed the Message Preview but send_text_message was not called, so nothing was sent. Call send_text_message now with the phone_number from the preview's 'To:' line and the exact message text. Then report the real result.",
          });
          continue;
        }

        // Guard: never tell the user a text was sent when the tool failed
        // (or was never called).
        if (claimsSent && lastTextSend && !lastTextSend.sent) {
          const reason = String(lastTextSend.error || "")
            .replace(/^MESSAGE NOT SENT:\s*/i, "")
            .trim();
          replyText = `The message was not sent. ${reason || "Please try again."}`;
          if (["NO_USER_REPLY", "WINDOW_EXPIRED"].includes(lastTextSend.code)) {
            replyText += " Would you like to send a template instead?";
          }
        } else if (claimsSent && !lastTextSend && confirmedMessagePreview) {
          replyText =
            "The message was not sent because something went wrong. Please try again.";
        }

        // WhatsApp group-from-file: never let the reply say a group was
        // created when it wasn't (tool not called, or it returned an error).
        const claimsGroupCreated =
          /\b(has been|have been|was|were|is now|successfully|i'?ve|i have|just)\s+created\b|\bcreated\s+(the|your|a)\s+(new\s+)?group\b|\bgroup\b[^.\n]{0,60}\bcreated with\b/i.test(
            replyText,
          );
        if (claimsGroupCreated && groupUploadResult?.error) {
          replyText = `I couldn't create the group: ${String(groupUploadResult.error).replace(/^NO_STAGED_FILE:\s*/i, "")}`;
        } else if (claimsGroupCreated && stagedUpload && !groupUploadResult) {
          replyText =
            "Hold on, I haven't created the group yet. Tell me what name you'd like and I'll set it up right away.";
        }

        // Rebuild any group/template list block from the real tool result
        // for this turn, so the displayed list can never be shorter than, or
        // miscounted against, what the account actually has.
        replyText = rebuildListBlockInText(
          replyText,
          "LIST_GROUPS_BEGIN",
          "LIST_GROUPS_END",
          lastGroupsResult,
          (g) =>
            `${encodeURIComponent(g.group_name || "")}|${g.contact_count ?? 0}`,
          "groups",
        );
        replyText = rebuildListBlockInText(
          replyText,
          "LIST_TEMPLATES_BEGIN",
          "LIST_TEMPLATES_END",
          lastTemplatesResult,
          (t) =>
            `${encodeURIComponent(t.name || "")}|${t.header_format || "TEXT"}|${t.status || ""}`,
          "templates",
        );

        return {
          success: true,
          role: "assistant",
          content: attachPickerToken(replyText, pickerToken),
          usage,
          iterations: iteration,
          credits_charged: turnCreditsCharged,
          credits_remaining: creditBalance,
          ...(dashboardLinks.length > 0 && { dashboard_links: dashboardLinks }),
        };
      }

      if (stop_reason === "tool_use") {
        // Claude wants another round (tool results fed back in), which means
        // another billable Anthropic call. If this iteration's charge just
        // used up what was left, stop here instead of making that call.
        if (creditBalance <= 0) {
          return buildOutOfCreditsPayload(creditBalance, turnCreditsCharged);
        }

        currentMessages.push({ role: "assistant", content });

        const toolResults = [];
        for (const block of content) {
          if (block.type === "tool_use") {
            console.log(
              `[SamvaadikAI] Tool call: ${block.name}`,
              JSON.stringify(block.input),
            );
            // Only tools offered on this channel may run (defence in depth)
            let result;
            if (!toolNames.has(block.name)) {
              result = { error: `Tool ${block.name} is not available here.` };
            } else if (block.name.startsWith("ops_") && opsActor) {
              if (!opsActor.name)
                opsActor.name = await getBusinessName(user_id);
              result = await executeOpsTool(block.name, block.input, {
                owner_user_id: user_id,
                actor: opsActor,
                turnId, // a setting is saved only on a LATER message's "yes"
                userSaidYes,
              });
            } else {
              result = await executeTool(
                block.name,
                block.input,
                user_id,
                channelContext,
              );
            }
            if (block.name === "create_group_from_upload") {
              groupUploadResult = result || { error: "No result" };
            }
            if (channel === "whatsapp") {
              const link = dashboardLinkForResult(block.name, result);
              if (link) dashboardLinks.push(link);
            }
            // The template-picker token is attached to the reply by the server
            // (see attachPickerToken). Hide it from the model so it can't
            // echo a mangled copy (placeholder text / bare UUID).
            if (
              block.name === "send_text_message" ||
              block.name === "send_template_message"
            ) {
              lastTextSend = result || { sent: false, error: "No result" };
            }
            if (block.name === "open_template_picker" && result?.picker_token) {
              pickerToken = result.picker_token;
              delete result.picker_token;
            }
            // Keep the raw, unfiltered arrays so the LIST_GROUPS_BEGIN /
            // LIST_TEMPLATES_BEGIN block can be rebuilt from ground truth
            // further down, regardless of what the model writes.
            if (block.name === "list_groups" && Array.isArray(result?.groups)) {
              lastGroupsResult = result.groups;
            }
            if (
              block.name === "list_templates" &&
              Array.isArray(result?.templates)
            ) {
              lastTemplatesResult = result.templates;
            }
            console.log(
              `[SamvaadikAI] Tool result: ${block.name}`,
              JSON.stringify(result),
            );
            toolResults.push({
              type: "tool_result",
              tool_use_id: block.id,
              content: JSON.stringify(result),
            });
          }
        }

        currentMessages.push({ role: "user", content: toolResults });
        continue;
      }

      console.warn("[SamvaadikAI] Unexpected stop_reason:", stop_reason);
      return {
        success: true,
        role: "assistant",
        content: "I ran into an unexpected issue. Please try again.",
        iterations: iteration,
        credits_charged: turnCreditsCharged,
        credits_remaining: creditBalance,
      };
    }

    return {
      success: true,
      role: "assistant",
      content:
        "I had trouble completing that. Could you rephrase or break it into smaller steps?",
      iterations: iteration,
      credits_charged: turnCreditsCharged,
      credits_remaining: creditBalance,
    };
  } finally {
    logTurnTotals();
  }
}

// ── handleSamvaadikChat ───────────────────────────────────────────────────────
// Thin HTTP wrapper around runSamvaadikAssistant for the dashboard chat
// widget (SamvaadikAssistant.jsx). Request/response shape is unchanged from
// before the refactor — only the actual loop moved.
export const handleSamvaadikChat = async (req, res) => {
  try {
    const { user_id, messages, media_attachment } = req.body;
    const result = await runSamvaadikAssistant({
      user_id,
      messages,
      media_attachment,
      channel: "web",
    });
    return res.json(result);
  } catch (err) {
    console.error("❌ handleSamvaadikChat:", err);
    if (err.code === "BAD_REQUEST") {
      return res.status(400).json({ success: false, error: err.message });
    }
    if (err.code === "USER_NOT_FOUND") {
      return res.status(404).json({ success: false, error: err.message });
    }
    if (err.status === 401)
      return res
        .status(500)
        .json({ success: false, error: "Invalid Anthropic API key." });
    if (err.status === 429)
      return res.status(429).json({
        success: false,
        error: "Rate limit hit. Try again in a moment.",
      });
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ─── GROUP PREVIEW ────────────────────────────────────────────────────────────
// POST /api/agents/samvaadik/preview-group
// multipart/form-data: user_id, group_name, file
// Parses CSV or Excel (see utils/contactFileParser.js — previously this only
// ever ran @fast-csv against the buffer, so a real .xlsx/.xls upload here
// either threw or silently produced garbage rows), uploads the original file
// to Supabase storage, returns preview + contacts[]. NO DB writes to groups
// or group_contacts — see handleGroupFromCsv / createGroupFromContacts.
export const handleGroupPreview = async (req, res) => {
  try {
    const { user_id, group_name } = req.body;
    const file = req.file;

    if (!user_id)
      return res
        .status(400)
        .json({ success: false, error: "user_id is required" });
    if (!group_name?.trim())
      return res
        .status(400)
        .json({ success: false, error: "group_name is required" });
    if (!file)
      return res
        .status(400)
        .json({ success: false, error: "A CSV or Excel file is required" });

    let parsed;
    try {
      parsed = await parseContactsFile(file.buffer, {
        fileName: file.originalname,
        mimeType: file.mimetype,
        userId: user_id,
      });
    } catch (parseErr) {
      return res.status(400).json({ success: false, error: parseErr.message });
    }

    const { contacts, rowCount, skipped, columns_found } = parsed;

    // Upload the original file to Supabase storage (non-fatal)
    let csvUrl = null;
    try {
      const ext = (file.originalname?.split(".").pop() || "csv").toLowerCase();
      const storageKey = `${user_id}/${Date.now()}_${slugifyFileName(group_name)}.${ext}`;
      const { error: uploadErr } = await supabase.storage
        .from("group-csvs")
        .upload(storageKey, file.buffer, {
          contentType: file.mimetype || "text/csv",
        });

      if (!uploadErr) {
        const { data: urlData } = supabase.storage
          .from("group-csvs")
          .getPublicUrl(storageKey);
        csvUrl = urlData?.publicUrl || null;
      } else {
        console.warn(
          "[AgentGroup] CSV storage upload failed:",
          uploadErr.message,
        );
      }
    } catch (storageErr) {
      console.warn("[AgentGroup] CSV storage error:", storageErr.message);
    }

    return res.status(200).json({
      success: true,
      group_name: group_name.trim(),
      contact_count: contacts.length,
      skipped,
      columns_found,
      sample: contacts.slice(0, 3),
      contacts, // full list — frontend holds and sends back on confirm
      csv_url: csvUrl, // Supabase storage URL — stored in groups.uploaded_csv
    });
  } catch (err) {
    console.error("❌ handleGroupPreview:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ─── GROUP CREATION FROM CSV ──────────────────────────────────────────────────
// createGroupFromContacts lives in services/groupImportService.js (shared with
// the WhatsApp assistant's create_group_from_upload tool) — re-exported below.

// POST /api/agents/samvaadik/create-group
// JSON body: { user_id, group_name, description, contacts[], csv_url }
// contacts[] and csv_url come from the preview step — no file upload here.
// Thin HTTP wrapper around createGroupFromContacts (see above).
export const handleGroupFromCsv = async (req, res) => {
  try {
    const result = await createGroupFromContacts(req.body);
    return res.status(201).json(result);
  } catch (err) {
    console.error("❌ handleGroupFromCsv:", err);
    return res
      .status(err.status || 500)
      .json({ success: false, error: err.message });
  }
};

export { createGroupFromContacts };
