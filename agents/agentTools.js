// agents/agentTools.js
// Place at: backend/agents/agentTools.js

import axios from "axios";
import { v4 as uuidv4 } from "uuid";
import { supabase } from "../config/supabase.js";
import * as wsService from "../services/whatsappTemplateService.js";
import { getSheetsClient, getDriveClient } from "../services/google.service.js";
import {
  sendTemplateToContact,
  describeTemplateRequirements,
} from "../controllers/chatTemplateController.js";
import {
  getTextWindowStatus,
  sendTextToChat,
  normalizePhone,
} from "../services/chatMessagingService.js";
import { createGroupFromContacts } from "../services/groupImportService.js";
import {
  getPendingAction,
  clearPendingAction,
} from "../services/samvaadikWaService.js";

// ─────────────────────────────────────────────
// TOOL DEFINITIONS  (sent to Anthropic API)
// ─────────────────────────────────────────────

export const CAMPAIGN_TOOLS = [
  {
    name: "list_groups",
    description:
      "Fetch all contact groups for the user. Use this to find a group by name or show the user their available groups.",
    input_schema: {
      type: "object",
      properties: {
        search: {
          type: "string",
          description:
            "Optional search string to filter groups by name (case-insensitive).",
        },
      },
      required: [],
    },
  },
  {
    name: "list_templates",
    description:
      "Fetch all WhatsApp message templates that are APPROVED or still PENDING Meta's review. Returns each template's status, body text, variable count, variable names, header_format (TEXT/IMAGE/VIDEO/DOCUMENT), and media_id. For media templates (IMAGE/VIDEO/DOCUMENT), Claude must check if media_id is present and not expired before creating a campaign. A campaign can be created against a PENDING template — it will be held and sent automatically once Meta approves it.",
    input_schema: {
      type: "object",
      properties: {
        search: {
          type: "string",
          description:
            "Optional search string to filter templates by name (case-insensitive).",
        },
      },
      required: [],
    },
  },
  {
    name: "get_template_report",
    description:
      "Template report: the user's Samvaadik WhatsApp templates and their status (a specific template asked for by name is checked live with Meta) — APPROVED, PENDING (in review), REJECTED, PAUSED, DISABLED, etc. — with, for rejected/paused/disabled templates, the reason in plain words and how to fix it, plus Meta's quality rating. Use it whenever the user asks for a template report, the status of a template, or why a template was rejected/paused/disabled. Unlike list_templates, it includes rejected, paused and disabled templates. Always call it fresh; never answer template status from memory.",
    input_schema: {
      type: "object",
      properties: {
        template_name: {
          type: "string",
          description:
            "Optional. Name (or part of a name) of one template to check. Omit for a report of all templates.",
        },
        status: {
          type: "string",
          enum: ["APPROVED", "PENDING", "REJECTED", "PAUSED", "DISABLED"],
          description:
            "Optional. Only return templates with this status (e.g. REJECTED when the user asks which templates were rejected).",
        },
        issue: {
          type: "string",
          enum: ["needs_attention", "media"],
          description:
            "Optional. 'media' = only templates whose media must be uploaded/re-uploaded or expires soon. 'needs_attention' = only templates with any problem.",
        },
        page: {
          type: "integer",
          description:
            "Optional page number (10 templates per page). Use page+1 with the SAME other inputs when the user asks to see more.",
        },
      },
      required: [],
    },
  },
  {
    name: "create_template",
    description:
      "Create a new WhatsApp message template and submit it to Meta for approval. Supports a TEXT header, or an IMAGE/VIDEO/DOCUMENT header when the user has already uploaded a media file in this conversation (its handle appears in a media_attachment context block — pass header_format/header_handle/media_id from that block; never guess them). Only call this AFTER showing the user a full preview and receiving explicit confirmation.",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "Template name — lowercase letters, numbers, and underscores only. No spaces. Example: 'order_confirmation'.",
        },
        category: {
          type: "string",
          enum: ["MARKETING", "UTILITY", "AUTHENTICATION"],
          description:
            "MARKETING for promotions/offers, UTILITY for transactional/order updates, AUTHENTICATION for OTPs.",
        },
        language: {
          type: "string",
          description:
            "Language code. Examples: 'en_US' (English), 'hi' (Hindi). Default: 'en_US'.",
        },
        body_text: {
          type: "string",
          description:
            "Main message body. Use {{1}}, {{2}}, etc. for dynamic variables. Example: 'Hi {{1}}, your order {{2}} is confirmed.'",
        },
        header_format: {
          type: "string",
          enum: ["TEXT", "IMAGE", "VIDEO", "DOCUMENT"],
          description:
            "Header type. Use TEXT for a plain text header (provide header_text). Use IMAGE, VIDEO, or DOCUMENT only when the user has already uploaded a media file — its handle is provided in the conversation context.",
        },
        header_text: {
          type: "string",
          description:
            "Text header content. Only used when header_format is TEXT. Plain text, no variables.",
        },
        header_handle: {
          type: "string",
          description:
            "The Meta media handle (starts with 'h:') for IMAGE/VIDEO/DOCUMENT headers. Use the exact value from the media_attachment context in the conversation. Never guess or construct this value.",
        },
        media_id: {
          type: "string",
          description:
            "The Meta media_id returned alongside header_handle in the media_attachment context. Pass it here so it is saved in the template record.",
        },
        footer_text: {
          type: "string",
          description:
            "Optional footer text shown below the body. Example: 'Reply STOP to unsubscribe.'",
        },
        body_examples: {
          type: "array",
          items: { type: "string" },
          description:
            "Example values for body variables in order. Required by Meta if body_text contains {{1}}, {{2}}, etc. Example: ['John', 'ORD-1234'].",
        },
        buttons: {
          type: "array",
          description:
            "Optional buttons to attach to the template. Max 3 buttons total. Each button is an object with a 'type' field.",
          items: {
            type: "object",
            properties: {
              type: {
                type: "string",
                enum: ["QUICK_REPLY", "URL", "PHONE_NUMBER"],
                description:
                  "QUICK_REPLY: a simple reply button. URL: opens a webpage. PHONE_NUMBER: calls a number.",
              },
              text: {
                type: "string",
                description:
                  "Button label shown to the user. Max 25 characters.",
              },
              url: {
                type: "string",
                description:
                  "Required for URL buttons. The link to open. Can end with {{1}} for a dynamic part. Example: 'https://example.com/order/{{1}}'.",
              },
              url_example: {
                type: "string",
                description:
                  "Required by Meta when the URL contains {{1}}. A full example URL. Example: 'https://example.com/order/ORD-1234'.",
              },
              phone_number: {
                type: "string",
                description:
                  "Required for PHONE_NUMBER buttons. Must include country code. Example: '+911234567890'.",
              },
            },
            required: ["type", "text"],
          },
        },
      },
      required: ["name", "category", "language", "body_text"],
    },
  },
  {
    name: "list_flows",
    description:
      "Fetch all chatbot flows for the user. Use this to find a flow by name, show status, or look up a flow_id before updating or deleting.",
    input_schema: {
      type: "object",
      properties: {
        search: {
          type: "string",
          description:
            "Optional search string to filter flows by name (case-insensitive).",
        },
      },
      required: [],
    },
  },
  {
    name: "create_flow",
    description:
      "Create a new chatbot flow. Only needs a name and optional description. Call this directly after collecting the name — no summary card needed. Returns flow_id so the user can open the visual builder.",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Name for the chatbot flow.",
        },
        description: {
          type: "string",
          description: "Optional short description of what this flow does.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "update_flow_status",
    description:
      "Activate or deactivate a chatbot flow. Use list_flows first to get the flow_id.",
    input_schema: {
      type: "object",
      properties: {
        flow_id: {
          type: "string",
          description:
            "The UUID of the flow to update. Copy exactly from list_flows result.",
        },
        status: {
          type: "string",
          enum: ["active", "inactive"],
          description: "The new status to set.",
        },
      },
      required: ["flow_id", "status"],
    },
  },
  {
    name: "rename_flow",
    description:
      "Rename an existing chatbot flow. Use list_flows first to get the flow_id.",
    input_schema: {
      type: "object",
      properties: {
        flow_id: {
          type: "string",
          description:
            "The UUID of the flow to rename. Copy exactly from list_flows result.",
        },
        name: {
          type: "string",
          description: "The new name for the flow.",
        },
      },
      required: ["flow_id", "name"],
    },
  },
  {
    name: "delete_flow",
    description:
      "Permanently delete a chatbot flow and all its nodes and edges. Only call this AFTER the user has explicitly confirmed deletion. This cannot be undone.",
    input_schema: {
      type: "object",
      properties: {
        flow_id: {
          type: "string",
          description:
            "The UUID of the flow to delete. Copy exactly from list_flows result.",
        },
      },
      required: ["flow_id"],
    },
  },
  {
    name: "create_agent",
    description:
      "Create a new AI chatbot agent for the user. Only call this AFTER collecting all required details, showing the full Agent Preview, and receiving explicit confirmation from the user.",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "Name of the agent. Clear and descriptive, e.g. 'Order Support Bot'.",
        },
        description: {
          type: "string",
          description: "Optional short description of what this agent does.",
        },
        system_prompt: {
          type: "string",
          description:
            "The full system prompt that defines the agent's role, tone, and behaviour.",
        },
        model: {
          type: "string",
          enum: [
            "claude-haiku-4-5-20251001",
            "claude-sonnet-4-6",
            "claude-opus-4-6",
          ],
          description:
            "The AI model to use. claude-haiku-4-5-20251001 is fastest and cheapest (recommended). claude-sonnet-4-6 is smarter. claude-opus-4-6 is most powerful.",
        },
        max_turns: {
          type: "number",
          description:
            "Maximum number of back-and-forth messages before the fallback triggers. Must be between 1 and 50. Default is 10.",
        },
        fallback_action: {
          type: "string",
          enum: ["handoff_to_agent", "end_flow"],
          description:
            "What happens when max_turns is reached. handoff_to_agent transfers to a human. end_flow ends the conversation.",
        },
        exit_keywords: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of keywords (uppercase) that let users exit the agent at any time. e.g. ['STOP', 'MENU', 'EXIT'].",
        },
      },
      required: [
        "name",
        "system_prompt",
        "model",
        "max_turns",
        "fallback_action",
      ],
    },
  },
  {
    name: "create_campaign",
    description:
      "Create and schedule a WhatsApp campaign. IMPORTANT: Only call this AFTER (1) collecting all required template variable values from the user if the template has variables, (2) confirming media is available if it is a media template, (3) showing the full summary, and (4) the user has explicitly confirmed. Never call without confirmation. The template may be APPROVED or still PENDING Meta's review — if PENDING, the campaign is created now and the scheduler will send it automatically the moment Meta approves the template; the result's pending_template_approval field tells you which case applies.",
    input_schema: {
      type: "object",
      properties: {
        campaign_name: {
          type: "string",
          description: "Name for the campaign.",
        },
        group_id: {
          type: "string",
          description:
            "The group_id UUID copied exactly from list_groups tool result. Never construct or guess this value.",
        },
        template_id: {
          type: "string",
          description:
            "The wt_id UUID copied exactly from list_templates tool result. Never use the template name here — always use the wt_id UUID.",
        },
        scheduled_at: {
          type: "string",
          description:
            "ISO 8601 datetime string. If user says 'now' use current timestamp. If only time given assume today, if past assume tomorrow.",
        },
        total_recipients: {
          type: "number",
          description: "Contact count from list_groups result.",
        },
        template_variables: {
          type: "object",
          description:
            'Variable values for the template. If template has variables like {{1}}, {{2}}, {{3}}, this must be {"1": "value1", "2": "value2", "3": "value3"}. If template has no variables, pass {}.',
        },
        media_id: {
          type: "string",
          description:
            "The media_id for media templates (IMAGE/VIDEO/DOCUMENT). Copy exactly from list_templates result. Only include if the template has a media header. Omit for text templates.",
        },
      },
      required: [
        "campaign_name",
        "group_id",
        "template_id",
        "scheduled_at",
        "total_recipients",
        "template_variables",
      ],
    },
  },
  {
    name: "list_campaigns",
    description:
      "List the user's campaigns with status and headline numbers (recipients, sent, delivered, read, failed). Use this to find a campaign_id when the user names a campaign, or to show a short list when they ask generally ('how are my campaigns doing') without naming one — then ask which one, or summarize the most recent few. Call this before get_campaign_stats whenever you don't already have the exact campaign_id.",
    input_schema: {
      type: "object",
      properties: {
        search: {
          type: "string",
          description:
            "Optional: filter by campaign name (partial match, case-insensitive).",
        },
        status: {
          type: "string",
          description:
            "Optional: filter by status, e.g. 'completed', 'scheduled', 'processing', 'cancelled'.",
        },
        limit: {
          type: "number",
          description: "Max campaigns to return. Defaults to 10.",
        },
      },
    },
  },
  {
    name: "get_campaign_stats",
    description:
      "Full delivery analytics for one campaign: which group and template it used, sent/delivered/read/failed counts, delivery_rate_pct and read_rate_pct, the top failure reason, recipient count, and duration_text (how long it took to finish, when available). Use list_campaigns first to get the campaign_id unless the user just created or referred to a campaign whose id you already have.",
    input_schema: {
      type: "object",
      properties: {
        campaign_id: {
          type: "string",
          description:
            "The campaign_id UUID copied exactly from list_campaigns. Never construct or guess this value.",
        },
      },
      required: ["campaign_id"],
    },
  },
  {
    name: "list_google_sheets",
    description:
      "List the Google Sheets Samvaadik can access: sheets the user has selected from Google Drive via the picker, and sheets Samvaadik created. Samvaadik cannot see the rest of the user's Drive. Returns each sheet's id and name. If Google is not connected, returns an error asking the user to connect first.",
    input_schema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "create_group_from_sheet",
    description:
      "Create a new contact group by importing contacts from a Google Sheets spreadsheet. The sheet must have columns: name (col A), phoneno (col B), email optional (col C). Only call this AFTER showing a summary and receiving explicit confirmation from the user.",
    input_schema: {
      type: "object",
      properties: {
        group_name: {
          type: "string",
          description: "Name for the new contact group.",
        },
        description: {
          type: "string",
          description: "Optional description for the group.",
        },
        spreadsheet_id: {
          type: "string",
          description:
            "The Google Sheets spreadsheet ID — copied exactly from the list_google_sheets result. Never guess or construct this value.",
        },
      },
      required: ["group_name", "spreadsheet_id"],
    },
  },
  {
    name: "find_contact",
    description:
      "Find a person to message one-to-one, by name or phone number. Searches the user's chats and contact groups. Returns each match's chat_id (null if they have never been messaged), name, phone, and whether a normal text message is allowed right now (can_send_text, text_block_reason, hours_left_in_window). WhatsApp only allows free-form text within 24 hours of the person's last reply; otherwise only a template can be sent.",
    input_schema: {
      type: "object",
      properties: {
        search: {
          type: "string",
          description: "Name or phone number (or part of it) of the person.",
        },
      },
      required: ["search"],
    },
  },
  {
    name: "send_text_message",
    description:
      "Send a normal (free-form) WhatsApp text message to one person in an existing chat. Only works when find_contact returned can_send_text: true. Only call this AFTER showing the Message Preview and receiving explicit confirmation. The person is identified by phone_number — copy it from the 'To:' line of the Message Preview.",
    input_schema: {
      type: "object",
      properties: {
        phone_number: {
          type: "string",
          description:
            "The person's phone number exactly as shown in the Message Preview 'To:' line (digits with country code).",
        },
        message: {
          type: "string",
          description: "The exact message text the user approved.",
        },
      },
      required: ["phone_number", "message"],
    },
  },
  {
    name: "open_template_picker",
    description:
      "Prepare the template picker so the user can choose an approved template, fill its values, preview and send it to one person. Templates can be sent any time, even outside the 24-hour window. Pass chat_id when find_contact returned one; otherwise pass the person's phone_number (a new contact). You must call this tool for the 'Choose template' button to appear — it is attached to your reply only after this tool succeeds in the current turn.",
    input_schema: {
      type: "object",
      properties: {
        chat_id: {
          type: "string",
          description:
            "Exact chat_id from find_contact, if the person has one.",
        },
        phone_number: {
          type: "string",
          description:
            "Phone number with country code, used only when there is no chat_id.",
        },
        contact_name: {
          type: "string",
          description: "Optional name of the person (for a new contact).",
        },
      },
      required: [],
    },
  },
  // ── WhatsApp-channel only (no picker UI there) — see toolsForChannel ──
  {
    name: "get_template_details",
    description:
      "Get what an APPROVED template needs before sending it to one person: body variables (with examples), whether the header needs a value, dynamic URL button values, and whether its media is ready. Use the wt_id from list_templates.",
    input_schema: {
      type: "object",
      properties: {
        wt_id: {
          type: "string",
          description: "Exact wt_id from list_templates. Never guess.",
        },
        template_name: {
          type: "string",
          description: "Exact template name, if wt_id is not at hand.",
        },
      },
      required: [],
    },
  },
  {
    name: "send_template_message",
    description:
      "Send one APPROVED template to one person. Works any time, even outside the 24-hour window. Only call this AFTER showing the Template Message Preview and receiving explicit confirmation. The person is identified by phone_number (copy it from the preview's 'To:' line).",
    input_schema: {
      type: "object",
      properties: {
        phone_number: {
          type: "string",
          description:
            "Recipient phone number with country code, from the preview's 'To:' line.",
        },
        contact_name: {
          type: "string",
          description:
            "Recipient's name if known (used when creating a new chat).",
        },
        template_name: {
          type: "string",
          description:
            "Exact template name as shown in the Template Message Preview. Preferred — the template is looked up by this name.",
        },
        wt_id: {
          type: "string",
          description:
            "wt_id from list_templates in this same turn (optional if template_name is given).",
        },
        body_variables: {
          type: "object",
          description:
            'Values for body placeholders keyed by placeholder, e.g. {"1": "Rahul", "2": "#123"} or {"name": "Rahul"}.',
        },
        header_variable: {
          type: "string",
          description:
            "Value for the header placeholder, only if get_template_details says header_variable_needed.",
        },
        button_variables: {
          type: "array",
          description:
            "Values for dynamic URL buttons: [{button_index, value}] or, for carousel cards, [{card_index, button_index, value}].",
          items: { type: "object" },
        },
      },
      required: ["phone_number"],
    },
  },
  {
    name: "create_group_from_upload",
    description:
      "WhatsApp only. Create a contact group from the CSV/Excel file the user just sent in this chat. The file is already parsed and held server-side (you only see its counts in the STAGED CONTACT FILE context) — never ask for the contacts again. Call this once you know the group name the user wants (use a name they already gave you earlier in the conversation; otherwise ask). Fails with NO_STAGED_FILE if no file is waiting.",
    input_schema: {
      type: "object",
      properties: {
        group_name: {
          type: "string",
          description: "Name for the new group, as the user wants it.",
        },
        description: {
          type: "string",
          description: "Optional short description for the group.",
        },
      },
      required: ["group_name"],
    },
  },
];

