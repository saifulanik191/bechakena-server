/* ============================================================
 * BechaKena Phase 04 — MongoDB migration / backfill
 *
 * Safe and idempotent. Adapts legacy PizzaHub-era collections to the
 * marketplace collections without deleting the originals:
 *
 *   user        -> users              (copy missing docs)
 *   menuItems   -> listings           (copy + canonical field transform)
 *   transactions-> payments           (copy, if any)
 *   orders                            (in-place canonical field backfill)
 *   categories                        (slug/timestamps backfill)
 *   sellerApplications                (backfill from seller users)
 *
 * Usage (from bechakena-server):
 *   node migrate-phase04.mjs --dry-run   (default: report only)
 *   node migrate-phase04.mjs --apply
 * ============================================================ */
import "dotenv/config";
import { collections, connectToMongoDB, getDb } from "./src/config/db.js";
import { slugify, toObjectId, cleanString } from "./src/utils/helpers.js";
import {
  normalizeRole,
  normalizeSellerStatus,
} from "./src/models/users.js";
import { ensureCategory } from "./src/models/categories.js";

const apply = process.argv.includes("--apply");

const log = (msg) => console.log(`[phase04${apply ? "" : ":dry"}] ${msg}`);

async function migrateUsers(db) {
  const legacy = await db.collection("user").find().toArray();
  const users = collections.users();
  let copied = 0;

  for (const doc of legacy) {
    const existing = await users.findOne({ _id: doc._id });
    if (existing) continue;

    const role = normalizeRole(doc.role);
    const next = {
      ...doc,
      role,
      ...(role === "seller"
        ? {
            sellerStatus:
              normalizeSellerStatus({ ...doc, role }) || "pending",
          }
        : {}),
      updatedAt: doc.updatedAt || doc.createdAt || new Date(),
    };

    if (apply) {
      await users.replaceOne({ _id: doc._id }, next, { upsert: true });
    }
    copied += 1;
  }

  log(`users: ${legacy.length} legacy docs, ${copied} to copy from "user".`);

  if (apply) {
    // Normalize legacy role/status values in the new collection too.
    const all = await users.find().toArray();
    for (const user of all) {
      const role = normalizeRole(user.role);
      const set = { role, updatedAt: user.updatedAt || new Date() };
      if (role === "seller") {
        set.sellerStatus =
          normalizeSellerStatus({ ...user, role }) || "pending";
      }
      await users.updateOne({ _id: user._id }, { $set: set });
    }
  }
}

async function migrateCategories(db) {
  const legacy = await db.collection("categories").find().toArray();
  let updated = 0;

  for (const doc of legacy) {
    const name = cleanString(doc.name, { max: 60, required: true });
    if (!name) continue;

    const updates = [];
    if (!doc.name || doc.name !== name) updates.push("name");
    if (!doc.slug) updates.push("slug");
    if (!doc.nameLower) updates.push("nameLower");
    if (typeof doc.isActive !== "boolean") updates.push("isActive");
    if (!(doc.createdAt instanceof Date)) updates.push("createdAt");
    if (!(doc.updatedAt instanceof Date)) updates.push("updatedAt");
    if (updates.length === 0) continue;

    const now = new Date();
    const set = {
      name,
      updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt : now,
    };
    if (!(doc.createdAt instanceof Date)) set.createdAt = now;
    if (!doc.nameLower) set.nameLower = name.toLowerCase();
    if (typeof doc.isActive !== "boolean") set.isActive = true;
    if (!doc.slug) {
      let slug = slugify(name);
      let suffix = 2;
      while (
        await collections
          .categories()
          .findOne({ slug, _id: { $ne: doc._id } })
      ) {
        slug = `${slugify(name)}-${suffix}`;
        suffix += 1;
      }
      set.slug = slug;
    }

    if (apply) {
      await collections
        .categories()
        .updateOne({ _id: doc._id }, { $set: set });
    }
    updated += 1;
  }

  log(`categories: ${legacy.length} docs, ${updated} to normalize.`);
}

