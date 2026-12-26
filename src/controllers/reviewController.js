import { collections } from "../config/db.js";
import { ApiError } from "../middleware/error.js";
import { isPubliclyVisibleListing } from "../models/listings.js";
import { isOrderOwnedByBuyer } from "../models/orders.js";
import { serializeReview } from "../models/reviews.js";
import { escapeRegex, cleanString, toObjectId } from "../utils/helpers.js";

const parseRating = (value) => {
  const rating = Number(value);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return null;
  return rating;
};

const REVIEW_EXISTS_MESSAGE = "You have already reviewed this order.";

const listingSnapshot = (listing, fallbackTitle = "", fallbackImage = "") => {
  const images = Array.isArray(listing?.images) ? listing.images : [];
  return {
    listingTitle:
      listing?.title || listing?.name || fallbackTitle || "",
    listingImage:
      images[0] || listing?.imageUrl || fallbackImage || "",
  };
};

// ---------- GET /reviews/mine (buyer's own reviews; identity from token) ----------
export const getMyReviews = async (req, res) => {
  const buyerId = toObjectId(req.user.id);
  if (!buyerId) throw new ApiError(400, "Invalid account id.");

  const reviews = await collections
    .reviews()
    .find({ buyerId })
    .sort({ createdAt: -1 })
    .toArray();

  if (reviews.length === 0) {
    res.send([]);
    return;
  }

  const listingIds = [
    ...new Set(
      reviews
        .map((review) => (review.listingId ? String(review.listingId) : ""))
        .filter(Boolean),
    ),
  ]
    .map(toObjectId)
    .filter(Boolean);
  const orderIds = [
    ...new Set(
      reviews
        .map((review) => (review.orderId ? String(review.orderId) : ""))
        .filter(Boolean),
    ),
  ]
    .map(toObjectId)
    .filter(Boolean);

  const [listings, orders] = await Promise.all([
    listingIds.length
      ? collections
          .listings()
          .find({ _id: { $in: listingIds } })
          .toArray()
      : [],
    orderIds.length
      ? collections
          .orders()
          .find({ _id: { $in: orderIds } })
          .toArray()
      : [],
  ]);

  const listingMap = new Map(listings.map((doc) => [String(doc._id), doc]));
  const orderMap = new Map(orders.map((doc) => [String(doc._id), doc]));

  res.send(
    reviews.map((review) => {
      const serialized = serializeReview(review, { includePrivate: true });
      const listing = listingMap.get(serialized.listingId);
      const order = orderMap.get(serialized.orderId);
      const fallback = listingSnapshot(listing, review.listingTitle, review.listingImage);

      return {
        ...serialized,
        listingTitle: fallback.listingTitle,
        listingImage: fallback.listingImage,
        listingAvailable: Boolean(
          listing && isPubliclyVisibleListing(listing),
        ),
        orderStatus: order?.status || "",
        orderAmount: order ? Number(order.amount ?? order.total) || 0 : 0,
      };
    }),
  );
};

