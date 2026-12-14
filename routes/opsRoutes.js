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
  getTaskPhotos,
  removeTaskPhoto,
} from "../controllers/opsController.js";
import {
  runOpsReminders,
  runOpsDigests,
} from "../controllers/opsCronController.js";

const router = express.Router();
const auth = [extractKindeUser, authenticateUser];

// Scheduler (Render) entry points, guarded by x-cron-secret, not by login
router.post("/cron/reminders", runOpsReminders);
router.post("/cron/digests", runOpsDigests);

router.get("/settings", ...auth, getSettings);
router.put("/settings", ...auth, updateSettings);
router.get("/settings/schedule", ...auth, getScheduleSettings);
router.put("/settings/schedule", ...auth, updateScheduleSettings);

router.get("/staff", ...auth, getStaff);
router.post("/staff", ...auth, createStaff);
router.patch("/staff/:staff_id", ...auth, patchStaff);
router.post("/staff/:staff_id/invite", ...auth, resendInvite);
router.delete("/staff/:staff_id", ...auth, deleteStaff);

router.get("/tasks", ...auth, getTasks);
router.get("/tasks/:task_id/photos", ...auth, getTaskPhotos);
router.delete("/photos/:photo_id", ...auth, removeTaskPhoto);

export default router;
