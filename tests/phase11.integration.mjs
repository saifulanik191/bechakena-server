// ============================================================
// PHASE 11 — ADVANCED BACKEND SEARCH + AGGREGATION ANALYTICS TESTS
// Runs the real Express app and MongoDB aggregations against the
// workspace database: filter combinations, sorting, pagination and
// seller/admin analytics pipelines.
// ============================================================

import test, { after, before } from "node:test";
import assert from "node:assert/strict";

async function requestJson(url, options = {}) {
  const response = await fetch(url, options);
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

const getJson = (url) => requestJson(url);

let appServer;
let baseUrl;
let connectToMongoDB;
let closeMongoDB;
let collections;
let buildMonthKeys;
let getSellerAnalyticsData;
let getAdminAnalyticsData;

before(async () => {
  process.env.NODE_ENV = "production";
  const { default: app } = await import("../index.js");
  const db = await import("../src/config/db.js");
  connectToMongoDB = db.connectToMongoDB;
  closeMongoDB = db.closeMongoDB;
  collections = db.collections;

  const analytics = await import("../src/services/analyticsService.js");
  buildMonthKeys = analytics.buildMonthKeys;
  getSellerAnalyticsData = analytics.getSellerAnalyticsData;
  getAdminAnalyticsData = analytics.getAdminAnalyticsData;

  await connectToMongoDB();
  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  if (appServer) {
    appServer.closeAllConnections?.();
    await new Promise((resolve) => appServer.close(resolve));
  }
  if (closeMongoDB) await closeMongoDB();
});

const searchListings = (params = "") =>
  getJson(`${baseUrl}/listings/search${params ? `?${params}` : ""}`);

const isRevenueOrder = (order) =>
  ["confirmed", "accepted", "shipped", "delivered"].includes(order.status) &&
  !["refunded", "failed"].includes(order.paymentStatus || "unpaid");

// ============================================================
// ADVANCED PUBLIC SEARCH
// ============================================================

test("GET /listings/search returns a paginated backend response with facets", async () => {
  const { status, data } = await searchListings("page=1&limit=6");

  assert.equal(status, 200);
  assert.equal(data.success, true);
  assert.ok(Array.isArray(data.items));
  assert.ok(data.items.length <= 6);
  assert.ok(data.total > 10, "seed data should allow at least 2 pages");
  assert.ok(data.totalPages >= 2);
  assert.equal(data.page, 1);
  assert.equal(data.limit, 6);
  assert.equal(data.pagination.total, data.total);
  assert.equal(data.pagination.hasNextPage, true);
  assert.equal(data.pagination.hasPrevPage, false);
  assert.ok(Array.isArray(data.facets.categories));
  assert.ok(data.facets.categories.length > 0);
  assert.ok(Array.isArray(data.facets.locations));
  assert.ok(data.facets.locations.length > 0);

  // Only approved/public listings and canonical fields are returned.
  for (const item of data.items) {
    assert.equal(item.status, "approved");
    assert.equal(typeof item.title, "string");
    assert.equal(typeof item.price, "number");
    assert.equal(typeof item.views, "number");
  }
});

test("pagination pages are disjoint, cover the total and expose page 2+", async () => {
  const limit = 5;
  const first = await searchListings(`page=1&limit=${limit}`);
  const second = await searchListings(`page=2&limit=${limit}`);

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(first.data.items.length, limit);
  assert.ok(second.data.items.length > 0);
  assert.equal(second.data.pagination.page, 2);
  assert.equal(second.data.pagination.hasPrevPage, true);

  const firstIds = new Set(first.data.items.map((item) => item._id));
  for (const item of second.data.items) {
    assert.equal(firstIds.has(item._id), false, "page 2 must not repeat page 1");
  }

  const lastPage = first.data.totalPages;
  const last = await searchListings(`page=${lastPage}&limit=${limit}`);
  assert.equal(last.status, 200);
  assert.equal(last.data.pagination.hasNextPage, false);
  assert.ok(last.data.items.length >= 1);

  const covered = new Set([
    ...first.data.items.map((item) => item._id),
    ...second.data.items.map((item) => item._id),
  ]);
  assert.equal(covered.size, first.data.items.length + second.data.items.length);
});

test("search matches listing title or description and escapes regex characters", async () => {
  const byTitle = await searchListings("search=iPhone&limit=20");
  assert.equal(byTitle.status, 200);
  assert.ok(byTitle.data.items.length >= 1);
  for (const item of byTitle.data.items) {
    const haystack = `${item.title} ${item.description}`.toLowerCase();
    assert.ok(haystack.includes("iphone"));
  }

  const all = await searchListings("limit=1");
  // This phrase exists only in the generated description, not in titles.
  const descriptionPhrase = "verified BechaKena seller";
  const byDescription = await searchListings(
    `search=${encodeURIComponent(descriptionPhrase)}&limit=48`,
  );
  assert.equal(byDescription.status, 200);
  assert.ok(byDescription.data.total > 0);
  assert.ok(byDescription.data.total <= all.data.total);

  const descriptionRx = { $regex: descriptionPhrase, $options: "i" };
  const expectedDescriptionTotal = await collections.listings().countDocuments({
    status: { $in: ["approved", null, ""] },
    $or: [
      { title: descriptionRx },
      { name: descriptionRx },
      { description: descriptionRx },
    ],
  });
  assert.equal(byDescription.data.total, expectedDescriptionTotal);
  for (const item of byDescription.data.items) {
    assert.ok(item.description.toLowerCase().includes("verified bechakena seller"));
  }

  const literal = await searchListings("search=.*&limit=10");
  assert.equal(literal.status, 200);
  assert.equal(literal.data.total, 0, "regex metacharacters must be escaped");
});

test("filter combinations: category + condition + location + price range", async () => {
  const { status, data } = await searchListings(
    "category=Furniture&condition=like_new&location=Dhaka&minPrice=1000&maxPrice=15000&limit=20",
  );

  assert.equal(status, 200);
  assert.ok(data.total >= 1, "known seed combination should match");
  for (const item of data.items) {
    assert.equal(item.categoryName, "Furniture");
    assert.equal(item.condition, "like_new");
    assert.equal(item.location, "Dhaka");
    assert.ok(item.price >= 1000 && item.price <= 15000);
  }
  assert.equal(data.filters.category, "Furniture");
  assert.equal(data.filters.condition, "like_new");
  assert.equal(data.filters.location, "Dhaka");
  assert.equal(data.filters.minPrice, 1000);
  assert.equal(data.filters.maxPrice, 15000);
  assert.ok(
    data.items.some((item) => item.title === "Solid Sheesham Study Desk"),
  );
});

test("sorting: price low→high, high→low, popularity (views) and newest", async () => {
  const asc = await searchListings("sort=price_asc&limit=15");
  assert.equal(asc.status, 200);
  for (let i = 1; i < asc.data.items.length; i += 1) {
    assert.ok(
      asc.data.items[i - 1].price <= asc.data.items[i].price,
      "price_asc must be non-decreasing",
    );
  }

  const desc = await searchListings("sort=price_desc&limit=15");
  assert.equal(desc.status, 200);
  for (let i = 1; i < desc.data.items.length; i += 1) {
    assert.ok(
      desc.data.items[i - 1].price >= desc.data.items[i].price,
      "price_desc must be non-increasing",
    );
  }

  const popular = await searchListings("sort=popular&limit=15");
  assert.equal(popular.status, 200);
  for (let i = 1; i < popular.data.items.length; i += 1) {
    assert.ok(
      popular.data.items[i - 1].views >= popular.data.items[i].views,
      "popular must be sorted by views descending",
    );
  }
  assert.equal(popular.data.sort, "popular");

  const newest = await searchListings("sort=newest&limit=15");
  assert.equal(newest.status, 200);
  for (let i = 1; i < newest.data.items.length; i += 1) {
    const prev = new Date(newest.data.items[i - 1].createdAt).getTime();
    const curr = new Date(newest.data.items[i].createdAt).getTime();
    assert.ok(prev >= curr, "newest must be sorted by createdAt descending");
  }

  // URL-style aliases stay supported.
  const alias = await searchListings("sort=price-desc&limit=5");
  assert.equal(alias.status, 200);
  assert.equal(alias.data.sort, "price_desc");
});

test("combined search + filters + sort + pagination", async () => {
  const { status, data } = await searchListings(
    "category=Electronics&condition=used&location=Dhaka&minPrice=1000&maxPrice=100000&sort=price_desc&page=1&limit=2",
  );

  assert.equal(status, 200);
  assert.ok(data.total >= data.items.length);
  assert.ok(data.items.length <= 2);
  for (const item of data.items) {
    assert.equal(item.categoryName, "Electronics");
    assert.equal(item.condition, "used");
    assert.equal(item.location, "Dhaka");
    assert.ok(item.price >= 1000 && item.price <= 100000);
  }
  if (data.items.length === 2) {
    assert.ok(data.items[0].price >= data.items[1].price);
  }
});

test("legacy GET /listings stays array-compatible and supports advanced params", async () => {
  const legacy = await getJson(
    `${baseUrl}/listings?sort=price_asc&category=Fashion`,
  );
  assert.equal(legacy.status, 200);
  assert.ok(Array.isArray(legacy.data), "legacy array shape must be preserved");
  for (let i = 1; i < legacy.data.length; i += 1) {
    assert.ok(legacy.data[i - 1].price <= legacy.data[i].price);
  }

  const paged = await getJson(`${baseUrl}/listings?sort=price_asc&page=1&limit=5`);
  assert.equal(paged.status, 200);
  assert.equal(Array.isArray(paged.data), false);
  assert.equal(paged.data.pagination.limit, 5);
  assert.equal(paged.data.sort, "price_asc");

  const alias = await getJson(`${baseUrl}/menu-items/search?limit=3&sort=popular`);
  assert.equal(alias.status, 200);
  assert.equal(alias.data.items.length, 3);
  assert.equal(alias.data.sort, "popular");
});

test("invalid search filters, sort and pagination return 400", async () => {
  for (const query of [
    "sort=not-a-sort",
    "condition=broken",
    "minPrice=-1",
    "maxPrice=abc",
    "minPrice=500&maxPrice=100",
    "page=0",
    "page=abc",
    "limit=0",
    "limit=999",
  ]) {
    const { status, data } = await searchListings(query);
    assert.equal(status, 400, `${query} should be rejected`);
    assert.equal(typeof data.message, "string");
  }
});

// ============================================================
// SELLER AGGREGATION ANALYTICS
// ============================================================

test("seller analytics aggregation matches direct MongoDB data", async () => {
  const seller = await collections
    .users()
    .findOne({ role: { $in: ["seller", "vendor"] } });
  assert.ok(seller, "a seller account is required for analytics tests");

  const analytics = await getSellerAnalyticsData({
    id: String(seller._id),
    email: seller.email,
    name: seller.name,
  });

  const sellerMatch = {
    $or: [
      { sellerId: seller._id },
      { vendorId: seller._id },
      { sellerEmail: seller.email },
      { vendorEmail: seller.email },
    ],
  };
  const [listings, orders] = await Promise.all([
    collections.listings().find(sellerMatch).toArray(),
    collections.orders().find(sellerMatch).toArray(),
  ]);

  assert.equal(analytics.summary.totalListings, listings.length);
  assert.equal(
    analytics.summary.activeListings,
    listings.filter((l) => (l.status || "approved") === "approved").length,
  );
  assert.equal(analytics.summary.totalOrders, orders.length);

  const expectedRevenue = orders
    .filter(isRevenueOrder)
    .reduce((sum, order) => sum + (Number(order.amount ?? order.total) || 0), 0);
  assert.equal(analytics.summary.revenue, expectedRevenue);

  // Listing status distribution sums to total listings and each bucket matches.
  const statusSum = analytics.listingStatusDistribution.reduce(
    (sum, row) => sum + row.count,
    0,
  );
  assert.equal(statusSum, listings.length);
  for (const row of analytics.listingStatusDistribution) {
    const directCount = listings.filter(
      (l) => (l.status || "approved") === row.status,
    ).length;
    assert.equal(row.count, directCount);
    assert.equal(row.value, directCount);
  }

  const orderStatusSum = analytics.orderStatusDistribution.reduce(
    (sum, row) => sum + row.count,
    0,
  );
  assert.equal(orderStatusSum, orders.length);

  // 12 zero-filled monthly buckets; revenue trend totals match summary.
  assert.equal(analytics.monthlyRevenueTrends.length, 12);
  const trendRevenue = analytics.monthlyRevenueTrends.reduce(
    (sum, row) => sum + row.revenue,
    0,
  );
  assert.equal(trendRevenue, analytics.summary.revenue);

  assert.ok(Array.isArray(analytics.topListings));
  assert.ok(analytics.topListings.length <= 5);
  for (let i = 1; i < analytics.topListings.length; i += 1) {
    assert.ok(
      analytics.topListings[i - 1].views >= analytics.topListings[i].views,
    );
  }
});

// ============================================================
// ADMIN AGGREGATION ANALYTICS
// ============================================================

test("admin analytics aggregation matches direct MongoDB data", async () => {
  const analytics = await getAdminAnalyticsData();

  const [orders, listingTotal, apps, pendingApps] = await Promise.all([
    collections.orders().find({}).toArray(),
    collections.listings().countDocuments(),
    collections.sellerApplications().find({}).toArray(),
    collections
      .sellerApplications()
      .countDocuments({ status: "pending" }),
  ]);

  assert.equal(analytics.summary.totalOrders, orders.length);
  assert.equal(analytics.summary.totalListings, listingTotal);

  const expectedRevenue = orders
    .filter(isRevenueOrder)
    .reduce((sum, order) => sum + (Number(order.amount ?? order.total) || 0), 0);
  assert.equal(analytics.summary.revenue, expectedRevenue);

  // Total listing distribution covers every listing exactly once.
  const distributionSum = analytics.listingDistribution.reduce(
    (sum, row) => sum + row.count,
    0,
  );
  assert.equal(distributionSum, listingTotal);

  // Popular categories are non-empty, sorted by listings then views desc.
  assert.ok(analytics.popularCategories.length > 0);
  for (let i = 1; i < analytics.popularCategories.length; i += 1) {
    const prev = analytics.popularCategories[i - 1];
    const curr = analytics.popularCategories[i];
    assert.ok(
      prev.listings > curr.listings ||
        (prev.listings === curr.listings && prev.views >= curr.views),
    );
  }
  for (const row of analytics.popularCategories) {
    assert.ok(row.listings > 0);
    assert.equal(typeof row.name, "string");
    assert.ok(row.name.length > 0);
  }

  // 12 monthly order buckets; totals cover orders inside the 12-month window.
  assert.equal(analytics.monthlyOrderTrends.length, 12);
  const windowStart = buildMonthKeys(12)[0].start;
  const ordersInWindow = orders.filter(
    (order) => new Date(order.createdAt) >= windowStart,
  );
  assert.equal(
    analytics.monthlyOrderTrends.reduce((sum, row) => sum + row.orders, 0),
    ordersInWindow.length,
  );
  assert.equal(
    analytics.monthlyOrderTrends.reduce((sum, row) => sum + row.revenue, 0),
    ordersInWindow
      .filter(isRevenueOrder)
      .reduce((sum, order) => sum + (Number(order.amount ?? order.total) || 0), 0),
  );

  // 12 seller approval buckets; reviewed approvals/rejections match direct data.
  assert.equal(analytics.sellerApprovalTrends.length, 12);
  const reviewedInWindow = apps.filter(
    (app) =>
      ["approved", "rejected"].includes(app.status) &&
      app.reviewedAt &&
      new Date(app.reviewedAt) >= windowStart,
  );
  assert.equal(
    analytics.sellerApprovalTrends.reduce((sum, row) => sum + row.approved, 0),
    reviewedInWindow.filter((app) => app.status === "approved").length,
  );
  assert.equal(
    analytics.sellerApprovalTrends.reduce((sum, row) => sum + row.rejected, 0),
    reviewedInWindow.filter((app) => app.status === "rejected").length,
  );
  assert.equal(analytics.pendingSellerApplications, pendingApps);
});

test("analytics endpoints require authentication", async () => {
  const sellerRes = await getJson(`${baseUrl}/seller/analytics`);
  assert.equal(sellerRes.status, 401);

  const adminRes = await getJson(`${baseUrl}/admin/analytics`);
  assert.equal(adminRes.status, 401);

  const fakeToken = await getJson(`${baseUrl}/admin/analytics`, {
    headers: { Authorization: "Bearer not-a-real-token" },
  });
  assert.equal(fakeToken.status, 401);
});