// Tools that only make sense on one channel. The web assistant has the
// template picker UI; WhatsApp has no buttons/forms, so it collects template
// values in chat and sends directly instead.
const WEB_ONLY_TOOLS = new Set(["open_template_picker"]);
const WHATSAPP_ONLY_TOOLS = new Set([
  "get_template_details",
  "send_template_message",
  "create_group_from_upload",
]);

export function toolsForChannel(channel = "web") {
  const exclude = channel === "whatsapp" ? WEB_ONLY_TOOLS : WHATSAPP_ONLY_TOOLS;
  return CAMPAIGN_TOOLS.filter((t) => !exclude.has(t.name));
}

// ─────────────────────────────────────────────
// TOOL EXECUTOR
// ─────────────────────────────────────────────

// `ctx` carries per-channel session info the tools can't get from userId alone
// (currently { link_id } on WhatsApp, used by create_group_from_upload).
export async function executeTool(toolName, toolInput, userId, ctx = {}) {
  switch (toolName) {
    case "create_group_from_upload":
      return await createGroupFromUpload(userId, toolInput, ctx);
    case "list_groups":
      return await listGroups(userId, toolInput.search);
    case "list_templates":
      return await listTemplates(userId, toolInput.search);
    case "get_template_report":
      return await getTemplateReport(userId, toolInput);
    case "create_campaign":
      return await createCampaign(userId, toolInput);
    case "list_campaigns":
      return await listCampaigns(userId, toolInput);
    case "get_campaign_stats":
      return await getCampaignStats(userId, toolInput.campaign_id);
    case "create_template":
      return await createTemplateTool(userId, toolInput);
    case "list_flows":
      return await listFlows(userId, toolInput.search);
    case "create_flow":
      return await createFlowTool(userId, toolInput);
    case "update_flow_status":
      return await updateFlowStatus(userId, toolInput);
    case "rename_flow":
      return await renameFlow(userId, toolInput);
    case "delete_flow":
      return await deleteFlowTool(userId, toolInput);
    case "list_google_sheets":
      return await listGoogleSheets(userId);
    case "create_group_from_sheet":
      return await createGroupFromSheet(userId, toolInput);
    case "create_agent":
      return await createAgentTool(userId, toolInput);
    case "find_contact":
      return await findContact(userId, toolInput.search);
    case "send_text_message":
      return await sendTextMessageTool(userId, toolInput);
    case "open_template_picker":
      return await openTemplatePicker(userId, toolInput);
    case "get_template_details":
      return await getTemplateDetailsTool(userId, toolInput);
    case "send_template_message":
      return await sendTemplateMessageTool(userId, toolInput);
    default:
      return { error: `Unknown tool: ${toolName}` };
  }
}

