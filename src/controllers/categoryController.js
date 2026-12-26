import { collections } from "../config/db.js";
import { ApiError } from "../middleware/error.js";
import {
  ensureCategory,
  findCategoryByName,
  serializeCategory,
  uniqueSlug,
} from "../models/categories.js";
import { cleanString, escapeRegex, toObjectId } from "../utils/helpers.js";

// GET /categories -> sorted unique category names (dropdown + browse tabs).
export const getCategories = async (req, res) => {
  const [categoryDocs, listingCategoryNames, legacyListingCategories] =
    await Promise.all([
      collections.categories().find({}, { projection: { name: 1 } }).toArray(),
      collections.listings().distinct("categoryName"),
      collections.listings().distinct("category"),
    ]);

  const names = [
    ...categoryDocs.map((c) => c.name),
    ...listingCategoryNames,
    ...legacyListingCategories,
  ];

  const seen = new Set();
  const unique = [];
  for (const name of names) {
    if (typeof name !== "string" || !name.trim()) continue;
    const key = name.trim().toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(name.trim());
    }
  }

  res.send(unique.sort());
};

// GET /categories/full -> metadata for category pickers/admin.
export const getCategoryDetails = async (req, res) => {
  const docs = await collections
    .categories()
    .find()
    .sort({ name: 1 })
    .toArray();
  res.send(docs.map(serializeCategory));
};

// POST /categories -> approved sellers (and admins) create a category.
export const createCategory = async (req, res) => {
  const name = cleanString(req.body?.name, { max: 60, required: true });
  if (!name) {
    throw new ApiError(400, "Category name is required (max 60 characters).");
  }

  const existing = await findCategoryByName(name);
  const category = await ensureCategory(name);

  res.send({
    success: true,
    exists: Boolean(existing),
    name: category.name,
    category: serializeCategory(category),
    result: { insertedId: category._id },
  });
};

// ============================================================
// Admin category management (mounted under /admin, verifyAdmin)
// ============================================================

// Matches listings attached to a category by id OR by (legacy) name.
const listingCategoryFilter = (category) => {
  const conditions = [{ categoryId: category._id }];
  if (category.name) {
    const rx = { $regex: `^${escapeRegex(category.name)}$`, $options: "i" };
    conditions.push({ categoryName: rx }, { category: rx });
  }
  return { $or: conditions };
};

// ---------- GET /admin/categories ----------
export const adminGetCategories = async (req, res) => {
  const docs = await collections
    .categories()
    .find()
    .sort({ name: 1 })
    .toArray();

  const categories = await Promise.all(
    docs.map(async (doc) => {
      const filter = listingCategoryFilter(doc);
      const [listingCount, activeListingCount] = await Promise.all([
        collections.listings().countDocuments(filter),
        collections
          .listings()
          .countDocuments({ $and: [filter, { status: "approved" }] }),
      ]);
      return {
        ...serializeCategory(doc),
        listingCount,
        activeListingCount,
      };
    }),
  );

  res.send(categories);
};

const parseCategoryPayload = (body) => {
  const updates = {};

  if (body.name !== undefined) {
    const name = cleanString(body.name, { max: 60, required: true });
    if (!name) {
      throw new ApiError(400, "Category name is required (max 60 characters).");
    }
    updates.name = name;
  }

  if (body.description !== undefined) {
    const description = cleanString(body.description ?? "", { max: 500 });
    if (description === null) {
      throw new ApiError(400, "Description is too long (max 500 characters).");
    }
    updates.description = description;
  }

  if (body.icon !== undefined) {
    const icon = cleanString(body.icon ?? "", { max: 120 });
    if (icon === null) {
      throw new ApiError(400, "Icon value is too long (max 120 characters).");
    }
    updates.icon = icon;
  }

  if (body.image !== undefined) {
    const image = cleanString(body.image ?? "", { max: 1000 });
    if (image === null) {
      throw new ApiError(400, "Image URL is too long (max 1000 characters).");
    }
    updates.image = image;
  }

  if (body.isActive !== undefined) {
    if (typeof body.isActive !== "boolean") {
      throw new ApiError(400, "isActive must be a boolean.");
    }
    updates.isActive = body.isActive;
  }

  return updates;
};

