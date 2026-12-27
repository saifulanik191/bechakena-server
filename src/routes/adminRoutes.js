import { Router } from "express";
import {
  banUser,
  getAdminStats,
  getSellerApplications,
  getSellerDetail,
  getSellerListings,
  getSellerSales,
  getSellers,
  getUserDetail,
  getUsers,
  promoteUser,
  suspendSeller,
  updateSellerApplicationStatus,
  updateUserSellerStatus,
} from "../controllers/adminController.js";
import {
  adminCreateCategory,
  adminDeleteCategory,
  adminGetCategories,
  adminUpdateCategory,
} from "../controllers/categoryController.js";
import {
  adminGetOrderById,
  adminGetOrders,
  adminHandleOrderRefund,
} from "../controllers/orderController.js";
import {
  getAdminReviewStats,
  getAdminReviews,
  adminDeleteReview,
} from "../controllers/reviewController.js";
import { getAdminTransactions } from "../controllers/paymentController.js";
import {
  applySeller,
  getMySellerApplication,
} from "../controllers/sellerController.js";
import {
  getAdminAnalytics,
  getSellerAnalytics,
} from "../controllers/analyticsController.js";
import { verifyAdmin, verifyRole, verifyToken } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/error.js";

// /admin router: every route is admin-only.
export const adminRouter = Router();
adminRouter.use(verifyAdmin);

// Overview + Phase 11 aggregation analytics
adminRouter.get("/stats", asyncHandler(getAdminStats));
adminRouter.get("/analytics", asyncHandler(getAdminAnalytics));

// Manage users
adminRouter.get("/users", asyncHandler(getUsers));
adminRouter.get("/users/:id", asyncHandler(getUserDetail));
adminRouter.patch("/users/:id/ban", asyncHandler(banUser));
adminRouter.patch("/users/:id/promote", asyncHandler(promoteUser));
adminRouter.patch("/users/:id/seller-status", asyncHandler(updateUserSellerStatus));

// Manage sellers + applications
adminRouter.get("/seller-applications", asyncHandler(getSellerApplications));
adminRouter.patch(
  "/seller-applications/:id/status",
  asyncHandler(updateSellerApplicationStatus),
);
adminRouter.get("/sellers", asyncHandler(getSellers));
adminRouter.get("/sellers/:id", asyncHandler(getSellerDetail));
adminRouter.get("/sellers/:id/listings", asyncHandler(getSellerListings));
adminRouter.get("/sellers/:id/sales", asyncHandler(getSellerSales));
adminRouter.patch("/sellers/:id/suspend", asyncHandler(suspendSeller));

// Manage categories
adminRouter.get("/categories", asyncHandler(adminGetCategories));
adminRouter.post("/categories", asyncHandler(adminCreateCategory));
adminRouter.patch("/categories/:id", asyncHandler(adminUpdateCategory));
adminRouter.delete("/categories/:id", asyncHandler(adminDeleteCategory));

// Manage orders + refund requests
adminRouter.get("/orders", asyncHandler(adminGetOrders));
adminRouter.get("/orders/:id", asyncHandler(adminGetOrderById));
adminRouter.patch("/orders/:id/refund", asyncHandler(adminHandleOrderRefund));

// Manage transactions (read-only)
adminRouter.get("/transactions", asyncHandler(getAdminTransactions));

// Manage reviews
adminRouter.get("/reviews/stats", asyncHandler(getAdminReviewStats));
adminRouter.get("/reviews", asyncHandler(getAdminReviews));
adminRouter.delete("/reviews/:id", asyncHandler(adminDeleteReview));

// /seller router: authenticated users apply; admin review is under /admin.
export const sellerRouter = Router();
sellerRouter.get("/application", verifyToken, asyncHandler(getMySellerApplication));
sellerRouter.post("/apply", verifyToken, asyncHandler(applySeller));
sellerRouter.get(
  "/analytics",
  verifyRole("seller"),
  asyncHandler(getSellerAnalytics),
);
sellerRouter.get(
  "/stats",
  verifyRole("seller"),
  asyncHandler(getSellerAnalytics),
);
