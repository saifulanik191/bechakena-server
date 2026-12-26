import { collections } from "../config/db.js";
import { escapeRegex, slugify } from "../utils/helpers.js";

export function serializeCategory(doc) {
  if (!doc) return null;
  return {
    _id: String(doc._id),
    name: doc.name || "",
    slug: doc.slug || slugify(doc.name),
    description: doc.description || "",
    icon: doc.icon || "",
    image: doc.image || "",
    isActive: doc.isActive !== false,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
  };
}

export async function findCategoryByName(name) {
  const clean = String(name || "").trim();
  if (!clean) return null;
  return collections.categories().findOne({
    name: { $regex: `^${escapeRegex(clean)}$`, $options: "i" },
  });
}

export async function uniqueSlug(name, excludeId = null) {
  const base = slugify(name);
  let candidate = base;
  let suffix = 2;

  while (
    await collections
      .categories()
      .findOne(
        excludeId
          ? { slug: candidate, _id: { $ne: excludeId } }
          : { slug: candidate },
      )
  ) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

// Category names are unique case-insensitively. Concurrent creates are
// protected by the unique slug index; a duplicate-key race refetches and
// returns the winning document.
export async function ensureCategory(rawName) {
  const name = String(rawName || "").trim().slice(0, 60);
  if (!name) return null;

  const existing = await findCategoryByName(name);
  if (existing) return existing;

  const now = new Date();
  const doc = {
    name,
    nameLower: name.toLowerCase(),
    slug: await uniqueSlug(name),
    description: "",
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await collections.categories().insertOne(doc);
    return doc;
  } catch (error) {
    if (error?.code === 11000) {
      return findCategoryByName(name);
    }
    throw error;
  }
}
