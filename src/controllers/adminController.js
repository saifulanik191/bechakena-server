import { collections } from "../config/db.js";
import { ApiError } from "../middleware/error.js";
import {
  findLatestApplicationForUser,
  serializeApplication,
  syncSellerApplications,
} from "../models/sellerApplications.js";
import {
  findUserById,
  normalizeRole,
  serializeAdminUser,
} from "../models/users.js";
import { serializeOrder } from "../models/orders.js";
import { serializeListing } from "../models/listings.js";
import { cleanString, escapeRegex, toObjectId } from "../utils/helpers.js";
import { APPLICATION_STATUSES } from "../models/schemas.js";
import { getAdminAnalyticsData } from "../services/analyticsService.js";

const SELLER_ROLES = ["seller", "vendor"];
const MONTH_LABELS = [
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

const roundMoney = (value) =>
  Math.round((Number(value) || 0) * 100) / 100;

// Seller accounts with pending status (fail-closed new sellers + explicit pending).
const pendingSellerConditions = () => [
  { sellerStatus: "pending" },
  { role: "seller", sellerStatus: { $in: [null, ""] } },
];

// ---------- GET /admin/users ----------
export const getUsers = async (req, res) => {
  const { search, role, sellerStatus, banned } = req.query;
  const filter = {};

  const roleFilterMap = {
    user: ["user", "customer"],
    customer: ["user", "customer"],
    seller: ["seller", "vendor"],
    vendor: ["seller", "vendor"],
    admin: ["admin"],
  };

  if (role) {
    if (!roleFilterMap[role]) throw new ApiError(400, "Invalid role filter.");
    filter.role = { $in: roleFilterMap[role] };
  }

  if (sellerStatus) {
    if (!APPLICATION_STATUSES.includes(sellerStatus)) {
      throw new ApiError(400, "Invalid sellerStatus filter.");
    }

    const statusConditions = [{ sellerStatus }];
    if (sellerStatus === "approved") {
      statusConditions.push({
        role: "vendor",
        sellerStatus: { $in: [null, ""] },
      });
    }
    if (sellerStatus === "pending") {
      statusConditions.push({
        role: "seller",
        sellerStatus: { $in: [null, ""] },
      });
    }

    filter.$and = [
      ...(filter.$and || []),
      {
        role: { $in: SELLER_ROLES },
        $or: statusConditions,
      },
    ];
  }

  if (banned === "true") {
    filter.banned = true;
  } else if (banned === "false") {
    filter.banned = { $ne: true };
  }

  if (search) {
    const rx = { $regex: escapeRegex(String(search)), $options: "i" };
    filter.$or = [{ name: rx }, { email: rx }];
  }

  const users = await collections
    .users()
    .find(filter)
    .sort({ createdAt: -1 })
    .toArray();

  res.send(users.map(serializeAdminUser));
};

// ---------- GET /admin/users/:id ----------
export const getUserDetail = async (req, res) => {
  const userId = toObjectId(req.params.id);
  if (!userId) throw new ApiError(404, "User not found.");

  const user = await findUserById(userId);
  if (!user) throw new ApiError(404, "User not found.");

  const buyerConditions = [{ buyerId: userId }, { customerId: userId }];
  const sellerConditions = [{ sellerId: userId }, { vendorId: userId }];
  if (user.email) {
    buyerConditions.push(
      { buyerEmail: user.email },
      { customerEmail: user.email },
    );
    sellerConditions.push(
      { sellerEmail: user.email },
      { vendorEmail: user.email },
    );
  }

  const [listingCount, buyerAgg, sellerAgg, buyerOrders, sellerOrders, reviewCount, latestApplication] =
    await Promise.all([
      collections.listings().countDocuments({
        $or: [{ sellerId: userId }, { vendorId: userId }],
      }),
      collections
        .orders()
        .aggregate([
          { $match: { $or: buyerConditions } },
          {
            $group: {
              _id: null,
              orders: { $sum: 1 },
              totalSpent: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $in: ["$status", ["confirmed", "accepted", "shipped", "delivered"]] },
                        { $ne: ["$paymentStatus", "refunded"] },
                        { $ne: ["$paymentStatus", "failed"] },
                      ],
                    },
                    { $ifNull: ["$amount", 0] },
                    0,
                  ],
                },
              },
            },
          },
        ])
        .toArray(),
      collections
        .orders()
        .aggregate([
          { $match: { $or: sellerConditions } },
          {
            $group: {
              _id: null,
              orders: { $sum: 1 },
              totalEarned: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $in: ["$status", ["confirmed", "accepted", "shipped", "delivered"]] },
                        { $ne: ["$paymentStatus", "refunded"] },
                        { $ne: ["$paymentStatus", "failed"] },
                      ],
                    },
                    { $ifNull: ["$amount", 0] },
                    0,
                  ],
                },
              },
            },
          },
        ])
        .toArray(),
      collections
        .orders()
        .find({ $or: buyerConditions })
        .sort({ createdAt: -1 })
        .limit(5)
        .toArray(),
      collections
        .orders()
        .find({ $or: sellerConditions })
        .sort({ createdAt: -1 })
        .limit(5)
        .toArray(),
      collections.reviews().countDocuments({ buyerId: userId }),
      findLatestApplicationForUser(userId),
    ]);

  const buyerStats = buyerAgg[0] || { orders: 0, totalSpent: 0 };
  const sellerStats = sellerAgg[0] || { orders: 0, totalEarned: 0 };

  res.send({
    user: serializeAdminUser(user),
    sellerApplication: serializeApplication(latestApplication),
    stats: {
      listings: listingCount,
      ordersAsBuyer: buyerStats.orders,
      totalSpent: roundMoney(buyerStats.totalSpent),
      ordersAsSeller: sellerStats.orders,
      totalEarned: roundMoney(sellerStats.totalEarned),
      reviews: reviewCount,
    },
    recentOrders: buyerOrders.map(serializeOrder),
    recentSellerOrders: sellerOrders.map(serializeOrder),
  });
};