// ---------- POST /reviews (delivered orders only, one review per order) ----------
export const createReviewForOrder = async (req, res) => {
  const orderId = toObjectId(req.body?.orderId);
  if (!orderId) throw new ApiError(400, "A valid order is required.");

  const rating = parseRating(req.body?.rating);
  if (rating === null) {
    throw new ApiError(400, "Rating must be a whole number from 1 to 5.");
  }

  const comment = cleanString(req.body?.comment ?? "", { max: 1000 });
  if (comment === null) throw new ApiError(400, "Comment is too long.");

  const order = await collections.orders().findOne({ _id: orderId });
  // Never reveal another buyer's order.
  if (!order || !isOrderOwnedByBuyer(order, req.user)) {
    throw new ApiError(404, "Order not found.");
  }

  if (order.status !== "delivered") {
    throw new ApiError(
      403,
      "You can only review orders that have been delivered.",
      { code: "ORDER_NOT_DELIVERED" },
    );
  }

  const buyerId = toObjectId(req.user.id);
  if (!buyerId) throw new ApiError(500, "Invalid authenticated account id.");

  const listingId = toObjectId(order.listingId || order.itemId);
  const sellerId = toObjectId(order.sellerId || order.vendorId);
  if (!listingId || !sellerId) {
    throw new ApiError(409, "This order can't be reviewed right now.");
  }

  const existing = await collections.reviews().findOne({
    $or: [{ orderId: order._id }, { listingId, buyerId }],
  });
  if (existing) {
    throw new ApiError(409, REVIEW_EXISTS_MESSAGE, { code: "REVIEW_EXISTS" });
  }

  const listing = await collections.listings().findOne({ _id: listingId });
  const snapshot = listingSnapshot(
    listing,
    order.listingTitle || order.itemName || "",
    order.listingImage || order.itemImage || "",
  );

  const now = new Date();
  const review = {
    listingId,
    sellerId,
    buyerId,
    orderId: order._id,
    rating,
    comment,
    buyerName: req.user.name || order.buyerName || "",
    buyerEmail: req.user.email || order.buyerEmail || "",
    listingTitle: snapshot.listingTitle,
    listingImage: snapshot.listingImage,
    createdAt: now,
    updatedAt: now,
  };

  let result;
  try {
    result = await collections.reviews().insertOne(review);
  } catch (error) {
    if (error?.code === 11000) {
      throw new ApiError(409, REVIEW_EXISTS_MESSAGE, { code: "REVIEW_EXISTS" });
    }
    throw error;
  }

  res.status(201).send({
    success: true,
    message: "Review submitted.",
    review: serializeReview(
      { ...review, _id: result.insertedId },
      { includePrivate: true },
    ),
  });
};

// ---------- GET /listings/:listingId/reviews and /menu-items/:listingId/reviews ----------
export const getListingReviews = async (req, res) => {
  const listingId = toObjectId(req.params.listingId ?? req.params.id);
  if (!listingId) throw new ApiError(404, "Listing not found");

  const listing = await collections
    .listings()
    .findOne({ _id: listingId }, { projection: { _id: 1 } });
  if (!listing) throw new ApiError(404, "Listing not found");

  const reviews = await collections
    .reviews()
    .find({ listingId })
    .sort({ createdAt: -1 })
    .toArray();

  const average =
    reviews.length > 0
      ? reviews.reduce((sum, r) => sum + Number(r.rating || 0), 0) /
        reviews.length
      : 0;

  res.send({
    reviews: reviews.map((r) => serializeReview(r)),
    count: reviews.length,
    averageRating: Math.round(average * 10) / 10,
  });
};

// ---------- POST /listings/:listingId/reviews (verified buyer only) ----------
export const createReview = async (req, res) => {
  const listingId = toObjectId(req.params.listingId ?? req.params.id);
  if (!listingId) throw new ApiError(404, "Listing not found");

  const rating = parseRating(req.body?.rating);
  if (rating === null) {
    throw new ApiError(400, "Rating must be a whole number from 1 to 5.");
  }

  const comment = cleanString(req.body?.comment ?? "", { max: 1000 });
  if (comment === null) throw new ApiError(400, "Comment is too long.");

  const listing = await collections.listings().findOne({ _id: listingId });
  if (!listing) throw new ApiError(404, "Listing not found");

  const buyerId = toObjectId(req.user.id);
  if (!buyerId) throw new ApiError(500, "Invalid authenticated account id.");

  if (String(listing.sellerId || "") === String(buyerId)) {
    throw new ApiError(403, "You can't review your own listing.");
  }

  // Verified purchase: buyer must have a DELIVERED order for this listing.
  const order = await collections
    .orders()
    .findOne(
      { listingId, buyerId, status: "delivered" },
      { sort: { deliveredAt: -1, createdAt: -1 } },
    );
  if (!order) {
    throw new ApiError(
      403,
      "Only buyers with a delivered order can review this listing.",
      { code: "ORDER_NOT_DELIVERED" },
    );
  }

  const existing = await collections.reviews().findOne({
    $or: [{ listingId, buyerId }, { orderId: order._id }],
  });
  if (existing) {
    throw new ApiError(409, REVIEW_EXISTS_MESSAGE, { code: "REVIEW_EXISTS" });
  }

  const sellerId =
    toObjectId(listing.sellerId) || toObjectId(listing.vendorId);
  if (!sellerId) throw new ApiError(409, "Listing seller is unavailable.");

  const snapshot = listingSnapshot(
    listing,
    order.listingTitle || order.itemName || "",
    order.listingImage || order.itemImage || "",
  );
  const now = new Date();
  const review = {
    listingId,
    sellerId,
    buyerId,
    orderId: order._id,
    rating,
    comment,
    buyerName: req.user.name || order.buyerName || "",
    buyerEmail: req.user.email || order.buyerEmail || "",
    listingTitle: snapshot.listingTitle,
    listingImage: snapshot.listingImage,
    createdAt: now,
    updatedAt: now,
  };

  let result;
  try {
    result = await collections.reviews().insertOne(review);
  } catch (error) {
    if (error?.code === 11000) {
      throw new ApiError(409, REVIEW_EXISTS_MESSAGE, { code: "REVIEW_EXISTS" });
    }
    throw error;
  }

  res.status(201).send({
    success: true,
    message: "Review submitted.",
    review: serializeReview(
      { ...review, _id: result.insertedId },
      { includePrivate: true },
    ),
  });
};

