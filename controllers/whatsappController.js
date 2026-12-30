// controllers/whatsappController.js - CLEANED & UPDATED

import dotenv from "dotenv";
dotenv.config();
import axios from "axios";
import { waitUntil } from "@vercel/functions";
import {
  sendWhatsAppTextMessage,
  fetchMediaUrl,
} from "../utils/whatsappClient.js";
import { supabase } from "../config/supabase.js";
import * as chatCtrl from "./chatController.js";
import { downloadWhatsAppMedia } from "../utils/whatsappMedia.js";
import {
  handleBotMessage,
  startBotSession,
  matchKeywordTrigger,
  matchImageTrigger,
} from "../services/chatbotEngine.js";
import { createNotification } from "./notificationController.js";
import { markCodOrderConfirmed } from "./woocommerceController.js";
import { processAssistantInbound } from "./samvaadikWaController.js";
import {
  chargeFromStatuses,
  handleTemplateCategoryUpdate,
} from "../services/ops/opsMetaFeeService.js";
import {
  bsuidOfMessage,
  getLinkByBsuid,
} from "../services/waIdentityService.js";
import {
  normalizeWaId,
} from "../services/samvaadikWaService.js";
import crypto from "crypto";
import {
  channelForInbound,
  runWithChannel,
} from "../services/ops/opsChannelService.js";
import { onTemplateStatusWebhook } from "../services/ops/opsTemplateRegistryService.js";

/** Phase 8: a link on this channel for this phone, including 'pending' (asked to move here). */
async function knownOnChannel(channel, from) {
  const { data, error } = await supabase
    .from("samvaadik_wa_links")
    .select("link_id")
    .eq("wa_id", from)
    .eq("channel_id", channel.channel_id)
    .in("status", ["active", "pending"])
    .limit(1);
  if (error) throw error;
  return !!data?.length;
}

/**
 * Decides whether an incoming message on a team-assistant number is meant for
 * the assistant (Phase 8: the shared Samvaadik number, or a business's own).
 *   - a dedicated number (shared one not in whatsapp_accounts, or a business's
 *     team-only number): always
 *   - a number customers also use: only a "LINK XXXXXX" message or a message
 *     from a person linked on this number. Everyone else is a customer and
 *     goes on to the chatbot as before (staff check first, then the rest).
 * Any lookup error -> customer path (safe default).
 */
export async function isAssistantMessage(channel, message) {
  try {
    if (channel.isShared) {
      const { count, error } = await supabase
        .from("whatsapp_accounts")
        .select("wa_id", { count: "exact", head: true })
        .eq("phone_number_id", channel.phone_number_id);
      if (error) throw error;
      if (!count) return true; // dedicated assistant number
    } else if (!channel.shares_customer_number) {
      return true; // the business's team-only number
    }

    const text = message?.type === "text" ? message.text?.body || "" : "";
    if (/^\s*link\s*[:\-]?\s*[a-z0-9]{6}\s*[.!]?\s*$/i.test(text)) return true;

    const bsuid = bsuidOfMessage(message);
    if (
      bsuid &&
      (await getLinkByBsuid(bsuid, { channel, statuses: ["active", "pending"] }).catch(() => null))
    )
      return true;

    const from = normalizeWaId(message?.from);
    return !!(from && (await knownOnChannel(channel, from)));
  } catch (err) {
    console.error("[SamvaadikWA] isAssistantMessage check failed:", err);
    return false;
  }
}

/**
 * Verifies Meta's X-Hub-Signature-256 header (HMAC-SHA256 of the raw body
 * with the app secret). req.rawBody is captured by express.json's verify
 * hook in app.js. Used for the AI assistant number only; customer webhooks
 * are unchanged. Without a configured secret the check is skipped (with a
 * warning) so local testing still works.
 */
