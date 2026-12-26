import { Router } from "express";
import {
  createReviewForOrder,
  deleteReview,
  getMyReviews,
  updateReview,
} from "../controllers/reviewController.js";
import { verifyToken } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/error.js";

const router = Router();

// Buyer's own reviews (identity from the verified token).
router.get("/mine", verifyToken, asyncHandler(getMyReviews));

// Submit a review for one of the buyer's delivered orders.
router.post("/", verifyToken, asyncHandler(createReviewForOrder));

// Owner-only edits/deletes (ownership enforced in controller).
router.put("/:id", verifyToken, asyncHandler(updateReview));
router.delete("/:id", verifyToken, asyncHandler(deleteReview));

export default router;
