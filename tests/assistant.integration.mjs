// ============================================================
// AI SELLER — BACKEND PRODUCT SEARCH INTEGRATION TESTS
// Runs the real Express app against the real MongoDB marketplace
// data and verifies the approved-listings-only search endpoint that
// the Next.js `/api/chat` route uses for grounding. No AI provider
// or network quota is needed here.
// ============================================================

import test, { after, before } from "node:test";
import assert from "node:assert/strict";

async function postJson(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

async function getJson(url) {
  const response = await fetch(url);
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

const PUBLIC_LISTING_KEYS = [
  "id",
  "title",
  "price",
  "condition",
  "conditionLabel",
  "category",
  "location",
  "image",
  "description",
  "url",
].sort();

function assertPublicListing(listing, { alternative = false } = {}) {
  const expectedKeys = alternative
    ? [...PUBLIC_LISTING_KEYS, "mismatches"].sort()
    : PUBLIC_LISTING_KEYS;
  assert.deepEqual(Object.keys(listing).sort(), expectedKeys);
  assert.match(listing.id, /^[a-f0-9]{24}$/);
  assert.equal(listing.url, `/alllisting/${listing.id}`);
  assert.equal(typeof listing.title, "string");
  assert.ok(listing.title.length > 0);
  assert.equal(typeof listing.price, "number");
  assert.equal(typeof listing.condition, "string");
  assert.equal(typeof listing.conditionLabel, "string");
  assert.equal(typeof listing.category, "string");
  assert.equal(typeof listing.location, "string");
  assert.equal(typeof listing.description, "string");
  assert.equal(typeof listing.image, "string");
  if (alternative) {
    assert.ok(Array.isArray(listing.mismatches));
    assert.ok(listing.mismatches.length > 0);
  }
}

let appServer;
let baseUrl;

before(async () => {
  // Keep the app from starting its own dev listener; we start our own
  // ephemeral server so tests can run beside a live dev server.
  process.env.NODE_ENV = "production";
  const { default: app } = await import("../index.js");

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  if (appServer) {
    appServer.closeAllConnections?.();
    await new Promise((resolve) => appServer.close(resolve));
  }
  const { closeMongoDB } = await import("../src/config/db.js");
  await closeMongoDB();
});

function search(plan) {
  return postJson(`${baseUrl}/assistant/search`, { plan });
}

const basePlan = {
  intent: "search",
  concepts: [],
  category: "",
  condition: "",
  location: "",
  minPrice: 0,
  maxPrice: 0,
  sort: "relevance",
  wantsListings: true,
};

// ============================================================
// TESTS
// ============================================================

test("GET /assistant/status reports the AI Seller product-search module", async () => {
  const { status, data } = await getJson(`${baseUrl}/assistant/status`);
  assert.equal(status, 200);
  assert.equal(data.assistant, "AI Seller");
  assert.equal(data.available, true);
  assert.equal(data.role, "product-search");
});

test("example query: no used iPhone under 30,000 BDT in Dhaka → no exact match + real iPhone 13 alternative", async () => {
  const { status, data } = await search({
    ...basePlan,
    concepts: [{ terms: ["iphone"] }],
    category: "Electronics",
    condition: "used",
    location: "Dhaka",
    maxPrice: 30000,
  });

  assert.equal(status, 200);
  assert.equal(data.success, true);
  assert.equal(data.assistant, "AI Seller");
  assert.equal(data.intent, "search");
  assert.equal(data.isShoppingQuery, true);
  assert.equal(data.totalExact, 0);
  assert.equal(data.listings.length, 0, "must not fake an in-budget listing");
  assert.equal(data.alternatives.length, 1);

  const [alt] = data.alternatives;
  assertPublicListing(alt, { alternative: true });
  assert.equal(alt.title, "iPhone 13 128GB (Midnight)");
  assert.equal(alt.price, 62000);
  assert.equal(alt.condition, "used");
  assert.equal(alt.conditionLabel, "Used");
  assert.equal(alt.location, "Dhaka");
  assert.equal(alt.category, "Electronics");
  assert.ok(
    alt.mismatches.some((message) =>
      message.includes("over your ৳30,000 budget"),
    ),
  );
  assert.ok(
    alt.mismatches.some((message) => message.includes("৳32,000")),
  );

  // Normalized filters echoed back to the chat route (never raw input).
  assert.deepEqual(data.filters, {
    concepts: [["iphone"]],
    category: "Electronics",
    condition: "used",
    location: "Dhaka",
    minPrice: 0,
    maxPrice: 30000,
    sort: "relevance",
  });

  // No seller / private fields anywhere in the API response.
  const serialized = JSON.stringify(data);
  assert.equal(/seller(Email|Id|Name)|vendor(Email|Id|Name)/i.test(serialized), false);
  assert.equal(/"(email|buyerEmail|sellerEmail|vendorEmail)"/i.test(serialized), false);
  assert.equal(serialized.includes("gmail.com"), false);
});

test("exact search: like-new furniture in Dhaka under 15,000 BDT returns only matching real listings", async () => {
  const { status, data } = await search({
    ...basePlan,
    category: "Furniture",
    condition: "like_new",
    location: "Dhaka",
    maxPrice: 15000,
  });

  assert.equal(status, 200);
  assert.equal(data.isShoppingQuery, true);
  assert.ok(data.listings.length >= 1);
  assert.ok(data.listings.length <= 6);
  assert.equal(data.alternatives.length, 0);
  assert.ok(data.totalExact >= data.listings.length);

  for (const listing of data.listings) {
    assertPublicListing(listing);
    assert.ok(listing.price <= 15000, `${listing.title} must be within budget`);
    assert.equal(listing.condition, "like_new");
    assert.equal(listing.conditionLabel, "Like New");
    assert.equal(listing.location, "Dhaka");
    assert.equal(listing.category, "Furniture");
  }
  assert.ok(
    data.listings.some((listing) => listing.title === "Solid Sheesham Study Desk"),
  );
});

test("synonym search: 'laptops' concept finds MacBook through alternative terms", async () => {
  const { status, data } = await search({
    ...basePlan,
    concepts: [{ terms: ["laptop", "macbook", "notebook"] }],
  });

  assert.equal(status, 200);
  assert.ok(data.listings.length >= 1);
  assert.ok(
    data.listings.some((listing) => listing.title === "Apple MacBook Air M1"),
  );
  data.listings.forEach((listing) => assertPublicListing(listing));
});

test("category browse: returns real categories with active counts and browse links", async () => {
  const { status, data } = await search({
    ...basePlan,
    intent: "category",
  });

  assert.equal(status, 200);
  assert.equal(data.intent, "category");
  assert.ok(data.listings.length > 0, "should show some current listings");
  assert.ok(data.listings.length <= 6);
  assert.ok(data.categories.length >= 1 && data.categories.length <= 4);

  for (const category of data.categories) {
    assert.equal(typeof category.name, "string");
    assert.ok(category.count > 0, `${category.name} should have active listings`);
    assert.equal(
      category.url,
      `/alllisting?category=${encodeURIComponent(category.name)}`,
    );
  }
});

test("no results at all: PlayStation 5 → no listings, no invented alternatives, real category suggestions", async () => {
  const { status, data } = await search({
    ...basePlan,
    concepts: [{ terms: ["playstation 5", "playstation", "ps5"] }],
  });

  assert.equal(status, 200);
  assert.equal(data.totalExact, 0);
  assert.equal(data.listings.length, 0);
  assert.equal(data.alternatives.length, 0);
  assert.ok(data.categories.length >= 1, "should suggest categories instead");
  assert.ok(data.categories.length <= 4);
  for (const category of data.categories) {
    assert.ok(category.count > 0);
  }
});

test("multi-constraint mismatch: new iPhone under 10,000 → alternative lists budget and condition mismatches", async () => {
  const { status, data } = await search({
    ...basePlan,
    concepts: [{ terms: ["iphone"] }],
    category: "Electronics",
    condition: "new",
    maxPrice: 10000,
  });

  assert.equal(status, 200);
  assert.equal(data.listings.length, 0);
  assert.equal(data.alternatives.length, 1);

  const [alt] = data.alternatives;
  assertPublicListing(alt, { alternative: true });
  assert.equal(alt.title, "iPhone 13 128GB (Midnight)");
  assert.ok(
    alt.mismatches.some((message) => message.includes("over your ৳10,000 budget")),
  );
  assert.ok(
    alt.mismatches.some((message) => message.includes("condition is Used, not New")),
  );
});

test("pricing intent: attaches the real iPhone 13 listing at ৳62,000", async () => {
  const { status, data } = await search({
    ...basePlan,
    intent: "pricing",
    concepts: [{ terms: ["iphone 13", "iphone"] }],
    category: "Electronics",
  });

  assert.equal(status, 200);
  assert.equal(data.intent, "pricing");
  assert.equal(data.isShoppingQuery, true);
  assert.ok(
    data.listings.some(
      (listing) =>
        listing.title === "iPhone 13 128GB (Midnight)" &&
        listing.price === 62000,
    ),
  );
});

test("FAQ / condition plans do not query or attach listings", async () => {
  const faq = await search({
    ...basePlan,
    intent: "faq",
    wantsListings: false,
  });
  assert.equal(faq.status, 200);
  assert.equal(faq.data.intent, "faq");
  assert.equal(faq.data.isShoppingQuery, false);
  assert.equal(faq.data.listings.length, 0);
  assert.equal(faq.data.alternatives.length, 0);
  assert.equal(faq.data.categories.length, 0);

  const condition = await search({
    ...basePlan,
    intent: "condition",
    wantsListings: false,
  });
  assert.equal(condition.status, 200);
  assert.equal(condition.data.intent, "condition");
  assert.equal(condition.data.isShoppingQuery, false);
  assert.equal(condition.data.listings.length, 0);
  assert.equal(condition.data.alternatives.length, 0);
});

test("category + location filter: only Furniture listings in Dhaka are returned", async () => {
  const { status, data } = await search({
    ...basePlan,
    category: "furniture",
    location: "dhaka",
  });

  assert.equal(status, 200);
  assert.ok(data.listings.length >= 1);
  for (const listing of data.listings) {
    assert.equal(listing.category, "Furniture");
    assert.equal(listing.location, "Dhaka");
  }
  // Planner values are normalized to canonical spellings.
  assert.equal(data.filters.category, "Furniture");
  assert.equal(data.filters.location, "Dhaka");
});

test("location alias: 'Chittagong' resolves to the real 'Chattogram' listings", async () => {
  const { status, data } = await search({
    ...basePlan,
    location: "Chittagong",
  });

  assert.equal(status, 200);
  assert.ok(data.listings.length >= 1);
  for (const listing of data.listings) {
    assert.equal(listing.location, "Chattogram");
  }
  assert.equal(data.filters.location, "Chattogram");
});

test("broad fallback: impossible price/condition/location still returns labelled alternatives (max 3)", async () => {
  const { status, data } = await search({
    ...basePlan,
    condition: "refurbished",
    location: "Sylhet",
    maxPrice: 5000,
  });

  assert.equal(status, 200);
  assert.equal(data.listings.length, 0);
  assert.ok(data.alternatives.length >= 1);
  assert.ok(data.alternatives.length <= 3);
  data.alternatives.forEach((alt) => assertPublicListing(alt, { alternative: true }));
});

test("untrusted plan values are clamped, escaped and whitelisted (no regex injection)", async () => {
  const { status, data } = await search({
    intent: "search",
    concepts: [{ terms: [".*", "(", "a", "buy"] }],
    category: "Not A Real Category",
    condition: "broken",
    location: "Dhaka",
    minPrice: -500,
    maxPrice: 1e15,
    sort: "evil",
    wantsListings: true,
  });

  assert.equal(status, 200);
  assert.equal(data.listings.length, 0, "'.*' must be matched literally, not as a regex");
  assert.equal(data.filters.category, "");
  assert.equal(data.filters.condition, "");
  assert.equal(data.filters.minPrice, 0);
  assert.equal(data.filters.maxPrice, 1_000_000_000);
  assert.equal(data.filters.sort, "relevance");

  const invalid = await search(null);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.code, "INVALID_PLAN");

  const arrayPlan = await search([]);
  assert.equal(arrayPlan.status, 400);
  assert.equal(arrayPlan.data.code, "INVALID_PLAN");
});