function isValidMetaSignature(req, channel = null) {
  // Phase 8: a business's own number reaches us through the app it connected
  // with; any of our app secrets proves the call came from Meta.
  const secrets = [
    ...new Set(
      [
        channel && !channel.isShared ? channel.app_secret : null,
        process.env.ASSISTANT_WEBHOOK_APP_SECRET,
        process.env.META_APP_SECRET,
      ].filter(Boolean),
    ),
  ];
  const secret = secrets[0];
  if (!secret) {
    console.warn(
      "[SamvaadikWA] META_APP_SECRET not set — webhook signature NOT verified",
    );
    return true;
  }
  const header = req.headers["x-hub-signature-256"];
  if (!header || !req.rawBody) return false;
  const a = Buffer.from(String(header));
  return secrets.some((sec) => {
    const b = Buffer.from(
      "sha256=" + crypto.createHmac("sha256", sec).update(req.rawBody).digest("hex"),
    );
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
}

/* ─── Webhook Forwarding ────────────────────────────────────────────────────
   Forward incoming messages to any external app that has registered a
   webhook_url on their API key for this WhatsApp account.
   Runs fire-and-forget — never blocks the main webhook response.

   UPDATED: now retries with backoff (3 attempts: immediate, +1s, +2s)
   instead of giving up after a single failed POST. Previously, if a
   receiving endpoint was slow once (cold start, a busy moment — anything
   transient), that single forward attempt was simply lost: logged as an
   error and never retried by anything in this codebase. This made a
   one-off slow response indistinguishable from a permanently dead
   endpoint. Retrying gives transient slowness a real chance to succeed
   without needing the receiving endpoint to always respond in under
   10s on the very first try. Still entirely fire-and-forget from the
   caller's perspective — forwardToApiWebhooks itself is never awaited
   by handleIncomingMessage, so this adds resilience without adding any
   latency to the webhook response Meta/Samvaadik itself receives.
   ─────────────────────────────────────────────────────────────────────────── */
async function postWithRetry(url, payload, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      await axios.post(url, payload, {
        headers: { "Content-Type": "application/json" },
        timeout: 10000,
      });
      return true;
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) {
        // backoff: 1s, then 2s — short enough this still finishes well
        // within a few seconds even in the worst case, since this whole
        // thing already runs fire-and-forget and isn't blocking anything.
        await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
      }
    }
  }
  throw lastErr;
}

async function forwardToApiWebhooks(account_id, payload) {
  try {
    const { data: apiKeys } = await supabase
      .from("api_keys")
      .select("webhook_url, key_name")
      .eq("account_id", account_id)
      .eq("is_active", true)
      .not("webhook_url", "is", null);

    if (!apiKeys?.length) return;

    await Promise.allSettled(
      apiKeys.map((key) =>
        postWithRetry(key.webhook_url, payload)
          .then(() => {
            console.log(
              `✅ Webhook forwarded to [${key.key_name}]: ${key.webhook_url}`,
            );
          })
          .catch((err) => {
            console.error(
              `❌ Webhook forward failed for [${key.key_name}] after retries:`,
              err.message,
            );
          }),
      ),
    );
  } catch (err) {
    console.error("forwardToApiWebhooks error:", err.message);
  }
}

const BUCKET_NAME = process.env.SUPABASE_BUCKET || "message_media";
const TEMPLATE_URL = process.env.TEMPLATE_BASE_URL;

// What to save in whatsapp_templates.reason for a template status webhook.
// - REJECTED etc.: Meta's reason code as before (e.g. "INVALID_FORMAT").
// - PAUSED: Meta sends no reason code; the details are in other_info
//   ({ title: "FIRST_PAUSE" | "SECOND_PAUSE" | ..., description }).
// - DISABLED: details in disable_info ({ disable_date }) and/or other_info.
// Returns undefined when there is nothing to save, so the column is left
// unchanged (same as before for events without a reason).
const PAUSE_TITLES = {
  FIRST_PAUSE: "Paused for the first time",
  SECOND_PAUSE: "Paused for the second time",
};

