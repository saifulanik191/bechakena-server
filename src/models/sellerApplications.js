import { collections } from "../config/db.js";
import { toObjectId } from "../utils/helpers.js";
import { normalizeSellerStatus } from "./users.js";

export function serializeApplication(doc) {
  if (!doc) return null;
  return {
    _id: String(doc._id),
    applicantId: doc.applicantId ? String(doc.applicantId) : "",
    applicantName: doc.applicantName || "",
    applicantEmail: doc.applicantEmail || "",
    businessName: doc.businessName || "",
    businessDescription: doc.businessDescription || "",
    documentUrl: doc.documentUrl || "",
    documentType: doc.documentType || "",
    documentName: doc.documentName || "",
    note: doc.note || "",
    status: doc.status || "pending",
    reviewedBy: doc.reviewedBy ? String(doc.reviewedBy) : null,
    reviewedAt: doc.reviewedAt || null,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
  };
}

export async function findLatestApplicationForUser(applicantId) {
  return collections
    .sellerApplications()
    .find({ applicantId })
    .sort({ createdAt: -1 })
    .limit(1)
    .next();
}

// Users created as sellers through Better Auth signup never hit POST
// /seller/apply, so make sure every seller account has at least one
// application record for the admin review queue.
export async function syncSellerApplications() {
  const apps = collections.sellerApplications();
  const sellers = await collections
    .users()
    .find({ role: { $in: ["seller", "vendor"] } })
    .toArray();

  for (const user of sellers) {
    const existing = await apps.findOne({ applicantId: user._id });
    if (existing) continue;

    const status = normalizeSellerStatus(user) || "pending";
    const applicantEmail = user.email || "";
    const now = new Date();
    const createdAt = user.sellerAppliedAt || user.createdAt || now;

    const application = {
      applicantId: user._id,
      applicantName: user.name || "",
      applicantEmail,
      businessName: user.businessName || "",
      businessDescription: user.businessDescription || "",
      documentUrl: user.documentUrl || user.sellerDocumentUrl || "",
      documentType: user.documentType || "",
      documentName: user.documentName || "",
      note: user.sellerApplicationNote || "",
      status,
      createdAt,
      updatedAt: now,
    };
    const reviewedBy = toObjectId(user.sellerReviewedBy);
    if (reviewedBy) application.reviewedBy = reviewedBy;
    if (user.sellerReviewedAt instanceof Date) {
      application.reviewedAt = user.sellerReviewedAt;
    }

    try {
      await apps.insertOne(application);
    } catch (error) {
      // A concurrent request may have inserted a pending application first.
      if (error?.code !== 11000) throw error;
    }
  }
}