async function migrateListings(db) {
  const legacy = await db.collection("menuItems").find().toArray();
  let copied = 0;

  for (const doc of legacy) {
    const existing = await collections
      .listings()
      .findOne({ _id: doc._id });
    const title =
      cleanString(doc.title ?? doc.name, { max: 120, required: true }) ||
      "Untitled listing";

    const categoryName =
      cleanString(doc.categoryName ?? doc.category, { max: 60 }) ||
      "General";

    let categoryDoc = null;
    if (apply) {
      categoryDoc = await ensureCategory(categoryName);
    }
    const categoryId =
      toObjectId(doc.categoryId) || categoryDoc?._id || null;

    const sellerEmail = doc.sellerEmail || doc.vendorEmail || "";
    const sellerDoc = sellerEmail
      ? await collections.users().findOne({ email: sellerEmail })
      : null;
    const sellerId =
      toObjectId(doc.sellerId) ||
      toObjectId(doc.vendorId) ||
      sellerDoc?._id ||
      null;

    if (!categoryId || !sellerId) {
      log(
        `listings: SKIP ${doc._id} (missing ${!categoryId ? "category" : "seller"})`,
      );
      continue;
    }

    const images = [];
    if (Array.isArray(doc.images)) images.push(...doc.images);
    if (typeof doc.imageUrl === "string" && doc.imageUrl) {
      images.push(doc.imageUrl);
    }
    const uniqueImages = [...new Set(images.filter((u) => typeof u === "string" && u))];

    const status = ["pending", "approved", "rejected", "inactive"].includes(
      doc.status,
    )
      ? doc.status
      : "approved";
    const condition = ["new", "like_new", "used", "refurbished"].includes(
      doc.condition,
    )
      ? doc.condition
      : "used";
    const createdAt =
      doc.createdAt instanceof Date ? doc.createdAt : new Date();

    const next = {
      ...doc,
      title,
      description: typeof doc.description === "string" ? doc.description : "",
      images: uniqueImages,
      price: Number(doc.price) || 0,
      categoryId,
      categoryName: categoryDoc?.name || categoryName,
      condition,
      location: typeof doc.location === "string" ? doc.location : "",
      sellerId,
      sellerName: doc.sellerName || doc.vendorName || sellerDoc?.name || "",
      sellerEmail: sellerEmail || sellerDoc?.email || "",
      status,
      isFeatured: doc.isFeatured === true,
      views: Number.isInteger(doc.views) ? doc.views : 0,
      createdAt,
      updatedAt:
        doc.updatedAt instanceof Date
          ? doc.updatedAt
          : doc.reviewedAt instanceof Date
            ? doc.reviewedAt
            : createdAt,
    };
    if (doc.reviewedAt instanceof Date) next.reviewedAt = doc.reviewedAt;
    else delete next.reviewedAt;

    if (apply) {
      await collections.listings().replaceOne({ _id: doc._id }, next, {
        upsert: true,
      });
    }
    copied += 1;
    if (existing && !apply) continue;
  }

  log(`listings: ${legacy.length} menuItems, ${copied} to migrate.`);
}

async function migrateOrders(db) {
  const docs = await db.collection("orders").find().toArray();
  let updated = 0;

  for (const doc of docs) {
    const listingId =
      toObjectId(doc.listingId) || toObjectId(doc.itemId);
    const buyerEmail = doc.buyerEmail || doc.customerEmail || "";
    const sellerEmail = doc.sellerEmail || doc.vendorEmail || "";

    const buyerDoc = buyerEmail
      ? await collections.users().findOne({ email: buyerEmail })
      : null;
    const sellerDoc = sellerEmail
      ? await collections.users().findOne({ email: sellerEmail })
      : null;

    const buyerId =
      toObjectId(doc.buyerId) || toObjectId(doc.customerId) || buyerDoc?._id;
    const sellerId =
      toObjectId(doc.sellerId) || toObjectId(doc.vendorId) || sellerDoc?._id;

    if (!listingId || !buyerId || !sellerId) {
      log(
        `orders: SKIP ${doc._id} (missing ${!listingId ? "listing" : !buyerId ? "buyer" : "seller"})`,
      );
      continue;
    }

    const quantity = Number.isInteger(doc.quantity) && doc.quantity > 0 ? doc.quantity : 1;
    const unitPrice = Number(doc.unitPrice ?? doc.price) || 0;
    const amount = Number(doc.amount ?? doc.total ?? unitPrice * quantity) || 0;
    const status = ["pending", "accepted", "rejected", "cancelled"].includes(
      doc.status,
    )
      ? doc.status
      : "pending";
    const createdAt =
      doc.createdAt instanceof Date ? doc.createdAt : new Date();

    const next = {
      ...doc,
      buyerId,
      sellerId,
      listingId,
      amount,
      unitPrice,
      quantity,
      status,
      paymentStatus: ["unpaid", "paid", "refunded", "failed"].includes(
        doc.paymentStatus,
      )
        ? doc.paymentStatus
        : "unpaid",
      shippingAddress:
        doc.shippingAddress || doc.deliveryAddress || "",
      deliveryDate: doc.deliveryDate || "",
      message: doc.message || "",
      listingTitle: doc.listingTitle || doc.itemName || "",
      listingImage: doc.listingImage || doc.itemImage || "",
      buyerName: doc.buyerName || doc.customerName || "",
      buyerEmail,
      sellerName: doc.sellerName || doc.vendorName || sellerDoc?.name || "",
      sellerEmail,
      createdAt,
      updatedAt:
        doc.updatedAt instanceof Date ? doc.updatedAt : createdAt,
    };

    if (apply) {
      await collections.orders().replaceOne({ _id: doc._id }, next);
    }
    updated += 1;
  }

  log(`orders: ${docs.length} docs, ${updated} to backfill.`);
}

