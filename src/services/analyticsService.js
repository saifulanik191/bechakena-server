// ============================================================
// PHASE 11 — MONGODB AGGREGATION ANALYTICS
// Seller + admin analytics are computed entirely in MongoDB with
// aggregation pipelines ($match, $group, $project, $lookup, $sort).
// The controllers only add friendly empty-month rows and JSON shape.
// ============================================================

import { collections } from "../config/db.js";
import { syncSellerApplications } from "../models/sellerApplications.js";
import { toObjectId } from "../utils/helpers.js";

export const REVENUE_ORDER_STATUSES = [
  "confirmed",
  "accepted",
  "shipped",
  "delivered",
];

export const MONTH_LABELS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const roundMoney = (value) => Math.round((Number(value) || 0) * 100) / 100;
const toNumber = (value) => Number(value) || 0;

// An order contributes to revenue when it was accepted/confirmed/shipped/
// delivered AND its payment was not refunded or failed. Older documents may
// not have paymentStatus, so missing counts as not-refunded.
const IS_REVENUE_ORDER = {
  $and: [
    { $in: ["$status", REVENUE_ORDER_STATUSES] },
    {
      $not: [
        {
          $in: [
            { $ifNull: ["$paymentStatus", "unpaid"] },
            ["refunded", "failed"],
          ],
        },
      ],
    },
  ],
};

const ORDER_AMOUNT = {
  $ifNull: ["$amount", { $ifNull: ["$total", 0] }],
};

const REVENUE_SUM = {
  $cond: [IS_REVENUE_ORDER, ORDER_AMOUNT, 0],
};

const REVENUE_ORDER_COUNT = {
  $cond: [IS_REVENUE_ORDER, 1, 0],
};

const sumWhen = (expression) => ({ $sum: { $cond: [expression, 1, 0] } });

// Last N calendar months in UTC, oldest first.
export function buildMonthKeys(months = 12, now = new Date()) {
  const keys = [];
  for (let i = months - 1; i >= 0; i -= 1) {
    const date = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1),
    );
    keys.push({
      month: `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`,
      label: `${MONTH_LABELS[date.getUTCMonth()]} ${String(date.getUTCFullYear()).slice(-2)}`,
      start: date,
    });
  }
  return keys;
}

const toStatusChart = (rows) =>
  rows.map((row) => {
    const status = row._id || row.status || "approved";
    const count = toNumber(row.count);
    return { status, name: status, count, value: count, views: toNumber(row.views) };
  });

// Seller rows can be linked by ObjectId and/or email (legacy aliases included).
export function buildSellerMatch(user) {
  const conditions = [];
  const sellerId = toObjectId(user?.id || user?._id || user?.sub);
  if (sellerId) {
    conditions.push({ sellerId }, { vendorId: sellerId });
  }
  const email = typeof user?.email === "string" ? user.email.trim() : "";
  if (email) {
    conditions.push({ sellerEmail: email }, { vendorEmail: email });
  }
  return conditions.length > 0 ? { $or: conditions } : { _id: { $exists: false } };
}

const sellerSummaryPipeline = (sellerMatch) => [
  { $match: sellerMatch },
  {
    $group: {
      _id: null,
      totalListings: { $sum: 1 },
      totalViews: { $sum: { $ifNull: ["$views", 0] } },
      approvedListings: sumWhen({
        $eq: [{ $ifNull: ["$status", "approved"] }, "approved"],
      }),
      pendingListings: sumWhen({ $eq: ["$status", "pending"] }),
      rejectedListings: sumWhen({ $eq: ["$status", "rejected"] }),
      inactiveListings: sumWhen({ $eq: ["$status", "inactive"] }),
    },
  },
  {
    $project: {
      _id: 0,
      totalListings: 1,
      totalViews: 1,
      approvedListings: 1,
      pendingListings: 1,
      rejectedListings: 1,
      inactiveListings: 1,
    },
  },
];