// ---------- PATCH /admin/users/:id/ban ----------
export const banUser = async (req, res) => {
  const targetId = toObjectId(req.params.id);
  if (!targetId) throw new ApiError(404, "User not found.");

  const existing = await findUserById(targetId);
  if (!existing) throw new ApiError(404, "User not found.");

  if (String(existing._id) === String(req.user.id)) {
    throw new ApiError(400, "You cannot ban your own admin account.");
  }

  if (normalizeRole(existing.role) === "admin") {
    throw new ApiError(403, "Admin accounts cannot be banned.");
  }

  const { banned, reason } = req.body || {};
  if (typeof banned !== "boolean") {
    throw new ApiError(400, "banned must be a boolean.");
  }

  const cleanReason = cleanString(reason ?? "", { max: 300 });
  if (cleanReason === null) {
    throw new ApiError(400, "Ban reason is too long (max 300 characters).");
  }

  const now = new Date();
  const updates = banned
    ? {
        banned: true,
        bannedAt: now,
        bannedBy: String(req.user.id),
        banReason: cleanReason,
        updatedAt: now,
      }
    : {
        banned: false,
        bannedAt: null,
        bannedBy: null,
        banReason: "",
        updatedAt: now,
      };

  await collections.users().updateOne({ _id: targetId }, { $set: updates });
  const updated = await findUserById(targetId);

  res.send({
    success: true,
    message: banned
      ? `${updated.name || updated.email || "User"} has been banned.`
      : `${updated.name || updated.email || "User"} has been unbanned.`,
    user: serializeAdminUser(updated),
  });
};

