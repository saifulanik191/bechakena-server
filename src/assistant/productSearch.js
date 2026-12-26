// ============================================================
// AI SELLER — PRODUCT SEARCH
// Converts the planner's structured filters into safe MongoDB
// queries over APPROVED listings only, ranks exact matches, and
// finds clearly-labelled alternatives when nothing matches.
// Nothing here accepts raw MongoDB operators or SQL-like input.
// ============================================================

import { collections } from "../config/db.js";
import { LISTING_CONDITIONS } from "../models/schemas.js";
import { escapeRegex } from "../utils/helpers.js";
import {
  MAX_ALTERNATIVE_RESULTS,
  MAX_CATEGORY_SUGGESTIONS,
  MAX_EXACT_RESULTS,
  getConditionLabel,
} from "./assistantConfig.js";

const PUBLIC_STATUS_FILTER = { $in: ["approved", null, ""] };
const ALLOWED_INTENTS = [
  "search",
  "category",
  "condition",
  "pricing",
  "faq",
  "chitchat",
];
const ALLOWED_SORTS = ["relevance", "price_asc", "price_desc", "newest"];
const MAX_CONCEPTS = 4;
const MAX_TERMS_PER_CONCEPT = 6;
const MAX_TERM_LENGTH = 40;
const MAX_LOCATION_LENGTH = 60;
const MAX_PRICE = 1_000_000_000;
const MAX_CANDIDATE_DOCS = 300;

// Generic shopping words the planner should never search by.
const STOP_TERMS = new Set([
  "a",
  "an",
  "and",
  "any",
  "at",
  "best",
  "bdt",
  "below",
  "budget",
  "buy",
  "by",
  "cheap",
  "cheapest",
  "find",
  "for",
  "from",
  "good",
  "in",
  "is",
  "like",
  "me",
  "my",
  "need",
  "new",
  "of",
  "on",
  "or",
  "over",
  "please",
  "refurbished",
  "second",
  "show",
  "some",
  "taka",
  "than",
  "the",
  "tk",
  "to",
  "under",
  "used",
  "want",
  "with",
]);

// Common Bangladeshi spellings / abbreviations mapped to listing spellings.
const LOCATION_ALIASES = {
  "chittagong": "Chattogram",
  "chattagram": "Chattogram",
  "ctg": "Chattogram",
  "chittagong city": "Chattogram",
  "chattogram city": "Chattogram",
  "dhaka city": "Dhaka",
  "dacca": "Dhaka",
  "coxs bazar": "Cox's Bazar",
  "cox's bazar": "Cox's Bazar",
  "coxbazar": "Cox's Bazar",
  "barisal": "Barishal",
  "cumilla": "Cumilla",
  "comilla": "Cumilla",
  "jessore": "Jashore",
};

// ---------- small helpers ----------
export function listingTitle(doc) {
  return String(doc?.title ?? doc?.name ?? "").trim();
}

export function listingCategory(doc) {
  return String(doc?.categoryName ?? doc?.category ?? "").trim();
}

