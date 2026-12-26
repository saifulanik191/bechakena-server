// Canonical order document fields:
// buyerId, sellerId, listingId, amount, status, paymentStatus,
// shippingAddress, timestamps. Snapshot/alias fields keep the existing
// client order views working.

import { toObjectId } from "../utils/helpers.js";

// Legacy-safe buyer filter: matches canonical buyerId plus old customerId /
// email fields. The identity always comes from the verified token/DB user,
// never from request input.
export function buildBuyerOrdersFilter(user) {
  const buyerId = toObjectId(user?.id || user?.sub);
  const email = typeof user?.email === "string" ? user.email.trim() : "";

  return {
    $or: [
      ...(buyerId
        ? [{ buyerId }, { customerId: buyerId }]
        : []),
      ...(email
        ? [
            { buyerEmail: email },
            { customerEmail: email },
          ]
        : []),
    ],
  };
}

// An order belongs to a buyer when the stored buyer id matches OR (for legacy
// documents without buyerId) the stored buyer email matches the account email.
export function isOrderOwnedByBuyer(order, user) {
  if (!order || !user) return false;
  const buyerId = order.buyerId || order.customerId || "";
  const buyerEmail = order.buyerEmail || order.customerEmail || "";
  const userId = user.id || user.sub || "";
  const userEmail = user.email || "";

  return (
    (Boolean(userId) && String(buyerId) === String(userId)) ||
    (Boolean(userEmail) &&
      Boolean(buyerEmail) &&
      buyerEmail.toLowerCase() === userEmail.toLowerCase())
  );
}

// Receipts become downloadable once the order is finalized (delivered) or
// the payment has been confirmed as paid.
export function isReceiptAvailable(order) {
  if (!order) return false;
  return order.status === "delivered" || order.paymentStatus === "paid";
}

const toValidDate = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

// Chronological order timeline derived from the persisted timestamps, so
// legacy orders (created before the timeline existed) render correctly too.
export function buildOrderTimeline(doc) {
  if (!doc) return [];

  const events = [];
  const push = (key, label, description, at, fallbackOrder = 0) => {
    const date = toValidDate(at);
    if (!date) return;
    events.push({
      key,
      label,
      description,
      at,
      _order: events.length,
      _fallback: fallbackOrder,
    });
  };

  const status = doc.status || "pending";
  const paymentStatus = doc.paymentStatus || "unpaid";
  const refundStatus = doc.refundStatus || "none";

  push(
    "placed",
    "Order placed",
    "Your order was submitted to the seller for review.",
    doc.createdAt,
  );

  if (paymentStatus === "paid") {
    push(
      "paid",
      "Payment confirmed",
      "The payment for this order has been marked as paid.",
      doc.paidAt || doc.updatedAt,
    );
  }

  if (doc.confirmedAt || ["confirmed", "shipped"].includes(status)) {
    push(
      "confirmed",
      "Order confirmed",
      "Payment was verified and the seller is preparing your order.",
      doc.confirmedAt || doc.paidAt || doc.updatedAt,
    );
  }

  if (["accepted", "delivered"].includes(status)) {
    push(
      "accepted",
      "Order accepted",
      "The seller accepted your order and will prepare it for delivery.",
      doc.decidedAt || doc.updatedAt,
    );
  } else if (status === "rejected") {
    push(
      "rejected",
      "Order rejected",
      "The seller declined this order.",
      doc.decidedAt || doc.updatedAt,
    );
  }

  if (status === "cancelled" || doc.cancelledAt) {
    push(
      "cancelled",
      "Order cancelled",
      "This order was cancelled.",
      doc.cancelledAt || doc.updatedAt,
    );
  }

  if (doc.refundRequestedAt) {
    push(
      "refund_requested",
      "Refund requested",
      doc.refundReason
        ? `Reason: ${doc.refundReason}`
        : "A refund was requested for this order.",
      doc.refundRequestedAt,
    );
  }

  if (doc.refundHandledAt && refundStatus === "approved") {
    push(
      "refund_approved",
      "Refund approved",
      doc.refundNote
        ? `Note: ${doc.refundNote}`
        : "The refund request was approved.",
      doc.refundHandledAt,
    );
  } else if (doc.refundHandledAt && refundStatus === "rejected") {
    push(
      "refund_rejected",
      "Refund request rejected",
      doc.refundNote
        ? `Note: ${doc.refundNote}`
        : "The refund request was rejected.",
      doc.refundHandledAt,
    );
  }

  if (doc.shippedAt || status === "shipped") {
    push(
      "shipped",
      "Order shipped",
      "The seller marked this order as shipped. It is on its way to you.",
      doc.shippedAt || doc.updatedAt,
    );
  }

  if (status === "delivered" || doc.deliveredAt) {
    push(
      "delivered",
      "Order delivered",
      "Delivery was confirmed. You can now review this purchase and download your receipt.",
      doc.deliveredAt || doc.updatedAt,
    );
  }

  const statusRank = {
    placed: 10,
    paid: 20,
    confirmed: 25,
    accepted: 30,
    rejected: 30,
    cancelled: 30,
    shipped: 35,
    refund_requested: 40,
    refund_approved: 50,
    refund_rejected: 50,
    delivered: 60,
  };

  return events
    .sort((a, b) => {
      const timeA = new Date(a.at).getTime();
      const timeB = new Date(b.at).getTime();
      if (timeA !== timeB) return timeA - timeB;
      const rankDiff =
        (statusRank[a.key] || 0) - (statusRank[b.key] || 0);
      if (rankDiff !== 0) return rankDiff;
      return a._order - b._order;
    })
    .map(({ _order, _fallback, ...event }) => event);
}

