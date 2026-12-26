import { Router } from "express";
import {
  createCategory,
  getCategories,
  getCategoryDetails,
} from "../controllers/categoryController.js";
import { verifyRole } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/error.js";

const router = Router();

router.get("/", asyncHandler(getCategories));
router.get("/full", asyncHandler(getCategoryDetails));
router.post("/", verifyRole("seller", "admin"), asyncHandler(createCategory));

export default router;
