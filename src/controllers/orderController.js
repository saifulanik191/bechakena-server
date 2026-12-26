import { collections } from "../config/db.js";
import { ApiError } from "../middleware/error.js";
import {
  buildBuyerOrdersFilter,
  buildOrderTimeline,
  isOrderOwnedByBuyer,
  isReceiptAvailable,
  serializeOrder,
} from "../models/orders.js";
import { isPubliclyVisibleListing } from "../models/listings.js";
import { serializeReview } from "../models/reviews.js";
import { findLatestApplicationForUser } from "../models/sellerApplications.js";
import {
  findUserByEmail,
  findUserById,
  normalizeRole,
  normalizeSellerStatus,
} from "../models/users.js";
import {
  ORDER_STATUSES,
  PAYMENT_STATUSES,
  REFUND_STATUSES,
} from "../models/schemas.js";
import {
  cleanString,
  escapeRegex,
  isPlainObject,
  parsePositiveInt,
  toObjectId,
} from "../utils/helpers.js";

const ORDER_SELLER_STATUSES = ["accepted", "rejected", "shipped"];

const resolveListingSeller = async (listing) => {
  const direct =
    toObjectId(listing.sellerId) ||
    toObjectId(listing.vendorId) ||
    (await findUserByEmail(listing.sellerEmail || listing.vendorEmail))?._id;

  return direct || null;
};

const orderOwnedByBuyer = isOrderOwnedByBuyer;

const orderOwnedBySeller = (order, user) =>
  String(order.sellerId || order.vendorId || "") === String(user.id) ||
  (user.email &&
    (order.sellerEmail || order.vendorEmail) === user.email);

// ---------- POST /orders ----------
export const createOrder = async (req, res) => {
  const body = req.body || {};

  const listingId = toObjectId(body.listingId ?? body.itemId);
  if (!listingId) {
    throw new ApiError(400, "A valid listing is required.");
  }

  const quantity = parsePositiveInt(body.quantity, {
    min: 1,
    max: 100,
    fallback: 1,
  });
  if (quantity === null) {
    throw new ApiError(400, "Quantity must be a whole number between 1 and 100.");
  }

  if (!body.deliveryDate) {
    throw new ApiError(400, "Delivery date is required.");
  }
  const dateObj = new Date(body.deliveryDate);
  if (Number.isNaN(dateObj.getTime())) {
    throw new ApiError(400, "Invalid delivery date.");
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (dateObj < today) {
    throw new ApiError(400, "Delivery date can't be in the past.");
  }
  const normalizedDate = dateObj.toISOString().slice(0, 10);

  const rawAddress = isPlainObject(body.shippingAddress)
    ? body.shippingAddress.address
    : (body.shippingAddress ?? body.deliveryAddress);
  const shippingAddress = cleanString(rawAddress, {
    max: 500,
    required: true,
  });
  if (!shippingAddress) {
    throw new ApiError(400, "Shipping/delivery address is required.");
  }

  const message = cleanString(body.message ?? "", { max: 1000 });
  if (message === null) throw new ApiError(400, "Message is too long.");

  if (req.user.role === "admin") {
    throw new ApiError(403, "Admins can't place orders.");
  }

  const listing = await collections.listings().findOne({ _id: listingId });
  if (!listing || !isPubliclyVisibleListing(listing)) {
    throw new ApiError(404, "Listing not found or not available for ordering.");
  }

  const listingSellerEmail = listing.sellerEmail || listing.vendorEmail || "";
  const listingSellerId = String(listing.sellerId || listing.vendorId || "");

  // Sellers can't order their own listing.
  if (
    (req.user.id && listingSellerId === String(req.user.id)) ||
    (req.user.email && listingSellerEmail === req.user.email)
  ) {
    throw new ApiError(403, "You can't order your own listing.");
  }

  const buyerId = toObjectId(req.user.id);
  if (!buyerId) throw new ApiError(500, "Invalid authenticated account id.");

  // A listing is a single marketplace item: once a paid order exists for it
  // (any buyer), no further orders/payments are allowed.
  const soldOrder = await collections.orders().findOne({
    listingId,
    paymentStatus: "paid",
    status: { $in: ["confirmed", "accepted", "shipped", "delivered"] },
  });
  if (soldOrder) {
    throw new ApiError(409, "This listing has already been sold.");
  }

  const duplicate = await collections.orders().findOne({
    listingId,
    buyerId,
    deliveryDate: normalizedDate,
    status: { $in: ["pending", "confirmed", "accepted", "shipped"] },
  });
  if (duplicate) {
    throw new ApiError(
      409,
      "You already have an active order for this listing on that delivery date.",
    );
  }

  // Price and totals are always taken from the listing document, never from
  // the request body.
  const unitPrice = Number(listing.price);
  if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
    throw new ApiError(409, "Listing price is unavailable.");
  }
  const amount = Math.round(unitPrice * quantity * 100) / 100;

  const sellerId = await resolveListingSeller(listing);
  if (!sellerId) {
    throw new ApiError(409, "Listing seller is unavailable.");
  }

  let sellerName = listing.sellerName || listing.vendorName || "";
  if (!sellerName) {
    sellerName = (await findUserByEmail(listingSellerEmail))?.name || "";
  }

  const now = new Date();
  const newOrder = {
    buyerId,
    sellerId,
    listingId,
    amount,
    unitPrice,
    quantity,
    status: "pending",
    paymentStatus: "unpaid",
    shippingAddress,
    deliveryDate: normalizedDate,
    message,
    listingTitle: listing.title || listing.name || "",
    listingImage:
      (Array.isArray(listing.images) && listing.images[0]) ||
      listing.imageUrl ||
      "",
    buyerName: req.user.name || "",
    buyerEmail: req.user.email || "",
    sellerName,
    sellerEmail: listingSellerEmail,
    createdAt: now,
    updatedAt: now,
  };

  const result = await collections.orders().insertOne(newOrder);

  res.send({
    success: true,
    message: "Order placed! The seller will review it shortly.",
    result,
    order: serializeOrder({ ...newOrder, _id: result.insertedId }),
  });
};

