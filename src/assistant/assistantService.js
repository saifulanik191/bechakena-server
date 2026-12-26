// ============================================================
// AI SELLER — PRODUCT SEARCH SERVICE
// Runs a planner-produced search plan against the live MongoDB
// listings collection (approved rows only), then returns clean,
// public listing data for the Next.js chat route to ground its
// Gemini answer on. No AI model is called from this service.
// ============================================================

import { ApiError } from "../middleware/error.js";
import {
  MAX_ALTERNATIVE_RESULTS,
  MAX_CATEGORY_SUGGESTIONS,
  MAX_EXACT_RESULTS,
  ASSISTANT_NAME,
} from "./assistantConfig.js";
import {
  getMarketplaceStats,
  hasProductFilters,
  normalizePlan,
  searchMarketplace,
  toPublicListing,
} from "./productSearch.js";

const SHOPPING_INTENTS = new Set(["search", "category", "pricing"]);

/**
 * Searches approved listings using a raw planner plan.
 * The plan is never trusted: `normalizePlan` whitelists, clamps and
 * resolves every field (category names, locations, prices, concepts)
 * before any MongoDB query runs.
 *
 * @param {unknown} rawPlan
 */
export async function runProductSearch(rawPlan) {
  if (!rawPlan || typeof rawPlan !== "object" || Array.isArray(rawPlan)) {
    throw new ApiError(400, "A search plan is required.", {
      code: "INVALID_PLAN",
    });
  }

  const stats = await getMarketplaceStats();
  const plan = normalizePlan(rawPlan, stats);
  const outcome = await searchMarketplace(plan, stats);

  const isShoppingQuery = Boolean(
    outcome.shouldSearch &&
      (SHOPPING_INTENTS.has(plan.intent) || hasProductFilters(plan.filters)),
  );

  return {
    assistant: ASSISTANT_NAME,
    intent: plan.intent,
    wantsListings: plan.wantsListings,
    isShoppingQuery,
    filters: {
      concepts: plan.filters.concepts.map((concept) => concept.terms),
      category: plan.filters.category,
      condition: plan.filters.condition,
      location: plan.filters.location,
      minPrice: plan.filters.minPrice,
      maxPrice: plan.filters.maxPrice,
      sort: plan.filters.sort,
    },
    listings: outcome.exact.map(toPublicListing),
    totalExact: outcome.totalExact,
    alternatives: outcome.alternatives.map((alternative) => ({
      ...toPublicListing(alternative.doc),
      mismatches: alternative.mismatches,
    })),
    categories: outcome.categories,
    meta: {
      returnedListings: Math.min(outcome.totalExact, MAX_EXACT_RESULTS),
      returnedAlternatives: Math.min(
        outcome.alternatives.length,
        MAX_ALTERNATIVE_RESULTS,
      ),
      maxCategorySuggestions: MAX_CATEGORY_SUGGESTIONS,
      generatedAt: new Date().toISOString(),
    },
  };
}