// ─────────────────────────────────────────────
// HELPER: get user's active WhatsApp account_id
// ─────────────────────────────────────────────

async function getAccountId(userId) {
  const { data, error } = await supabase
    .from("whatsapp_accounts")
    .select("wa_id")
    .eq("user_id", userId)
    .eq("status", "active")
    .single();

  if (error || !data) return null;
  return data.wa_id;
}

// ─────────────────────────────────────────────
// HELPER: extract variable info from template
// Returns: { count: N, variables: ["1","2","3"], labels: {"1":"Name","2":"Order"} }
// ─────────────────────────────────────────────

function extractTemplateVariables(components, variablesCol) {
  const bodyText = (() => {
    if (!Array.isArray(components)) return "";
    const body = components.find((c) => c.type === "BODY");
    return body?.text || "";
  })();

  // Find all {{N}} placeholders in body
  const matches = bodyText.match(/\{\{(\d+)\}\}/g) || [];
  const variableNumbers = [
    ...new Set(matches.map((m) => m.replace(/\{\{|\}\}/g, ""))),
  ].sort((a, b) => Number(a) - Number(b));

  // Try to get human-readable labels from the `variables` column
  let labels = {};
  if (variablesCol && typeof variablesCol === "object") {
    if (Array.isArray(variablesCol)) {
      variablesCol.forEach((item) => {
        Object.assign(labels, item);
      });
    } else {
      labels = variablesCol;
    }
  }

  return {
    count: variableNumbers.length,
    variable_numbers: variableNumbers,
    labels,
    body_text: bodyText,
  };
}

// ─────────────────────────────────────────────
// HELPER: check if a media_id is still valid
// Meta media expires after 25 days.
// We check the whatsapp_media_uploads table by media_id
// and return { valid: bool, uploaded_at, days_old }
// ─────────────────────────────────────────────

async function checkMediaValidity(accountId, mediaId) {
  if (!mediaId) return { valid: false, reason: "no_media_id" };

  const { data, error } = await supabase
    .from("whatsapp_media_uploads")
    .select("media_id, uploaded_at, file_name, type")
    .eq("account_id", accountId)
    .eq("media_id", mediaId)
    .order("uploaded_at", { ascending: false })
    .limit(1)
    .single();

  if (error || !data) return { valid: false, reason: "not_found" };

  const uploadedAt = new Date(data.uploaded_at);
  const now = new Date();
  const daysOld = Math.floor((now - uploadedAt) / (1000 * 60 * 60 * 24));

  // Meta expires media after 25 days
  if (daysOld >= 25) {
    return {
      valid: false,
      reason: "expired",
      days_old: daysOld,
      file_name: data.file_name,
      type: data.type,
    };
  }

  return {
    valid: true,
    media_id: data.media_id,
    days_old: daysOld,
    days_remaining: 25 - daysOld,
    file_name: data.file_name,
    type: data.type,
  };
}

// ─────────────────────────────────────────────
// list_groups
// ─────────────────────────────────────────────

async function listGroups(userId, search) {
  try {
    const { data, error } = await supabase
      .from("groups")
      .select(
        "group_id, group_name, description, created_at, group_contacts(count)",
      )
      .eq("user_id", userId)
      .order("group_name", { ascending: true });

    if (error) return { error: error.message };

    let groups = data || [];

    if (search) {
      const q = search.toLowerCase();
      groups = groups.filter((g) => g.group_name?.toLowerCase().includes(q));
    }

    if (groups.length === 0) {
      return {
        groups: [],
        message: search
          ? `No groups found matching "${search}".`
          : "No groups found. Please create a group first.",
      };
    }

    return {
      groups: groups.map((g) => ({
        group_id: g.group_id,
        group_name: g.group_name,
        description: g.description || "",
        contact_count: Number(g.group_contacts?.[0]?.count ?? 0),
      })),
    };
  } catch (err) {
    return { error: err.message };
  }
}