// ---------- GET /orders/mine (buyer's own orders; identity from token) ----------
export const getMyOrders = async (req, res) => {
  const filter = buildBuyerOrdersFilter(req.user);

  const orders = await collections
    .orders()
    .find(filter)
    .sort({ createdAt: -1 })
    .toArray();

  res.send(orders.map(serializeOrder));
};

// ---------- GET /orders/customer/:email ----------
export const getCustomerOrders = async (req, res) => {
  const email = req.params.email;
  const emailMatches =
    typeof req.user.email === "string" &&
    typeof email === "string" &&
    email.toLowerCase() === req.user.email.toLowerCase();

  if (!emailMatches && req.user.role !== "admin") {
    // Never reveal that another buyer's orders exist.
    throw new ApiError(404, "Orders not found.");
  }

  const filter =
    req.user.role === "admin"
      ? { $or: [{ buyerEmail: email }, { customerEmail: email }] }
      : buildBuyerOrdersFilter(req.user);

  const orders = await collections
    .orders()
    .find(filter)
    .sort({ createdAt: -1 })
    .toArray();

  res.send(orders.map(serializeOrder));
};

// ---------- Shared order detail payload ----------
const enrichOrderDetail = async (order) => {
  const listingOid = toObjectId(order.listingId || order.itemId);
  const sellerOid = toObjectId(order.sellerId || order.vendorId);
  const buyerOid = toObjectId(order.buyerId || order.customerId);

  const [listing, sellerById, sellerByEmail] = await Promise.all([
    listingOid ? collections.listings().findOne({ _id: listingOid }) : null,
    sellerOid ? findUserById(sellerOid) : null,
    findUserByEmail(order.sellerEmail || order.vendorEmail || ""),
  ]);
  const seller = sellerById || sellerByEmail || null;

  const reviewFilter = [{ orderId: order._id }];
  if (listingOid && buyerOid) {
    reviewFilter.push({ listingId: listingOid, buyerId: buyerOid });
  }

  const [latestApplication, review] = await Promise.all([
    seller ? findLatestApplicationForUser(seller._id) : null,
    buyerOid
      ? collections.reviews().findOne({ $or: reviewFilter })
      : null,
  ]);

  const status = order.status || "pending";
  const paymentStatus = order.paymentStatus || "unpaid";
  const receiptAvailable = isReceiptAvailable(order);

  const liveImages = Array.isArray(listing?.images) ? listing.images : [];
  const product = {
    id: listingOid ? String(listingOid) : "",
    title: listing?.title || listing?.name || order.listingTitle || "Listing",
    image:
      liveImages[0] ||
      listing?.imageUrl ||
      order.listingImage ||
      "",
    description: listing?.description || "",
    unitPrice: Number(order.unitPrice ?? order.price) || 0,
    quantity: Number(order.quantity) || 1,
    amount: Number(order.amount ?? order.total) || 0,
    condition: listing?.condition || "",
    categoryName: listing?.categoryName || listing?.category || "",
    location: listing?.location || "",
    listingStatus: listing?.status || "",
    available: Boolean(listing && isPubliclyVisibleListing(listing)),
  };

  const sellerInfo = {
    id: seller ? String(seller._id) : String(order.sellerId || ""),
    name: seller?.name || order.sellerName || order.vendorName || "Seller",
    businessName:
      seller?.businessName || latestApplication?.businessName || "",
    email: seller?.email || order.sellerEmail || order.vendorEmail || "",
    memberSince: seller?.createdAt || null,
    verified: seller
      ? normalizeRole(seller.role) === "seller" &&
        normalizeSellerStatus(seller) === "approved" &&
        seller.sellerSuspended !== true
      : false,
  };

  const payment = {
    status: paymentStatus,
    amount: Number(order.amount ?? order.total) || 0,
    currency: "BDT",
    method: order.paymentMethod || "",
    paidAt: order.paidAt || null,
    stripeSessionId: order.stripeSessionId || "",
    paymentIntentId: order.paymentIntentId || "",
    refundStatus: order.refundStatus || "none",
    refundAmount: Number(order.refundAmount) || 0,
    refundReason: order.refundReason || "",
    refundNote: order.refundNote || "",
    refundRequestedAt: order.refundRequestedAt || null,
    refundHandledAt: order.refundHandledAt || null,
    refundedAt: order.refundedAt || null,
    receiptAvailable,
  };

  const eligibility = {
    canMarkDelivered: status === "accepted" || status === "shipped",
    canCancel: status === "pending",
    canPay:
      status === "pending" &&
      (paymentStatus === "unpaid" || paymentStatus === "failed"),
    canReview: status === "delivered" && !review,
    hasReview: Boolean(review),
    receiptAvailable,
  };

  return {
    order: serializeOrder(order),
    product,
    seller: sellerInfo,
    payment,
    timeline: buildOrderTimeline(order),
    review: review
      ? serializeReview(review, { includePrivate: true })
      : null,
    eligibility,
  };
};