function truncate(text, max) {
  const value = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1).trimEnd()}…`;
}

function sameText(a, b) {
  return (
    String(a || "")
      .trim()
      .toLowerCase() ===
    String(b || "")
      .trim()
      .toLowerCase()
  );
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString("en-IN", {
    maximumFractionDigits: 2,
  });
}

function toSafePrice(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.round(n * 100) / 100, MAX_PRICE);
}

// ---------- marketplace stats (categories + locations from MongoDB) ----------
export async function getMarketplaceStats() {
  const [categoryDocs, categoryCounts, locationValues] = await Promise.all([
    collections
      .categories()
      .find({}, { projection: { name: 1, isActive: 1 } })
      .toArray(),
    collections
      .listings()
      .aggregate([
        { $match: { status: PUBLIC_STATUS_FILTER } },
        {
          $group: {
            _id: { $ifNull: ["$categoryName", "$category"] },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray(),
    collections.listings().distinct("location", { status: PUBLIC_STATUS_FILTER }),
  ]);

  const byLowerName = new Map();

  const ensure = (rawName) => {
    const name = String(rawName || "").trim();
    if (!name) return null;
    const key = name.toLowerCase();
    if (!byLowerName.has(key)) {
      byLowerName.set(key, { name, count: 0 });
    }
    return byLowerName.get(key);
  };

  for (const doc of categoryDocs) {
    if (doc?.isActive === false) continue;
    ensure(doc?.name);
  }
  for (const row of categoryCounts) {
    const entry = ensure(row?._id);
    if (entry) entry.count += Number(row?.count) || 0;
  }

  const categories = [...byLowerName.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  );

  const locations = [
    ...new Set(
      locationValues
        .map((value) => String(value || "").trim())
        .filter(Boolean),
    ),
  ].sort((a, b) => a.localeCompare(b));

  return { categories, locations };
}

function resolveCategoryName(rawCategory, categories) {
  const candidate = String(rawCategory || "").trim();
  if (!candidate) return "";
  const match = categories.find(
    (category) => category.name.toLowerCase() === candidate.toLowerCase(),
  );
  return match ? match.name : "";
}

function resolveLocation(rawLocation, locations) {
  const candidate = String(rawLocation || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_LOCATION_LENGTH);
  if (!candidate) return "";

  const lower = candidate.toLowerCase();
  const exact = locations.find(
    (location) => location.toLowerCase() === lower,
  );
  if (exact) return exact;

  const alias = LOCATION_ALIASES[lower];
  if (alias) {
    const canonical = locations.find(
      (location) => location.toLowerCase() === alias.toLowerCase(),
    );
    return canonical || alias;
  }

  return candidate;
}

// ---------- plan normalisation (never trust raw model output) ----------
function normalizeConcepts(rawConcepts) {
  if (!Array.isArray(rawConcepts)) return [];

  const concepts = [];
  for (const rawConcept of rawConcepts.slice(0, MAX_CONCEPTS * 2)) {
    if (concepts.length >= MAX_CONCEPTS) break;

    const rawTerms = Array.isArray(rawConcept?.terms)
      ? rawConcept.terms
      : typeof rawConcept === "string"
        ? [rawConcept]
        : [];

    const terms = [];
    for (const rawTerm of rawTerms.slice(0, MAX_TERMS_PER_CONCEPT * 2)) {
      if (terms.length >= MAX_TERMS_PER_CONCEPT) break;
      const term = String(rawTerm ?? "")
        .toLowerCase()
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_TERM_LENGTH);

      if (term.length < 2) continue;
      if (STOP_TERMS.has(term)) continue;
      if (terms.includes(term)) continue;
      terms.push(term);
    }

    if (terms.length > 0) concepts.push({ terms });
  }

  return concepts;
}

export function normalizePlan(rawPlan, stats) {
  const raw = rawPlan && typeof rawPlan === "object" ? rawPlan : {};

  const concepts = normalizeConcepts(raw.concepts);
  const category = resolveCategoryName(raw.category, stats.categories);
  const condition = LISTING_CONDITIONS.includes(
    String(raw.condition || "").trim().toLowerCase(),
  )
    ? String(raw.condition).trim().toLowerCase()
    : "";
  const location = resolveLocation(raw.location, stats.locations);
  let minPrice = toSafePrice(raw.minPrice);
  let maxPrice = toSafePrice(raw.maxPrice);
  if (minPrice > 0 && maxPrice > 0 && minPrice > maxPrice) minPrice = 0;

  const sort = ALLOWED_SORTS.includes(raw.sort) ? raw.sort : "relevance";

  const filters = {
    concepts,
    category,
    condition,
    location,
    minPrice,
    maxPrice,
    sort,
  };

  const hasFilters = hasProductFilters(filters);

  let intent = ALLOWED_INTENTS.includes(raw.intent) ? raw.intent : "";
  if (!intent) {
    intent = hasFilters || raw.wantsListings === true ? "search" : "chitchat";
  }

  let wantsListings = raw.wantsListings === true;
  if (intent === "search" || intent === "category") wantsListings = true;
  if (intent === "pricing" && hasFilters) wantsListings = true;

  return { intent, wantsListings, filters };
}

export function hasProductFilters(filters) {
  return Boolean(
    filters.concepts.length > 0 ||
      filters.category ||
      filters.condition ||
      filters.location ||
      filters.minPrice > 0 ||
      filters.maxPrice > 0,
  );
}

// ---------- MongoDB query building ----------
export function buildListingFilter(filters) {
  const and = [{ status: PUBLIC_STATUS_FILTER }];

  if (filters.category) {
    const rx = {
      $regex: `^${escapeRegex(filters.category)}$`,
      $options: "i",
    };
    and.push({ $or: [{ categoryName: rx }, { category: rx }] });
  }

  if (filters.condition) {
    and.push({ condition: filters.condition });
  }

  if (filters.location) {
    and.push({
      location: { $regex: escapeRegex(filters.location), $options: "i" },
    });
  }

  if (filters.minPrice > 0 || filters.maxPrice > 0) {
    const range = {};
    if (filters.minPrice > 0) range.$gte = filters.minPrice;
    if (filters.maxPrice > 0) range.$lte = filters.maxPrice;
    and.push({ price: range });
  }

  for (const concept of filters.concepts) {
    const or = [];
    for (const term of concept.terms) {
      const rx = { $regex: escapeRegex(term), $options: "i" };
      or.push(
        { title: rx },
        { name: rx },
        { description: rx },
        { categoryName: rx },
        { category: rx },
      );
    }
    if (or.length) and.push({ $or: or });
  }

  return and.length === 1 ? and[0] : { $and: and };
}

// ---------- scoring / matching helpers ----------
function docTextFields(doc) {
  return {
    title: listingTitle(doc).toLowerCase(),
    description: String(doc?.description || "").toLowerCase(),
    category: listingCategory(doc).toLowerCase(),
  };
}

function conceptMatches(doc, concept, fields = docTextFields(doc)) {
  return concept.terms.some(
    (term) =>
      fields.title.includes(term) ||
      fields.description.includes(term) ||
      fields.category.includes(term),
  );
}

function scoreListing(doc, filters) {
  const fields = docTextFields(doc);
  let score = 0;

  for (const concept of filters.concepts) {
    let best = 0;
    for (const term of concept.terms) {
      if (fields.title.includes(term)) best = Math.max(best, 8);
      else if (fields.description.includes(term)) best = Math.max(best, 3);
      else if (fields.category.includes(term)) best = Math.max(best, 1.5);
    }
    score += best;
  }

  if (filters.category && sameText(listingCategory(doc), filters.category)) {
    score += 3;
  }
  if (
    filters.condition &&
    String(doc.condition || "used") === filters.condition
  ) {
    score += 2;
  }
  if (filters.location && locationMatches(doc, filters.location)) {
    score += 2;
  }
  if (doc.isFeatured === true) score += 1;

  return score;
}

function locationMatches(doc, location) {
  return String(doc?.location || "")
    .toLowerCase()
    .includes(String(location || "").toLowerCase());
}

function compareBySort(a, b, sort) {
  const priceA = Number(a.doc.price) || 0;
  const priceB = Number(b.doc.price) || 0;
  const timeA = new Date(a.doc.createdAt || 0).getTime() || 0;
  const timeB = new Date(b.doc.createdAt || 0).getTime() || 0;

  if (sort === "price_asc") return priceA - priceB || timeB - timeA;
  if (sort === "price_desc") return priceB - priceA || timeB - timeA;
  if (sort === "newest") return timeB - timeA || priceA - priceB;

  return (
    b.score - a.score ||
    timeB - timeA ||
    listingTitle(a.doc).localeCompare(listingTitle(b.doc))
  );
}

async function queryListings(filters, sort = filters.sort) {
  const docs = await collections
    .listings()
    .find(buildListingFilter(filters))
    .limit(MAX_CANDIDATE_DOCS)
    .toArray();

  return docs
    .map((doc) => ({ doc, score: scoreListing(doc, filters) }))
    .sort((a, b) => compareBySort(a, b, sort))
    .map((entry) => entry.doc);
}

// ---------- alternatives (explicitly outside the requested filters) ----------
function buildAlternativeAttempts(filters) {
  const attempts = [];

  if (filters.concepts.length > 0) {
    attempts.push({ concepts: filters.concepts, category: filters.category });
    if (filters.category) {
      attempts.push({ concepts: filters.concepts });
    }
  } else if (filters.category) {
    attempts.push({ category: filters.category });
  } else if (hasProductFilters(filters)) {
    // Only price/condition/location were provided (no product or category).
    // The caller picks an appropriate sort order for this broad fallback.
    attempts.push({});
  }

  const base = {
    concepts: [],
    category: "",
    condition: "",
    location: "",
    minPrice: 0,
    maxPrice: 0,
    sort: filters.sort,
  };

  const seen = new Set();
  return attempts
    .map((attempt) => ({ ...base, ...attempt, sort: filters.sort }))
    .filter((attempt) => {
      const key = JSON.stringify({
        c: attempt.concepts.map((concept) => concept.terms),
        cat: attempt.category,
      });
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function describeMismatches(doc, filters) {
  const mismatches = [];
  const price = Number(doc.price) || 0;
  const condition = String(doc.condition || "used");

  if (filters.maxPrice > 0 && price > filters.maxPrice) {
    mismatches.push(
      `priced at ৳${formatNumber(price)}, which is ৳${formatNumber(
        price - filters.maxPrice,
      )} over your ৳${formatNumber(filters.maxPrice)} budget`,
    );
  }
  if (filters.minPrice > 0 && price < filters.minPrice) {
    mismatches.push(
      `priced at ৳${formatNumber(price)}, below your ৳${formatNumber(
        filters.minPrice,
      )} minimum`,
    );
  }
  if (filters.condition && condition !== filters.condition) {
    mismatches.push(
      `condition is ${getConditionLabel(condition)}, not ${getConditionLabel(
        filters.condition,
      )}`,
    );
  }
  if (filters.location && !locationMatches(doc, filters.location)) {
    mismatches.push(
      `located in ${String(doc.location || "").trim() || "an unspecified location"}, not ${filters.location}`,
    );
  }
  if (filters.category && !sameText(listingCategory(doc), filters.category)) {
    mismatches.push(
      `in ${listingCategory(doc) || "another category"}, not ${filters.category}`,
    );
  }
  if (
    filters.concepts.length > 0 &&
    !filters.concepts.every((concept) => conceptMatches(doc, concept))
  ) {
    mismatches.push(
      `does not match the search term "${filters.concepts
        .map((concept) => concept.terms[0])
        .join(", ")}"`,
    );
  }

  return mismatches.length > 0
    ? mismatches
    : ["does not fully match your search filters"];
}

