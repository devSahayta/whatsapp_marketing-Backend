// app.js
import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import waccountRoutes from "./routes/waccountRoutes.js";

import userRoutes from "./routes/userRoutes.js"; // if you have these
import groupRoutes from "./routes/groupRoutes.js";
import whatsappRoutes from "./routes/whatsappRoutes.js";
import { extractKindeUser } from "./middleware/extractKindeUser.js";
import { authenticateUser } from "./middleware/authMiddleware.js";
import chatRoutes from "./routes/chatRoutes.js";
import whatsappTemplateRoutes from "./routes/whatsappTemplateRoutes.js";
import adminChatRoutes from "./routes/adminChatRoutes.js";
import agentRoutes from "./routes/agentRoutes.js";
import analyticsRoutes from "./routes/analyticsRoutes.js";
import campaignRoutes from "./routes/campaignRoutes.js";
// import { startCampaignScheduler } from "./scheduler/campaignScheduler.js";
import paymentRoutes from "./routes/paymentRoutes.js";
import creditRoutes from "./routes/creditRoutes.js";
import customPricingRoutes from "./routes/customPricingRoutes.js";
import mediaRoutes from "./routes/mediaRoutes.js";
import WarmupRoute from "./routes/warmup.js";
import googleRoutes from "./routes/google.routes.js";
import integrationsRoutes from "./routes/integrations.routes.js";
import chatbotRoutes from "./routes/chatbotRoutes.js";

import woocommerceRoutes from "./routes/woocommerceRoutes.js";
import woocommerceWebhookRoutes from "./routes/woocommerceWebhookRoutes.js";
import shopifyRoutes from "./routes/shopifyRoutes.js";
import apiKeyRoutes from "./routes/apiKeyRoutes.js";
import publicApiRoutes from "./routes/publicApiRoutes.js";
import notificationRoutes from "./routes/notificationRoutes.js";
import autoPayRoutes from "./routes/autoPayRoutes.js";
import subscriptionRenewalRoutes from "./routes/subscriptionRenewalRoutes.js";
import opsRoutes from "./routes/opsRoutes.js";

const app = express();
app.use(
  express.json({
    // Keep the raw bytes of WhatsApp webhooks so Meta's X-Hub-Signature-256
    // can be verified (see isValidMetaSignature in whatsappController.js).
    verify: (req, _res, buf) => {
      if (req.originalUrl?.startsWith("/whatsapp/webhook")) req.rawBody = buf;
    },
  }),
);

// CORS: allow your frontend origin(s)
app.use(
  cors({
    origin: [
      "http://localhost:5173",
      "https://whatsapp-marketing-frontend-three.vercel.app",
      "https://samvaadik.com",
      "https://deloras-pained-esthetically.ngrok-free.dev",
    ],
    credentials: true,
  }),
);

// Always extract token (if present) so authenticateUser can rely on req.user
app.use(extractKindeUser);

// Mount user/event routes (if any)
app.use("/api/users", userRoutes);
app.use("/api/groups", groupRoutes);

// Protect all /api/uploads routes (your choice) — this keeps current behavior
// app.use("/api/uploads", authenticateUser, uploadRoutes);

//chatdashboard and chatbot routes
app.use("/", whatsappRoutes);
app.use("/api", chatRoutes);
app.use("/admin", adminChatRoutes);

app.use("/api/waccount", waccountRoutes);

//route for whatapp template
app.use("/api/watemplates", whatsappTemplateRoutes);

//analytics route
app.use("/api/analytics", analyticsRoutes);
app.use("/api/campaigns", campaignRoutes);

//Payment routes
app.use("/api/payment", paymentRoutes);

//Samvaadik AI credit system routes
app.use("/api/credits", creditRoutes);
app.use("/api/autopay", autoPayRoutes);
app.use("/api/custom-pricing", customPricingRoutes);
app.use("/api/subscription", subscriptionRenewalRoutes);

//mediaforCampaigns
app.use("/api/media", mediaRoutes);

//warmup routes
app.use("/api/warmup", WarmupRoute);

//routes for woocommerce integration
app.use("/api/woocommerce", woocommerceRoutes);
app.use("/webhooks/woocommerce", woocommerceWebhookRoutes);

//routes for shopify integration
app.use("/api/shopify", shopifyRoutes);
//google integration routes
app.use("/api/integrations/google", googleRoutes);

//integration status route
app.use("/api/integrations", integrationsRoutes);

//chatbot builder routes
app.use("/api/chatbot", chatbotRoutes);

// ── Samvaadik API Service Layer ──────────────────────────────────────────────
// Key management (Kinde-auth): create/list/revoke API keys
app.use("/api/apikeys", apiKeyRoutes);
// Public API (API-key-auth): send messages, get templates, upload media
app.use("/v1", publicApiRoutes);

// Start scheduler

//agent routes
app.use("/api/agents", agentRoutes);

//Team / Operations Assistant routes (feature is off unless switched on per account)
app.use("/api/ops", opsRoutes);

//notification routes
app.use("/api", notificationRoutes);

app.get("/", (req, res) => res.send("API is running..."));

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));

app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    time: new Date().toISOString(),
    service: "samvaadik-backend",
  });
});

// startCampaignScheduler();