// ---------- PUT /reviews/:id (owner only) ----------
export const updateReview = async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw new ApiError(404, "Review not found");

  const review = await collections.reviews().findOne({ _id });
  if (!review) throw new ApiError(404, "Review not found");

  if (String(review.buyerId) !== String(req.user.id)) {
    // Never reveal that another buyer's review exists.
    throw new ApiError(404, "Review not found");
  }

  const updates = {};
  if (req.body?.rating !== undefined) {
    const rating = parseRating(req.body.rating);
    if (rating === null) {
      throw new ApiError(400, "Rating must be a whole number from 1 to 5.");
    }
    updates.rating = rating;
  }
  if (req.body?.comment !== undefined) {
    const comment = cleanString(req.body.comment, { max: 1000 });
    if (comment === null) throw new ApiError(400, "Comment is too long.");
    updates.comment = comment;
  }

  if (Object.keys(updates).length === 0) {
    throw new ApiError(400, "No valid fields to update.");
  }

  updates.updatedAt = new Date();

  await collections.reviews().updateOne({ _id }, { $set: updates });

  res.send({
    success: true,
    review: serializeReview(
      { ...review, ...updates },
      { includePrivate: true },
    ),
  });
};

// ---------- DELETE /reviews/:id (owner or admin) ----------
export const deleteReview = async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw new ApiError(404, "Review not found");

  const review = await collections.reviews().findOne({ _id });
  if (!review) throw new ApiError(404, "Review not found");

  const isAdmin = req.user.role === "admin";
  if (!isAdmin && String(review.buyerId) !== String(req.user.id)) {
    // Never reveal that another buyer's review exists.
    throw new ApiError(404, "Review not found");
  }

  const result = await collections.reviews().deleteOne({ _id });
  res.send({ success: true, result });
};

