import { collections } from "../config/db.js";
import { ApiError } from "../middleware/error.js";
import { isPubliclyVisibleListing } from "../models/listings.js";
import { toObjectId } from "../utils/helpers.js";

// Every wishlist query is scoped to the authenticated user from the verified
// token — request parameters can never select another user's wishlist.
const requireUserId = (req) => {
  const userId = toObjectId(req.user?.id);
  if (!userId) throw new ApiError(401, "Authentication required.");
  return userId;
};

const serializeWishlistItem = (row, listing) => {
  const images = Array.isArray(listing?.images) ? listing.images : [];
  return {
    listingId: row.listingId ? String(row.listingId) : "",
    title: listing?.title || listing?.name || "Listing unavailable",
    image: images[0] || listing?.imageUrl || "",
    price: Number(listing?.price) || 0,
    category: listing?.categoryName || listing?.category || "",
    location: listing?.location || "",
    sellerName: listing?.sellerName || listing?.vendorName || "",
    available: Boolean(listing && isPubliclyVisibleListing(listing)),
    addedAt: row.createdAt || null,
  };
};

// ---------- GET /wishlist (current user's saved listings) ----------
export const getMyWishlist = async (req, res) => {
  const userId = requireUserId(req);

  const rows = await collections
    .wishlists()
    .find({ userId })
    .sort({ createdAt: -1 })
    .toArray();

  const listingIds = rows
    .map((row) => toObjectId(row.listingId))
    .filter(Boolean);

  const listings = listingIds.length
    ? await collections
        .listings()
        .find({ _id: { $in: listingIds } })
        .toArray()
    : [];

  const listingMap = new Map(
    listings.map((listing) => [String(listing._id), listing]),
  );

  const items = rows.map((row) =>
    serializeWishlistItem(row, listingMap.get(String(row.listingId))),
  );

  res.send({ items, count: items.length });
};

// ---------- POST /wishlist { listingId } ----------
export const addToWishlist = async (req, res) => {
  const userId = requireUserId(req);
  const listingId = toObjectId(req.body?.listingId);
  if (!listingId) throw new ApiError(400, "A valid listing id is required.");

  const listing = await collections.listings().findOne({ _id: listingId });
  if (!listing || !isPubliclyVisibleListing(listing)) {
    throw new ApiError(404, "Listing not found or not available.");
  }

  await collections.wishlists().updateOne(
    { userId, listingId },
    {
      $setOnInsert: { userId, listingId, createdAt: new Date() },
    },
    { upsert: true },
  );

  const count = await collections.wishlists().countDocuments({ userId });
  res.send({ success: true, wishlisted: true, count });
};

// ---------- DELETE /wishlist/:listingId ----------
export const removeFromWishlist = async (req, res) => {
  const userId = requireUserId(req);
  const listingId = toObjectId(req.params.listingId);
  if (!listingId) throw new ApiError(400, "A valid listing id is required.");

  await collections.wishlists().deleteOne({ userId, listingId });

  const count = await collections.wishlists().countDocuments({ userId });
  res.send({ success: true, wishlisted: false, count });
};