// ─────────────────────────────────────────────
// list_campaigns / get_campaign_stats — on-demand campaign analytics,
// asked for in chat rather than pushed proactively.
// ─────────────────────────────────────────────
async function listCampaigns(userId, { search, status, limit } = {}) {
  try {
    let query = supabase
      .from("campaigns")
      .select(
        "campaign_id, campaign_name, status, total_recipients, messages_sent, messages_failed, scheduled_at, completed_at",
      )
      .eq("user_id", userId)
      .order("scheduled_at", { ascending: false })
      .limit(Math.min(Math.max(limit || 10, 1), 25));

    if (status) query = query.eq("status", status);
    if (search) query = query.ilike("campaign_name", `%${search}%`);

    const { data, error } = await query;
    if (error) return { error: error.message };

    if (!data || data.length === 0) {
      return { campaigns: [], message: "No campaigns found." };
    }

    return {
      campaigns: data.map((c) => ({
        campaign_id: c.campaign_id,
        campaign_name: c.campaign_name,
        status: c.status,
        total_recipients: c.total_recipients,
        sent: c.messages_sent,
        failed: c.messages_failed,
        scheduled_at: c.scheduled_at,
        completed_at: c.completed_at,
      })),
    };
  } catch (err) {
    return { error: err.message };
  }
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const mins = Math.round(ms / 60000);
  if (mins < 1) return "under a minute";
  if (mins < 60) return `${mins} minute${mins === 1 ? "" : "s"}`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hrs} hour${hrs === 1 ? "" : "s"}` : `${hrs}h ${rem}m`;
}

async function getCampaignStats(userId, campaign_id) {
  try {
    if (!campaign_id) return { error: "campaign_id is required." };

    const { data: campaign, error: campaignErr } = await supabase
      .from("campaigns")
      .select(
        "campaign_id, campaign_name, status, total_recipients, scheduled_at, completed_at, group_id, wt_id",
      )
      .eq("campaign_id", campaign_id)
      .eq("user_id", userId)
      .maybeSingle();
    if (campaignErr) return { error: campaignErr.message };
    if (!campaign) return { error: "Campaign not found." };

    const [groupRes, templateRes] = await Promise.all([
      campaign.group_id
        ? supabase
            .from("groups")
            .select("group_name")
            .eq("group_id", campaign.group_id)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      campaign.wt_id
        ? supabase
            .from("whatsapp_templates")
            .select("name")
            .eq("wt_id", campaign.wt_id)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ]);
    const group_name = groupRes?.data?.group_name || null;
    const template_name = templateRes?.data?.name || null;

    // Paginated fetch — a large campaign can have thousands of message rows.
    let messages = [];
    let from = 0;
    const pageSize = 1000;
    while (true) {
      const { data, error } = await supabase
        .from("campaign_messages")
        .select("status, sent_at, delivered_at, read_at, error_message")
        .eq("campaign_id", campaign_id)
        .range(from, from + pageSize - 1);
      if (error) return { error: error.message };
      messages = messages.concat(data || []);
      if (!data || data.length < pageSize) break;
      from += pageSize;
    }

    const sent = messages.filter((m) => m.sent_at).length;
    const delivered = messages.filter((m) => m.delivered_at).length;
    const read = messages.filter((m) => m.read_at).length;
    const failedRows = messages.filter((m) =>
      ["failed", "assumed_failed"].includes(m.status),
    );

    let top_failure_reason = null;
    if (failedRows.length > 0) {
      const counts = {};
      for (const row of failedRows) {
        const reason = row.error_message || "unknown reason";
        counts[reason] = (counts[reason] || 0) + 1;
      }
      top_failure_reason = Object.entries(counts).sort(
        (a, b) => b[1] - a[1],
      )[0][0];
    }

    const duration_text =
      campaign.scheduled_at && campaign.completed_at
        ? formatDuration(
            new Date(campaign.completed_at) - new Date(campaign.scheduled_at),
          )
        : null;

    return {
      success: true,
      campaign_id: campaign.campaign_id,
      campaign_name: campaign.campaign_name,
      status: campaign.status,
      total_recipients: campaign.total_recipients,
      scheduled_at: campaign.scheduled_at,
      completed_at: campaign.completed_at,
      duration_text,
      group_name,
      template_name,
      sent,
      delivered,
      read,
      failed: failedRows.length,
      top_failure_reason,
      delivery_rate_pct: sent > 0 ? Math.round((delivered / sent) * 100) : null,
      read_rate_pct:
        delivered > 0 ? Math.round((read / delivered) * 100) : null,
    };
  } catch (err) {
    return { error: err.message };
  }
}

// ─────────────────────────────────────────────
// list_templates
// Returns: variables_count + variable_numbers + labels
// + header_format + media_id + media_validity
// ─────────────────────────────────────────────

async function listTemplates(userId, search) {
  try {
    const accountId = await getAccountId(userId);
    if (!accountId) {
      return { error: "No active WhatsApp account found." };
    }

    // Includes PENDING templates (not just APPROVED) so the agent can create
    // a campaign against a template that is still awaiting Meta's review —
    // the campaign scheduler holds it and sends automatically once approved.
    const { data, error } = await supabase
      .from("whatsapp_templates")
      .select(
        "wt_id, name, category, language, status, components, variables, header_format, media_id, header_handle",
      )
      .eq("account_id", accountId)
      .in("status", ["APPROVED", "PENDING"])
      .order("name", { ascending: true });

    if (error) return { error: error.message };

    let templates = data || [];

    if (search) {
      const q = search.toLowerCase();
      templates = templates.filter((t) => t.name?.toLowerCase().includes(q));
    }

    if (templates.length === 0) {
      return {
        templates: [],
        message: search
          ? `No approved or pending templates found matching "${search}".`
          : "No approved or pending templates found.",
      };
    }

    // For media templates, check validity in parallel
    const templateResults = await Promise.all(
      templates.map(async (t) => {
        const varInfo = extractTemplateVariables(t.components, t.variables);
        const isMediaTemplate = ["IMAGE", "VIDEO", "DOCUMENT"].includes(
          t.header_format,
        );

        let mediaStatus = null;
        if (isMediaTemplate) {
          mediaStatus = await checkMediaValidity(accountId, t.media_id);
        }

        return {
          wt_id: t.wt_id,
          name: t.name,
          category: t.category,
          language: t.language,
          status: t.status,
          is_pending_approval: t.status === "PENDING",
          header_format: t.header_format || "TEXT",
          is_media_template: isMediaTemplate,
          // For media templates: the stored media_id (may be null or expired)
          media_id: t.media_id || null,
          // Validity info so Claude knows whether to proceed or redirect
          media_status: mediaStatus,
          body_text: varInfo.body_text,
          variables_count: varInfo.count,
          variable_numbers: varInfo.variable_numbers,
          variable_labels: varInfo.labels,
        };
      }),
    );

    return { templates: templateResults };
  } catch (err) {
    return { error: err.message };
  }
}

// ─────────────────────────────────────────────
// get_template_report
// Saved (whatsapp_templates) templates with live status + rejection reason
// refreshed from Meta; falls back to the saved status/reason (stored by the
// template status webhook) when Meta can't be reached.
// ─────────────────────────────────────────────

const TEMPLATE_GRAPH = `https://graph.facebook.com/${
  process.env.GRAPH_API_VERSION || "v23.0"
}`;

// Meta's rejected_reason codes, explained for the user
const REJECTION_REASONS = {
  INVALID_FORMAT: {
    reason:
      "The template's format is invalid — for example variables out of order ({{1}}, {{3}}), a variable at the very start or end of the message, too many variables for the amount of text, wrong {{ }} syntax, or invalid characters.",
    fix: "Number the variables in order, add normal words before the first and after the last variable, and keep the text simple. Then submit it again as a new template with a different name.",
  },
  PROMOTIONAL: {
    reason:
      "Meta considers the content promotional, but it was submitted in a non-marketing category (Utility or Authentication).",
    fix: "Submit it again in the MARKETING category, or remove the offer/sales wording if it must stay Utility.",
  },
  INCORRECT_CATEGORY: {
    reason: "The category chosen doesn't match the content of the template.",
    fix: "Submit it again with the right category: MARKETING for offers or promotions, UTILITY for order/account updates, AUTHENTICATION for login codes.",
  },
  TAG_CONTENT_MISMATCH: {
    reason:
      "The content doesn't match the selected category or language (for example Hindi text submitted as English).",
    fix: "Check that the language and category match the text, then submit it again.",
  },
  ABUSIVE_CONTENT: {
    reason:
      "Meta found content that breaks its WhatsApp policies (abusive, threatening or restricted content).",
    fix: "Remove the offending wording and follow WhatsApp's Commerce and Business policies, then submit a new template.",
  },
  SCAM: {
    reason:
      "Meta flagged it as possibly misleading or a scam (for example suspicious links or requests for sensitive information).",
    fix: "Use clear, honest wording, your own website domain for links, and never ask for passwords, OTPs or payment details in the template. Then submit a new template.",
  },
  CATEGORY_NOT_AVAILABLE: {
    reason: "The chosen category is not available for this WhatsApp account.",
    fix: "Submit it again in a different category (usually MARKETING or UTILITY).",
  },
};

const STATUS_NOTES = {
  APPROVED: "Approved — ready to use.",
  PENDING: "In review by Meta — usually takes a few minutes, at most 24 hours.",
  REJECTED: "Rejected by Meta — it cannot be sent.",
  IN_APPEAL: "An appeal is being reviewed by Meta.",
  PAUSED:
    "Paused by Meta because recipients blocked or reported it (low quality). It cannot be sent while paused; Meta unpauses it automatically after a few hours, but repeated pauses lead to it being disabled.",
  DISABLED:
    "Disabled by Meta after repeated low-quality feedback. It can't be used any more — create a new, improved template instead.",
  PENDING_DELETION: "Being deleted.",
  DELETED: "Deleted.",
  ARCHIVED: "Archived.",
  LIMIT_EXCEEDED: "The account's template limit was reached.",
};

const MEDIA_HEADER_TYPES = ["IMAGE", "VIDEO", "DOCUMENT"];
const MEDIA_EXPIRY_DAYS = 25; // same rule as checkMediaValidity / Templates page

const QUALITY_NOTES = {
  GREEN: "High",
  YELLOW: "Medium",
  RED: "Low",
  UNKNOWN: "Not rated yet",
};

// Live status of ONE template from Meta (by its Meta template id, ~0.5s).
// Only used when the user asks about a specific template; the whole-account
// report reads the saved status, which the template status webhook keeps
// up to date.
async function fetchTemplateFromMeta(account, templateId) {
  const resp = await axios.get(`${TEMPLATE_GRAPH}/${templateId}`, {
    params: {
      fields: "id,name,status,category,language,rejected_reason,quality_score",
    },
    headers: { Authorization: `Bearer ${account.system_user_access_token}` },
    timeout: 15000,
  });
  return resp.data;
}

// At most this many templates are checked live for one name search
const MAX_LIVE_CHECKS = 3;

// Supabase/PostgREST returns at most 1,000 rows per request — page through.
async function fetchAllSavedTemplates(accountId) {
  const PAGE = 1000;
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("whatsapp_templates")
      .select(
        "wt_id, template_id, name, status, category, language, reason, header_format, media_id, is_carousel, card_count, carousel_media, created_at",
      )
      .eq("account_id", accountId)
      .order("created_at", { ascending: false })
      .range(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

// Run async work over items in small batches (avoids hundreds of
// simultaneous Supabase requests)
async function inBatches(items, size, fn) {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(fn));
  }
}

async function getTemplateReport(userId, input = {}) {
  try {
    const { data: account } = await supabase
      .from("whatsapp_accounts")
      .select("wa_id, waba_id, system_user_access_token")
      .eq("user_id", userId)
      .eq("status", "active")
      .maybeSingle();

    if (!account?.wa_id) return { error: "No active WhatsApp account found." };

    const search = String(input.template_name || "")
      .trim()
      .toLowerCase();
    const searchKey = search.replace(/[\s-]+/g, "_");
    const statusFilter = input.status
      ? String(input.status).toUpperCase()
      : null;

    // The report covers the templates saved in Samvaadik — the same ones the
    // Templates page shows. Their status/reason are kept up to date by the
    // template status webhook (handleTemplateStatusUpdate), so a whole-account
    // report reads only the database. When the user asks about a specific
    // template, that template is checked live with Meta (and the saved row
    // corrected if a webhook was missed).
    let saved;
    try {
      saved = await fetchAllSavedTemplates(account.wa_id);
    } catch (savedErr) {
      return { error: savedErr.message };
    }

    let rows = (saved || []).map((s) => ({
      wt_id: s.wt_id,
      template_id: s.template_id,
      name: s.name,
      saved_status: s.status,
      saved_reason: s.reason,
      status: String(s.status || "").toUpperCase() || "PENDING",
      category: s.category,
      language: s.language,
      rejected_reason: s.reason || null,
      quality: null,
      header_format: s.header_format,
      media_id: s.media_id,
      is_carousel: Boolean(s.is_carousel),
      card_count: s.card_count,
      carousel_media: Array.isArray(s.carousel_media) ? s.carousel_media : [],
    }));

    if (search) {
      rows = rows.filter((r) => {
        const n = String(r.name || "").toLowerCase();
        return n.includes(search) || n.includes(searchKey);
      });
    }

    // ── Live check with Meta — only for a specific template ──
    // "database": whole/filtered report from saved status
    // "meta": the asked-about template(s) were checked live
    // "saved_fallback": Meta could not be reached for them
    let source = "database";
    if (search && rows.length) {
      const exact = rows.filter((r) =>
        [search, searchKey].includes(String(r.name || "").toLowerCase()),
      );
      const toCheck = (exact.length ? exact : rows)
        .filter((r) => r.template_id)
        .slice(0, MAX_LIVE_CHECKS);
      // Only check when the search points at a template or two — not when a
      // short word matches dozens of names
      if (toCheck.length && (exact.length || rows.length <= MAX_LIVE_CHECKS)) {
        if (!account.system_user_access_token) {
          source = "saved_fallback";
        } else {
          source = "meta";
          await Promise.all(
            toCheck.map(async (r) => {
              try {
                const meta = await fetchTemplateFromMeta(account, r.template_id);
                const metaReason =
                  meta?.rejected_reason && meta.rejected_reason !== "NONE"
                    ? meta.rejected_reason
                    : null;
                if (meta?.status) r.status = meta.status;
                if (meta?.category) r.category = meta.category;
                if (meta?.language) r.language = meta.language;
                if (metaReason) r.rejected_reason = metaReason;
                r.quality = meta?.quality_score?.score || null;
                r.live = true;

                // Correct the saved row if a status webhook was missed
                const patch = {};
                if (meta?.status && r.saved_status !== meta.status) {
                  patch.status = meta.status;
                }
                if (metaReason && r.saved_reason !== metaReason) {
                  patch.reason = metaReason;
                }
                if (Object.keys(patch).length) {
                  await supabase
                    .from("whatsapp_templates")
                    .update(patch)
                    .eq("wt_id", r.wt_id);
                }
              } catch (metaErr) {
                console.warn(
                  "[get_template_report] Meta check failed, using saved status:",
                  metaErr.response?.data?.error?.message || metaErr.message,
                );
                source = "saved_fallback";
              }
            }),
          );
        }
      }
    }

    // ── Header media (saved in Samvaadik, expires 25 days after upload) ──
    // Only matters for templates that can still be sent (approved/pending).
    const mediaIds = new Set();
    for (const r of rows) {
      if (r.is_carousel) {
        r.carousel_media.forEach((c) => c?.media_id && mediaIds.add(c.media_id));
      } else if (MEDIA_HEADER_TYPES.includes(r.header_format) && r.media_id) {
        mediaIds.add(r.media_id);
      }
    }
    const uploadsById = new Map();
    // Chunked so the request URL stays short even with hundreds of media ids
    const idChunks = [];
    const allIds = [...mediaIds];
    for (let i = 0; i < allIds.length; i += 150) {
      idChunks.push(allIds.slice(i, i + 150));
    }
    await inBatches(idChunks, 4, async (ids) => {
      const { data: uploads } = await supabase
        .from("whatsapp_media_uploads")
        .select("media_id, uploaded_at")
        .eq("account_id", account.wa_id)
        .in("media_id", ids);
      for (const u of uploads || []) {
        const prev = uploadsById.get(u.media_id);
        if (!prev || new Date(u.uploaded_at) > new Date(prev.uploaded_at)) {
          uploadsById.set(u.media_id, u);
        }
      }
    });
    const mediaState = (mediaId) => {
      const u = mediaId ? uploadsById.get(mediaId) : null;
      if (!u) return { state: "missing" };
      const daysOld = Math.floor(
        (Date.now() - new Date(u.uploaded_at).getTime()) / 86400000,
      );
      const daysLeft = MEDIA_EXPIRY_DAYS - daysOld;
      return daysLeft <= 0
        ? { state: "expired", days_ago: daysOld - MEDIA_EXPIRY_DAYS }
        : { state: "ready", days_left: daysLeft };
    };

    for (const r of rows) {
      if (!["APPROVED", "PENDING"].includes(r.status)) continue;
      if (r.is_carousel) {
        const total = Number(r.card_count) || r.carousel_media.length;
        const byIndex = new Map(
          r.carousel_media.map((c) => [Number(c?.card_index), c]),
        );
        const bad = [];
        for (let i = 0; i < total; i++) {
          const st = mediaState(byIndex.get(i)?.media_id);
          if (st.state !== "ready") bad.push({ card: i + 1, ...st });
        }
        if (bad.length) {
          r.media = {
            state: "carousel_cards_need_media",
            cards: bad,
            note: `Card media missing or expired for card(s) ${bad.map((b) => b.card).join(", ")}. Card media is re-uploaded from the Templates page.`,
          };
        }
      } else if (MEDIA_HEADER_TYPES.includes(r.header_format)) {
        const st = mediaState(r.media_id);
        r.media = { type: r.header_format, ...st };
        if (st.state !== "ready") {
          r.media.note =
            st.state === "expired"
              ? `The ${r.header_format.toLowerCase()} expired ${st.days_ago || 0} day(s) ago (media expires ${MEDIA_EXPIRY_DAYS} days after upload) — fresh media must be uploaded before this template can be sent.`
              : `No ${r.header_format.toLowerCase()} uploaded yet — media must be uploaded before this template can be sent.`;
          // Ready-made marker for the existing in-chat re-upload flow
          // (web: upload button; WhatsApp: user sends the file)
          r.media.upload_marker = `UPLOAD_MEDIA_FOR_TEMPLATE:${r.wt_id}|${r.header_format}|${encodeURIComponent(r.name || "")}`;
        } else if (st.days_left <= 3) {
          r.media.note = `Media expires in ${st.days_left} day(s).`;
        }
      }
    }
    const needsMedia = (r) =>
      r.media && (r.media.state === "missing" || r.media.state === "expired" || r.media.state === "carousel_cards_need_media");
    const needsAttentionRow = (r) =>
      r.status !== "APPROVED" || needsMedia(r) || Boolean(r.media?.note);

    // Summary over everything (after a name search, before other filters),
    // so the counts are right no matter how many templates there are
    const counts = {};
    const attention = {
      rejected: 0,
      disabled: 0,
      paused: 0,
      pending: 0,
      media_not_uploaded: 0,
      media_expired: 0,
      carousel_card_media: 0,
      media_expiring_soon: 0,
    };
    for (const r of rows) {
      const s = r.status || "UNKNOWN";
      counts[s] = (counts[s] || 0) + 1;
      if (s === "REJECTED") attention.rejected++;
      if (s === "DISABLED") attention.disabled++;
      if (s === "PAUSED") attention.paused++;
      if (s === "PENDING") attention.pending++;
      if (r.media?.state === "missing") attention.media_not_uploaded++;
      if (r.media?.state === "expired") attention.media_expired++;
      if (r.media?.state === "carousel_cards_need_media") attention.carousel_card_media++;
      if (r.media?.state === "ready" && r.media.note) attention.media_expiring_soon++;
    }

    // Filters
    const issue = input.issue ? String(input.issue).toLowerCase() : null;
    if (statusFilter) rows = rows.filter((r) => r.status === statusFilter);
    if (issue === "media") rows = rows.filter((r) => needsMedia(r) || r.media?.note);
    // A whole-account report lists only what needs attention
    const wholeReport = !search && !statusFilter && !issue;
    if (wholeReport || issue === "needs_attention") {
      rows = rows.filter(needsAttentionRow);
    }

    const describe = (r) => {
      const out = {
        name: r.name,
        status: r.status,
        status_note: STATUS_NOTES[r.status] || r.status,
        category: r.category,
        language: r.language,
        quality: r.quality ? QUALITY_NOTES[r.quality] || r.quality : null,
        header: r.is_carousel ? "CAROUSEL" : r.header_format || "TEXT",
        ...(r.media ? { media: r.media } : {}),
      };
      if (r.status === "REJECTED") {
        const code = r.rejected_reason && r.rejected_reason !== "NONE"
          ? String(r.rejected_reason).toUpperCase()
          : null;
        const known = code ? REJECTION_REASONS[code] : null;
        out.rejection_code = code;
        out.rejection_reason = known
          ? known.reason
          : code
            ? `Meta's reason code: ${code}.`
            : "Meta did not give a specific reason.";
        out.how_to_fix = known
          ? known.fix
          : "Review the wording, category and variables, then submit a corrected template with a new name. Full details are in WhatsApp Manager (business.facebook.com).";
      }
      // Details Meta sent with the pause/disable (saved by the status webhook)
      if (
        (r.status === "PAUSED" || r.status === "DISABLED") &&
        r.saved_reason &&
        r.saved_reason !== "NONE"
      ) {
        out.meta_details = r.saved_reason;
      }
      return out;
    };

    // Problems first, then pending, then approved
    const order = { REJECTED: 0, DISABLED: 1, PAUSED: 2, IN_APPEAL: 3, PENDING: 4 };
    const isExact = (r) =>
      search && [search, searchKey].includes(String(r.name || "").toLowerCase())
        ? 0
        : 1;
    rows.sort(
      (a, b) =>
        isExact(a) - isExact(b) ||
        (order[a.status] ?? 9) - (order[b.status] ?? 9) ||
        String(a.name).localeCompare(String(b.name)),
    );

    // Pages of 10 keep each reply short (a WhatsApp message stays readable)
    const PAGE_SIZE = 10;
    const totalMatching = rows.length;
    const totalPages = Math.max(Math.ceil(totalMatching / PAGE_SIZE), 1);
    const page = Math.min(Math.max(parseInt(input.page, 10) || 1, 1), totalPages);
    const pageRows = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const total = Object.values(counts).reduce((a, b) => a + b, 0);

    let message;
    if (!totalMatching) {
      message = search
        ? `No template found matching "${input.template_name}".`
        : statusFilter
          ? `No ${statusFilter} templates.`
          : issue === "media"
            ? "No template needs media uploaded."
            : total
              ? `All ${total} templates are approved and ready — nothing needs attention.`
              : "No templates found on this WhatsApp account.";
    }

    return {
      source,
      source_note:
        source === "meta"
          ? "Checked live with Meta just now."
          : source === "saved_fallback"
            ? "Meta could not be reached, so this is the last saved status."
            : "From Samvaadik's saved template status (updated automatically whenever Meta changes a status).",
      total,
      counts,
      attention_summary: attention,
      media_reupload_needed:
        attention.media_not_uploaded +
        attention.media_expired +
        attention.carousel_card_media,
      listing: wholeReport
        ? "templates that need attention"
        : issue === "media"
          ? "templates that need media"
          : "matching templates",
      page,
      total_pages: totalPages,
      total_matching: totalMatching,
      showing: totalMatching
        ? `${(page - 1) * PAGE_SIZE + 1}-${(page - 1) * PAGE_SIZE + pageRows.length} of ${totalMatching}`
        : "0",
      has_more: page < totalPages,
      templates: pageRows.map(describe),
      message,
    };
  } catch (err) {
    return { error: err.message };
  }
}

