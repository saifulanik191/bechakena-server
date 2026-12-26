import { Router } from "express";
import { getBuyerOverview } from "../controllers/buyerController.js";
import { verifyToken } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/error.js";

const router = Router();

// Buyer dashboard summary: authenticated, scoped to the verified user.
router.get("/overview", verifyToken, asyncHandler(getBuyerOverview));

export default router;