// ---------- PATCH /admin/users/:id/promote ----------
export const promoteUser = async (req, res) => {
  const targetId = toObjectId(req.params.id);
  if (!targetId) throw new ApiError(404, "User not found.");

  const existing = await findUserById(targetId);
  if (!existing) throw new ApiError(404, "User not found.");

  const role = normalizeRole(existing.role);
  if (role === "admin") {
    throw new ApiError(403, "Admin accounts cannot be promoted to sellers.");
  }
  if (role === "seller") {
    throw new ApiError(409, "This user is already a seller.");
  }

  const requestedStatus = req.body?.sellerStatus ?? "approved";
  if (!["approved", "pending"].includes(requestedStatus)) {
    throw new ApiError(
      400,
      "sellerStatus must be either approved or pending when promoting a user.",
    );
  }

  const now = new Date();
  const reviewerId = toObjectId(req.user.id);
  const userUpdates = {
    role: "seller",
    sellerStatus: requestedStatus,
    sellerAppliedAt: existing.sellerAppliedAt || now,
    sellerReviewedAt: now,
    sellerReviewedBy: String(req.user.id),
    updatedAt: now,
  };
  if (requestedStatus === "approved") userUpdates.sellerApprovedAt = now;

  await collections.users().updateOne({ _id: targetId }, { $set: userUpdates });

  const applicationUpdates = {
    status: requestedStatus,
    updatedAt: now,
    reviewedAt: now,
  };
  if (reviewerId) applicationUpdates.reviewedBy = reviewerId;

  const latest = await findLatestApplicationForUser(targetId);
  let application;
  if (latest) {
    await collections
      .sellerApplications()
      .updateOne({ _id: latest._id }, { $set: applicationUpdates });
    application = { ...latest, ...applicationUpdates };
  } else {
    const doc = {
      applicantId: targetId,
      applicantName: existing.name || "",
      applicantEmail: existing.email || "",
      businessName: existing.businessName || "",
      businessDescription: existing.businessDescription || "",
      documentUrl: existing.documentUrl || existing.sellerDocumentUrl || "",
      documentType: existing.documentType || "",
      documentName: existing.documentName || "",
      note: existing.sellerApplicationNote || "",
      status: requestedStatus,
      createdAt: existing.sellerAppliedAt || now,
      ...applicationUpdates,
    };
    const result = await collections.sellerApplications().insertOne(doc);
    application = { ...doc, _id: result.insertedId };
  }

  const updated = await findUserById(targetId);

  res.send({
    success: true,
    message:
      requestedStatus === "approved"
        ? `${updated.name || updated.email || "User"} has been promoted to an approved seller.`
        : `${updated.name || updated.email || "User"} has been promoted to a pending seller.`,
    user: serializeAdminUser(updated),
    application: serializeApplication(application),
  });
};

const reviewSellerApplication = async ({
  targetUser,
  sellerStatus,
  adminId,
}) => {
  const now = new Date();
  const reviewerOid = toObjectId(adminId);

  const updates = {
    role: "seller",
    sellerStatus,
    sellerReviewedAt: now,
    sellerReviewedBy: String(adminId || ""),
    updatedAt: now,
  };
  if (sellerStatus === "approved") updates.sellerApprovedAt = now;

  await collections
    .users()
    .updateOne({ _id: targetUser._id }, { $set: updates });

  const appUpdates = {
    status: sellerStatus,
    updatedAt: now,
    reviewedAt: now,
  };
  if (reviewerOid) appUpdates.reviewedBy = reviewerOid;

  const latest = await findLatestApplicationForUser(targetUser._id);

  if (latest) {
    await collections
      .sellerApplications()
      .updateOne({ _id: latest._id }, { $set: appUpdates });
    return { ...latest, ...appUpdates };
  }

  const application = {
    applicantId: targetUser._id,
    applicantName: targetUser.name || "",
    applicantEmail: targetUser.email || "",
    businessName: targetUser.businessName || "",
    businessDescription: targetUser.businessDescription || "",
    documentUrl:
      targetUser.documentUrl || targetUser.sellerDocumentUrl || "",
    documentType: targetUser.documentType || "",
    documentName: targetUser.documentName || "",
    note: targetUser.sellerApplicationNote || "",
    status: sellerStatus,
    createdAt: targetUser.sellerAppliedAt || targetUser.createdAt || now,
    ...appUpdates,
  };
  const result = await collections
    .sellerApplications()
    .insertOne(application);
  return { ...application, _id: result.insertedId };
};

