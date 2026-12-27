import { collections } from "../config/db.js";
import { ApiError } from "../middleware/error.js";
import { getVerifiedUser } from "../middleware/auth.js";
import {
  ensureCategory,
  findCategoryByName,
  serializeCategory,
} from "../models/categories.js";
import {
  findListingById,
  isPubliclyVisibleListing,
  serializeListing,
} from "../models/listings.js";
import { FREE_ACTIVE_ITEM_LIMIT } from "../services/paymentService.js";
import {
  cleanString,
  escapeRegex,
  normalizeStringArray,
  parsePositiveInt,
  parsePrice,
  toObjectId,
} from "../utils/helpers.js";
import { LISTING_CONDITIONS, LISTING_STATUSES } from "../models/schemas.js";

const isOwner = (doc, user) => {
  if (!doc || !user) return false;
  const sellerId = String(doc.sellerId || doc.vendorId || "");
  const sellerEmail = doc.sellerEmail || doc.vendorEmail || "";
  return (
    (user.id && sellerId === String(user.id)) ||
    (user.email && sellerEmail && sellerEmail === user.email)
  );
};

const normalizeImages = (body) => {
  const combined = [];
  if (Array.isArray(body.images)) combined.push(...body.images);
  if (typeof body.imageUrl === "string") combined.push(body.imageUrl);
  return normalizeStringArray(combined, { maxItems: 10, maxLength: 1000 });
};

const resolveCategory = async (body) => {
  const categoryId = toObjectId(body.categoryId);
  if (categoryId) {
    const byId = await collections.categories().findOne({ _id: categoryId });
    if (byId) return byId;
    throw new ApiError(400, "Invalid categoryId.");
  }

  const rawName = body.category ?? body.categoryName;
  const name = cleanString(rawName, { max: 60, required: true });
  if (!name) throw new ApiError(400, "A valid category is required.");

  return ensureCategory(name);
};

const parseCondition = (value, { fallback = "used" } = {}) => {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") return null;
  const condition = value.trim().toLowerCase();
  return LISTING_CONDITIONS.includes(condition) ? condition : null;
};

const listingFilterById = (id) => {
  const _id = toObjectId(id);
  if (!_id) throw new ApiError(404, "Listing not found");
  return _id;
};

// ---------- POST /menu-items and POST /listings ----------
export const createListing = async (req, res) => {
  const body = req.body || {};

  const title = cleanString(body.title ?? body.name, {
    max: 120,
    required: true,
  });
  if (!title) {
    throw new ApiError(400, "Title/name is required (max 120 characters).");
  }

  const description = cleanString(body.description ?? "", { max: 3000 });
  if (description === null) {
    throw new ApiError(400, "Description is too long.");
  }

  const price = parsePrice(body.price);
  if (price === null) {
    throw new ApiError(400, "Price must be a number greater than 0.");
  }

  const condition = parseCondition(body.condition);
  if (!condition) {
    throw new ApiError(
      400,
      `Condition must be one of: ${LISTING_CONDITIONS.join(", ")}.`,
    );
  }

  const location = cleanString(body.location ?? "", { max: 120 });
  if (location === null) throw new ApiError(400, "Location is too long.");

  const bodyVendorEmail =
    typeof body.vendorEmail === "string" ? body.vendorEmail.trim() : "";
  if (bodyVendorEmail && req.user.email && bodyVendorEmail !== req.user.email) {
    throw new ApiError(403, "You can only add listings to your own store.");
  }

  const sellerId = toObjectId(req.user.id);
  if (!sellerId) throw new ApiError(500, "Invalid authenticated account id.");

  // Premium gate uses the fresh DB-backed flag in req.user.
  if (req.user.premium !== true) {
    const activeCount = await collections.listings().countDocuments({
      sellerId,
      status: "approved",
    });
    if (activeCount >= FREE_ACTIVE_ITEM_LIMIT) {
      throw new ApiError(
        403,
        `Free plan allows up to ${FREE_ACTIVE_ITEM_LIMIT} active listings. Upgrade to Premium to publish more.`,
        { code: "PREMIUM_REQUIRED" },
      );
    }
  }

  const category = await resolveCategory(body);
  const now = new Date();

  // Status, featured flag and views are never accepted from client input.
  const newListing = {
    title,
    description,
    images: normalizeImages(body),
    price,
    categoryId: category._id,
    categoryName: category.name,
    condition,
    location,
    sellerId,
    sellerName: req.user.name || "",
    sellerEmail: req.user.email || "",
    status: "pending",
    isFeatured: false,
    views: 0,
    createdAt: now,
    updatedAt: now,
  };

  const result = await collections.listings().insertOne(newListing);

  res.send({
    success: true,
    message: "Listing submitted for admin approval.",
    result,
    item: serializeListing({ ...newListing, _id: result.insertedId }),
  });
};

