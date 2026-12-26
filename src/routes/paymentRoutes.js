import { Router } from "express";
import {
  cancelOrderPayment,
  cancelSubscription,
  createOrderCheckout,
  getPaymentTransactions,
  getSubscriptionStatus,
  paymentWebhook,
  verifyOrderPayment,
  verifyPayment,
} from "../controllers/paymentController.js";
import { verifyAdmin, verifyRole, verifyToken } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/error.js";

const router = Router();

// Phase 09 marketplace order payments (buyer identity comes from the token).
router.post("/orders/:id/checkout", verifyToken, asyncHandler(createOrderCheckout));
router.post("/orders/verify", verifyToken, asyncHandler(verifyOrderPayment));
router.post("/orders/cancel", verifyToken, asyncHandler(cancelOrderPayment));

router.post("/verify", verifyRole("seller"), asyncHandler(verifyPayment));
router.post("/webhook", asyncHandler(paymentWebhook));
router.get(
  "/subscription-status",
  verifyRole("seller"),
  asyncHandler(getSubscriptionStatus),
);
router.post(
  "/cancel-subscription",
  verifyRole("seller"),
  asyncHandler(cancelSubscription),
);
router.get(
  "/transactions",
  verifyAdmin,
  asyncHandler(getPaymentTransactions),
);
router.get("/", verifyAdmin, asyncHandler(getPaymentTransactions));

export default router;