// ─────────────────────────────────────────────
// create_campaign
// ─────────────────────────────────────────────

async function createCampaign(userId, input) {
  try {
    const {
      campaign_name,
      group_id,
      template_id,
      scheduled_at,
      total_recipients,
      template_variables = {},
      media_id = null,
    } = input;

    const accountId = await getAccountId(userId);
    if (!accountId) {
      return { error: "No active WhatsApp account found." };
    }

    // Validate group belongs to this user
    const { data: group, error: groupErr } = await supabase
      .from("groups")
      .select("group_id, group_name, group_contacts(count)")
      .eq("group_id", group_id)
      .eq("user_id", userId)
      .single();

    if (groupErr || !group) {
      return { error: "Group not found or access denied." };
    }

    // Validate template belongs to this account and is approved or pending
    const { data: template, error: templateErr } = await supabase
      .from("whatsapp_templates")
      .select(
        "wt_id, name, status, components, variables, header_format, media_id",
      )
      .eq("wt_id", template_id)
      .eq("account_id", accountId)
      .single();

    if (templateErr || !template) {
      return { error: "Template not found or access denied." };
    }

    // A campaign can be created against a template that is still PENDING
    // Meta's review — the campaign scheduler holds it (does not send) until
    // whatsapp_templates.status flips to APPROVED, then sends automatically.
    // Any other non-approved status (REJECTED, DISABLED, PAUSED, etc.) has
    // nothing to wait for, so it is still blocked here exactly as before.
    const isPendingApproval = template.status === "PENDING";
    if (template.status !== "APPROVED" && !isPendingApproval) {
      return {
        error: `Template "${template.name}" cannot be used (status: ${template.status}).`,
      };
    }

    // ── Media template validation ─────────────────────────────────────────
    const isMediaTemplate = ["IMAGE", "VIDEO", "DOCUMENT"].includes(
      template.header_format,
    );

    if (isMediaTemplate) {
      // Use the media_id passed in (from the user's confirmed selection)
      // or fall back to what's stored on the template
      const effectiveMediaId = media_id || template.media_id;

      if (!effectiveMediaId) {
        return {
          error: `MEDIA_REQUIRED: Template "${template.name}" is a ${template.header_format} template and requires a media file before this campaign can be created.`,
          requires_media_upload: true,
          template_id,
          template_name: template.name,
          header_format: template.header_format,
        };
      }

      // Validate the media hasn't expired
      const mediaValidity = await checkMediaValidity(
        accountId,
        effectiveMediaId,
      );
      if (!mediaValidity.valid) {
        return {
          error: `MEDIA_EXPIRED: The ${template.header_format} media for template "${template.name}" has ${mediaValidity.reason === "expired" ? `expired (uploaded ${mediaValidity.days_old} days ago — Meta expires media after 25 days)` : "not been found"}.`,
          requires_media_upload: true,
          template_id,
          template_name: template.name,
          header_format: template.header_format,
          media_reason: mediaValidity.reason,
        };
      }

      // All good — store the resolved media_id back for campaign use
      input.media_id = effectiveMediaId;
    }

    // Validate that all required variables have been provided
    const varInfo = extractTemplateVariables(
      template.components,
      template.variables,
    );
    if (varInfo.count > 0) {
      const missingVars = varInfo.variable_numbers.filter(
        (num) =>
          !template_variables[num] ||
          String(template_variables[num]).trim() === "",
      );
      if (missingVars.length > 0) {
        return {
          error: `Template "${template.name}" requires ${varInfo.count} variable(s). Missing values for: {{${missingVars.join("}}, {{")}}}. Please provide values for all variables.`,
        };
      }
    }

    const dbContactCount = Number(group.group_contacts?.[0]?.count ?? 0);
    const finalRecipients = dbContactCount || total_recipients || 0;

    // ── Parse and validate scheduled_at ──────────────────────────────────────
    // Claude should always send ISO 8601, but guard against natural-language
    // strings like "Today at 2:50 PM" which produce Invalid Date.
    const parsedDate = new Date(scheduled_at);
    if (isNaN(parsedDate.getTime())) {
      return {
        error: `Invalid scheduled time: "${scheduled_at}". Please provide an ISO 8601 datetime string (e.g. "2026-05-16T14:50:00.000Z"). Do not pass natural-language strings like "Today at 2:50 PM".`,
      };
    }
    const scheduledAtIso = parsedDate.toISOString();

    // Insert campaign
    const { data: campaign, error: insertErr } = await supabase
      .from("campaigns")
      .insert({
        user_id: userId,
        account_id: accountId,
        campaign_name,
        group_id,
        wt_id: template_id,
        scheduled_at: scheduledAtIso,
        status: "scheduled",
        total_recipients: finalRecipients,
        timezone: "UTC",
        template_variables,
        // Store the resolved media_id on the campaign so the sender can use it
        media_id: isMediaTemplate ? input.media_id || null : null,
      })
      .select()
      .single();

    if (insertErr) return { error: insertErr.message };

    // Fetch all contacts in this group
    const { data: contacts, error: contactsErr } = await supabase
      .from("group_contacts")
      .select("contact_id, phone_number, full_name")
      .eq("group_id", group_id)
      .eq("user_id", userId);

    if (contactsErr) {
      await supabase
        .from("campaigns")
        .delete()
        .eq("campaign_id", campaign.campaign_id);
      return {
        error: `Campaign creation failed: could not fetch contacts. ${contactsErr.message}`,
      };
    }

    if (!contacts || contacts.length === 0) {
      await supabase
        .from("campaigns")
        .delete()
        .eq("campaign_id", campaign.campaign_id);
      return {
        error:
          "This group has no contacts. Please add contacts before creating a campaign.",
      };
    }

    // Bulk-insert campaign_messages — one row per contact
    const campaignMessages = contacts.map((c) => ({
      campaign_id: campaign.campaign_id,
      contact_id: c.contact_id,
      phone_number: c.phone_number,
      contact_name: c.full_name || null,
      status: "pending",
    }));

    const { error: msgInsertErr } = await supabase
      .from("campaign_messages")
      .insert(campaignMessages);

    if (msgInsertErr) {
      await supabase
        .from("campaigns")
        .delete()
        .eq("campaign_id", campaign.campaign_id);
      return {
        error: `Campaign creation failed: could not queue messages. ${msgInsertErr.message}`,
      };
    }

    return {
      success: true,
      campaign_id: campaign.campaign_id,
      campaign_name: campaign.campaign_name,
      group_name: group.group_name,
      template_name: template.name,
      template_status: template.status,
      pending_template_approval: isPendingApproval,
      scheduled_at: campaign.scheduled_at,
      total_recipients: contacts.length,
      template_variables,
      media_id: isMediaTemplate ? input.media_id : null,
    };
  } catch (err) {
    return { error: err.message };
  }
}

