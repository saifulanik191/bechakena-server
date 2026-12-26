import { Router } from "express";
import {
  addToWishlist,
  getMyWishlist,
  removeFromWishlist,
} from "../controllers/wishlistController.js";
import { verifyToken } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/error.js";

const router = Router();

// Every wishlist route is authenticated and scoped to req.user in controller.
router.use(verifyToken);

router.get("/", asyncHandler(getMyWishlist));
router.post("/", asyncHandler(addToWishlist));
router.delete("/:listingId", asyncHandler(removeFromWishlist));

export default router;
