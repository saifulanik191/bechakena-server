export function serializeReview(doc, { includePrivate = false } = {}) {
  if (!doc) return null;

  const base = {
    _id: String(doc._id),
    listingId: doc.listingId ? String(doc.listingId) : "",
    sellerId: doc.sellerId ? String(doc.sellerId) : "",
    listingTitle: doc.listingTitle || "",
    listingImage: doc.listingImage || "",
    rating: Number(doc.rating) || 0,
    comment: doc.comment || "",
    reviewerName: doc.buyerName || "Verified buyer",
    verifiedPurchase: Boolean(doc.orderId),
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
  };

  if (!includePrivate) return base;

  return {
    ...base,
    buyerId: doc.buyerId ? String(doc.buyerId) : "",
    buyerName: doc.buyerName || "",
    buyerEmail: doc.buyerEmail || "",
    orderId: doc.orderId ? String(doc.orderId) : "",
  };
}