// ---------- GET /orders/:id (buyer's own order details) ----------
export const getOrderById = async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw new ApiError(404, "Order not found");

  const order = await collections.orders().findOne({ _id });
  if (!order) throw new ApiError(404, "Order not found");

  const isAdmin = req.user.role === "admin";
  if (!isAdmin && !orderOwnedByBuyer(order, req.user)) {
    // Do not reveal that another buyer's order exists.
    throw new ApiError(404, "Order not found");
  }

  res.send(await enrichOrderDetail(order));
};

// ---------- POST /orders/:id/deliver (buyer confirms delivery) ----------
export const markOrderDelivered = async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw new ApiError(404, "Order not found");

  const order = await collections.orders().findOne({ _id });
  if (!order) throw new ApiError(404, "Order not found");

  if (!orderOwnedByBuyer(order, req.user)) {
    throw new ApiError(404, "Order not found");
  }

  if (order.status === "delivered") {
    throw new ApiError(409, "This order has already been marked as delivered.");
  }

  if (order.status !== "accepted" && order.status !== "shipped") {
    throw new ApiError(
      409,
      `Only shipped or accepted orders can be marked as delivered - this order is ${order.status || "pending"}.`,
    );
  }

  const now = new Date();
  const result = await collections.orders().updateOne(
    { _id, status: { $in: ["accepted", "shipped"] } },
    { $set: { status: "delivered", deliveredAt: now, updatedAt: now } },
  );

  if (result.matchedCount === 0) {
    throw new ApiError(409, "This order can no longer be marked as delivered.");
  }

  const updated = await collections.orders().findOne({ _id });
  const detail = await enrichOrderDetail(updated);

  res.send({
    success: true,
    message:
      "Order marked as delivered. You can now leave a review and download your receipt.",
    ...detail,
  });
};