// ---------- PATCH /admin/users/:id/seller-status ----------
export const updateUserSellerStatus = async (req, res) => {
  const targetId = toObjectId(req.params.id);
  if (!targetId) throw new ApiError(404, "User not found.");

  const { sellerStatus } = req.body || {};
  if (!["approved", "rejected"].includes(sellerStatus)) {
    throw new ApiError(
      400,
      "sellerStatus must be either approved or rejected.",
    );
  }

  const existing = await findUserById(targetId);
  if (!existing) throw new ApiError(404, "User not found.");

  if (normalizeRole(existing.role) !== "seller") {
    throw new ApiError(400, "This user is not a seller applicant.");
  }

  const application = await reviewSellerApplication({
    targetUser: existing,
    sellerStatus,
    adminId: req.user.id,
  });

  res.send({
    success: true,
    message:
      sellerStatus === "approved"
        ? "Seller approved successfully."
        : "Seller application rejected.",
    user: {
      id: String(existing._id),
      name: existing.name || "",
      email: existing.email || "",
      role: "seller",
      sellerStatus,
    },
    application: serializeApplication(application),
  });
};

// ---------- GET /admin/seller-applications ----------
export const getSellerApplications = async (req, res) => {
  const { status } = req.query;
  const filter = {};

  if (status) {
    if (!APPLICATION_STATUSES.includes(status)) {
      throw new ApiError(400, "Invalid status filter.");
    }
    filter.status = status;
  }

  await syncSellerApplications();

  const applications = await collections
    .sellerApplications()
    .find(filter)
    .sort({ createdAt: -1 })
    .toArray();

  res.send(applications.map(serializeApplication));
};

// ---------- PATCH /admin/seller-applications/:id/status ----------
export const updateSellerApplicationStatus = async (req, res) => {
  const appId = toObjectId(req.params.id);
  if (!appId) throw new ApiError(404, "Application not found.");

  const { status } = req.body || {};
  if (!["approved", "rejected"].includes(status)) {
    throw new ApiError(400, "status must be either approved or rejected.");
  }

  const application = await collections
    .sellerApplications()
    .findOne({ _id: appId });
  if (!application) throw new ApiError(404, "Application not found.");

  const targetUser = await findUserById(application.applicantId);
  if (!targetUser) throw new ApiError(404, "Applicant account not found.");

  if (normalizeRole(targetUser.role) !== "seller") {
    throw new ApiError(400, "This user is not a seller applicant.");
  }

  const updatedApplication = await reviewSellerApplication({
    targetUser,
    sellerStatus: status,
    adminId: req.user.id,
  });

  res.send({
    success: true,
    message:
      status === "approved"
        ? "Seller application approved."
        : "Seller application rejected.",
    application: serializeApplication(updatedApplication),
    user: {
      id: String(targetUser._id),
      name: targetUser.name || "",
      email: targetUser.email || "",
      role: "seller",
      sellerStatus: status,
    },
  });
};

// ---------- GET /admin/sellers ----------
const sellerRecordMatch = (seller) => {
  const conditions = [{ sellerId: seller._id }, { vendorId: seller._id }];
  if (seller.email) {
    conditions.push(
      { sellerEmail: seller.email },
      { vendorEmail: seller.email },
    );
  }
  return { $or: conditions };
};

const findSellerOr404 = async (rawId) => {
  const sellerId = toObjectId(rawId);
  if (!sellerId) throw new ApiError(404, "Seller not found.");

  const seller = await findUserById(sellerId);
  if (!seller || normalizeRole(seller.role) !== "seller") {
    throw new ApiError(404, "Seller not found.");
  }
  return seller;
};