// ─────────────────────────────────────────────
// create_template
// ─────────────────────────────────────────────

// ─────────────────────────────────────────────
// list_google_sheets
// ─────────────────────────────────────────────

async function listGoogleSheets(userId) {
  try {
    const { data: googleAccount } = await supabase
      .from("user_google_accounts")
      .select("id")
      .eq("user_id", userId)
      .single();

    if (!googleAccount) {
      return {
        error:
          "GOOGLE_NOT_CONNECTED: Your Google account is not connected. Please go to the Integrations page and connect your Google account first, then come back here.",
        requires_google_connection: true,
      };
    }

    let drive;
    try {
      drive = await getDriveClient(userId);
    } catch {
      return {
        error:
          "GOOGLE_NOT_CONNECTED: Could not access your Google account. Please reconnect it from the Integrations page.",
        requires_google_connection: true,
      };
    }

    const response = await drive.files.list({
      q: "mimeType='application/vnd.google-apps.spreadsheet' and trashed=false",
      fields: "files(id, name)",
      orderBy: "modifiedTime desc",
    });

    const sheets = response.data.files || [];

    if (sheets.length === 0) {
      return {
        sheets: [],
        message:
          "No Google Sheets selected yet. The user must choose a sheet from Google Drive first.",
      };
    }

    return { sheets };
  } catch (err) {
    return { error: err.message };
  }
}

// ─────────────────────────────────────────────
// create_group_from_sheet
// ─────────────────────────────────────────────

// ─────────────────────────────────────────────
// create_group_from_upload (WhatsApp)
// The contacts were parsed when the file arrived (samvaadikWaController) and
// staged on the user's WhatsApp session. The model only ever sees counts.
// Clears the staged file on success, so a repeated call can't create twice.
// ─────────────────────────────────────────────

async function createGroupFromUpload(userId, input, ctx) {
  try {
    const name = String(input?.group_name || "").trim();
    if (!name) return { error: "group_name is required." };

    const staged = ctx?.link_id ? await getPendingAction(ctx.link_id) : null;
    if (!staged || staged.type !== "staged_contacts") {
      return {
        error:
          "NO_STAGED_FILE: There is no contact file waiting (it may have expired or already been used). Ask the user to send the CSV/Excel file again.",
      };
    }

    const result = await createGroupFromContacts({
      user_id: userId,
      group_name: name.slice(0, 80),
      description: input?.description || "",
      contacts: staged.contacts,
    });
    await clearPendingAction(ctx.link_id);
    return result;
  } catch (err) {
    return { error: err.message };
  }
}

async function createGroupFromSheet(userId, input) {
  try {
    const { group_name, description = "", spreadsheet_id } = input;

    const { data: googleAccount } = await supabase
      .from("user_google_accounts")
      .select("id")
      .eq("user_id", userId)
      .single();

    if (!googleAccount) {
      return {
        error:
          "GOOGLE_NOT_CONNECTED: Your Google account is not connected. Please go to the Integrations page and connect it first.",
        requires_google_connection: true,
      };
    }

    let sheets;
    try {
      sheets = await getSheetsClient(userId);
    } catch {
      return {
        error:
          "GOOGLE_NOT_CONNECTED: Could not access your Google account. Please reconnect it from the Integrations page.",
        requires_google_connection: true,
      };
    }

    let rows;
    try {
      const response = await sheets.spreadsheets.values.get({
        spreadsheetId: spreadsheet_id,
        range: "A1:C1000",
      });
      rows = response.data.values;
    } catch (err) {
      console.log(
        `[createGroupFromSheet] Error reading spreadsheet ${spreadsheet_id}:`,
        err,
      );
      const status = err?.code ?? err?.response?.status;
      if (status === 403 || status === 404) {
        return {
          error_type: "SHEET_ACCESS_REQUIRED",
          error:
            "Samvaadik does not have access to this sheet. The user must select it from Google Drive first.",
        };
      }
      return {
        error: `Could not read the spreadsheet. Make sure it exists and you have access to it. (${err.message})`,
      };
    }

    if (!rows || rows.length < 2) {
      return {
        error:
          "No data found in the sheet. Make sure Sheet1 has at least a header row and one data row.",
      };
    }

    const headers = rows[0].map((h) => h?.toString().trim().toLowerCase());
    if (headers[0] !== "name") {
      return {
        error_type: "INVALID_COLUMNS",
        error: `Column A header must be 'name' but found '${rows[0][0]}'. Please rename it in your sheet and try again.`,
      };
    }
    if (headers[1] !== "phoneno") {
      return {
        error_type: "INVALID_COLUMNS",
        error: `Column B header must be 'phoneno' but found '${rows[0][1]}'. Please rename it in your sheet and try again.`,
      };
    }
    if (headers.length >= 3 && headers[2] !== "email") {
      return {
        error_type: "INVALID_COLUMNS",
        error: `Column C header must be 'email' but found '${rows[0][2]}'. Please rename it in your sheet and try again.`,
      };
    }

    const invalidRows = [];
    const seenPhones = new Set();
    const validContacts = [];

    rows.slice(1).forEach((row, index) => {
      const rowNumber = index + 2;
      const name = row[0]?.toString().trim();
      const rawPhone = row[1]?.toString().trim();
      const email = row[2]?.toString().trim() || null;

      if (!name || !rawPhone) return;

      const phoneDigits = rawPhone.replace(/^\+/, "");
      if (!/^\d+$/.test(phoneDigits)) {
        invalidRows.push({
          row: rowNumber,
          phone: rawPhone,
          reason: "Invalid phone number",
        });
        return;
      }

      if (seenPhones.has(rawPhone)) return;
      seenPhones.add(rawPhone);

      validContacts.push({ full_name: name, phone_number: rawPhone, email });
    });

    if (validContacts.length === 0) {
      return {
        error: "No valid contacts found in the sheet.",
        ...(invalidRows.length > 0 && { invalid_rows: invalidRows }),
      };
    }

    // Create group
    const { data: group, error: groupErr } = await supabase
      .from("groups")
      .insert({
        user_id: userId,
        group_name: group_name.trim(),
        description: description?.trim() || null,
        status: "active",
        google_sheet_id: spreadsheet_id,
      })
      .select()
      .single();

    if (groupErr) return { error: groupErr.message };

    // Bulk insert contacts in batches of 500
    const BATCH = 500;
    let insertedCount = 0;

    for (let i = 0; i < validContacts.length; i += BATCH) {
      const batch = validContacts.slice(i, i + BATCH).map((c) => ({
        ...c,
        group_id: group.group_id,
        user_id: userId,
      }));

      const { data: inserted, error: insertErr } = await supabase
        .from("group_contacts")
        .insert(batch)
        .select("contact_id");

      if (insertErr) {
        console.error(
          `[createGroupFromSheet] Batch insert error at offset ${i}:`,
          insertErr.message,
        );
      } else {
        insertedCount += inserted?.length ?? 0;
      }
    }

    const skipped = validContacts.length - insertedCount;

    return {
      success: true,
      group_id: group.group_id,
      group_name: group.group_name,
      contacts_inserted: insertedCount,
      skipped,
      invalid_row_count: invalidRows.length,
      message: `Group "${group.group_name}" created with ${insertedCount} contact${insertedCount !== 1 ? "s" : ""}${skipped > 0 ? ` (${skipped} skipped)` : ""}.`,
    };
  } catch (err) {
    return { error: err.message };
  }
}

