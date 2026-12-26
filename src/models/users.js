import { collections } from "../config/db.js";
import { toObjectId } from "../utils/helpers.js";

export const USERS_COLLECTION = "users";

// Canonical roles: user (buyer), seller, admin. Legacy "customer"/"vendor"
// values are normalized until the database migration runs.
export const ROLE_ALIASES = {
  customer: "user",
  user: "user",
  vendor: "seller",
  seller: "seller",
  admin: "admin",
};

export const toCanonicalRole = (role) => ROLE_ALIASES[role] || null;
export const normalizeRole = (role) => ROLE_ALIASES[role] || "user";

export const normalizeSellerStatus = (doc) => {
  if (!doc || normalizeRole(doc.role) !== "seller") return null;

  if (["pending", "approved", "rejected"].includes(doc.sellerStatus)) {
    return doc.sellerStatus;
  }

  // Legacy vendor accounts (created before sellerStatus existed) remain
  // usable as approved sellers. New "seller" records fail closed to pending.
  if (doc.role === "vendor") return "approved";

  return "pending";
};

export const isApprovedSeller = (user) =>
  Boolean(user) &&
  normalizeRole(user.role) === "seller" &&
  normalizeSellerStatus(user) === "approved" &&
  user.sellerSuspended !== true;

export async function findUserById(id) {
  const _id = toObjectId(id);
  if (!_id) return null;
  return collections.users().findOne({ _id });
}

export async function findUserByEmail(email) {
  if (typeof email !== "string" || !email.trim()) return null;
  return collections.users().findOne({ email: email.trim() });
}

export function serializeAdminUser(doc) {
  return {
    id: String(doc._id),
    name: doc.name || "",
    email: doc.email || "",
    image: doc.image || "",
    phone: doc.phone || "",
    address: doc.address || "",
    businessName: doc.businessName || "",
    businessDescription: doc.businessDescription || "",
    documentUrl: doc.documentUrl || doc.sellerDocumentUrl || "",
    documentType: doc.documentType || "",
    documentName: doc.documentName || "",
    role: normalizeRole(doc.role),
    sellerStatus: normalizeSellerStatus(doc),
    sellerSuspended: doc.sellerSuspended === true,
    sellerSuspensionReason: doc.sellerSuspensionReason || "",
    sellerSuspendedAt: doc.sellerSuspendedAt || null,
    sellerApprovedAt: doc.sellerApprovedAt || null,
    sellerAppliedAt: doc.sellerAppliedAt || null,
    premium: doc.premium === true,
    plan: doc.plan || (doc.premium === true ? "premium" : "free"),
    subscriptionStatus: doc.subscriptionStatus || "",
    banned: doc.banned === true,
    banReason: doc.banReason || "",
    bannedAt: doc.bannedAt || null,
    emailVerified: doc.emailVerified === true,
    createdAt: doc.createdAt || null,
  };
}
