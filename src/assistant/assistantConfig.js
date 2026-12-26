// ============================================================
// AI SELLER — BACKEND PRODUCT SEARCH CONFIGURATION
// The Express API no longer calls Gemini directly. It exposes a
// safe, approved-listings-only product search endpoint that the
// Next.js `/api/chat` route calls server-to-server. The Gemini key
// lives only in the Next.js server environment.
// ============================================================

export const ASSISTANT_NAME = "AI Seller";

// Guard rails for grounded search output.
export const MAX_EXACT_RESULTS = 6;
export const MAX_ALTERNATIVE_RESULTS = 3;
export const MAX_CATEGORY_SUGGESTIONS = 4;

// Lightweight in-memory rate limit for the public search endpoint
// (per server instance). Generous because all chats share the Next.js
// server as the caller; the chat route limits each visitor separately.
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_MAX_REQUESTS = 600;

export const CONDITION_LABELS = {
  new: "New",
  like_new: "Like New",
  used: "Used",
  refurbished: "Refurbished",
};

export function getConditionLabel(value) {
  const key = String(value || "").trim().toLowerCase();
  if (CONDITION_LABELS[key]) return CONDITION_LABELS[key];
  return key
    ? key.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
    : "Used";
}