function templateStatusReason(value) {
  const code = value?.reason;
  const hasCode = code && code !== "NONE";
  const event = String(value?.event || "").toUpperCase();

  if (event === "PAUSED" || event === "DISABLED") {
    const parts = [];
    const title = value?.other_info?.title;
    const description = value?.other_info?.description;
    if (title) parts.push(PAUSE_TITLES[title] || title);
    if (description) parts.push(description);
    const disableDate = value?.disable_info?.disable_date;
    if (event === "DISABLED" && disableDate) {
      const d = new Date(
        typeof disableDate === "number" && disableDate < 1e12
          ? disableDate * 1000
          : disableDate,
      );
      parts.push(
        `Disabled on ${Number.isNaN(d.getTime()) ? disableDate : d.toISOString().slice(0, 10)}`,
      );
    }
    if (hasCode) parts.unshift(code);
    if (parts.length) return parts.join(" — ").slice(0, 1000);
  }

  return code ?? undefined;
}

async function handleTemplateStatusUpdate(wabaId, value) {
  const templateId = value?.message_template_id?.toString();
  const templateName = value?.message_template_name;
  const language = value?.message_template_language;
  const status = value?.event;
  const category = value?.message_template_category;
  const reason = templateStatusReason(value);

  if (!wabaId || !templateId || !templateName || !status) {
    console.warn("Template status webhook missing required fields", {
      wabaId,
      templateId,
      templateName,
      status,
    });
    return;
  }

  const { data: account, error: accountError } = await supabase
    .from("whatsapp_accounts")
    .select("wa_id")
    .eq("waba_id", wabaId)
    .limit(1)
    .maybeSingle();

  if (accountError || !account?.wa_id) {
    console.error("No WhatsApp account mapped for template status update", {
      wabaId,
      error: accountError,
    });
    return;
  }

  let templateQuery = supabase
    .from("whatsapp_templates")
    .select("wt_id, preview")
    .eq("template_id", templateId)
    .eq("name", templateName);

  if (language) templateQuery = templateQuery.eq("language", language);

  const { data: templateRow, error: templateError } =
    await templateQuery.maybeSingle();

  if (templateError) {
    console.error("Failed to find template for status update:", {
      account_id: account.wa_id,
      error: templateError,
    });
    return;
  }

  if (!templateRow?.wt_id) {
    console.warn("Template not found for status update", {
      account_id: account.wa_id,
      templateId,
      templateName,
      language,
    });
    return;
  }

  const preview =
    templateRow.preview && typeof templateRow.preview === "object"
      ? {
          ...templateRow.preview,
          id: templateRow.preview.id || templateId,
          name: templateRow.preview.name || templateName,
          language: templateRow.preview.language || language,
          status,
          category: category || templateRow.preview.category,
        }
      : {
          id: templateId,
          name: templateName,
          language,
          status,
          category,
        };

  const updateData = {
    template_id: templateId,
    status,
    reason,
    preview,
  };

  if (category) updateData.category = category;

  const { data: updatedTemplate, error: updateError } = await supabase
    .from("whatsapp_templates")
    .update(updateData)
    .eq("wt_id", templateRow.wt_id)
    .select("wt_id, name, status, category")
    .maybeSingle();

  if (updateError) {
    console.error("Failed to update template status:", {
      account_id: account.wa_id,
      error: updateError,
    });
    return;
  }

  console.log("Template status updated:", updatedTemplate);
}

async function fetchTemplateFromSystem(templateName) {
  const userId = "kp_c7f2725ff7a74158bb7eae3060d6f1de"; // static for now
  const url = `${TEMPLATE_URL}?user_id=${userId}&templateName=${templateName}`;
  try {
    const { data } = await axios.get(url);
    return data.template;
  } catch (err) {
    console.error("⚠️ Failed to fetch WA template:", err.response?.data || err);
    return null;
  }
}

export const verifyWebhook = (req, res) => {
  const verify_token = process.env.WHATSAPP_VERIFY_TOKEN;
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode && token) {
    if (mode === "subscribe" && token === verify_token) {
      return res.status(200).send(challenge);
    } else {
      return res.sendStatus(403);
    }
  }
  return res.sendStatus(400);
};

