import "dotenv/config";
import { MongoClient } from "mongodb";
import { COLLECTION_VALIDATORS } from "../models/schemas.js";

// Shared MongoDB connection for every module (single client per process).
const client = new MongoClient(process.env.MONGODB_URI);

let db = null;
let connected = false;
let readyPromise = null;

export function getDb() {
  if (!db) {
    throw new Error("Database is not connected yet");
  }
  return db;
}

export function getCollection(name) {
  return getDb().collection(name);
}

export const collections = {
  users: () => getCollection("users"),
  categories: () => getCollection("categories"),
  listings: () => getCollection("listings"),
  orders: () => getCollection("orders"),
  payments: () => getCollection("payments"),
  reviews: () => getCollection("reviews"),
  sellerApplications: () => getCollection("sellerApplications"),
  wishlists: () => getCollection("wishlists"),
};

async function ensureValidation() {
  const database = getDb();

  for (const [name, validator] of Object.entries(COLLECTION_VALIDATORS)) {
    try {
      await database.createCollection(name, {
        validator,
        validationLevel: "strict",
        validationAction: "error",
      });
    } catch (error) {
      if (error?.code !== 48) throw error; // 48 = NamespaceExists

      await database.command({
        collMod: name,
        validator,
        validationLevel: "strict",
        validationAction: "error",
      });
    }
  }
}

async function ensureIndexes() {
  await Promise.all([
    collections
      .categories()
      .createIndex({ slug: 1 }, { unique: true, name: "unique_category_slug" }),
    collections
      .categories()
      .createIndex({ nameLower: 1 }, { name: "category_name_lower" }),

    collections
      .listings()
      .createIndex({ sellerId: 1, status: 1 }, { name: "listings_by_seller_status" }),
    collections
      .listings()
      .createIndex({ categoryId: 1, status: 1 }, { name: "listings_by_category_status" }),
    collections
      .listings()
      .createIndex({ status: 1, createdAt: -1 }, { name: "listings_public_feed" }),
    collections
      .listings()
      .createIndex({ isFeatured: -1, createdAt: -1 }, { name: "listings_featured" }),
    collections
      .listings()
      .createIndex(
        { status: 1, price: 1 },
        { name: "listings_public_price" },
      ),
    collections
      .listings()
      .createIndex(
        { status: 1, views: -1, createdAt: -1 },
        { name: "listings_public_popularity" },
      ),

    collections
      .orders()
      .createIndex({ buyerId: 1, createdAt: -1 }, { name: "orders_by_buyer" }),
    collections
      .orders()
      .createIndex({ sellerId: 1, createdAt: -1 }, { name: "orders_by_seller" }),
    collections
      .orders()
      .createIndex(
        { listingId: 1, buyerId: 1, deliveryDate: 1, status: 1 },
        { name: "orders_duplicate_guard" },
      ),

    collections
      .payments()
      .createIndex({ sessionId: 1 }, { unique: true, name: "unique_payment_session" }),
    collections
      .payments()
      .createIndex({ userId: 1, createdAt: -1 }, { name: "payments_by_user" }),
    collections
      .payments()
      .createIndex({ orderId: 1, createdAt: -1 }, { name: "payments_by_order" }),

    collections
      .reviews()
      .createIndex(
        { listingId: 1, buyerId: 1 },
        { unique: true, name: "one_review_per_buyer_listing" },
      ),
    collections
      .reviews()
      .createIndex({ listingId: 1, createdAt: -1 }, { name: "reviews_by_listing" }),
    collections
      .reviews()
      .createIndex(
        { orderId: 1 },
        {
          unique: true,
          partialFilterExpression: { orderId: { $exists: true } },
          name: "one_review_per_order",
        },
      ),
    collections
      .reviews()
      .createIndex({ buyerId: 1, createdAt: -1 }, { name: "reviews_by_buyer" }),

    collections
      .sellerApplications()
      .createIndex(
        { applicantId: 1 },
        {
          unique: true,
          partialFilterExpression: { status: "pending" },
          name: "one_pending_application_per_user",
        },
      ),
    collections
      .sellerApplications()
      .createIndex({ status: 1, createdAt: -1 }, { name: "applications_by_status" }),

    collections
      .wishlists()
      .createIndex(
        { userId: 1, listingId: 1 },
        { unique: true, name: "unique_wishlist_item" },
      ),
    collections
      .wishlists()
      .createIndex({ userId: 1, createdAt: -1 }, { name: "wishlist_by_user" }),
  ]);
}

export async function connectToMongoDB() {
  if (connected && db) return db;

  if (!readyPromise) {
    readyPromise = (async () => {
      await client.connect();
      db = client.db(process.env.MONGODB_DB_NAME || "bechakena");
      await ensureValidation();
      await ensureIndexes();
      connected = true;
      console.log("You successfully connected to MongoDB!");
      return db;
    })().catch((error) => {
      readyPromise = null;
      console.error("MongoDB Connection Error:", error);
      throw error;
    });
  }

  return readyPromise;
}

// Closes the shared client (used by tests and graceful shutdown). The dev
// server never calls this, so its long-lived connection stays open.
export async function closeMongoDB() {
  await client.close();
  connected = false;
  db = null;
  readyPromise = null;
}