// ---------- Phase 11: public search / filter / sort / pagination ----------
const PUBLIC_LISTING_FILTER = { status: { $in: ["approved", null, ""] } };

const SORT_DEFINITIONS = {
  newest: { name: "newest", spec: { createdAt: -1, _id: -1 } },
  oldest: { name: "oldest", spec: { createdAt: 1, _id: 1 } },
  price_asc: { name: "price_asc", spec: { price: 1, createdAt: -1, _id: -1 } },
  "price-asc": { name: "price_asc", spec: { price: 1, createdAt: -1, _id: -1 } },
  price_ascending: { name: "price_asc", spec: { price: 1, createdAt: -1, _id: -1 } },
  price_desc: { name: "price_desc", spec: { price: -1, createdAt: -1, _id: -1 } },
  "price-desc": { name: "price_desc", spec: { price: -1, createdAt: -1, _id: -1 } },
  price_descending: { name: "price_desc", spec: { price: -1, createdAt: -1, _id: -1 } },
  popular: { name: "popular", spec: { views: -1, createdAt: -1, _id: -1 } },
  popularity: { name: "popular", spec: { views: -1, createdAt: -1, _id: -1 } },
  views: { name: "popular", spec: { views: -1, createdAt: -1, _id: -1 } },
  "most-viewed": { name: "popular", spec: { views: -1, createdAt: -1, _id: -1 } },
  name_asc: { name: "name_asc", spec: { title: 1, _id: 1 } },
  "name-asc": { name: "name_asc", spec: { title: 1, _id: 1 } },
  name_desc: { name: "name_desc", spec: { title: -1, _id: -1 } },
  "name-desc": { name: "name_desc", spec: { title: -1, _id: -1 } },
};

const resolvePublicSort = (sort, order, { strict = false } = {}) => {
  const raw =
    typeof sort === "string" ? sort.trim().toLowerCase() : "";
  const direction = String(order || "").toLowerCase() === "desc" ? -1 : 1;

  if (!raw) return SORT_DEFINITIONS.newest;

  // Legacy sort=price|name&order=asc|desc API
  if (raw === "price") {
    return direction === -1
      ? SORT_DEFINITIONS.price_desc
      : SORT_DEFINITIONS.price_asc;
  }
  if (raw === "name" || raw === "title") {
    return direction === -1
      ? SORT_DEFINITIONS.name_desc
      : SORT_DEFINITIONS.name_asc;
  }
  if (raw === "createdat") {
    return direction === 1
      ? SORT_DEFINITIONS.oldest
      : SORT_DEFINITIONS.newest;
  }
  if (raw === "createdat_desc") return SORT_DEFINITIONS.newest;

  const definition = SORT_DEFINITIONS[raw];
  if (definition) return definition;

  if (strict) {
    throw new ApiError(
      400,
      "Invalid sort option. Use newest, price_asc, price_desc, popular or name_asc.",
    );
  }
  return SORT_DEFINITIONS.newest;
};

