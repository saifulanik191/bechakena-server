import { Router } from "express";
import {
  cancelOrder,
  createOrder,
  downloadOrderReceipt,
  getCustomerOrders,
  getMyOrders,
  getOrderById,
  getVendorOrders,
  markOrderDelivered,
  requestOrderRefund,
  updateOrderStatus,
} from "../controllers/orderController.js";
import { verifyRole, verifyToken } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/error.js";

const router = Router();

// Checkout is open to buyers and to sellers whose application is still
// pending/rejected (they keep buyer access); admins are rejected in the
// controller and all other checks are enforced there from the verified token.
router.post("/", verifyToken, asyncHandler(createOrder));

// Buyer-scoped reads/actions: identity always comes from the verified token
// and ownership is enforced in the controller. verifyToken (not verifyRole)
// keeps buyer history available to users whose seller application is pending.
router.get("/mine", verifyToken, asyncHandler(getMyOrders));
router.get("/customer/:email", verifyToken, asyncHandler(getCustomerOrders));
router.get(
  "/vendor/:email",
  verifyRole("seller", "admin"),
  asyncHandler(getVendorOrders),
);

// Buyer order actions + downloadable receipt (ownership enforced in controller).
router.get("/:id/receipt", verifyToken, asyncHandler(downloadOrderReceipt));
router.post("/:id/deliver", verifyToken, asyncHandler(markOrderDelivered));

router.get("/:id", verifyToken, asyncHandler(getOrderById));
router.put("/:id", verifyRole("seller", "admin"), asyncHandler(updateOrderStatus));
router.post("/:id/cancel", verifyToken, asyncHandler(cancelOrder));
router.post("/:id/refund-request", verifyToken, asyncHandler(requestOrderRefund));

export default router;