const sellerOrderSummaryPipeline = (sellerMatch) => [
  { $match: sellerMatch },
  {
    $group: {
      _id: null,
      totalOrders: { $sum: 1 },
      pendingOrders: sumWhen({ $eq: ["$status", "pending"] }),
      confirmedOrders: sumWhen({ $eq: ["$status", "confirmed"] }),
      acceptedOrders: sumWhen({ $eq: ["$status", "accepted"] }),
      shippedOrders: sumWhen({ $eq: ["$status", "shipped"] }),
      deliveredOrders: sumWhen({ $eq: ["$status", "delivered"] }),
      rejectedOrders: sumWhen({ $eq: ["$status", "rejected"] }),
      cancelledOrders: sumWhen({ $eq: ["$status", "cancelled"] }),
      revenue: { $sum: REVENUE_SUM },
      revenueOrders: { $sum: REVENUE_ORDER_COUNT },
      pendingRefunds: sumWhen({ $eq: ["$refundStatus", "requested"] }),
    },
  },
  {
    $project: {
      _id: 0,
      totalOrders: 1,
      pendingOrders: 1,
      confirmedOrders: 1,
      acceptedOrders: 1,
      shippedOrders: 1,
      deliveredOrders: 1,
      rejectedOrders: 1,
      cancelledOrders: 1,
      revenueOrders: 1,
      pendingRefunds: 1,
      revenue: { $round: ["$revenue", 2] },
      averageOrderValue: {
        $cond: [
          { $gt: ["$revenueOrders", 0] },
          { $round: [{ $divide: ["$revenue", "$revenueOrders"] }, 2] },
          0,
        ],
      },
    },
  },
];

const sellerListingStatusPipeline = (sellerMatch) => [
  { $match: sellerMatch },
  {
    $group: {
      _id: { $ifNull: ["$status", "approved"] },
      count: { $sum: 1 },
      views: { $sum: { $ifNull: ["$views", 0] } },
    },
  },
  {
    $project: {
      _id: 0,
      status: "$_id",
      count: 1,
      views: 1,
    },
  },
  { $sort: { count: -1, status: 1 } },
];

const sellerOrderStatusPipeline = (sellerMatch) => [
  { $match: sellerMatch },
  {
    $group: {
      _id: { $ifNull: ["$status", "pending"] },
      count: { $sum: 1 },
    },
  },
  {
    $project: {
      _id: 0,
      status: "$_id",
      count: 1,
    },
  },
  { $sort: { count: -1, status: 1 } },
];

const sellerMonthlyRevenuePipeline = (sellerMatch, start) => [
  { $match: sellerMatch },
  { $match: { createdAt: { $gte: start } } },
  {
    $group: {
      _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
      orders: { $sum: 1 },
      paidOrders: sumWhen({ $eq: ["$paymentStatus", "paid"] }),
      revenue: { $sum: REVENUE_SUM },
    },
  },
  { $sort: { _id: 1 } },
  {
    $project: {
      _id: 0,
      month: "$_id",
      orders: 1,
      paidOrders: 1,
      revenue: { $round: ["$revenue", 2] },
    },
  },
];

// Top listings with their order/revenue totals joined via $lookup.
const sellerTopListingsPipeline = (sellerMatch) => [
  { $match: sellerMatch },
  { $sort: { views: -1, createdAt: -1 } },
  { $limit: 5 },
  {
    $lookup: {
      from: "orders",
      let: { listingId: "$_id" },
      pipeline: [
        { $match: { $expr: { $eq: ["$listingId", "$$listingId"] } } },
        {
          $group: {
            _id: null,
            orders: { $sum: 1 },
            revenue: { $sum: REVENUE_SUM },
          },
        },
        {
          $project: {
            _id: 0,
            orders: 1,
            revenue: { $round: ["$revenue", 2] },
          },
        },
      ],
      as: "orderStats",
    },
  },
  {
    $project: {
      _id: 0,
      id: { $toString: "$_id" },
      title: { $ifNull: ["$title", { $ifNull: ["$name", "Untitled listing"] }] },
      price: { $ifNull: ["$price", 0] },
      views: { $ifNull: ["$views", 0] },
      status: { $ifNull: ["$status", "approved"] },
      image: {
        $ifNull: [
          { $arrayElemAt: [{ $ifNull: ["$images", []] }, 0] },
          { $ifNull: ["$imageUrl", ""] },
        ],
      },
      orders: {
        $ifNull: [{ $arrayElemAt: ["$orderStats.orders", 0] }, 0],
      },
      revenue: {
        $round: [
          { $ifNull: [{ $arrayElemAt: ["$orderStats.revenue", 0] }, 0] },
          2,
        ],
      },
    },
  },
  { $sort: { views: -1, title: 1 } },
];