// Builds the Mongo filter/sort shared by GET /listings and GET /listings/search.
const buildPublicListingQuery = (query = {}, { strictSort = false } = {}) => {
  const {
    search,
    category,
    categoryId,
    location,
    condition,
    sellerId,
    featured,
    sort,
    order,
    minPrice,
    maxPrice,
  } = query;

  const andConditions = [{ ...PUBLIC_LISTING_FILTER }];
  const cleanSearch = typeof search === "string" ? search.trim() : "";
  const cleanCategory = typeof category === "string" ? category.trim() : "";
  const cleanLocation = typeof location === "string" ? location.trim() : "";

  const rawCategory = cleanCategory || categoryId;
  if (rawCategory && cleanCategory.toLowerCase() !== "all") {
    const categoryOid = toObjectId(categoryId) || toObjectId(cleanCategory);
    const rx = { $regex: escapeRegex(String(rawCategory)), $options: "i" };
    andConditions.push(
      categoryOid
        ? { $or: [{ categoryId: categoryOid }, { categoryName: rx }] }
        : { $or: [{ categoryName: rx }, { category: rx }] },
    );
  }

  if (cleanLocation) {
    andConditions.push({
      location: { $regex: escapeRegex(cleanLocation), $options: "i" },
    });
  }

  let parsedCondition = "";
  if (condition) {
    const parsed = parseCondition(condition, { fallback: null });
    if (!parsed) throw new ApiError(400, "Invalid condition filter.");
    parsedCondition = parsed;
    andConditions.push({ condition: parsed });
  }

  if (sellerId) {
    const sellerOid = toObjectId(sellerId);
    if (!sellerOid) throw new ApiError(400, "Invalid sellerId filter.");
    andConditions.push({ sellerId: sellerOid });
  }

  if (featured === "true") andConditions.push({ isFeatured: true });

  let min = null;
  let max = null;
  if (minPrice !== undefined && minPrice !== "") {
    const n = Number(minPrice);
    if (!Number.isFinite(n) || n < 0) throw new ApiError(400, "Invalid minPrice.");
    min = n;
  }
  if (maxPrice !== undefined && maxPrice !== "") {
    const n = Number(maxPrice);
    if (!Number.isFinite(n) || n < 0) throw new ApiError(400, "Invalid maxPrice.");
    max = n;
  }
  if (min !== null && max !== null && min > max) {
    throw new ApiError(400, "minPrice cannot be greater than maxPrice.");
  }
  if (min !== null || max !== null) {
    const range = {};
    if (min !== null) range.$gte = min;
    if (max !== null) range.$lte = max;
    andConditions.push({ price: range });
  }

  if (cleanSearch) {
    const rx = { $regex: escapeRegex(cleanSearch), $options: "i" };
    andConditions.push({
      $or: [{ title: rx }, { name: rx }, { description: rx }],
    });
  }

  const filter =
    andConditions.length === 1 ? andConditions[0] : { $and: andConditions };
  const sortDefinition = resolvePublicSort(sort, order, { strict: strictSort });

  return {
    filter,
    sortSpec: sortDefinition.spec,
    sortName: sortDefinition.name,
    filters: {
      search: cleanSearch,
      category: cleanCategory,
      location: cleanLocation,
      condition: parsedCondition,
      minPrice: min,
      maxPrice: max,
      sort: sortDefinition.name,
    },
  };
};