async function createTemplateTool(userId, input) {
  try {
    const {
      name,
      category,
      language = "en_US",
      body_text,
      header_format,
      header_text,
      header_handle,
      media_id,
      footer_text,
      body_examples = [],
      buttons = [],
    } = input;

    // Normalize: lowercase, spaces → underscores, strip invalid chars
    const normalizedName = name
      .toLowerCase()
      .replace(/\s+/g, "_")
      .replace(/[^a-z0-9_]/g, "");

    if (!normalizedName) {
      return {
        error:
          "Template name is invalid. Use letters, numbers, and underscores only.",
      };
    }

    const accountId = await getAccountId(userId);
    if (!accountId) {
      return {
        error:
          "No active WhatsApp account found. Please connect your WhatsApp account first.",
      };
    }

    // Fetch full account row — need waba_id + system_user_access_token for Meta API
    const { data: account, error: acctErr } = await supabase
      .from("whatsapp_accounts")
      .select("wa_id, waba_id, system_user_access_token")
      .eq("wa_id", accountId)
      .single();

    if (acctErr || !account?.system_user_access_token || !account?.waba_id) {
      return {
        error:
          "WhatsApp account is not fully configured (missing waba_id or access token).",
      };
    }

    // Check for duplicate name
    const { data: existing } = await supabase
      .from("whatsapp_templates")
      .select("wt_id")
      .eq("account_id", accountId)
      .eq("name", normalizedName)
      .limit(1)
      .single();

    if (existing) {
      return {
        error: `A template named "${normalizedName}" already exists. Please choose a different name.`,
      };
    }

    // Build Meta components array
    const components = [];

    if (
      header_format &&
      ["IMAGE", "VIDEO", "DOCUMENT"].includes(header_format) &&
      header_handle
    ) {
      // Media header — use the h: handle from the upload session
      components.push({
        type: "HEADER",
        format: header_format,
        example: { header_handle: [header_handle] },
      });
    } else if (header_text?.trim()) {
      // Text header
      components.push({
        type: "HEADER",
        format: "TEXT",
        text: header_text.trim(),
      });
    }

    const variableMatches = body_text.match(/\{\{\d+\}\}/g) || [];
    const bodyComponent = { type: "BODY", text: body_text };
    if (variableMatches.length > 0 && body_examples.length > 0) {
      bodyComponent.example = { body_text: [body_examples] };
    }
    components.push(bodyComponent);

    if (footer_text?.trim()) {
      components.push({ type: "FOOTER", text: footer_text.trim() });
    }

    if (buttons.length > 0) {
      const builtButtons = buttons.map((btn) => {
        if (btn.type === "QUICK_REPLY") {
          return { type: "QUICK_REPLY", text: btn.text };
        }
        if (btn.type === "PHONE_NUMBER") {
          return {
            type: "PHONE_NUMBER",
            text: btn.text,
            phone_number: btn.phone_number,
          };
        }
        if (btn.type === "URL") {
          const urlBtn = { type: "URL", text: btn.text, url: btn.url };
          if (btn.url?.includes("{{1}}") && btn.url_example) {
            urlBtn.example = [btn.url_example];
          }
          return urlBtn;
        }
        return btn;
      });
      components.push({ type: "BUTTONS", buttons: builtButtons });
    }

    // Submit to Meta with retry
    let metaResp;
    let attempts = 0;
    while (attempts < 3) {
      try {
        attempts++;
        metaResp = await wsService.createTemplateOnMeta(
          account.waba_id,
          account.system_user_access_token,
          {
            name: normalizedName,
            language,
            category,
            parameter_format: "positional",
            components,
          },
        );
        break;
      } catch (retryErr) {
        if (attempts >= 3) {
          const metaError =
            retryErr.response?.data?.error?.message || retryErr.message;
          return { error: `Meta rejected the template: ${metaError}` };
        }
        await new Promise((r) => setTimeout(r, 2000 * attempts));
      }
    }

    // Fetch preview from Meta (best-effort)
    let preview = {};
    try {
      const listed = await wsService.listTemplatesFromMeta(
        account.waba_id,
        account.system_user_access_token,
      );
      const all = listed.data || listed || [];
      preview =
        (metaResp?.id ? all.find((t) => t.id === metaResp.id) : null) ||
        all.find((t) => t.name === normalizedName) ||
        {};
    } catch {
      // preview stays {}
    }

    // Insert into DB
    const wt_id = uuidv4();
    const insert = {
      wt_id,
      account_id: accountId,
      template_id: metaResp.id || null,
      name: normalizedName,
      language,
      category,
      parameter_format: "positional",
      components,
      header_format: ["IMAGE", "VIDEO", "DOCUMENT"].includes(header_format)
        ? header_format
        : header_text?.trim()
          ? "TEXT"
          : null,
      header_handle: header_handle || null,
      variables: body_examples,
      buttons: buttons.length > 0 ? buttons : [],
      preview,
      status: preview?.status || metaResp.status || "PENDING",
      media_id: media_id || null,
    };

    const { error: insertErr } = await supabase
      .from("whatsapp_templates")
      .insert(insert);

    if (insertErr) return { error: insertErr.message };

    return {
      success: true,
      wt_id,
      name: normalizedName,
      category,
      language,
      status: insert.status,
      message:
        insert.status === "APPROVED"
          ? "Template created and approved by Meta."
          : "Template submitted to Meta for approval. It usually takes a few minutes to a few hours.",
    };
  } catch (err) {
    return { error: err.message };
  }
}

// ─────────────────────────────────────────────
// list_flows
// ─────────────────────────────────────────────

