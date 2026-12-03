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
} from "../controllers/opsController.js";

const router = express.Router();
const auth = [extractKindeUser, authenticateUser];

router.get("/settings", ...auth, getSettings);
router.put("/settings", ...auth, updateSettings);

router.get("/staff", ...auth, getStaff);
router.post("/staff", ...auth, createStaff);
router.patch("/staff/:staff_id", ...auth, patchStaff);
router.post("/staff/:staff_id/invite", ...auth, resendInvite);
router.delete("/staff/:staff_id", ...auth, deleteStaff);

export default router;