// ---------- category suggestions ----------
function pickRelevantCategories({ filters, exact, alternatives, stats }) {
  const statByLowerName = new Map(
    stats.map((category) => [category.name.toLowerCase(), category]),
  );
  const chosen = [];

  const add = (rawName) => {
    const stat = statByLowerName.get(String(rawName || "").trim().toLowerCase());
    if (!stat) return;
    if (chosen.some((c) => c.name.toLowerCase() === stat.name.toLowerCase())) {
      return;
    }
    chosen.push(stat);
  };

  if (filters.category) add(filters.category);
  if (chosen.length < MAX_CATEGORY_SUGGESTIONS) {
    const resultCategories = new Set();
    for (const doc of [...exact, ...alternatives.map((alt) => alt.doc)]) {
      const name = listingCategory(doc);
      if (name) resultCategories.add(name);
    }
    [...resultCategories]
      .sort((a, b) => {
        const countA = statByLowerName.get(a.toLowerCase())?.count || 0;
        const countB = statByLowerName.get(b.toLowerCase())?.count || 0;
        return countB - countA || a.localeCompare(b);
      })
      .forEach(add);
  }

  // Nothing matched: suggest the categories with the most active listings.
  if (chosen.length === 0) {
    [...stats]
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .forEach((category) => add(category.name));
  }

  return chosen.slice(0, MAX_CATEGORY_SUGGESTIONS).map((category) => ({
    name: category.name,
    count: category.count,
    url: `/alllisting?category=${encodeURIComponent(category.name)}`,
  }));
}