// ---------- GET /orders/:id/receipt (downloadable HTML receipt) ----------
const escapeHtml = (value) =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const formatTakaHtml = (value) => {
  const amount = Number(value) || 0;
  return `&#2547;${amount.toLocaleString("en-IN", {
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
};

const formatReceiptDate = (value) => {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
};

const buildReceiptHtml = ({ order, product, seller, payment, buyer }) => {
  const receiptNo = `BKN-${String(order._id).slice(-8).toUpperCase()}`;
  const issuedAt = new Date();
  const subtotal = (Number(product.unitPrice) || 0) * (Number(product.quantity) || 1);

  const refundRow =
    payment.refundStatus && payment.refundStatus !== "none"
      ? `<tr><td class="label">Refund status</td><td>${escapeHtml(
          payment.refundStatus,
        )}${payment.refundAmount ? ` (${formatTakaHtml(payment.refundAmount)})` : ""}</td></tr>`
      : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>BechaKena Receipt ${escapeHtml(receiptNo)}</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 32px 16px; background: #f7f4ee; color: #14201c; font-family: "Segoe UI", Arial, sans-serif; line-height: 1.5; }
  .sheet { max-width: 760px; margin: 0 auto; background: #fff; border: 1px solid #e3dcd0; border-radius: 20px; overflow: hidden; }
  .head { display: flex; justify-content: space-between; gap: 16px; flex-wrap: wrap; padding: 28px 32px; background: #15493a; color: #fff; }
  .brand { font-size: 22px; font-weight: 800; letter-spacing: -0.02em; }
  .brand small { display: block; font-size: 12px; font-weight: 600; opacity: 0.75; letter-spacing: 0.08em; text-transform: uppercase; }
  .meta { text-align: right; font-size: 13px; }
  .meta strong { display: block; font-size: 16px; }
  .body { padding: 28px 32px 32px; }
  .parties { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; margin-bottom: 24px; }
  .card { border: 1px solid #efebe3; background: #fbfaf8; border-radius: 14px; padding: 14px 16px; }
  .card h3 { margin: 0 0 6px; font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: #8a9691; }
  .card p { margin: 2px 0; font-size: 14px; }
  .muted { color: #5c6b65; }
  table { width: 100%; border-collapse: collapse; }
  .items th { text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: #8a9691; padding: 0 0 8px; border-bottom: 2px solid #efebe3; }
  .items td { padding: 12px 0; border-bottom: 1px solid #efebe3; font-size: 14px; vertical-align: top; }
  .items .num { text-align: right; white-space: nowrap; }
  .totals { margin-top: 16px; margin-left: auto; max-width: 300px; }
  .totals td { padding: 6px 0; font-size: 14px; }
  .totals .label { color: #5c6b65; }
  .totals .num { text-align: right; font-weight: 700; }
  .totals .grand td { border-top: 2px solid #15493a; padding-top: 10px; font-size: 16px; font-weight: 800; color: #15493a; }
  .payment { margin-top: 24px; border: 1px solid #efebe3; border-radius: 14px; padding: 14px 16px; }
  .payment table td { padding: 4px 0; font-size: 14px; }
  .payment .label { width: 160px; color: #5c6b65; }
  .badge { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; background: #eef5f2; color: #15493a; }
  .foot { margin-top: 24px; padding-top: 16px; border-top: 1px solid #efebe3; font-size: 12px; color: #8a9691; }
</style>
</head>
<body>
  <div class="sheet">
    <div class="head">
      <div class="brand">BechaKena.com<small>Order receipt</small></div>
      <div class="meta">
        <strong>${escapeHtml(receiptNo)}</strong>
        Issued ${escapeHtml(formatReceiptDate(issuedAt))}<br />
        Order date ${escapeHtml(formatReceiptDate(order.createdAt))}
      </div>
    </div>
    <div class="body">
      <div class="parties">
        <div class="card">
          <h3>Billed to</h3>
          <p><strong>${escapeHtml(buyer.name || "Buyer")}</strong></p>
          <p class="muted">${escapeHtml(buyer.email || "—")}</p>
          <p class="muted">${escapeHtml(order.shippingAddress || "—")}</p>
        </div>
        <div class="card">
          <h3>Sold by</h3>
          <p><strong>${escapeHtml(seller.businessName || seller.name || "Seller")}</strong></p>
          ${seller.businessName && seller.name ? `<p class="muted">${escapeHtml(seller.name)}</p>` : ""}
          <p class="muted">${escapeHtml(seller.email || "—")}</p>
        </div>
      </div>

      <table class="items">
        <thead>
          <tr><th>Item</th><th class="num">Qty</th><th class="num">Unit price</th><th class="num">Amount</th></tr>
        </thead>
        <tbody>
          <tr>
            <td>${escapeHtml(product.title)}</td>
            <td class="num">${escapeHtml(product.quantity)}</td>
            <td class="num">${formatTakaHtml(product.unitPrice)}</td>
            <td class="num">${formatTakaHtml(product.amount)}</td>
          </tr>
        </tbody>
      </table>

      <table class="totals">
        <tr><td class="label">Subtotal</td><td class="num">${formatTakaHtml(subtotal)}</td></tr>
        <tr><td class="label">Delivery</td><td class="num">—</td></tr>
        <tr class="grand"><td>Total</td><td class="num">${formatTakaHtml(payment.amount)}</td></tr>
      </table>

      <div class="payment">
        <table>
          <tr><td class="label">Order ID</td><td>${escapeHtml(order._id)}</td></tr>
          <tr><td class="label">Order status</td><td><span class="badge">${escapeHtml(order.status)}</span></td></tr>
          <tr><td class="label">Payment status</td><td><span class="badge">${escapeHtml(payment.status)}</span></td></tr>
          <tr><td class="label">Delivered on</td><td>${escapeHtml(formatReceiptDate(order.deliveredAt))}</td></tr>
          ${refundRow}
        </table>
      </div>

      <p class="foot">This is a system-generated receipt from BechaKena.com for order ${escapeHtml(order._id)}. Keep it for your records.</p>
    </div>
  </div>
</body>
</html>`;
};