/* ─── Incoming user-message processing ─────────────────────────────────────
   UPDATED: extracted out of handleIncomingMessage unchanged (this is a
   straight cut-and-paste of the exact same logic that used to run inline,
   including the exact same bugs/TODOs/comments already in it — nothing
   about WHAT it does has changed, only WHEN it runs relative to the HTTP
   response). handleIncomingMessage now responds 200 immediately once it
   has validated the payload, then hands this function to Vercel's
   waitUntil() to run in the background. This is what actually fixes the
   delay: previously, Meta/Samvaadik's forwarder waited for this ENTIRE
   function (media download, DB writes, bot engine calls, webhook forward)
   to finish before getting its 200 back — easily exceeding a 10s timeout
   and triggering the retry/backoff cycle that was producing multi-minute
   delays. Now the 200 is sent before any of this runs, so the forwarder
   is never waiting on it.
   ───────────────────────────────────────────────────────────────────────── */
async function processIncomingUserMessage(
  reqBody,
  value,
  wabaId,
  phoneNumberId,
) {
  try {
    const message = value?.messages?.[0];
    if (!message) return;

    // A customer who hides their phone number (WhatsApp username) arrives with
    // no phone in message.from. The customer inbox is keyed on phone number,
    // so there is nothing safe to save such a message under yet: say so
    // clearly instead of crashing on .trim() of undefined.
    const from = String(
      message.from || value?.contacts?.[0]?.wa_id || "",
    ).trim();
    if (!from) {
      console.warn(
        "[Inbox] Message has no phone number (BSUID-only customer) - not saved to the inbox",
        { type: message.type, bsuid: bsuidOfMessage(message, value) || null },
      );
      return;
    }
    let userText = message.text?.body?.trim() || "";
    if (message.type === "button") {
      const rawPayload = message?.button?.payload || "";
      const rawText = message?.button?.text || "";
      // Only the new COD-confirm payload gets special handling — everything
      // else keeps the exact original precedence (payload, then text).
      userText = rawPayload.startsWith("cod_confirm_")
        ? rawText || rawPayload
        : rawPayload || rawText || userText;
    }

    // ── COD confirmation — isolated, fire-and-forget, no impact on chatbot/other flows ──
    if (message.type === "button") {
      const rawPayload = message?.button?.payload || "";
      if (rawPayload.startsWith("cod_confirm_")) {
        const orderReference = rawPayload.replace("cod_confirm_", "");
        markCodOrderConfirmed(orderReference, from).catch((e) =>
          console.error("❌ markCodOrderConfirmed error:", e.message),
        );
      }
    }

    // engineText is what gets sent to the bot engine
    // userText stays as the real content for saving to messages table
    let engineText = userText;
    if (
      message.type === "image" ||
      message.type === "document" ||
      message.type === "video"
    ) {
      engineText = "__CUSTOMER_SENT_IMAGE__";
    }

    let mediaId =
      message.image?.id || message.document?.id || message.video?.id || null;

    let mediaUrl = null;

    if (mediaId) {
      mediaUrl = await fetchMediaUrl(mediaId);
    }

    console.log("📩 Incoming:", {
      from,
      type: message.type,
      preview: (userText || "").slice(0, 120),
      mediaUrl: mediaUrl ? "YES" : "NO",
      mediaId,
    });

    // Get user id from whatsapp account table
    const { data: waAccounts, error: waErr } = await supabase
      .from("whatsapp_accounts")
      .select("user_id, wa_id")
      .eq("waba_id", wabaId)
      .eq("phone_number_id", phoneNumberId);

    if (waErr || !waAccounts?.length) {
      console.error("❌ No WhatsApp accounts mapped", {
        wabaId,
        phoneNumberId,
      });
      return;
    }

    let storedMediaPath = mediaId || null;

    if (mediaUrl) {
      try {
        const { buffer, contentType } = await downloadWhatsAppMedia(mediaUrl);

        const ts = Date.now();
        const ext = contentType.split("/")[1] || "bin";
        const fileName = `${message.type}_${ts}.${ext}`;
        const storagePath = `${from}/${fileName}`; // ← fixed: use `from` instead of chatRow.chat_id

        const { error: uploadError } = await supabase.storage
          .from("message_media")
          .upload(storagePath, buffer, { contentType });

        if (uploadError) {
          console.error("❌ Upload error:", uploadError);
        } else {
          const { data } = supabase.storage
            .from("message_media")
            .getPublicUrl(storagePath);

          storedMediaPath = data.publicUrl;
          console.log("✅ Public media URL:", storedMediaPath);
        }
      } catch (err) {
        console.error("❌ Media handling error:", err.message);
      }
    }

    // loop through every user to store message in their chat dashboard
    for (const acc of waAccounts) {
      const user_id = acc.user_id;
      const account_id = acc.wa_id;

      // find chat
      let { data: chatRow } = await supabase
        .from("chats")
        .select("chat_id, mode, active_flow_id, user_id, person_name")
        .eq("user_id", user_id)
        .eq("phone_number", from)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!chatRow?.chat_id) {
        console.warn(
          "⚠️ No chat found for",
          { user_id, from },
          "— creating one",
        );

        // Auto-create a chat record for this phone number
        const contactName = value?.contacts?.[0]?.profile?.name || from;

        const { data: newChat, error: createErr } = await supabase
          .from("chats")
          .insert({
            user_id,
            phone_number: from,
            person_name: contactName,
            last_message: userText || "",
            last_message_at: new Date().toISOString(),
            mode: "BOT",
            status: "active",
          })
          .select("chat_id, mode, active_flow_id, user_id, person_name")
          .single();

        if (createErr || !newChat) {
          console.error("❌ Failed to auto-create chat:", createErr);
          continue;
        }

        console.log("✅ Auto-created chat:", newChat.chat_id, "for", from);

        // Re-assign chatRow so the rest of the loop uses the new chat
        chatRow = newChat;

        // Since this is a brand new chat, re-declare with let so we can reassign
        // NOTE: you'll need to change `const { data: chatRow }` to `let chatRow`
        // at the top of the loop — see note below
      }

      // save incoming user message to chat dashboard
      await chatCtrl.saveMessage({
        chat_id: chatRow.chat_id,
        sender_type: "user",
        message:
          userText || (mediaUrl ? `[${message.type.toUpperCase()}]` : "TEXT"),
        message_type: message.type || "text",
        media_path: storedMediaPath,
      });

      console.log("✅ Message saved for user:", user_id);

      // Only create notification for the account that actually owns this WhatsApp number
      // Prevents duplicate notifications when multiple accounts share the same waba_id
      const { data: isOwner } = await supabase
        .from("whatsapp_accounts")
        .select("wa_id")
        .eq("waba_id", wabaId)
        .eq("phone_number_id", phoneNumberId)
        .eq("wa_id", account_id)
        .maybeSingle();

      if (isOwner) {
        await createNotification({
          user_id,
          chat_id: chatRow.chat_id,
          phone_number: from,
          person_name: chatRow.person_name || null,
          message_preview: userText,
          message_type: message.type || "text",
          type: "incoming_message",
        });
        console.log("🔔 Notification created for account owner:", user_id);
      } else {
        console.log("⏭️ Skipping notification for non-owner account:", user_id);
      }

      // ── Forward to external API webhooks (fire-and-forget) ───────────────
      await forwardToApiWebhooks(account_id, {
        event: "message.received",
        account_id,
        from: from,
        message: userText || `[${message.type?.toUpperCase()}]`,
        message_type: message.type || "text",
        media_url: storedMediaPath || null,
        timestamp: new Date().toISOString(),
      });

      // ── Chatbot routing ──────────────────────────────────────────────────
      // Check if the active flow is still active before resuming session
      let shouldResume = false;

      if (
        (chatRow.mode === "BOT" || chatRow.mode === "AI") &&
        chatRow.active_flow_id
      ) {
        const { data: activeFlow } = await supabase
          .from("chatbot_flows")
          .select("status")
          .eq("flow_id", chatRow.active_flow_id)
          .maybeSingle();

        if (activeFlow?.status === "active") {
          // Flow is still active — resume the session normally
          shouldResume = true;
        } else {
          // Flow was deactivated — reset chat so new triggers can fire
          console.log(
            "⚠️ [Controller] Active flow is inactive — resetting chat to AI mode",
          );
          await supabase
            .from("chatbot_sessions")
            .update({
              status: "completed",
              updated_at: new Date().toISOString(),
            })
            .eq("chat_id", chatRow.chat_id)
            .in("status", ["active", "handed_off"]);

          await supabase
            .from("chats")
            .update({ mode: "AI", active_flow_id: null })
            .eq("chat_id", chatRow.chat_id);

          // Update local chatRow so keyword matching proceeds below
          chatRow.mode = "AI";
          chatRow.active_flow_id = null;
        }
      }

      if (shouldResume) {
        // ── Escape hatch ────────────────────────────────────────────────────
        // A chat pinned to a flow (especially an ai_agent flow, whose session
        // never ends on its own) would otherwise swallow EVERY later message,
        // so a new keyword trigger could never fire. Before resuming, check
        // whether this text matches a DIFFERENT flow's keyword trigger; if so,
        // end the current session and start the new flow instead.
        let switchedFlow = false;

        if (message.type !== "image") {
          const newFlowId = await matchKeywordTrigger(engineText, account_id);

          if (newFlowId && newFlowId !== chatRow.active_flow_id) {
            console.log(
              `🔀 [Controller] Keyword matched a different flow (${newFlowId}) — breaking out of current flow ${chatRow.active_flow_id}`,
            );

            // Close whatever session is currently running on this chat
            await supabase
              .from("chatbot_sessions")
              .update({
                status: "completed",
                updated_at: new Date().toISOString(),
              })
              .eq("chat_id", chatRow.chat_id)
              .in("status", ["active", "handed_off"]);

            await supabase
              .from("chats")
              .update({ mode: "AI", active_flow_id: null })
              .eq("chat_id", chatRow.chat_id);

            await startBotSession({
              chat_id: chatRow.chat_id,
              phone_number: from,
              flow_id: newFlowId,
              account_id,
              user_text: engineText,
            });

            switchedFlow = true;
          }
        }

        if (!switchedFlow) {
          await handleBotMessage({
            chat_id: chatRow.chat_id,
            phone_number: from, // ← same fix here
            user_text: engineText,
            account_id,
          });
        }
      } else if (message.type === "image") {
        // Image → only image_trigger flows can start (optionally filtered by caption)
        const caption = message.image?.caption?.trim() || "";
        const matchedFlowId = await matchImageTrigger(caption, account_id);
        if (matchedFlowId) {
          await startBotSession({
            chat_id: chatRow.chat_id,
            phone_number: from,
            flow_id: matchedFlowId,
            account_id,
            user_text: engineText,
            trigger_type: "image_trigger",
            initial_variables: {
              image_url: storedMediaPath || "",
              image_caption: caption,
            },
          });
        }
      } else {
        const matchedFlowId = await matchKeywordTrigger(engineText, account_id);
        if (matchedFlowId) {
          await startBotSession({
            chat_id: chatRow.chat_id,
            phone_number: from, // ← use the actual variable name from your controller
            flow_id: matchedFlowId,
            account_id,
            user_text: engineText,
          });
        }
      }
      // ─────────────────────────────────────────────────────────────────────
    }
  } catch (err) {
    // This used to be caught by the outer handler's try/catch, which then
    // returned res.sendStatus(500) — but by the time this runs now, the
    // response has ALREADY been sent (200), so there's no response left to
    // send an error on. Logging is the correct behavior here: Meta/Samvaadik
    // already got their ack, a 500 at this point wouldn't reach anyone
    // meaningfully anyway, and the whole point of moving this to the
    // background was to stop tying processing failures to the webhook
    // response in the first place.
    console.error("❌ Background message processing error:", err);
  }
}