// ---------- SELLER ANALYTICS (GET /seller/analytics) ----------
export async function getSellerAnalyticsData(user) {
  const sellerMatch = buildSellerMatch(user);
  const keys = buildMonthKeys(12);
  const start = keys[0].start;

  const [
    listingSummaryRows,
    orderSummaryRows,
    listingStatusRows,
    orderStatusRows,
    monthlyRows,
    topListings,
  ] = await Promise.all([
    collections.listings().aggregate(sellerSummaryPipeline(sellerMatch)).toArray(),
    collections.orders().aggregate(sellerOrderSummaryPipeline(sellerMatch)).toArray(),
    collections
      .listings()
      .aggregate(sellerListingStatusPipeline(sellerMatch))
      .toArray(),
    collections
      .orders()
      .aggregate(sellerOrderStatusPipeline(sellerMatch))
      .toArray(),
    collections
      .orders()
      .aggregate(sellerMonthlyRevenuePipeline(sellerMatch, start))
      .toArray(),
    collections
      .listings()
      .aggregate(sellerTopListingsPipeline(sellerMatch))
      .toArray(),
  ]);

  const listingSummary = listingSummaryRows[0] || {};
  const orderSummary = orderSummaryRows[0] || {};
  const monthlyMap = new Map(monthlyRows.map((row) => [row.month, row]));

  const summary = {
    totalListings: toNumber(listingSummary.totalListings),
    activeListings: toNumber(listingSummary.approvedListings),
    approvedListings: toNumber(listingSummary.approvedListings),
    pendingListings: toNumber(listingSummary.pendingListings),
    rejectedListings: toNumber(listingSummary.rejectedListings),
    inactiveListings: toNumber(listingSummary.inactiveListings),
    totalViews: toNumber(listingSummary.totalViews),
    totalOrders: toNumber(orderSummary.totalOrders),
    pendingOrders: toNumber(orderSummary.pendingOrders),
    confirmedOrders: toNumber(orderSummary.confirmedOrders),
    acceptedOrders: toNumber(orderSummary.acceptedOrders),
    shippedOrders: toNumber(orderSummary.shippedOrders),
    deliveredOrders: toNumber(orderSummary.deliveredOrders),
    rejectedOrders: toNumber(orderSummary.rejectedOrders),
    cancelledOrders: toNumber(orderSummary.cancelledOrders),
    revenueOrders: toNumber(orderSummary.revenueOrders),
    pendingRefunds: toNumber(orderSummary.pendingRefunds),
    revenue: roundMoney(orderSummary.revenue),
    averageOrderValue: roundMoney(orderSummary.averageOrderValue),
  };

  const monthlyRevenueTrends = keys.map(({ month, label }) => {
    const row = monthlyMap.get(month);
    return {
      month,
      label,
      orders: toNumber(row?.orders),
      paidOrders: toNumber(row?.paidOrders),
      revenue: roundMoney(row?.revenue),
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    seller: {
      id: String(user?.id || user?._id || user?.sub || ""),
      name: user?.name || "",
      email: user?.email || "",
    },
    summary,
    listingStatusDistribution: toStatusChart(listingStatusRows),
    orderStatusDistribution: toStatusChart(orderStatusRows),
    monthlyRevenueTrends,
    topListings,
  };
}

// ---------- ADMIN ANALYTICS (GET /admin/analytics) ----------
const adminOrderSummaryPipeline = () => [
  {
    $group: {
      _id: null,
      totalOrders: { $sum: 1 },
      totalOrderValue: { $sum: ORDER_AMOUNT },
      revenue: { $sum: REVENUE_SUM },
      revenueOrders: { $sum: REVENUE_ORDER_COUNT },
      pendingOrders: sumWhen({ $eq: ["$status", "pending"] }),
      confirmedOrders: sumWhen({ $eq: ["$status", "confirmed"] }),
      acceptedOrders: sumWhen({ $eq: ["$status", "accepted"] }),
      shippedOrders: sumWhen({ $eq: ["$status", "shipped"] }),
      deliveredOrders: sumWhen({ $eq: ["$status", "delivered"] }),
      rejectedOrders: sumWhen({ $eq: ["$status", "rejected"] }),
      cancelledOrders: sumWhen({ $eq: ["$status", "cancelled"] }),
      pendingRefunds: sumWhen({ $eq: ["$refundStatus", "requested"] }),
    },
  },
  {
    $project: {
      _id: 0,
      totalOrders: 1,
      totalOrderValue: { $round: ["$totalOrderValue", 2] },
      revenue: { $round: ["$revenue", 2] },
      revenueOrders: 1,
      pendingOrders: 1,
      confirmedOrders: 1,
      acceptedOrders: 1,
      shippedOrders: 1,
      deliveredOrders: 1,
      rejectedOrders: 1,
      cancelledOrders: 1,
      pendingRefunds: 1,
      averageOrderValue: {
        $cond: [
          { $gt: ["$revenueOrders", 0] },
          { $round: [{ $divide: ["$revenue", "$revenueOrders"] }, 2] },
          0,
        ],
      },
    },
  },
];

const adminMonthlyOrdersPipeline = (start) => [
  { $match: { createdAt: { $gte: start } } },
  {
    $group: {
      _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
      orders: { $sum: 1 },
      revenue: { $sum: REVENUE_SUM },
      delivered: sumWhen({ $eq: ["$status", "delivered"] }),
      cancelled: sumWhen({ $eq: ["$status", "cancelled"] }),
      pending: sumWhen({ $eq: ["$status", "pending"] }),
    },
  },
  { $sort: { _id: 1 } },
  {
    $project: {
      _id: 0,
      month: "$_id",
      orders: 1,
      delivered: 1,
      cancelled: 1,
      pending: 1,
      revenue: { $round: ["$revenue", 2] },
    },
  },
];

// Popular categories by listed items/views, with category metadata joined
// from the categories collection through $lookup.
const adminPopularCategoriesPipeline = () => [
  {
    $match: {
      $or: [
        { status: { $in: ["approved", null, ""] } },
        { status: { $exists: false } },
      ],
    },
  },
  {
    $group: {
      _id: {
        categoryId: "$categoryId",
        categoryName: { $ifNull: ["$categoryName", "$category"] },
      },
      listings: { $sum: 1 },
      views: { $sum: { $ifNull: ["$views", 0] } },
      averagePrice: { $avg: { $ifNull: ["$price", 0] } },
    },
  },
  {
    $lookup: {
      from: "categories",
      localField: "_id.categoryId",
      foreignField: "_id",
      as: "category",
    },
  },
  { $unwind: { path: "$category", preserveNullAndEmptyArrays: true } },
  {
    $project: {
      _id: 0,
      categoryId: {
        $cond: [
          { $ne: [{ $ifNull: ["$_id.categoryId", null] }, null] },
          { $toString: "$_id.categoryId" },
          "",
        ],
      },
      name: {
        $ifNull: [
          "$category.name",
          { $ifNull: ["$_id.categoryName", "Uncategorized"] },
        ],
      },
      listings: 1,
      views: 1,
      averagePrice: { $round: ["$averagePrice", 2] },
      icon: { $ifNull: ["$category.icon", ""] },
      image: { $ifNull: ["$category.image", ""] },
    },
  },
  { $sort: { listings: -1, views: -1, name: 1 } },
  { $limit: 8 },
];

const adminListingDistributionPipeline = () => [
  {
    $group: {
      _id: { $ifNull: ["$status", "approved"] },
      count: { $sum: 1 },
      views: { $sum: { $ifNull: ["$views", 0] } },
    },
  },
  { $sort: { count: -1, _id: 1 } },
  {
    $project: {
      _id: 0,
      status: "$_id",
      count: 1,
      views: 1,
    },
  },
];

const adminPendingApplicationsPipeline = () => [
  { $match: { status: "pending" } },
  { $group: { _id: null, count: { $sum: 1 } } },
  { $project: { _id: 0, count: 1 } },
];

const adminApplicationsByMonthPipeline = (start) => [
  { $match: { createdAt: { $gte: start } } },
  {
    $group: {
      _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
      applications: { $sum: 1 },
    },
  },
  { $sort: { _id: 1 } },
  { $project: { _id: 0, month: "$_id", applications: 1 } },
];

const adminReviewsByMonthPipeline = (start) => [
  {
    $match: {
      reviewedAt: { $gte: start },
      status: { $in: ["approved", "rejected"] },
    },
  },
  {
    $group: {
      _id: { $dateToString: { format: "%Y-%m", date: "$reviewedAt" } },
      approved: sumWhen({ $eq: ["$status", "approved"] }),
      rejected: sumWhen({ $eq: ["$status", "rejected"] }),
    },
  },
  { $sort: { _id: 1 } },
  { $project: { _id: 0, month: "$_id", approved: 1, rejected: 1 } },
];

export async function getAdminAnalyticsData() {
  // Ensure every seller account (including pending ones) has an application
  // document so pending counts and approval trends include them.
  await syncSellerApplications();

  const keys = buildMonthKeys(12);
  const start = keys[0].start;

  const [
    orderSummaryRows,
    monthlyOrderRows,
    popularCategories,
    listingDistributionRows,
    pendingApplicationRows,
    applicationRows,
    reviewRows,
  ] = await Promise.all([
    collections.orders().aggregate(adminOrderSummaryPipeline()).toArray(),
    collections.orders().aggregate(adminMonthlyOrdersPipeline(start)).toArray(),
    collections
      .listings()
      .aggregate(adminPopularCategoriesPipeline())
      .toArray(),
    collections
      .listings()
      .aggregate(adminListingDistributionPipeline())
      .toArray(),
    collections
      .sellerApplications()
      .aggregate(adminPendingApplicationsPipeline())
      .toArray(),
    collections
      .sellerApplications()
      .aggregate(adminApplicationsByMonthPipeline(start))
      .toArray(),
    collections
      .sellerApplications()
      .aggregate(adminReviewsByMonthPipeline(start))
      .toArray(),
  ]);

  const orderSummary = orderSummaryRows[0] || {};
  const orderMonthMap = new Map(monthlyOrderRows.map((row) => [row.month, row]));
  const applicationMap = new Map(
    applicationRows.map((row) => [row.month, row.applications]),
  );
  const reviewMap = new Map(reviewRows.map((row) => [row.month, row]));

  const monthlyOrderTrends = keys.map(({ month, label }) => {
    const row = orderMonthMap.get(month);
    return {
      month,
      label,
      orders: toNumber(row?.orders),
      delivered: toNumber(row?.delivered),
      cancelled: toNumber(row?.cancelled),
      pending: toNumber(row?.pending),
      revenue: roundMoney(row?.revenue),
    };
  });

  const sellerApprovalTrends = keys.map(({ month, label }) => {
    const review = reviewMap.get(month);
    return {
      month,
      label,
      applications: toNumber(applicationMap.get(month)),
      approved: toNumber(review?.approved),
      rejected: toNumber(review?.rejected),
    };
  });

  const listingDistribution = toStatusChart(listingDistributionRows);
  const totalListings = listingDistribution.reduce(
    (sum, row) => sum + row.count,
    0,
  );

  return {
    generatedAt: new Date().toISOString(),
    summary: {
      totalOrders: toNumber(orderSummary.totalOrders),
      totalOrderValue: roundMoney(orderSummary.totalOrderValue),
      revenue: roundMoney(orderSummary.revenue),
      revenueOrders: toNumber(orderSummary.revenueOrders),
      averageOrderValue: roundMoney(orderSummary.averageOrderValue),
      pendingOrders: toNumber(orderSummary.pendingOrders),
      confirmedOrders: toNumber(orderSummary.confirmedOrders),
      acceptedOrders: toNumber(orderSummary.acceptedOrders),
      shippedOrders: toNumber(orderSummary.shippedOrders),
      deliveredOrders: toNumber(orderSummary.deliveredOrders),
      rejectedOrders: toNumber(orderSummary.rejectedOrders),
      cancelledOrders: toNumber(orderSummary.cancelledOrders),
      pendingRefunds: toNumber(orderSummary.pendingRefunds),
      totalListings,
    },
    monthlyOrderTrends,
    popularCategories,
    listingDistribution,
    pendingSellerApplications: toNumber(pendingApplicationRows[0]?.count),
    sellerApprovalTrends,
  };
}
