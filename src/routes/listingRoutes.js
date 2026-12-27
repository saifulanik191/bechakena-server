import { Router } from "express";
import {
  adminDeleteListing,
  adminUpdateListingStatus,
  createListing,
  deleteListing,
  getAdminListings,
  getListingById,
  getPublicListings,
  getSellerListings,
  searchPublicListings,
  updateListing,
} from "../controllers/listingController.js";
import {
  createReview,
  getListingReviews,
} from "../controllers/reviewController.js";
import { verifyAdmin, verifyRole, verifyToken } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/error.js";

// Shared public/seller listing router mounted at both /menu-items (legacy
// client path) and /listings (canonical marketplace path).
export function createListingRouter() {
  const router = Router();

  router.get("/", asyncHandler(getPublicListings));
  router.get("/search", asyncHandler(searchPublicListings));
  router.post("/", verifyRole("seller"), asyncHandler(createListing));
  router.get("/vendor/:email", verifyRole("seller", "admin"), asyncHandler(getSellerListings));

  // Reviews nested under a listing (public read, authenticated buyer write).
  router.get("/:listingId/reviews", asyncHandler(getListingReviews));
  router.post(
    "/:listingId/reviews",
    verifyToken,
    asyncHandler(createReview),
  );

  router.get("/:id", asyncHandler(getListingById));
  router.put("/:id", verifyRole("seller", "admin"), asyncHandler(updateListing));
  router.delete("/:id", verifyRole("seller", "admin"), asyncHandler(deleteListing));

  return router;
}

// Admin moderation router mounted at /admin (listing-specific paths).
export function createAdminListingRouter() {
  const router = Router();
  router.use(verifyAdmin);

  router.get("/listings", asyncHandler(getAdminListings));
  router.get("/menu-items", asyncHandler(getAdminListings));
  router.patch("/listings/:id/status", asyncHandler(adminUpdateListingStatus));
  router.patch("/menu-items/:id/status", asyncHandler(adminUpdateListingStatus));
  router.delete("/listings/:id", asyncHandler(adminDeleteListing));
  router.delete("/menu-items/:id", asyncHandler(adminDeleteListing));

  return router;
}
