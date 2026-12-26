import { collections } from "../config/db.js";

// Listings are stored with canonical marketplace field names while the API
// serializer keeps the legacy client aliases (`name`, `imageUrl`, `category`,
// `vendorEmail`, ...) working without exposing storage details.
export function serializeListing(doc) {
  if (!doc) return null;

  const images = Array.isArray(doc.images) ? doc.images : [];
  const title = doc.title ?? doc.name ?? "";
  const categoryName = doc.categoryName ?? doc.category ?? "";
  const sellerId = doc.sellerId ?? doc.vendorId ?? null;
  const sellerEmail = doc.sellerEmail ?? doc.vendorEmail ?? "";
  const sellerName = doc.sellerName ?? doc.vendorName ?? "";

  return {
    ...doc,
    _id: String(doc._id),
    title,
    name: title,
    description: doc.description || "",
    images,
    imageUrl: images[0] ?? doc.imageUrl ?? "",
    price: Number(doc.price) || 0,
    categoryId: doc.categoryId ? String(doc.categoryId) : null,
    categoryName,
    category: categoryName,
    condition: doc.condition || "used",
    location: doc.location || "",
    sellerId: sellerId ? String(sellerId) : "",
    sellerName,
    sellerEmail,
    vendorId: sellerId ? String(sellerId) : "",
    vendorName: sellerName,
    vendorEmail: sellerEmail,
    status: doc.status || "approved",
    isFeatured: doc.isFeatured === true,
    views: Number(doc.views) || 0,
  };
}

export async function findListingById(id) {
  return collections.listings().findOne({ _id: id });
}

export function isPubliclyVisibleListing(doc) {
  if (!doc) return false;
  return doc.status === "approved" || doc.status == null || doc.status === "";
}