export const downloadOrderReceipt = async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw new ApiError(404, "Order not found");

  const order = await collections.orders().findOne({ _id });
  if (!order) throw new ApiError(404, "Order not found");

  if (!orderOwnedByBuyer(order, req.user)) {
    throw new ApiError(404, "Order not found");
  }

  if (!isReceiptAvailable(order)) {
    throw new ApiError(
      409,
      "A receipt isn't available yet. It becomes downloadable once the order is marked as delivered or paid.",
    );
  }

  const detail = await enrichOrderDetail(order);
  const buyer = {
    name: order.buyerName || req.user.name || "",
    email: order.buyerEmail || req.user.email || "",
  };
  const html = buildReceiptHtml({
    order: detail.order,
    product: detail.product,
    seller: detail.seller,
    payment: detail.payment,
    buyer,
  });

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="bechakena-receipt-${String(order._id)}.html"`,
  );
  res.setHeader("Cache-Control", "no-store");
  res.send(html);
};

// ---------- GET /orders/vendor/:email ----------
export const getVendorOrders = async (req, res) => {
  const email = req.params.email;

  if (email !== req.user.email && req.user.role !== "admin") {
    throw new ApiError(403, "You can only view orders for your own store.");
  }

  const sellerId = toObjectId(req.user.id);
  const ownerFilter =
    req.user.role === "admin"
      ? { $or: [{ sellerEmail: email }, { vendorEmail: email }] }
      : {
          $or: [
            ...(sellerId ? [{ sellerId }] : []),
            { sellerEmail: req.user.email },
            { vendorEmail: req.user.email },
          ],
        };
  // Orders only reach the seller dashboard after payment is verified.
  const filter = {
    $and: [ownerFilter, { paymentStatus: { $in: ["paid", "refunded"] } }],
  };

  const orders = await collections
    .orders()
    .find(filter)
    .sort({ createdAt: -1 })
    .toArray();

  res.send(orders.map(serializeOrder));
};

// ---------- PUT /orders/:id (seller accept/reject a pending order once) ----------
export const updateOrderStatus = async (req, res) => {
  const { status } = req.body || {};

  if (!ORDER_SELLER_STATUSES.includes(status)) {
    throw new ApiError(
      400,
      "Invalid status — only accepted, rejected or shipped allowed.",
    );
  }

  const _id = toObjectId(req.params.id);
  if (!_id) throw new ApiError(404, "Order not found");

  const order = await collections.orders().findOne({ _id });
  if (!order) throw new ApiError(404, "Order not found");

  const isAdmin = req.user.role === "admin";
  if (!isAdmin && !orderOwnedBySeller(order, req.user)) {
    throw new ApiError(403, "You can only update orders of your own listings.");
  }

  const now = new Date();

  // Paid orders are confirmed by the payment verification and then shipped
  // by the seller. Only the owning seller/admin can do this.
  if (status === "shipped") {
    if (order.status !== "confirmed" || order.paymentStatus !== "paid") {
      throw new ApiError(
        409,
        "Only paid, confirmed orders can be marked as shipped.",
      );
    }

    const shipped = await collections.orders().updateOne(
      { _id, status: "confirmed", paymentStatus: "paid" },
      { $set: { status: "shipped", shippedAt: now, updatedAt: now } },
    );

    if (shipped.matchedCount === 0) {
      throw new ApiError(409, "Order was already updated by someone else.");
    }

    res.send({ success: true, status: "shipped", result: shipped });
    return;
  }

  if (order.status !== "pending") {
    throw new ApiError(
      409,
      `Only pending orders can be updated — this order is already ${order.status}.`,
    );
  }

  const result = await collections.orders().updateOne(
    { _id, status: "pending" },
    { $set: { status, updatedAt: now, decidedAt: now } },
  );

  if (result.matchedCount === 0) {
    throw new ApiError(409, "Order was already processed by someone else.");
  }

  res.send({ success: true, status, result });
};

// ---------- POST /orders/:id/cancel (buyer cancels own pending order) ----------
export const cancelOrder = async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw new ApiError(404, "Order not found");

  const order = await collections.orders().findOne({ _id });
  if (!order) throw new ApiError(404, "Order not found");

  if (!orderOwnedByBuyer(order, req.user)) {
    // Never reveal that another buyer's order exists.
    throw new ApiError(404, "Order not found");
  }

  if (order.status !== "pending") {
    throw new ApiError(
      409,
      `Only pending orders can be cancelled — this order is already ${order.status}.`,
    );
  }

  const now = new Date();
  const result = await collections.orders().updateOne(
    { _id, status: "pending" },
    { $set: { status: "cancelled", cancelledAt: now, updatedAt: now } },
  );

  if (result.matchedCount === 0) {
    throw new ApiError(409, "Order was already processed — can't cancel now.");
  }

  res.send({ success: true, status: "cancelled", result });
};

// ---------- POST /orders/:id/refund-request (buyer requests a refund) ----------
export const requestOrderRefund = async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw new ApiError(404, "Order not found");

  const order = await collections.orders().findOne({ _id });
  if (!order) throw new ApiError(404, "Order not found");

  if (!orderOwnedByBuyer(order, req.user)) {
    // Never reveal that another buyer's order exists.
    throw new ApiError(404, "Order not found");
  }

  const refundStatus = order.refundStatus || "none";
  if (refundStatus === "requested") {
    throw new ApiError(409, "A refund request is already pending for this order.");
  }
  if (refundStatus === "approved") {
    throw new ApiError(409, "This order has already been refunded.");
  }
  if (refundStatus === "rejected") {
    throw new ApiError(409, "A previous refund request for this order was rejected.");
  }
  // Delivered orders are only refundable when they are actually paid (the
  // legacy unpaid "accepted -> delivered" flow keeps its old behaviour).
  const refundable =
    ["accepted", "confirmed", "shipped"].includes(order.status) ||
    (order.status === "delivered" && order.paymentStatus === "paid");
  if (!refundable) {
    throw new ApiError(
      409,
      "Only accepted, confirmed, shipped or paid/delivered orders can be refunded.",
    );
  }

  const reason = cleanString(req.body?.reason, { max: 500, required: true });
  if (!reason) {
    throw new ApiError(400, "A refund reason is required (max 500 characters).");
  }

  const now = new Date();
  const result = await collections.orders().updateOne(
    {
      _id,
      $and: [
        {
          $or: [
            { status: { $in: ["accepted", "confirmed", "shipped"] } },
            { status: "delivered", paymentStatus: "paid" },
          ],
        },
        {
          $or: [
            { refundStatus: { $in: ["none", "", null] } },
            { refundStatus: { $exists: false } },
          ],
        },
      ],
    },
    {
      $set: {
        refundStatus: "requested",
        refundReason: reason,
        refundRequestedAt: now,
        updatedAt: now,
      },
    },
  );

  if (result.matchedCount === 0) {
    throw new ApiError(409, "This order can no longer be refunded.");
  }

  const updated = await collections.orders().findOne({ _id });
  res.send({
    success: true,
    message: "Refund request submitted for admin review.",
    order: serializeOrder(updated),
  });
};

// ---------- GET /admin/orders ----------
const parseDateBoundary = (value, { endOfDay = false } = {}) => {
  if (!value) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const date = new Date(
    isDateOnly && endOfDay ? `${raw}T23:59:59.999Z` : raw,
  );
  return Number.isNaN(date.getTime()) ? null : date;
};

export const adminGetOrders = async (req, res) => {
  const {
    search,
    status,
    paymentStatus,
    refundStatus,
    buyerEmail,
    sellerEmail,
    sort,
    from,
    to,
  } = req.query;
  const conditions = [];

  if (status) {
    if (!ORDER_STATUSES.includes(status)) {
      throw new ApiError(400, "Invalid order status filter.");
    }
    conditions.push({ status });
  }

  if (paymentStatus) {
    if (!PAYMENT_STATUSES.includes(paymentStatus)) {
      throw new ApiError(400, "Invalid payment status filter.");
    }
    conditions.push({ paymentStatus });
  }

  if (refundStatus) {
    if (!REFUND_STATUSES.includes(refundStatus)) {
      throw new ApiError(400, "Invalid refund status filter.");
    }
    if (refundStatus === "none") {
      conditions.push({
        $or: [
          { refundStatus: { $in: ["none", "", null] } },
          { refundStatus: { $exists: false } },
        ],
      });
    } else {
      conditions.push({ refundStatus });
    }
  }

  if (buyerEmail) {
    conditions.push({
      $or: [{ buyerEmail: String(buyerEmail) }, { customerEmail: String(buyerEmail) }],
    });
  }

  if (sellerEmail) {
    conditions.push({
      $or: [{ sellerEmail: String(sellerEmail) }, { vendorEmail: String(sellerEmail) }],
    });
  }

  if (from || to) {
    const range = {};
    if (from) {
      const date = parseDateBoundary(from);
      if (!date) throw new ApiError(400, "Invalid from date.");
      range.$gte = date;
    }
    if (to) {
      const date = parseDateBoundary(to, { endOfDay: true });
      if (!date) throw new ApiError(400, "Invalid to date.");
      range.$lte = date;
    }
    conditions.push({ createdAt: range });
  }

  if (search) {
    const raw = String(search).trim();
    const rx = { $regex: escapeRegex(raw), $options: "i" };
    const searchOr = [
      { buyerName: rx },
      { buyerEmail: rx },
      { customerName: rx },
      { customerEmail: rx },
      { sellerName: rx },
      { sellerEmail: rx },
      { vendorName: rx },
      { vendorEmail: rx },
      { listingTitle: rx },
      { itemName: rx },
      { shippingAddress: rx },
      { refundReason: rx },
      { refundNote: rx },
    ];
    const oid = toObjectId(raw);
    if (oid) searchOr.push({ _id: oid });
    conditions.push({ $or: searchOr });
  }

  const filter = conditions.length ? { $and: conditions } : {};
  let sortSpec = { createdAt: -1 };
  if (sort === "oldest") sortSpec = { createdAt: 1 };
  else if (sort === "updated") sortSpec = { updatedAt: -1 };
  else if (sort === "amount_desc") sortSpec = { amount: -1 };
  else if (sort === "amount_asc") sortSpec = { amount: 1 };

  const [orders, summaryRows] = await Promise.all([
    collections.orders().find(filter).sort(sortSpec).toArray(),
    collections
      .orders()
      .aggregate([
        {
          $group: {
            _id: null,
            totalOrders: { $sum: 1 },
            pendingOrders: {
              $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
            },
            acceptedOrders: {
              $sum: {
                $cond: [
                  { $in: ["$status", ["confirmed", "accepted", "shipped", "delivered"]] },
                  1,
                  0,
                ],
              },
            },
            orderRevenue: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $in: ["$status", ["confirmed", "accepted", "shipped", "delivered"]] },
                      { $ne: ["$paymentStatus", "refunded"] },
                      { $ne: ["$paymentStatus", "failed"] },
                    ],
                  },
                  { $ifNull: ["$amount", 0] },
                  0,
                ],
              },
            },
            refundRequests: {
              $sum: { $cond: [{ $eq: ["$refundStatus", "requested"] }, 1, 0] },
            },
            refundedAmount: {
              $sum: {
                $cond: [
                  { $eq: ["$paymentStatus", "refunded"] },
                  { $ifNull: ["$refundAmount", "$amount"] },
                  0,
                ],
              },
            },
          },
        },
      ])
      .toArray(),
  ]);

  const summary = summaryRows[0] || {};

  res.send({
    orders: orders.map(serializeOrder),
    summary: {
      totalOrders: summary.totalOrders || 0,
      pendingOrders: summary.pendingOrders || 0,
      acceptedOrders: summary.acceptedOrders || 0,
      totalRevenue: Math.round((summary.orderRevenue || 0) * 100) / 100,
      refundRequests: summary.refundRequests || 0,
      refundedAmount: Math.round((summary.refundedAmount || 0) * 100) / 100,
    },
  });
};

// ---------- GET /admin/orders/:id ----------
export const adminGetOrderById = async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw new ApiError(404, "Order not found");

  const order = await collections.orders().findOne({ _id });
  if (!order) throw new ApiError(404, "Order not found");

  const buyerOid = toObjectId(order.buyerId || order.customerId);
  const sellerOid = toObjectId(order.sellerId || order.vendorId);

  const [buyerById, sellerById] = await Promise.all([
    buyerOid ? findUserById(buyerOid) : null,
    sellerOid ? findUserById(sellerOid) : null,
  ]);
  const [buyerByEmail, sellerByEmail] = await Promise.all([
    buyerById
      ? null
      : findUserByEmail(order.buyerEmail || order.customerEmail || ""),
    sellerById
      ? null
      : findUserByEmail(order.sellerEmail || order.vendorEmail || ""),
  ]);

  const brief = (doc) =>
    doc
      ? {
          id: String(doc._id),
          name: doc.name || "",
          email: doc.email || "",
          role: normalizeRole(doc.role),
          banned: doc.banned === true,
        }
      : null;

  res.send({
    order: serializeOrder(order),
    buyer: brief(buyerById || buyerByEmail),
    seller: brief(sellerById || sellerByEmail),
  });
};

// ---------- PATCH /admin/orders/:id/refund ----------
export const adminHandleOrderRefund = async (req, res) => {
  const _id = toObjectId(req.params.id);
  if (!_id) throw new ApiError(404, "Order not found");

  const rawAction = req.body?.action;
  const action =
    typeof rawAction === "string" ? rawAction.trim().toLowerCase() : "";
  if (!["approve", "reject"].includes(action)) {
    throw new ApiError(400, "action must be either approve or reject.");
  }

  const order = await collections.orders().findOne({ _id });
  if (!order) throw new ApiError(404, "Order not found");

  if ((order.refundStatus || "none") !== "requested") {
    throw new ApiError(409, "This order has no pending refund request.");
  }

  const note = cleanString(req.body?.note ?? "", { max: 500 });
  if (note === null) {
    throw new ApiError(400, "Refund note is too long (max 500 characters).");
  }

  const now = new Date();
  const handlerId = toObjectId(req.user.id);
  const updates = {
    refundNote: note,
    refundHandledAt: now,
    updatedAt: now,
  };
  if (handlerId) updates.refundHandledBy = handlerId;

  if (action === "approve") {
    updates.refundStatus = "approved";
    updates.paymentStatus = "refunded";
    updates.refundAmount = Number(order.amount) || 0;
    updates.refundedAt = now;
  } else {
    updates.refundStatus = "rejected";
  }

  const result = await collections
    .orders()
    .updateOne({ _id, refundStatus: "requested" }, { $set: updates });

  if (result.matchedCount === 0) {
    throw new ApiError(409, "Refund request was already handled.");
  }

  const updated = await collections.orders().findOne({ _id });

  res.send({
    success: true,
    message:
      action === "approve"
        ? "Refund approved and order marked as refunded."
        : "Refund request rejected.",
    order: serializeOrder(updated),
  });
};
