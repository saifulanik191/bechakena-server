/* ============================================================
 * BechaKena.com — one-off category seed (safe, opt-in)
 *
 * Adds the canonical marketplace categories to the `categories`
 * collection without deleting or overwriting existing data.
 *
 * Usage (from bechakena-server):
 *   node migrate-categories.cjs --apply
 *
 * Without --apply it only prints what would happen.
 * The database name comes from MONGODB_DB_NAME (default "bechakena"),
 * or from MONGODB_URI if it includes a database path.
 * ============================================================ */
require("dotenv").config({ path: require("path").join(__dirname, ".env") });

const { MongoClient } = require("mongodb");

const CANONICAL = [
  "Electronics",
  "Furniture",
  "Fashion",
  "Home & Living",
  "Sports & Outdoors",
  "Books & Hobbies",
];

// Old restaurant-era category names that may still exist in the DB.
// Kept only for reporting — the script never mutates existing listings.
const LEGACY_CATEGORY_NAMES = [
  "Classic Pizzas",
  "Vegetarian Pizzas",
  "Veg Pizzas",
  "Non-Veg Pizzas",
  "Meat Lovers",
  "Specialty / Gourmet Pizzas",
  "Sides & Appetizers",
  "Beverages & Desserts",
  "Italian Pizzas",
  "Cheese Pizzas",
  "Chicken Pizzas",
  "Pizza",
];

const apply = process.argv.includes("--apply");

const uri = (process.env.MONGODB_URI || "").trim();
if (!uri) {
  console.error("MONGODB_URI is not set (check bechakena-server/.env).");
  process.exit(1);
}

const escapeRegex = (value) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

(async () => {
  const client = new MongoClient(uri);
  await client.connect();

  const db = client.db(process.env.MONGODB_DB_NAME || "bechakena");
  const categories = db.collection("categories");

  const toAdd = [];
  for (const name of CANONICAL) {
    const exists = await categories.findOne({
      name: { $regex: `^${escapeRegex(name)}$`, $options: "i" },
    });
    if (!exists) toAdd.push(name);
  }

  const legacy = await categories
    .find({
      name: { $in: LEGACY_CATEGORY_NAMES },
    })
    .project({ name: 1 })
    .toArray();

  console.log(`Database: ${db.databaseName}`);
  console.log(
    toAdd.length
      ? `Categories to add: ${toAdd.join(", ")}`
      : "All canonical categories already exist.",
  );

  if (legacy.length) {
    console.log(
      `Legacy categories still present (not deleted): ${legacy
        .map((c) => c.name)
        .join(", ")}`,
    );
  }

  if (!apply) {
    console.log("Dry run only. Re-run with --apply to add missing categories.");
    await client.close();
    return;
  }

  if (toAdd.length) {
    await categories.insertMany(
      toAdd.map((name) => ({ name, createdAt: new Date() })),
    );
    console.log(`Added ${toAdd.length} categories.`);
  }

  await client.close();
})().catch((err) => {
  console.error("ERROR:", err.message);
  process.exit(1);
});