// ---------- main search entry ----------
export async function searchMarketplace(plan, stats) {
  if (!plan.wantsListings) {
    return {
      shouldSearch: false,
      exact: [],
      totalExact: 0,
      alternatives: [],
      categories: [],
    };
  }

  const exactAll = await queryListings(plan.filters);
  const totalExact = exactAll.length;
  const exact = exactAll.slice(0, MAX_EXACT_RESULTS);

  let alternatives = [];
  if (totalExact === 0) {
    const attempts = buildAlternativeAttempts(plan.filters);
    for (const attempt of attempts) {
      const isBroadFallback = attempts.length === 1 && !attempt.concepts.length && !attempt.category;
      const attemptSort = isBroadFallback
        ? ["price_asc", "price_desc", "newest"].includes(plan.filters.sort)
          ? plan.filters.sort
          : "price_asc"
        : plan.filters.sort;

      const docs = await queryListings({ ...attempt, sort: attemptSort }, attemptSort);
      if (docs.length > 0) {
        alternatives = docs
          .slice(0, MAX_ALTERNATIVE_RESULTS)
          .map((doc) => ({
            doc,
            mismatches: describeMismatches(doc, plan.filters),
          }));
        break;
      }
    }
  }

  const categories = pickRelevantCategories({
    filters: plan.filters,
    exact,
    alternatives,
    stats: stats.categories,
  });

  return {
    shouldSearch: true,
    exact,
    totalExact,
    alternatives,
    categories,
  };
}

// ---------- serializers ----------
// Public shape returned to the browser. Deliberately excludes seller
// identity, seller email, internal moderation fields and view counts.
export function toPublicListing(doc) {
  const id = String(doc._id);
  const images = Array.isArray(doc.images)
    ? doc.images.filter((image) => typeof image === "string" && image.trim())
    : [];
  const conditionKey = String(doc.condition || "used").toLowerCase();

  return {
    id,
    title: listingTitle(doc) || "Untitled listing",
    price: Number(doc.price) || 0,
    condition: conditionKey,
    conditionLabel: getConditionLabel(conditionKey),
    category: listingCategory(doc) || "Others",
    location: String(doc.location || "").trim(),
    image: images[0] || doc.imageUrl || "",
    description: truncate(doc.description, 220),
    url: `/alllisting/${encodeURIComponent(id)}`,
  };
}