export function serializeOrder(doc) {
  if (!doc) return null;

  const buyerId = doc.buyerId ? String(doc.buyerId) : doc.customerId || "";
  const sellerId = doc.sellerId ? String(doc.sellerId) : doc.vendorId || "";
  const listingId = doc.listingId ? String(doc.listingId) : doc.itemId || "";
  const buyerName = doc.buyerName ?? doc.customerName ?? "";
  const buyerEmail = doc.buyerEmail ?? doc.customerEmail ?? "";
  const sellerName = doc.sellerName ?? doc.vendorName ?? "";
  const sellerEmail = doc.sellerEmail ?? doc.vendorEmail ?? "";
  const listingTitle = doc.listingTitle ?? doc.itemName ?? "";
  const listingImage = doc.listingImage ?? doc.itemImage ?? "";
  const unitPrice = Number(doc.unitPrice ?? doc.price) || 0;
  const quantity = Number(doc.quantity) || 1;
  const amount = Number(doc.amount ?? doc.total ?? unitPrice * quantity) || 0;

  return {
    ...doc,
    _id: String(doc._id),
    buyerId,
    sellerId,
    listingId,
    amount,
    unitPrice,
    quantity,
    status: doc.status || "pending",
    paymentStatus: doc.paymentStatus || "unpaid",
    paymentMethod: doc.paymentMethod || "",
    paidAt: doc.paidAt || null,
    confirmedAt: doc.confirmedAt || null,
    shippedAt: doc.shippedAt || null,
    stripeSessionId: doc.stripeSessionId || "",
    paymentIntentId: doc.paymentIntentId || "",
    deliveredAt: doc.deliveredAt || null,
    refundStatus: doc.refundStatus || "none",
    refundReason: doc.refundReason || "",
    refundNote: doc.refundNote || "",
    refundAmount: Number(doc.refundAmount) || 0,
    refundRequestedAt: doc.refundRequestedAt || null,
    refundHandledAt: doc.refundHandledAt || null,
    refundHandledBy: doc.refundHandledBy ? String(doc.refundHandledBy) : "",
    refundedAt: doc.refundedAt || null,
    shippingAddress: doc.shippingAddress ?? doc.deliveryAddress ?? "",
    deliveryDate: doc.deliveryDate || "",
    message: doc.message || "",
    listingTitle,
    listingImage,
    buyerName,
    buyerEmail,
    sellerName,
    sellerEmail,
    receiptAvailable: isReceiptAvailable(doc),
    // Legacy client aliases
    itemId: listingId,
    itemName: listingTitle,
    itemImage: listingImage,
    price: unitPrice,
    total: amount,
    vendorId: sellerId,
    vendorName: sellerName,
    vendorEmail: sellerEmail,
    customerId: buyerId,
    customerName: buyerName,
    customerEmail: buyerEmail,
    deliveryAddress: doc.shippingAddress ?? doc.deliveryAddress ?? "",
  };
}
