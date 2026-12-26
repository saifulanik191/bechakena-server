import { collections } from "../config/db.js";
import { ApiError } from "../middleware/error.js";
import { isPubliclyVisibleListing } from "../models/listings.js";
import { buildBuyerOrdersFilter, serializeOrder } from "../models/orders.js";
import { serializeReview } from "../models/reviews.js";
import { toObjectId } from "../utils/helpers.js";

const recentReviewListingInfo = (review, listing) => {
  const images = Array.isArray(listing?.images) ? listing.images : [];
  return {
    listingTitle:
      listing?.title ||
      listing?.name ||
      review.listingTitle ||
      "Listing",
    listingImage:
      images[0] || listing?.imageUrl || review.listingImage || "",
    listingAvailable: Boolean(listing && isPubliclyVisibleListing(listing)),
  };
};

// ---------- GET /buyer/overview (buyer dashboard summary) ----------
// Everything is derived from the authenticated buyer's own orders, reviews
// and wishlist — no identifiers are accepted from the request.
export const getBuyerOverview = async (req, res) => {
  const buyerId = toObjectId(req.user?.id);
  if (!buyerId) throw new ApiError(400, "Invalid account id.");

  const orderFilter = buildBuyerOrdersFilter(req.user);

  const [orders, wishlistCount, reviewDocs] = await Promise.all([
    collections.orders().find(orderFilter).sort({ createdAt: -1 }).toArray(),
    collections.wishlists().countDocuments({ userId: buyerId }),
    collections
      .reviews()
      .find({ buyerId })
      .sort({ createdAt: -1 })
      .toArray(),
  ]);

  const statusCounts = {
    pending: 0,
    confirmed: 0,
    accepted: 0,
    shipped: 0,
    delivered: 0,
    rejected: 0,
    cancelled: 0,
  };
  let totalSpent = 0;

  for (const order of orders) {
    const status = order.status || "pending";
    statusCounts[status] = (statusCounts[status] || 0) + 1;

    const paymentStatus = order.paymentStatus || "unpaid";
    const excluded =
      status === "cancelled" ||
      status === "rejected" ||
      paymentStatus === "refunded" ||
      paymentStatus === "failed";

    if (!excluded) {
      totalSpent += Number(order.amount ?? order.total ?? 0) || 0;
    }
  }

  const recentReviewDocs = reviewDocs.slice(0, 5);
  const reviewListingIds = recentReviewDocs
    .map((review) => toObjectId(review.listingId))
    .filter(Boolean);
  const reviewListings = reviewListingIds.length
    ? await collections
        .listings()
        .find({ _id: { $in: reviewListingIds } })
        .toArray()
    : [];
  const reviewListingMap = new Map(
    reviewListings.map((listing) => [String(listing._id), listing]),
  );

  const recentReviews = recentReviewDocs.map((review) => {
    const serialized = serializeReview(review, { includePrivate: true });
    const listing = reviewListingMap.get(serialized.listingId);
    return {
      ...serialized,
      ...recentReviewListingInfo(review, listing),
    };
  });

  const averageRating =
    reviewDocs.length > 0
      ? Math.round(
          (reviewDocs.reduce(
            (sum, review) => sum + (Number(review.rating) || 0),
            0,
          ) /
            reviewDocs.length) *
            10,
        ) / 10
      : 0;

  res.send({
    stats: {
      totalOrders: orders.length,
      totalSpent: Math.round(totalSpent * 100) / 100,
      wishlistCount,
      totalReviews: reviewDocs.length,
      averageRating,
    },
    statusCounts,
    recentOrders: orders.slice(0, 5).map(serializeOrder),
    recentReviews,
  });
};
