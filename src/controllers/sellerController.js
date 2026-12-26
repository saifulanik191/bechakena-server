import { collections } from "../config/db.js";
import { ApiError } from "../middleware/error.js";
import {
  findLatestApplicationForUser,
  serializeApplication,
} from "../models/sellerApplications.js";
import {
  findUserById,
  normalizeRole,
  normalizeSellerStatus,
} from "../models/users.js";
import { cleanString, toObjectId } from "../utils/helpers.js";

const isHttpUrl = (value) => {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
};

// ---------- GET /seller/application (current user's latest application) ----------
export const getMySellerApplication = async (req, res) => {
  const userId = toObjectId(req.user.id);
  if (!userId) throw new ApiError(400, "Invalid account id.");

  const user = await findUserById(userId);
  if (!user) throw new ApiError(404, "User not found.");

  const application = await findLatestApplicationForUser(userId);

  res.send({
    role: normalizeRole(user.role),
    sellerStatus: normalizeSellerStatus(user),
    application: serializeApplication(application),
  });
};

// ---------- POST /seller/apply ----------
// Existing buyer applies to become a seller. Role/status are set server-side;
// the client can never submit approved status directly. Business details and
// the NID/document upload are stored on both the application and the user so
// the admin review queue has everything it needs.
export const applySeller = async (req, res) => {
  const userId = toObjectId(req.user.id);
  if (!userId) throw new ApiError(400, "Invalid account id.");

  const existing = await findUserById(userId);
  if (!existing) throw new ApiError(404, "User not found.");

  const role = normalizeRole(existing.role);
  const sellerStatus = normalizeSellerStatus(existing);

  if (role === "admin") {
    throw new ApiError(403, "Admin accounts cannot apply to become a seller.");
  }

  if (role === "seller" && sellerStatus === "approved") {
    throw new ApiError(409, "Your account is already an approved seller.", {
      code: "ALREADY_SELLER",
    });
  }

  const pendingApplication = await collections
    .sellerApplications()
    .findOne({ applicantId: userId, status: "pending" });

  if (role === "seller" && sellerStatus === "pending") {
    throw new ApiError(
      409,
      "Your seller application is already pending review.",
      { code: "SELLER_APPLICATION_PENDING" },
    );
  }
  if (pendingApplication) {
    throw new ApiError(
      409,
      "Your seller application is already pending review.",
      { code: "SELLER_APPLICATION_PENDING" },
    );
  }

  const businessName = cleanString(req.body?.businessName, {
    max: 120,
    required: true,
  });
  if (!businessName) {
    throw new ApiError(
      400,
      "Business name is required and must be 120 characters or fewer.",
    );
  }

  const businessDescription = cleanString(req.body?.businessDescription, {
    max: 1000,
    required: true,
  });
  if (!businessDescription) {
    throw new ApiError(
      400,
      "Business description is required and must be 1000 characters or fewer.",
    );
  }

  const documentUrl = cleanString(req.body?.documentUrl, {
    max: 500,
    required: true,
  });
  if (!documentUrl || !isHttpUrl(documentUrl)) {
    throw new ApiError(
      400,
      "An NID or business document upload is required.",
    );
  }

  const documentType =
    cleanString(req.body?.documentType ?? "", { max: 80 }) || "";
  const documentName =
    cleanString(req.body?.documentName ?? "", { max: 200 }) || "";

  const note = cleanString(req.body?.note ?? "", { max: 500 });
  if (note === null) throw new ApiError(400, "Application note is too long.");

  const now = new Date();
  const application = {
    applicantId: userId,
    applicantName: existing.name || "",
    applicantEmail: existing.email || "",
    businessName,
    businessDescription,
    documentUrl,
    documentType,
    documentName,
    note,
    status: "pending",
    createdAt: now,
    updatedAt: now,
  };

  let applicationResult;
  try {
    applicationResult = await collections
      .sellerApplications()
      .insertOne(application);
  } catch (error) {
    if (error?.code === 11000) {
      throw new ApiError(
        409,
        "Your seller application is already pending review.",
        { code: "SELLER_APPLICATION_PENDING" },
      );
    }
    throw error;
  }

  await collections.users().updateOne(
    { _id: existing._id },
    {
      $set: {
        role: "seller",
        sellerStatus: "pending",
        businessName,
        businessDescription,
        documentUrl,
        documentType,
        documentName,
        sellerApplicationNote: note,
        sellerAppliedAt: now,
        sellerApplicationId: applicationResult.insertedId,
        updatedAt: now,
      },
      $unset: {
        sellerReviewedAt: "",
        sellerReviewedBy: "",
        sellerApprovedAt: "",
      },
    },
  );

  res.send({
    success: true,
    message:
      "Seller application submitted. An admin will review it shortly.",
    role: "seller",
    sellerStatus: "pending",
    application: serializeApplication({
      ...application,
      _id: applicationResult.insertedId,
    }),
  });
};