// Shared paginated search used by GET /listings/search and (when page/limit
// are supplied) by the legacy GET /listings route.
export const searchPublicListingsData = async (
  query = {},
  { strictSort = false } = {},
) => {
  const { filter, sortSpec, sortName, filters } = buildPublicListingQuery(
    query,
    { strictSort },
  );

  const page = parsePositiveInt(query.page, {
    min: 1,
    max: 1_000_000,
    fallback: 1,
  });
  if (page === null) {
    throw new ApiError(400, "page must be a positive integer.");
  }

  const limit = parsePositiveInt(query.limit, {
    min: 1,
    max: 48,
    fallback: 12,
  });
  if (limit === null) {
    throw new ApiError(400, "limit must be an integer between 1 and 48.");
  }

  const skip = (page - 1) * limit;

  const [total, items, categoryRows, locationRows] = await Promise.all([
    collections.listings().countDocuments(filter),
    collections
      .listings()
      .find(filter)
      .sort(sortSpec)
      .skip(skip)
      .limit(limit)
      .toArray(),
    collections
      .listings()
      .aggregate([
        { $match: { ...PUBLIC_LISTING_FILTER } },
        {
          $group: {
            _id: {
              $ifNull: ["$categoryName", { $ifNull: ["$category", "Uncategorized"] }],
            },
            count: { $sum: 1 },
          },
        },
        { $sort: { count: -1, _id: 1 } },
        { $project: { _id: 0, name: "$_id", count: 1 } },
      ])
      .toArray(),
    collections
      .listings()
      .aggregate([
        {
          $match: {
            ...PUBLIC_LISTING_FILTER,
            location: { $type: "string", $ne: "" },
          },
        },
        { $group: { _id: "$location", count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
        { $project: { _id: 0, name: "$_id", count: 1 } },
      ])
      .toArray(),
  ]);

  const totalPages = Math.ceil(total / limit);
  const pagination = {
    page,
    limit,
    total,
    totalPages,
    hasNextPage: page < totalPages,
    hasPrevPage: page > 1 && total > 0,
  };

  return {
    success: true,
    items: items.map(serializeListing),
    pagination,
    // Top-level aliases keep the response easy to consume for new clients.
    page,
    limit,
    total,
    totalPages,
    sort: sortName,
    filters,
    facets: {
      categories: categoryRows.map((row) => row.name).filter(Boolean),
      locations: locationRows.map((row) => row.name).filter(Boolean),
      categoryCounts: categoryRows,
      locationCounts: locationRows,
      conditions: LISTING_CONDITIONS,
    },
  };
};

// ---------- GET /menu-items/search and /listings/search (public) ----------
export const searchPublicListings = async (req, res) => {
  const result = await searchPublicListingsData(req.query, {
    strictSort: true,
  });
  res.send(result);
};

// ---------- GET /menu-items and GET /listings (public) ----------
export const getPublicListings = async (req, res) => {
  const paginationRequested =
    req.query.page !== undefined || req.query.limit !== undefined;

  if (paginationRequested) {
    const result = await searchPublicListingsData(req.query, {
      strictSort: false,
    });
    res.send(result);
    return;
  }

  const { filter, sortSpec } = buildPublicListingQuery(req.query, {
    strictSort: false,
  });
  const items = await collections
    .listings()
    .find(filter)
    .sort(sortSpec)
    .toArray();

  res.send(items.map(serializeListing));
};

// ---------- GET /menu-items/vendor/:email and /listings/vendor/:email ----------
export const getSellerListings = async (req, res) => {
  const email = req.params.email;

  if (email !== req.user.email && req.user.role !== "admin") {
    throw new ApiError(403, "You can only view your own listings.");
  }

  const items = await collections
    .listings()
    .find({ $or: [{ sellerEmail: email }, { vendorEmail: email }] })
    .sort({ createdAt: -1 })
    .toArray();

  res.send(items.map(serializeListing));
};

// ---------- GET /menu-items/:id and /listings/:id (public details) ----------
export const getListingById = async (req, res) => {
  const _id = listingFilterById(req.params.id);
  const item = await findListingById(_id);
  if (!item) throw new ApiError(404, "Listing not found");

  const publiclyVisible = isPubliclyVisibleListing(item);

  if (!publiclyVisible) {
    const viewer = await getVerifiedUser(req);

    if (!isOwner(item, viewer) && viewer?.role !== "admin") {
      throw new ApiError(404, "Listing not found");
    }
  } else {
    // Views are incremented server-side only.
    await collections
      .listings()
      .updateOne({ _id }, { $inc: { views: 1 } });
    item.views = (Number(item.views) || 0) + 1;
  }

  res.send(serializeListing(item));
};

// ---------- PUT /menu-items/:id and PUT /listings/:id ----------
export const updateListing = async (req, res) => {
  const _id = listingFilterById(req.params.id);
  const item = await findListingById(_id);
  if (!item) throw new ApiError(404, "Listing not found");

  const isAdmin = req.user.role === "admin";
  if (!isAdmin && !isOwner(item, req.user)) {
    throw new ApiError(403, "You can only update your own listings.");
  }

  const body = req.body || {};
  const updates = {};

  if (body.title !== undefined || body.name !== undefined) {
    const title = cleanString(body.title ?? body.name, {
      max: 120,
      required: true,
    });
    if (!title) throw new ApiError(400, "Title/name can't be empty.");
    updates.title = title;
  }

  if (body.description !== undefined) {
    const description = cleanString(body.description, { max: 3000 });
    if (description === null) throw new ApiError(400, "Description is too long.");
    updates.description = description;
  }

  if (body.price !== undefined) {
    const price = parsePrice(body.price);
    if (price === null) {
      throw new ApiError(400, "Price must be a number greater than 0.");
    }
    updates.price = price;
  }

  if (body.condition !== undefined) {
    const condition = parseCondition(body.condition, { fallback: null });
    if (!condition) {
      throw new ApiError(
        400,
        `Condition must be one of: ${LISTING_CONDITIONS.join(", ")}.`,
      );
    }
    updates.condition = condition;
  }

  if (body.location !== undefined) {
    const location = cleanString(body.location, { max: 120 });
    if (location === null) throw new ApiError(400, "Location is too long.");
    updates.location = location;
  }

  if (
    body.category !== undefined ||
    body.categoryName !== undefined ||
    body.categoryId !== undefined
  ) {
    const category = await resolveCategory(body);
    updates.categoryId = category._id;
    updates.categoryName = category.name;
  }

  if (body.images !== undefined || body.imageUrl !== undefined) {
    updates.images = normalizeImages(body);
  }

  if (body.isFeatured !== undefined) {
    if (!isAdmin) {
      throw new ApiError(403, "Only admins can feature a listing.");
    }
    if (typeof body.isFeatured !== "boolean") {
      throw new ApiError(400, "isFeatured must be a boolean.");
    }
    updates.isFeatured = body.isFeatured;
  }

  // Sellers may only pause/reactivate an already published listing.
  if (body.status !== undefined) {
    const next = body.status;
    if (!["approved", "inactive"].includes(next)) {
      throw new ApiError(
        400,
        "Status can only be toggled between approved and inactive.",
      );
    }

    const currentStatus = item.status || "approved";
    if (!["approved", "inactive"].includes(currentStatus)) {
      throw new ApiError(
        409,
        "Only published listings can be paused. Wait for admin approval first.",
      );
    }

    if (next === "approved" && currentStatus === "inactive") {
      if (req.user.premium !== true) {
        const sellerId = item.sellerId || toObjectId(item.vendorId);
        const activeCount = await collections.listings().countDocuments({
          sellerId,
          status: "approved",
          _id: { $ne: _id },
        });
        if (activeCount >= FREE_ACTIVE_ITEM_LIMIT) {
          throw new ApiError(
            403,
            `Free plan allows up to ${FREE_ACTIVE_ITEM_LIMIT} active listings. Upgrade to Premium to publish more.`,
            { code: "PREMIUM_REQUIRED" },
          );
        }
      }
    }

    updates.status = next;
  }

  if (Object.keys(updates).length === 0) {
    throw new ApiError(400, "No valid fields to update.");
  }

  updates.updatedAt = new Date();

  const result = await collections
    .listings()
    .updateOne({ _id }, { $set: updates });

  res.send({
    success: true,
    result,
    updated: updates,
    item: serializeListing({ ...item, ...updates }),
  });
};

// ---------- DELETE /menu-items/:id and DELETE /listings/:id ----------
export const deleteListing = async (req, res) => {
  const _id = listingFilterById(req.params.id);
  const item = await findListingById(_id);
  if (!item) throw new ApiError(404, "Listing not found");

  const isAdmin = req.user.role === "admin";
  if (!isAdmin && !isOwner(item, req.user)) {
    throw new ApiError(403, "You can only delete your own listings.");
  }

  const result = await collections.listings().deleteOne({ _id });
  res.send({ success: true, result });
};

// ---------- Admin listing management ----------
export const getAdminListings = async (req, res) => {
  const { search, status, category, featured, condition, sellerId, sort } =
    req.query;
  const conditions = [];

  if (status) {
    if (!LISTING_STATUSES.includes(status)) {
      throw new ApiError(400, "Invalid status filter.");
    }
    conditions.push({ status });
  }

  if (category) {
    const rx = { $regex: `^${escapeRegex(String(category))}$`, $options: "i" };
    conditions.push({ $or: [{ categoryName: rx }, { category: rx }] });
  }

  if (featured === "true") {
    conditions.push({ isFeatured: true });
  } else if (featured === "false") {
    conditions.push({ isFeatured: { $ne: true } });
  }

  if (condition) {
    const parsed = parseCondition(condition, { fallback: null });
    if (!parsed) throw new ApiError(400, "Invalid condition filter.");
    conditions.push({ condition: parsed });
  }

  if (sellerId) {
    const sellerOid = toObjectId(sellerId);
    if (!sellerOid) throw new ApiError(400, "Invalid sellerId filter.");
    conditions.push({
      $or: [{ sellerId: sellerOid }, { vendorId: sellerOid }],
    });
  }

  if (search) {
    const rx = { $regex: escapeRegex(String(search)), $options: "i" };
    conditions.push({
      $or: [
        { title: rx },
        { name: rx },
        { description: rx },
        { sellerName: rx },
        { vendorName: rx },
        { sellerEmail: rx },
        { vendorEmail: rx },
        { categoryName: rx },
        { location: rx },
      ],
    });
  }

  const filter = conditions.length ? { $and: conditions } : {};
  let sortSpec = { createdAt: -1 };
  if (sort === "oldest") sortSpec = { createdAt: 1 };
  else if (sort === "price_asc") sortSpec = { price: 1 };
  else if (sort === "price_desc") sortSpec = { price: -1 };
  else if (sort === "title_asc") sortSpec = { title: 1 };
  else if (sort === "title_desc") sortSpec = { title: -1 };
  else if (sort === "views") sortSpec = { views: -1 };
  else if (sort === "featured") {
    sortSpec = { isFeatured: -1, createdAt: -1 };
  }

  const items = await collections
    .listings()
    .find(filter)
    .sort(sortSpec)
    .toArray();

  res.send(items.map(serializeListing));
};

export const adminUpdateListingStatus = async (req, res) => {
  const _id = listingFilterById(req.params.id);
  const { status, isFeatured } = req.body || {};

  if (status === undefined && isFeatured === undefined) {
    throw new ApiError(400, "Status or isFeatured is required.");
  }

  const updates = {
    updatedAt: new Date(),
    reviewedAt: new Date(),
    reviewedBy: toObjectId(req.user.id) || undefined,
  };

  if (status !== undefined) {
    if (!LISTING_STATUSES.includes(status)) {
      throw new ApiError(400, "Invalid status.");
    }
    updates.status = status;
  }

  if (isFeatured !== undefined) {
    if (typeof isFeatured !== "boolean") {
      throw new ApiError(400, "isFeatured must be a boolean.");
    }
    updates.isFeatured = isFeatured;
  }

  if (updates.reviewedBy === undefined) delete updates.reviewedBy;

  const result = await collections
    .listings()
    .updateOne({ _id }, { $set: updates });

  if (result.matchedCount === 0) {
    throw new ApiError(404, "Listing not found");
  }

  res.send({
    success: true,
    status: updates.status,
    isFeatured: updates.isFeatured,
    result,
  });
};

export const adminDeleteListing = async (req, res) => {
  const _id = listingFilterById(req.params.id);
  const result = await collections.listings().deleteOne({ _id });

  if (result.deletedCount === 0) {
    throw new ApiError(404, "Listing not found");
  }

  res.send({ success: true, result });
};