// ---------- GET /admin/reviews ----------
export const getAdminReviews = async (req, res) => {
  const { listingId, sellerId, search, rating, sort } = req.query;
  const filter = {};

  if (listingId) {
    const oid = toObjectId(listingId);
    if (!oid) throw new ApiError(400, "Invalid listingId filter.");
    filter.listingId = oid;
  }

  if (sellerId) {
    const oid = toObjectId(sellerId);
    if (!oid) throw new ApiError(400, "Invalid sellerId filter.");
    filter.sellerId = oid;
  }

  if (rating) {
    const parsed = parseRating(rating);
    if (parsed === null) {
      throw new ApiError(
        400,
        "Rating filter must be a whole number from 1 to 5.",
      );
    }
    filter.rating = parsed;
  }

  if (search) {
    const raw = String(search).trim();
    const rx = { $regex: escapeRegex(raw), $options: "i" };
    const searchOr = [
      { comment: rx },
      { buyerName: rx },
      { buyerEmail: rx },
    ];
    const oid = toObjectId(raw);
    if (oid) searchOr.push({ _id: oid }, { listingId: oid }, { buyerId: oid });
    filter.$or = searchOr;
  }

  let sortSpec = { createdAt: -1 };
  if (sort === "oldest") sortSpec = { createdAt: 1 };
  else if (sort === "rating_desc") sortSpec = { rating: -1, createdAt: -1 };
  else if (sort === "rating_asc") sortSpec = { rating: 1, createdAt: -1 };

  const reviews = await collections
    .reviews()
    .find(filter)
    .sort(sortSpec)
    .toArray();

  if (reviews.length === 0) {
    res.send([]);
    return;
  }

  const listingOids = [
    ...new Set(
      reviews
        .map((review) => (review.listingId ? String(review.listingId) : ""))
        .filter(Boolean),
    ),
  ]
    .map(toObjectId)
    .filter(Boolean);
  const userOids = [
    ...new Set(
      reviews
        .flatMap((review) => [review.buyerId, review.sellerId])
        .filter(Boolean)
        .map(String),
    ),
  ]
    .map(toObjectId)
    .filter(Boolean);

  const [listings, users] = await Promise.all([
    listingOids.length
      ? collections
          .listings()
          .find({ _id: { $in: listingOids } })
          .toArray()
      : [],
    userOids.length
      ? collections
          .users()
          .find({ _id: { $in: userOids } })
          .toArray()
      : [],
  ]);

  const listingMap = new Map(
    listings.map((doc) => [String(doc._id), doc]),
  );
  const userMap = new Map(users.map((doc) => [String(doc._id), doc]));

  res.send(
    reviews.map((review) => {
      const serialized = serializeReview(review, { includePrivate: true });
      const listing = listingMap.get(serialized.listingId);
      const buyer = userMap.get(serialized.buyerId);
      const seller = userMap.get(serialized.sellerId);

      return {
        ...serialized,
        listingTitle: listing?.title || listing?.name || "",
        listingImage:
          (Array.isArray(listing?.images) && listing.images[0]) ||
          listing?.imageUrl ||
          "",
        listingStatus: listing?.status || "",
        buyerName: review.buyerName || buyer?.name || "",
        reviewerName:
          review.buyerName || buyer?.name || "Verified buyer",
        buyerEmail: review.buyerEmail || buyer?.email || "",
        sellerName: seller?.name || listing?.sellerName || "",
        sellerEmail: seller?.email || listing?.sellerEmail || "",
        createdAt: review.createdAt || null,
      };
    }),
  );
};

// ---------- GET /admin/reviews/stats ----------
export const getAdminReviewStats = async (req, res) => {
  const [summaryRows, distributionRows] = await Promise.all([
    collections
      .reviews()
      .aggregate([
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            averageRating: { $avg: "$rating" },
            lowRatings: {
              $sum: { $cond: [{ $lte: ["$rating", 2] }, 1, 0] },
            },
            verifiedReviews: {
              $sum: { $cond: [{ $ifNull: ["$orderId", false] }, 1, 0] },
            },
          },
        },
      ])
      .toArray(),
    collections
      .reviews()
      .aggregate([
        { $group: { _id: "$rating", count: { $sum: 1 } } },
      ])
      .toArray(),
  ]);

  const summary = summaryRows[0] || {};
  const distributionMap = new Map(
    distributionRows.map((row) => [Number(row._id), row.count]),
  );

  res.send({
    totalReviews: summary.total || 0,
    averageRating: Math.round((summary.averageRating || 0) * 10) / 10,
    lowRatings: summary.lowRatings || 0,
    verifiedReviews: summary.verifiedReviews || 0,
    ratingDistribution: [5, 4, 3, 2, 1].map((rating) => ({
      rating,
      count: distributionMap.get(rating) || 0,
    })),
  });
};

// ---------- DELETE /admin/reviews/:id ----------
export const adminDeleteReview = async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw new ApiError(404, "Review not found.");

  const existing = await collections.reviews().findOne({ _id });
  if (!existing) throw new ApiError(404, "Review not found.");

  await collections.reviews().deleteOne({ _id });

  res.send({
    success: true,
    message: "Review removed.",
    id: String(_id),
  });
};