async function migratePayments(db) {
  const legacy = await db.collection("transactions").find().toArray();
  let copied = 0;

  for (const doc of legacy) {
    const existing = await collections
      .payments()
      .findOne({ _id: doc._id });
    if (existing) continue;

    const now = new Date();
    const next = {
      ...doc,
      sessionId: String(doc.sessionId || doc._id),
      userId: String(doc.userId || ""),
      amount: Number(doc.amount) || 0,
      paymentStatus: String(doc.paymentStatus || "unknown"),
      status: String(doc.status || "unknown"),
      createdAt: doc.createdAt instanceof Date ? doc.createdAt : now,
      updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt : now,
    };

    if (apply) {
      await collections.payments().replaceOne({ _id: doc._id }, next, {
        upsert: true,
      });
    }
    copied += 1;
  }

  log(`payments: ${legacy.length} transactions, ${copied} to copy.`);
}

async function migrateSellerApplications() {
  const sellers = await collections
    .users()
    .find({ role: { $in: ["seller", "vendor"] } })
    .toArray();
  let created = 0;

  for (const user of sellers) {
    const existing = await collections
      .sellerApplications()
      .findOne({ applicantId: user._id });
    if (existing) continue;

    const status = normalizeSellerStatus(user) || "pending";
    const now = new Date();
    const application = {
      applicantId: user._id,
      applicantName: user.name || "",
      applicantEmail: user.email || "",
      note: user.sellerApplicationNote || "",
      status,
      createdAt: user.sellerAppliedAt || user.createdAt || now,
      updatedAt: now,
    };
    const reviewedBy = toObjectId(user.sellerReviewedBy);
    if (reviewedBy) application.reviewedBy = reviewedBy;
    if (user.sellerReviewedAt instanceof Date) {
      application.reviewedAt = user.sellerReviewedAt;
    }

    if (apply) await collections.sellerApplications().insertOne(application);
    created += 1;
  }

  log(
    `sellerApplications: ${sellers.length} seller accounts, ${created} applications to create.`,
  );
}

async function main() {
  const db = await connectToMongoDB();
  log(`connected to database "${db.databaseName}" (${apply ? "APPLY" : "DRY RUN"})`);

  await migrateUsers(db);
  await migrateCategories(db);
  await migrateListings(db);
  await migrateOrders(db);
  await migratePayments(db);
  await migrateSellerApplications();

  const counts = {};
  for (const name of [
    "users",
    "categories",
    "listings",
    "orders",
    "payments",
    "reviews",
    "sellerApplications",
  ]) {
    counts[name] = await getDb().collection(name).countDocuments();
  }
  log(`collection counts: ${JSON.stringify(counts)}`);

  if (!apply) log("No changes written. Re-run with --apply to migrate.");
  process.exit(0);
}

main().catch((error) => {
  console.error("Migration failed:", error);
  process.exit(1);
});