async function listFlows(userId, search) {
  try {
    const { data, error } = await supabase
      .from("chatbot_flows")
      .select("flow_id, name, description, status, created_at, updated_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });

    if (error) return { error: error.message };

    let flows = data || [];

    if (search) {
      const q = search.toLowerCase();
      flows = flows.filter((f) => f.name?.toLowerCase().includes(q));
    }

    if (flows.length === 0) {
      return {
        flows: [],
        message: search
          ? `No flows found matching "${search}".`
          : "No chatbot flows found. Create one to get started.",
      };
    }

    return {
      flows: flows.map((f) => ({
        flow_id: f.flow_id,
        name: f.name,
        description: f.description || "",
        status: f.status || "inactive",
        created_at: f.created_at,
        updated_at: f.updated_at,
      })),
    };
  } catch (err) {
    return { error: err.message };
  }
}

// ─────────────────────────────────────────────
// create_flow
// ─────────────────────────────────────────────

async function createFlowTool(userId, input) {
  try {
    const { name, description = "" } = input;

    if (!name?.trim()) return { error: "Flow name is required." };

    // Get account_id for this user
    const accountId = await getAccountId(userId);
    if (!accountId) {
      return { error: "No active WhatsApp account found." };
    }

    const { data: flow, error } = await supabase
      .from("chatbot_flows")
      .insert({
        user_id: userId,
        account_id: accountId,
        name: name.trim(),
        description: description?.trim() || null,
        status: "inactive",
      })
      .select()
      .single();

    if (error) return { error: error.message };

    return {
      success: true,
      flow_id: flow.flow_id,
      name: flow.name,
      status: flow.status,
      message: `Flow "${flow.name}" created successfully.`,
    };
  } catch (err) {
    return { error: err.message };
  }
}

// ─────────────────────────────────────────────
// update_flow_status
// ─────────────────────────────────────────────

async function updateFlowStatus(userId, input) {
  try {
    const { flow_id, status } = input;

    if (!flow_id) return { error: "flow_id is required." };
    if (!["active", "inactive"].includes(status)) {
      return { error: "Status must be 'active' or 'inactive'." };
    }

    // Verify the flow belongs to this user
    const { data: existing } = await supabase
      .from("chatbot_flows")
      .select("flow_id, name, status")
      .eq("flow_id", flow_id)
      .eq("user_id", userId)
      .single();

    if (!existing) return { error: "Flow not found or access denied." };

    const { data: flow, error } = await supabase
      .from("chatbot_flows")
      .update({ status, updated_at: new Date().toISOString() })
      .eq("flow_id", flow_id)
      .select()
      .single();

    if (error) return { error: error.message };

    return {
      success: true,
      flow_id: flow.flow_id,
      name: flow.name,
      status: flow.status,
      message: `Flow "${flow.name}" is now ${flow.status}.`,
    };
  } catch (err) {
    return { error: err.message };
  }
}

// ─────────────────────────────────────────────
// rename_flow
// ─────────────────────────────────────────────

async function renameFlow(userId, input) {
  try {
    const { flow_id, name } = input;

    if (!flow_id) return { error: "flow_id is required." };
    if (!name?.trim()) return { error: "New name is required." };

    // Verify ownership
    const { data: existing } = await supabase
      .from("chatbot_flows")
      .select("flow_id, name")
      .eq("flow_id", flow_id)
      .eq("user_id", userId)
      .single();

    if (!existing) return { error: "Flow not found or access denied." };

    const { data: flow, error } = await supabase
      .from("chatbot_flows")
      .update({ name: name.trim(), updated_at: new Date().toISOString() })
      .eq("flow_id", flow_id)
      .select()
      .single();

    if (error) return { error: error.message };

    return {
      success: true,
      flow_id: flow.flow_id,
      name: flow.name,
      message: `Flow renamed to "${flow.name}".`,
    };
  } catch (err) {
    return { error: err.message };
  }
}

// ─────────────────────────────────────────────
// delete_flow
// ─────────────────────────────────────────────

async function deleteFlowTool(userId, input) {
  try {
    const { flow_id } = input;

    if (!flow_id) return { error: "flow_id is required." };

    // Verify ownership and get name before deleting
    const { data: existing } = await supabase
      .from("chatbot_flows")
      .select("flow_id, name")
      .eq("flow_id", flow_id)
      .eq("user_id", userId)
      .single();

    if (!existing) return { error: "Flow not found or access denied." };

    const flowName = existing.name;

    // Delete — nodes and edges cascade automatically via FK
    const { error } = await supabase
      .from("chatbot_flows")
      .delete()
      .eq("flow_id", flow_id);

    if (error) return { error: error.message };

    return {
      success: true,
      message: `Flow "${flowName}" has been deleted.`,
    };
  } catch (err) {
    return { error: err.message };
  }
}

// ─────────────────────────────────────────────
// create_agent
// ─────────────────────────────────────────────

async function createAgentTool(userId, input) {
  try {
    const {
      name,
      description = "",
      system_prompt,
      model = "claude-haiku-4-5-20251001",
      max_turns = 10,
      fallback_action = "handoff_to_agent",
      exit_keywords = [],
    } = input;

    if (!name?.trim()) return { error: "Agent name is required." };
    if (!system_prompt?.trim()) return { error: "System prompt is required." };

    // Get the user's active WhatsApp account_id
    const accountId = await getAccountId(userId);
    if (!accountId) {
      return { error: "No active WhatsApp account found." };
    }

    // Normalize exit keywords to uppercase
    const normalizedKeywords = exit_keywords
      .map((k) => String(k).trim().toUpperCase())
      .filter(Boolean);

    const { data: agent, error: insertErr } = await supabase
      .from("chatbot_agents")
      .insert({
        user_id: userId,
        account_id: accountId,
        name: name.trim(),
        description: description?.trim() || null,
        system_prompt: system_prompt.trim(),
        model,
        temperature: 0.7,
        max_turns: Math.min(Math.max(parseInt(max_turns) || 10, 1), 50),
        fallback_action,
        exit_keywords: normalizedKeywords,
        status: "active",
      })
      .select()
      .single();

    if (insertErr) return { error: insertErr.message };

    return {
      success: true,
      agent_id: agent.agent_id,
      name: agent.name,
      model: agent.model,
      max_turns: agent.max_turns,
      fallback_action: agent.fallback_action,
      exit_keywords: agent.exit_keywords,
      message: `Agent "${agent.name}" created successfully. You can find it on the Agents page and assign it to flows.`,
    };
  } catch (err) {
    return { error: err.message };
  }
}

// ─────────────────────────────────────────────
// ONE-TO-ONE MESSAGING (find_contact / send_text_message / open_template_picker)
// The 24-hour window rule lives in services/chatMessagingService.js and is
// shared with the chat dashboard's /admin/chat/send route.
// ─────────────────────────────────────────────

const last10 = (phone) =>
  String(phone || "")
    .replace(/\D/g, "")
    .slice(-10);

async function findContact(userId, search) {
  try {
    const raw = String(search || "").trim();
    // Keep only characters that are safe inside a PostgREST or() filter
    const q = raw.replace(/[^\p{L}\p{N}\s.'+-]/gu, "").trim();
    const digits = raw.replace(/\D/g, "");
    const nameQ = q.replace(/[+\d]/g, "").trim();

    if (!nameQ && digits.length < 4) {
      return {
        error:
          "Give at least part of the person's name or 4+ digits of their phone number.",
      };
    }

    const conditions = (nameCol, phoneCol) => {
      const parts = [];
      if (nameQ) parts.push(`${nameCol}.ilike.%${nameQ}%`);
      if (digits.length >= 4)
        parts.push(`${phoneCol}.ilike.%${last10(digits)}%`);
      return parts.join(",");
    };

    // 1. Existing chats (people already messaged / who messaged the business)
    const { data: chats, error: chatErr } = await supabase
      .from("chats")
      .select("chat_id, phone_number, person_name, last_message_at")
      .eq("user_id", userId)
      .or(conditions("person_name", "phone_number"))
      .order("last_message_at", { ascending: false })
      .limit(8);
    if (chatErr) return { error: chatErr.message };

    // 2. Contacts in the user's groups who may not have a chat yet
    const { data: groupContacts } = await supabase
      .from("group_contacts")
      .select("full_name, phone_number, groups!inner(user_id, group_name)")
      .eq("groups.user_id", userId)
      .or(conditions("full_name", "phone_number"))
      .limit(15);

    const results = await Promise.all(
      (chats || []).map(async (c) => {
        const w = await getTextWindowStatus(c.chat_id);
        return {
          chat_id: c.chat_id,
          name:
            c.person_name &&
            c.person_name !== c.phone_number &&
            c.person_name !== "Unknown"
              ? c.person_name
              : null,
          phone: c.phone_number,
          has_chat: true,
          can_send_text: w.allowed,
          text_block_reason: w.reason,
          hours_left_in_window: w.hours_left,
          last_user_reply_at: w.last_user_message_at,
        };
      }),
    );

    const seen = new Set(results.map((r) => last10(r.phone)));
    for (const gc of groupContacts || []) {
      const key = last10(gc.phone_number);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      results.push({
        chat_id: null,
        name: gc.full_name || null,
        phone: normalizePhone(gc.phone_number) || gc.phone_number,
        group_name: gc.groups?.group_name || null,
        has_chat: false,
        can_send_text: false,
        text_block_reason: "NO_USER_REPLY",
        hours_left_in_window: 0,
      });
      if (results.length >= 10) break;
    }

    if (results.length === 0) {
      return {
        contacts: [],
        message:
          `No chat or contact found matching "${raw}".` +
          (digits.length >= 10
            ? " A template can still be sent to this phone number as a new contact."
            : ""),
      };
    }
    return { contacts: results };
  } catch (err) {
    return { error: err.message };
  }
}

async function sendTextMessageTool(userId, input) {
  try {
    // Resolved by phone number (visible in the conversation) rather than a
    // chat_id the model would have to remember — it tended to invent UUIDs.
    const { phone_number, chat_id, message } = input || {};
    if (!message?.trim()) {
      return { success: false, sent: false, error: "message is required" };
    }

    let chat = null;
    const phone = normalizePhone(phone_number);
    if (phone) {
      const { data, error } = await supabase
        .from("chats")
        .select("chat_id, user_id, phone_number, person_name")
        .eq("user_id", userId)
        .eq("phone_number", phone)
        .order("last_message_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) return { success: false, sent: false, error: error.message };
      chat = data;
    } else if (chat_id) {
      const { data } = await supabase
        .from("chats")
        .select("chat_id, user_id, phone_number, person_name")
        .eq("chat_id", chat_id)
        .eq("user_id", userId)
        .maybeSingle();
      chat = data;
    }

    if (!chat) {
      return {
        success: false,
        sent: false,
        error:
          "MESSAGE NOT SENT: no chat found for this phone number. This person has never messaged you, so only a template can be sent.",
        code: "NO_USER_REPLY",
      };
    }

    const result = await sendTextToChat(chat, message);
    if (!result.ok) {
      return {
        success: false,
        sent: false,
        error: `MESSAGE NOT SENT: ${result.error}`,
        code: result.code,
        ...(["NO_USER_REPLY", "WINDOW_EXPIRED"].includes(result.code) && {
          suggestion:
            "Offer to send a template instead (open_template_picker).",
        }),
      };
    }
    return {
      success: true,
      sent: true,
      sent_to: chat.person_name || chat.phone_number,
      phone: chat.phone_number,
    };
  } catch (err) {
    return {
      success: false,
      sent: false,
      error: `MESSAGE NOT SENT: ${err.message}`,
    };
  }
}

async function openTemplatePicker(userId, input) {
  try {
    const { chat_id, phone_number, contact_name } = input || {};
    let chatId = null;
    let phone;
    let name = (contact_name || "").trim();

    // A chat_id the model invented falls back to the phone number when given
    let chat = null;
    if (chat_id) {
      const { data } = await supabase
        .from("chats")
        .select("chat_id, user_id, phone_number, person_name")
        .eq("chat_id", chat_id)
        .eq("user_id", userId)
        .maybeSingle();
      chat = data;
      if (!chat && !phone_number) {
        return {
          error:
            "Chat not found. Call find_contact again and pass the person's phone_number.",
        };
      }
    }

    if (chat) {
      chatId = chat.chat_id;
      phone = chat.phone_number;
      if (
        !name &&
        chat.person_name &&
        chat.person_name !== phone &&
        chat.person_name !== "Unknown"
      ) {
        name = chat.person_name;
      }
    } else {
      phone = normalizePhone(phone_number);
      if (!phone) {
        return {
          error:
            "Invalid phone number. Ask the user for the number with country code, e.g. +91 98765 43210.",
        };
      }
      // Reuse an existing chat for this number if there is one
      const { data: existing } = await supabase
        .from("chats")
        .select("chat_id, person_name")
        .eq("user_id", userId)
        .eq("phone_number", phone)
        .limit(1)
        .maybeSingle();
      if (existing?.chat_id) {
        chatId = existing.chat_id;
        if (!name && existing.person_name && existing.person_name !== phone)
          name = existing.person_name;
      }
    }

    const token = `OPEN_TEMPLATE_PICKER:${chatId || "new"}|${phone}|${encodeURIComponent(name)}`;
    return {
      ready: true,
      contact_name: name || null,
      phone,
      picker_token: token,
      instruction:
        "Reply in one short sentence telling the user to choose the template using the button below. The button is added automatically; do not write any token or ID.",
    };
  } catch (err) {
    return { error: err.message };
  }
}

// ─────────────────────────────────────────────
// get_template_details / send_template_message  (WhatsApp channel)
// Text-only equivalent of the template picker: the assistant asks for the
// values in chat, then sends through the same code path as the picker
// (chatTemplateController.sendTemplateToContact).
// ─────────────────────────────────────────────

// Resolve a template of this user's account by name (preferred — it is
// visible in the conversation) or by wt_id (the model may misremember UUIDs).
async function loadOwnTemplate(userId, { wt_id, template_name } = {}) {
  const accountId = await getAccountId(userId);
  if (!accountId) return { error: "No active WhatsApp account found." };

  const name = String(template_name || "").trim();
  if (name) {
    const { data, error } = await supabase
      .from("whatsapp_templates")
      .select("*")
      .eq("account_id", accountId)
      .ilike("name", name.replace(/[%_]/g, "\\$&"))
      .order("created_at", { ascending: false });
    if (error) return { error: error.message };
    // Prefer an APPROVED version when the same name exists more than once
    const match =
      (data || []).find((t) => (t.status || "").toUpperCase() === "APPROVED") ||
      (data || [])[0];
    if (match) return { template: match };
  }

  if (wt_id) {
    const { data, error } = await supabase
      .from("whatsapp_templates")
      .select("*")
      .eq("wt_id", wt_id)
      .eq("account_id", accountId)
      .maybeSingle();
    if (error && !/invalid input syntax/i.test(error.message)) {
      return { error: error.message };
    }
    if (data) return { template: data };
  }

  return {
    error:
      "Template not found. Call list_templates and use the exact template name.",
  };
}

async function getTemplateDetailsTool(userId, input) {
  try {
    if (!input?.wt_id && !input?.template_name) {
      return { error: "wt_id or template_name is required" };
    }
    const { template, error } = await loadOwnTemplate(userId, input);
    if (error) return { error };
    const details = describeTemplateRequirements(template);
    if ((template.status || "").toUpperCase() !== "APPROVED") {
      details.can_send = false;
      details.reason = `Only approved templates can be sent (this one is ${template.status}).`;
    } else if (!details.media_ready) {
      details.can_send = false;
      details.reason =
        "This template's media is missing or needs re-uploading on the Templates page before it can be sent.";
    } else {
      details.can_send = true;
    }
    return details;
  } catch (err) {
    return { error: err.message };
  }
}

async function sendTemplateMessageTool(userId, input) {
  try {
    const { phone_number, contact_name } = input || {};
    if (!phone_number || (!input?.wt_id && !input?.template_name)) {
      return {
        success: false,
        sent: false,
        error: "MESSAGE NOT SENT: phone_number and template_name are required",
      };
    }
    const { template, error } = await loadOwnTemplate(userId, input);
    if (error)
      return {
        success: false,
        sent: false,
        error: `MESSAGE NOT SENT: ${error}`,
      };

    const { status, data } = await sendTemplateToContact(userId, {
      phone_number,
      person_name: contact_name || "",
      wt_id: template.wt_id,
      body_variables: input.body_variables || {},
      header_variable: input.header_variable,
      button_variables: Array.isArray(input.button_variables)
        ? input.button_variables
        : [],
    });
    if (status !== 200 || !data?.success) {
      return {
        success: false,
        sent: false,
        error: `MESSAGE NOT SENT: ${data?.error || "Failed to send template"}`,
        code: data?.code || null,
        ...(data?.missing && { missing: data.missing }),
      };
    }
    return {
      success: true,
      sent: true,
      template: template.name,
      sent_to: contact_name || phone_number,
      phone: phone_number,
    };
  } catch (err) {
    return {
      success: false,
      sent: false,
      error: `MESSAGE NOT SENT: ${err.message}`,
    };
  }
}