const computeSellerStats = async (seller) => {
  const match = sellerRecordMatch(seller);
  const [listingRows, salesRows] = await Promise.all([
    collections
      .listings()
      .aggregate([
        { $match: match },
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            approved: {
              $sum: { $cond: [{ $eq: ["$status", "approved"] }, 1, 0] },
            },
            pending: {
              $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
            },
            rejected: {
              $sum: { $cond: [{ $eq: ["$status", "rejected"] }, 1, 0] },
            },
          },
        },
      ])
      .toArray(),
    collections
      .orders()
      .aggregate([
        { $match: match },
        {
          $group: {
            _id: null,
            ordersCount: { $sum: 1 },
            pendingOrders: {
              $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
            },
            salesCount: {
              $sum: { $cond: [{ $in: ["$status", ["confirmed", "accepted", "shipped", "delivered"]] }, 1, 0] },
            },
            salesTotal: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $in: ["$status", ["confirmed", "accepted", "shipped", "delivered"]] },
                      { $ne: ["$paymentStatus", "refunded"] },
                      { $ne: ["$paymentStatus", "failed"] },
                    ],
                  },
                  { $ifNull: ["$amount", 0] },
                  0,
                ],
              },
            },
          },
        },
      ])
      .toArray(),
  ]);

  const listing = listingRows[0] || {};
  const sales = salesRows[0] || {};

  return {
    listingsCount: listing.total || 0,
    approvedListingsCount: listing.approved || 0,
    pendingListingsCount: listing.pending || 0,
    rejectedListingsCount: listing.rejected || 0,
    ordersCount: sales.ordersCount || 0,
    pendingOrdersCount: sales.pendingOrders || 0,
    salesCount: sales.salesCount || 0,
    salesTotal: roundMoney(sales.salesTotal),
  };
};

export const getSellers = async (req, res) => {
  const { search, suspended } = req.query;
  const status = req.query.sellerStatus ?? req.query.status;
  const conditions = [{ role: { $in: SELLER_ROLES } }];

  if (status) {
    if (!APPLICATION_STATUSES.includes(status)) {
      throw new ApiError(400, "Invalid seller status filter.");
    }
    if (status === "pending") {
      conditions.push({ $or: pendingSellerConditions() });
    } else if (status === "approved") {
      conditions.push({
        $or: [
          { sellerStatus: "approved" },
          { role: "vendor", sellerStatus: { $in: [null, ""] } },
        ],
      });
    } else {
      conditions.push({ sellerStatus: "rejected" });
    }
  }

  if (suspended === "true") {
    conditions.push({ sellerSuspended: true });
  } else if (suspended === "false") {
    conditions.push({ sellerSuspended: { $ne: true } });
  }

  if (search) {
    const rx = { $regex: escapeRegex(String(search)), $options: "i" };
    conditions.push({ $or: [{ name: rx }, { email: rx }] });
  }

  await syncSellerApplications();

  const sellers = await collections
    .users()
    .find({ $and: conditions })
    .sort({ createdAt: -1 })
    .toArray();

  if (sellers.length === 0) {
    res.send([]);
    return;
  }

  const sellerIds = sellers.map((seller) => seller._id);
  const idMatch = {
    $or: [
      { sellerId: { $in: sellerIds } },
      { vendorId: { $in: sellerIds } },
    ],
  };

  const [listingRows, salesRows] = await Promise.all([
    collections
      .listings()
      .aggregate([
        { $match: idMatch },
        {
          $group: {
            _id: { $ifNull: ["$sellerId", "$vendorId"] },
            total: { $sum: 1 },
            approved: {
              $sum: { $cond: [{ $eq: ["$status", "approved"] }, 1, 0] },
            },
            pending: {
              $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
            },
          },
        },
      ])
      .toArray(),
    collections
      .orders()
      .aggregate([
        { $match: idMatch },
        {
          $group: {
            _id: { $ifNull: ["$sellerId", "$vendorId"] },
            ordersCount: { $sum: 1 },
            salesCount: {
              $sum: { $cond: [{ $in: ["$status", ["confirmed", "accepted", "shipped", "delivered"]] }, 1, 0] },
            },
            salesTotal: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $in: ["$status", ["confirmed", "accepted", "shipped", "delivered"]] },
                      { $ne: ["$paymentStatus", "refunded"] },
                      { $ne: ["$paymentStatus", "failed"] },
                    ],
                  },
                  { $ifNull: ["$amount", 0] },
                  0,
                ],
              },
            },
          },
        },
      ])
      .toArray(),
  ]);

  const listingMap = new Map(
    listingRows.map((row) => [String(row._id), row]),
  );
  const salesMap = new Map(salesRows.map((row) => [String(row._id), row]));

  res.send(
    sellers.map((seller) => {
      const id = String(seller._id);
      const listing = listingMap.get(id) || {};
      const sales = salesMap.get(id) || {};

      return {
        ...serializeAdminUser(seller),
        listingsCount: listing.total || 0,
        approvedListingsCount: listing.approved || 0,
        pendingListingsCount: listing.pending || 0,
        ordersCount: sales.ordersCount || 0,
        salesCount: sales.salesCount || 0,
        salesTotal: roundMoney(sales.salesTotal),
      };
    }),
  );
};

