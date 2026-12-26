// ============================================================
// AI SELLER — BACKEND ROUTES
// Mounted at /assistant in index.js. These routes only search
// approved marketplace listings for the Next.js chat route; they
// never handle Gemini keys or call AI providers.
// ============================================================

import { Router } from "express";
import { asyncHandler } from "../middleware/error.js";
import {
  RATE_LIMIT_MAX_REQUESTS,
  RATE_LIMIT_WINDOW_MS,
} from "./assistantConfig.js";
import {
  getAssistantStatus,
  postAssistantSearch,
} from "./assistantController.js";

// Best-effort in-memory limiter for the search endpoint.
const hits = new Map();

function searchRateLimit(req, res, next) {
  const now = Date.now();
  const key = req.ip || req.socket?.remoteAddress || "unknown";
  const entry = hits.get(key);

  if (!entry || entry.resetAt <= now) {
    if (hits.size > 5000) {
      for (const [existingKey, existing] of hits) {
        if (existing.resetAt <= now) hits.delete(existingKey);
      }
    }
    hits.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return next();
  }

  entry.count += 1;
  if (entry.count > RATE_LIMIT_MAX_REQUESTS) {
    res.setHeader(
      "Retry-After",
      String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))),
    );
    return res.status(429).send({
      message:
        "Too many assistant search requests. Please wait a moment and try again.",
      code: "AI_RATE_LIMITED",
    });
  }

  return next();
}

const router = Router();

router.get("/status", asyncHandler(getAssistantStatus));
router.post("/search", searchRateLimit, asyncHandler(postAssistantSearch));

export default router;
