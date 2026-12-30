// routes/opsRoutes.js — Team (Operations Assistant) dashboard endpoints
import express from "express";
import { extractKindeUser } from "../middleware/extractKindeUser.js";
import { authenticateUser } from "../middleware/authMiddleware.js";
import {
  getSettings,
  updateSettings,
  getStaff,
  createStaff,
  patchStaff,
  resendInvite,
  deleteStaff,
  getScheduleSettings,
  updateScheduleSettings,
  getTasks,
  getToday,
  getTaskPhotos,
  removeTaskPhoto,
  getFeatures,
  updateFeature,
  getLimitSettings,
  updateLimitSettings,
} from "../controllers/opsController.js";
import {
  getSchemeStatus,
  installSchemeHandler,
  getMembers,
  getMemberDetail,
  addMember,
  getRates,
  setRates,
  getMemberLedger,
  addTestPayment,
  addOpeningBalance,
  correctLedgerEntry,
} from "../controllers/opsSchemeController.js";
import {
  getChannel,
  getNumbers,
  putChannel,
  postTemplates,
  checkTemplates,
  postLive,
  postSwitchBack,
} from "../controllers/opsChannelController.js";
import {
  runOpsReminders,
  runOpsDigests,
  runOpsMetaRates,
} from "../controllers/opsCronController.js";

const router = express.Router();
const auth = [extractKindeUser, authenticateUser];

// Scheduler (Render) entry points, guarded by x-cron-secret, not by login
router.post("/cron/reminders", runOpsReminders);
router.post("/cron/digests", runOpsDigests);
router.post("/cron/meta-rates", runOpsMetaRates);

router.get("/settings", ...auth, getSettings);
router.put("/settings", ...auth, updateSettings);
router.get("/settings/schedule", ...auth, getScheduleSettings);
router.put("/settings/schedule", ...auth, updateScheduleSettings);
router.get("/settings/limits", ...auth, getLimitSettings);
router.put("/settings/limits", ...auth, updateLimitSettings);
router.get("/features", ...auth, getFeatures);
router.put("/features/:key", ...auth, updateFeature);
// Phase 8: the team on the business's own WhatsApp number
router.get("/channel", ...auth, getChannel);
router.get("/channel/numbers", ...auth, getNumbers);
router.put("/channel", ...auth, putChannel);
router.post("/channel/templates", ...auth, postTemplates);
router.post("/channel/templates/check", ...auth, checkTemplates);
router.post("/channel/live", ...auth, postLive);
router.post("/channel/switch-back", ...auth, postSwitchBack);

router.get("/staff", ...auth, getStaff);
router.post("/staff", ...auth, createStaff);
router.patch("/staff/:staff_id", ...auth, patchStaff);
router.post("/staff/:staff_id/invite", ...auth, resendInvite);
router.delete("/staff/:staff_id", ...auth, deleteStaff);

// Gold scheme (Phase 7): members, instalments and the daily gold rate
router.get("/scheme/status", ...auth, getSchemeStatus);
router.post("/scheme/install", ...auth, installSchemeHandler);
router.get("/scheme/members", ...auth, getMembers);
router.get("/scheme/members/:record_id", ...auth, getMemberDetail);
router.post("/scheme/members", ...auth, addMember);
router.get("/scheme/rates", ...auth, getRates);
router.post("/scheme/rates", ...auth, setRates);
// Gold ledger (Phase 9): read, test payments (test mode), opening balance, corrections
router.get("/scheme/members/:record_id/ledger", ...auth, getMemberLedger);
router.post("/scheme/members/:record_id/payments", ...auth, addTestPayment);
router.post("/scheme/members/:record_id/opening", ...auth, addOpeningBalance);
router.post(
  "/scheme/members/:record_id/corrections",
  ...auth,
  correctLedgerEntry,
);

router.get("/today", ...auth, getToday);
router.get("/tasks", ...auth, getTasks);
router.get("/tasks/:task_id/photos", ...auth, getTaskPhotos);
router.delete("/photos/:photo_id", ...auth, removeTaskPhoto);

export default router;