// ---------- GET /admin/sellers/:id ----------
export const getSellerDetail = async (req, res) => {
  const seller = await findSellerOr404(req.params.id);
  await syncSellerApplications();

  const [stats, latestApplication] = await Promise.all([
    computeSellerStats(seller),
    findLatestApplicationForUser(seller._id),
  ]);

  res.send({
    seller: serializeAdminUser(seller),
    stats,
    application: serializeApplication(latestApplication),
  });
};

// ---------- GET /admin/sellers/:id/listings ----------
export const getSellerListings = async (req, res) => {
  const seller = await findSellerOr404(req.params.id);

  const listings = await collections
    .listings()
    .find(sellerRecordMatch(seller))
    .sort({ createdAt: -1 })
    .toArray();

  res.send(listings.map(serializeListing));
};

// ---------- GET /admin/sellers/:id/sales ----------
export const getSellerSales = async (req, res) => {
  const seller = await findSellerOr404(req.params.id);

  const orders = await collections
    .orders()
    .find(sellerRecordMatch(seller))
    .sort({ createdAt: -1 })
    .toArray();

  res.send(orders.map(serializeOrder));
};

// ---------- PATCH /admin/sellers/:id/suspend ----------
export const suspendSeller = async (req, res) => {
  const seller = await findSellerOr404(req.params.id);
  const { suspended, reason } = req.body || {};

  if (typeof suspended !== "boolean") {
    throw new ApiError(400, "suspended must be a boolean.");
  }

  const cleanReason = cleanString(reason ?? "", { max: 300 });
  if (cleanReason === null) {
    throw new ApiError(400, "Suspension reason is too long (max 300 characters).");
  }

  const now = new Date();
  const updates = suspended
    ? {
        sellerSuspended: true,
        sellerSuspendedAt: now,
        sellerSuspendedBy: String(req.user.id),
        sellerSuspensionReason: cleanReason,
        updatedAt: now,
      }
    : {
        sellerSuspended: false,
        sellerSuspendedAt: null,
        sellerSuspendedBy: null,
        sellerSuspensionReason: "",
        updatedAt: now,
      };

  await collections
    .users()
    .updateOne({ _id: seller._id }, { $set: updates });
  const updated = await findUserById(seller._id);

  res.send({
    success: true,
    message: suspended
      ? `${updated.name || updated.email || "Seller"} has been suspended.`
      : `${updated.name || updated.email || "Seller"} has been reinstated.`,
    seller: serializeAdminUser(updated),
  });
};