/* ---------------------------
   🔹 MAIN WEBHOOK HANDLER
   --------------------------- */
export const handleIncomingMessage = async (req, res) => {
  console.log("🔹 FULL WHATSAPP PAYLOAD:", JSON.stringify(req.body, null, 2));

  const change = req.body.entry?.[0]?.changes?.[0];
  const value = change?.value;

  const wabaId = req.body.entry?.[0]?.id;
  const phoneNumberId = value?.metadata?.phone_number_id;

  // Template status updates and message status updates (sent/delivered/read)
  // are UNCHANGED below — they were not the reported problem, and touching
  // paths that aren't broken just to be "consistent" adds risk for no
  // benefit. Only the actual incoming-user-message path (below) is
  // restructured.

  if (change?.field === "message_template_status_update") {
    try {
      // Phase 8: a Team template on a business's own number (kept out of
      // whatsapp_templates, so the normal handling below finds nothing)
      await onTemplateStatusWebhook(value).catch((err) =>
        console.error("[OpsTemplates] status webhook failed:", err),
      );
      await handleTemplateStatusUpdate(wabaId, value);
    } catch (err) {
      console.error("Template status webhook handler error:", err);
    }
    return res.sendStatus(200);
  }

  // Phase 6: Meta moved a template to another category (e.g. utility ->
  // marketing). This payload has no phone_number_id, so it is handled here.
  if (change?.field === "template_category_update") {
    try {
      await handleTemplateCategoryUpdate(wabaId, value);
    } catch (err) {
      console.error("Template category webhook handler error:", err);
    }
    return res.sendStatus(200);
  }

  if (!wabaId || !phoneNumberId) {
    console.error("❌ Missing WABA ID or phone_number_id");
    return res.sendStatus(200);
  }

  // ── Samvaadik AI Assistant over WhatsApp ────────────────────────────────
  // Only incoming MESSAGES can be for the assistant. Status updates
  // (sent/delivered/read) always continue to the normal handling below, so
  // customer campaign/chat ticks keep working whatever the env says.
  // If the assistant number is also a customer's number (whatsapp_accounts),
  // only "LINK XXXXXX" and messages from linked phones go to the assistant;
  // every other message is the customer's and is handled as before.
  // See samvaadikWaController.js.
  // Phase 8: the number it arrived on decides the channel (the shared
  // Samvaadik number, or a business's own number once its team uses it).
  const assistantChannel = value?.messages
    ? await channelForInbound(phoneNumberId)
    : null;
  if (
    assistantChannel &&
    (await isAssistantMessage(assistantChannel, value.messages[0]))
  ) {
    // The assistant can create campaigns and send messages for an account,
    // so only act on requests that really come from Meta.
    if (!isValidMetaSignature(req, assistantChannel)) {
      console.warn("[SamvaadikWA] Rejected webhook with invalid signature");
      return res.sendStatus(401);
    }
    res.sendStatus(200);
    // every send and link lookup while handling it uses this number
    waitUntil(runWithChannel(assistantChannel, () => processAssistantInbound(value)));
    return;
  }

  // if (value?.statuses) {
  //   console.log("ℹ️ Status notification received:", value.statuses[0]?.status);
  //   return res.sendStatus(200);
  // }

  // Phase 6: Team assistant template messages are charged (Meta fee x2) when
  // Meta says they were delivered, with the category Meta actually billed.
  // Only for our own recorded sends, each at most once.
  if (
    value?.statuses &&
    process.env.ASSISTANT_PHONE_NUMBER_ID &&
    phoneNumberId === process.env.ASSISTANT_PHONE_NUMBER_ID
  ) {
    if (isValidMetaSignature(req)) {
      try {
        await chargeFromStatuses(value.statuses);
      } catch (err) {
        console.error("[OpsMetaFee] status charge failed:", err);
      }
    } else {
      console.warn(
        "[OpsMetaFee] status webhook with invalid signature: not charged",
      );
    }
  }

  if (value?.statuses) {
    for (const statusObj of value.statuses) {
      const waMessageId = statusObj.id;
      const status = statusObj.status; // sent | delivered | read
      const timestamp = new Date(Number(statusObj.timestamp) * 1000);

      console.log("📌 WA Status Update:", waMessageId, status);

      const updateData = {
        status,
      };

      if (status === "sent") updateData.sent_at = timestamp;
      if (status === "delivered") updateData.delivered_at = timestamp;
      if (status === "read") updateData.read_at = timestamp;
      if (status === "failed") updateData.failed_at = timestamp;

      if (statusObj.errors && statusObj.errors.length > 0) {
        const err = statusObj.errors[0];

        updateData.error_code = err.code || "unknown_error";

        updateData.error_message =
          err.message ||
          err?.error_data?.details ||
          err?.title ||
          "Unknown error";
      }

      // new logic to also update campaign_messages when whatsapp_messages is updated
      const { data: updatedMsg, error } = await supabase
        .from("whatsapp_messages")
        .update(updateData)
        .eq("wa_message_id", waMessageId)
        .select("wm_id")
        .maybeSingle();

      if (error) {
        console.error("❌ Failed to update message status:", error);
      }

      console.log({ updatedMsg });

      // 🔹 NEW: log this status event into whatsapp_status_events so the
      // sync scheduler/cron can pick it up and propagate it to whichever
      // tables need it (campaign_messages, scheduled_messages, etc.)
      // instead of us having to hardcode every table update right here.
      const { error: eventError } = await supabase
        .from("whatsapp_status_events")
        .insert({
          wm_id: updatedMsg?.wm_id || null,
          wa_message_id: waMessageId,
          status,
          event_at: timestamp,
          error_code: updateData.error_code || null,
          error_message: updateData.error_message || null,
        });

      if (eventError) {
        console.error(
          "❌ Failed to insert whatsapp_status_events:",
          eventError,
        );
      }

      // if (updatedMsg?.wm_id) {
      //   // 🔹 ALSO UPDATE CAMPAIGN MESSAGE
      //   const { data: campaignMsg, error: cmError } = await supabase
      //     .from("campaign_messages")
      //     .update({
      //       status: status,
      //       delivered_at: updateData.delivered_at || undefined,
      //       read_at: updateData.read_at || undefined,
      //       sent_at: updateData.sent_at || undefined,
      //       failed_at: updateData.failed_at || undefined,
      //       error_code: updateData.error_code || undefined,
      //       error_message: updateData.error_message || undefined,
      //       updated_at: new Date().toISOString(),
      //     })
      //     .eq("wm_id", updatedMsg.wm_id);

      //   if (cmError) {
      //     console.error("❌ Failed to update campaign message:", cmError);
      //   }

      //   console.log(
      //     campaignMsg
      //       ? { campaignMsg }
      //       : `No campaign message linked to this WhatsApp message`,
      //   );
      // }
    }

    return res.sendStatus(200);
  }

  if (!value?.messages) {
    console.log("⚠️ No messages field in webhook (not a user message)");
    return res.sendStatus(200);
  }

  // ── THE ACTUAL FIX ──────────────────────────────────────────────────────
  // Everything needed to validate this is a real, processable message has
  // already happened above (entry/changes/value/wabaId/phoneNumberId/
  // messages all confirmed present). From here on, nothing that follows
  // needs to complete before Meta/Samvaadik gets its 200 — so send it now,
  // then hand the real work to waitUntil().
  //
  // Why waitUntil() specifically, and not just "call the function without
  // awaiting it": this handler runs on Vercel serverless
  // (whatsapp-marketing-backend.vercel.app). Vercel can freeze or tear down
  // a serverless function's execution shortly after its response is sent,
  // UNLESS the platform is explicitly told there's still pending work.
  // waitUntil() is exactly that signal — it keeps the function instance
  // alive until the passed promise settles, without holding up the HTTP
  // response itself. Without it, processIncomingUserMessage below could be
  // silently killed mid-execution (mid DB-write, mid bot-engine call) on
  // some fraction of invocations, which would be a strictly worse failure
  // mode than the current delay — messages would sometimes just never
  // finish processing, with nothing obviously erroring.
  res.sendStatus(200);
  waitUntil(processIncomingUserMessage(req.body, value, wabaId, phoneNumberId));
};