// ---------- POST /admin/categories ----------
export const adminCreateCategory = async (req, res) => {
  const updates = parseCategoryPayload(req.body || {});
  if (!updates.name) {
    throw new ApiError(400, "Category name is required (max 60 characters).");
  }

  const existing = await findCategoryByName(updates.name);
  if (existing) {
    throw new ApiError(409, "A category with this name already exists.");
  }

  const now = new Date();
  const doc = {
    name: updates.name,
    nameLower: updates.name.toLowerCase(),
    slug: await uniqueSlug(updates.name),
    description: updates.description ?? "",
    icon: updates.icon ?? "",
    image: updates.image ?? "",
    isActive: updates.isActive !== false,
    createdAt: now,
    updatedAt: now,
  };

  try {
    const result = await collections.categories().insertOne(doc);
    res.status(201).send({
      success: true,
      message: "Category created.",
      category: serializeCategory({ ...doc, _id: result.insertedId }),
    });
  } catch (error) {
    if (error?.code === 11000) {
      throw new ApiError(409, "A category with this name already exists.");
    }
    throw error;
  }
};

// ---------- PATCH /admin/categories/:id ----------
export const adminUpdateCategory = async (req, res) => {
  const categoryId = toObjectId(req.params.id);
  if (!categoryId) throw new ApiError(404, "Category not found.");

  const existing = await collections
    .categories()
    .findOne({ _id: categoryId });
  if (!existing) throw new ApiError(404, "Category not found.");

  const updates = parseCategoryPayload(req.body || {});
  if (Object.keys(updates).length === 0) {
    throw new ApiError(400, "No valid fields to update.");
  }

  const previousName = existing.name || "";
  const renaming =
    updates.name !== undefined && updates.name !== previousName;

  if (updates.name !== undefined) {
    const duplicate = await findCategoryByName(updates.name);
    if (duplicate && !duplicate._id.equals(categoryId)) {
      throw new ApiError(409, "A category with this name already exists.");
    }
    if (renaming) {
      updates.nameLower = updates.name.toLowerCase();
      updates.slug = await uniqueSlug(updates.name, categoryId);
    }
  }

  const now = new Date();
  updates.updatedAt = now;

  await collections.categories().updateOne(
    { _id: categoryId },
    { $set: updates },
  );

  // Keep denormalized listing category names in sync after a rename.
  if (renaming) {
    const rx = { $regex: `^${escapeRegex(previousName)}$`, $options: "i" };
    await collections.listings().updateMany(
      {
        $or: [
          { categoryId },
          { categoryName: rx },
          { category: rx },
        ],
      },
      {
        $set: {
          categoryName: updates.name,
          category: updates.name,
          updatedAt: now,
        },
      },
    );
  }

  const updated = await collections
    .categories()
    .findOne({ _id: categoryId });

  res.send({
    success: true,
    message: renaming
      ? "Category updated and attached listings renamed."
      : "Category updated.",
    category: serializeCategory(updated),
  });
};

// ---------- DELETE /admin/categories/:id ----------
export const adminDeleteCategory = async (req, res) => {
  const categoryId = toObjectId(req.params.id);
  if (!categoryId) throw new ApiError(404, "Category not found.");

  const category = await collections
    .categories()
    .findOne({ _id: categoryId });
  if (!category) throw new ApiError(404, "Category not found.");

  const listingCount = await collections
    .listings()
    .countDocuments(listingCategoryFilter(category));

  if (listingCount > 0) {
    throw new ApiError(
      409,
      `Cannot delete "${category.name}" — ${listingCount} listing${listingCount === 1 ? " is" : "s are"} still attached. Move or delete ${listingCount === 1 ? "that listing" : "those listings"} first.`,
      { code: "CATEGORY_HAS_LISTINGS", details: { listingCount } },
    );
  }

  await collections.categories().deleteOne({ _id: categoryId });

  res.send({
    success: true,
    message: "Category deleted.",
    id: String(categoryId),
  });
};