// ---------- GET /admin/stats ----------
const buildMonthKeys = (months = 12) => {
  const now = new Date();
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
};

const buildMonthlyTrends = async (months = 12) => {
  const keys = buildMonthKeys(months);
  const start = keys[0].start;
  const dateGroup = { $dateToString: { format: "%Y-%m", date: "$createdAt" } };
  const revenueExpr = {
    $cond: [
      {
        $and: [
          { $in: ["$status", ["confirmed", "accepted", "shipped", "delivered"]] },
          { $ne: ["$paymentStatus", "refunded"] },
          { $ne: ["$paymentStatus", "failed"] },
        ],
      },
      { $ifNull: ["$amount", 0] },
      0,
    ],
  };

  const [userRows, listingRows, orderRows, paymentRows] =
    await Promise.all([
      collections
        .users()
        .aggregate([
          { $match: { createdAt: { $gte: start } } },
          { $group: { _id: dateGroup, count: { $sum: 1 } } },
        ])
        .toArray(),
      collections
        .listings()
        .aggregate([
          { $match: { createdAt: { $gte: start } } },
          { $group: { _id: dateGroup, count: { $sum: 1 } } },
        ])
        .toArray(),
      collections
        .orders()
        .aggregate([
          { $match: { createdAt: { $gte: start } } },
          {
            $group: {
              _id: dateGroup,
              orders: { $sum: 1 },
              revenue: { $sum: revenueExpr },
            },
          },
        ])
        .toArray(),
      collections
        .payments()
        .aggregate([
          { $match: { createdAt: { $gte: start } } },
          {
            $group: {
              _id: dateGroup,
              count: { $sum: 1 },
              volume: {
                $sum: {
                  $cond: [
                    { $eq: ["$status", "succeeded"] },
                    { $ifNull: ["$amount", 0] },
                    0,
                  ],
                },
              },
            },
          },
        ])
        .toArray(),
    ]);

  const usersMap = new Map(userRows.map((row) => [row._id, row.count]));
  const listingsMap = new Map(
    listingRows.map((row) => [row._id, row.count]),
  );
  const ordersMap = new Map(orderRows.map((row) => [row._id, row]));
  const paymentsMap = new Map(paymentRows.map((row) => [row._id, row]));

  return keys.map(({ month, label }) => {
    const order = ordersMap.get(month);
    const payment = paymentsMap.get(month);
    return {
      month,
      label,
      users: usersMap.get(month) || 0,
      listings: listingsMap.get(month) || 0,
      orders: order?.orders || 0,
      revenue: roundMoney(order?.revenue || 0),
      transactions: payment?.count || 0,
      paymentVolumeCents: payment?.volume || 0,
    };
  });
};

export const getAdminStats = async (req, res) => {
  const pendingSellerFilter = {
    role: { $in: SELLER_ROLES },
    $or: pendingSellerConditions(),
  };

  const [
    totalUsers,
    totalVendors,
    totalCustomers,
    totalAdmins,
    approvedSellers,
    pendingSellers,
    rejectedSellers,
    bannedUsers,
    totalItems,
    pendingItems,
    itemsByStatus,
    totalTransactions,
    paymentAgg,
    totalOrders,
    pendingOrders,
    acceptedOrders,
    revenueAgg,
    pendingRefunds,
    ordersByStatus,
    totalReviews,
    totalCategories,
    suspendedSellers,
    monthlyTrends,
  ] = await Promise.all([
    collections.users().countDocuments(),
    collections
      .users()
      .countDocuments({ role: { $in: SELLER_ROLES } }),
    collections
      .users()
      .countDocuments({ role: { $in: ["user", "customer"] } }),
    collections.users().countDocuments({ role: "admin" }),
    collections.users().countDocuments({
      role: { $in: SELLER_ROLES },
      $or: [
        { sellerStatus: "approved" },
        { role: "vendor", sellerStatus: { $in: [null, ""] } },
      ],
    }),
    collections.users().countDocuments(pendingSellerFilter),
    collections.users().countDocuments({
      role: { $in: SELLER_ROLES },
      sellerStatus: "rejected",
    }),
    collections.users().countDocuments({ banned: true }),
    collections.listings().countDocuments(),
    collections.listings().countDocuments({ status: "pending" }),
    collections
      .listings()
      .aggregate([
        {
          $group: {
            _id: { $ifNull: ["$status", "approved"] },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray(),
    collections.payments().countDocuments(),
    collections
      .payments()
      .aggregate([
        {
          $group: {
            _id: null,
            succeeded: {
              $sum: { $cond: [{ $eq: ["$status", "succeeded"] }, 1, 0] },
            },
            volume: {
              $sum: {
                $cond: [
                  { $eq: ["$status", "succeeded"] },
                  { $ifNull: ["$amount", 0] },
                  0,
                ],
              },
            },
          },
        },
      ])
      .toArray(),
    collections.orders().countDocuments(),
    collections.orders().countDocuments({ status: "pending" }),
    collections
      .orders()
      .countDocuments({ status: { $in: ["confirmed", "accepted", "shipped", "delivered"] } }),
    collections
      .orders()
      .aggregate([
        {
          $match: {
            status: { $in: ["confirmed", "accepted", "shipped", "delivered"] },
            paymentStatus: { $nin: ["refunded", "failed"] },
          },
        },
        {
          $group: {
            _id: null,
            total: { $sum: { $ifNull: ["$amount", 0] } },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray(),
    collections.orders().countDocuments({ refundStatus: "requested" }),
    collections
      .orders()
      .aggregate([
        {
          $group: {
            _id: { $ifNull: ["$status", "pending"] },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray(),
    collections.reviews().countDocuments(),
    collections.categories().countDocuments(),
    collections
      .users()
      .countDocuments({ role: { $in: SELLER_ROLES }, sellerSuspended: true }),
    buildMonthlyTrends(12),
  ]);

  const payments = paymentAgg[0] || { succeeded: 0, volume: 0 };
  const revenue = revenueAgg[0] || { total: 0, count: 0 };
  // Phase 11 analytics are computed with dedicated MongoDB aggregation
  // pipelines and also exposed at GET /admin/analytics.
  const analytics = await getAdminAnalyticsData();

  res.send({
    totalUsers,
    totalVendors,
    totalCustomers,
    totalAdmins,
    totalItems,
    pendingItems,
    totalTransactions,
    itemsByStatus: itemsByStatus.map((row) => ({
      status: row._id || "approved",
      count: row.count,
    })),
    // Extended marketplace overview metrics
    totalSellers: totalVendors,
    totalBuyers: totalCustomers,
    totalListings: totalItems,
    approvedSellers,
    pendingSellers,
    rejectedSellers,
    bannedUsers,
    totalOrders,
    pendingOrders,
    acceptedOrders,
    totalRevenue: roundMoney(revenue.total),
    revenueOrders: revenue.count,
    pendingRefunds,
    totalReviews,
    totalCategories,
    suspendedSellers,
    succeededPayments: payments.succeeded,
    failedPayments: Math.max(0, totalTransactions - payments.succeeded),
    subscriptionRevenueCents: payments.volume,
    ordersByStatus: ordersByStatus.map((row) => ({
      status: row._id || "pending",
      count: row.count,
    })),
    monthlyTrends,
    // Phase 11 backend aggregation analytics
    popularCategories: analytics.popularCategories,
    listingDistribution: analytics.listingDistribution,
    monthlyOrderTrends: analytics.monthlyOrderTrends,
    sellerApprovalTrends: analytics.sellerApprovalTrends,
    pendingSellerApplications: analytics.pendingSellerApplications,
    platformRevenue: analytics.summary.revenue,
    averageOrderValue: analytics.summary.averageOrderValue,
  });
};
