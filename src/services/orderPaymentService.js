import { collections } from "../config/db.js";
import { ApiError } from "../middleware/error.js";
import { isPubliclyVisibleListing } from "../models/listings.js";
import { serializeOrder } from "../models/orders.js";
import { savePaymentRecord } from "../models/payments.js";
import { toObjectId } from "../utils/helpers.js";
import { stripe } from "./paymentService.js";

// All marketplace order payments are charged in BDT from the server-side
// order/listing amount. Secret keys never leave the backend.
export const STRIPE_CURRENCY = (process.env.STRIPE_CURRENCY || "bdt").toLowerCase();

export const getClientBaseUrl = () =>
  (process.env.CLIENT_URL || "http://localhost:3000")
    .split(",")[0]
    .trim()
    .replace(/\/+$/, "");

const amountToCents = (amount) => Math.round(Number(amount) * 100);

const extractId = (value) =>
  typeof value === "string" ? value : value?.id || "";

export const findSoldOrderForListing = async (listingId, excludeOrderId) => {
  const listingOid = toObjectId(listingId);
  if (!listingOid) return null;
  const filter = {
    listingId: listingOid,
    paymentStatus: "paid",
    status: { $in: ["confirmed", "accepted", "shipped", "delivered"] },
  };
  if (excludeOrderId) filter._id = { $ne: excludeOrderId };
  return collections.orders().findOne(filter);
};

// ---------- POST /payments/orders/:id/checkout ----------
export const createOrderPaymentSession = async ({ order, listing, buyer }) => {
  if (!stripe) {
    throw new ApiError(
      500,
      "Stripe is not configured. Add STRIPE_SECRET_KEY to the backend .env file.",
    );
  }

  if (order.status !== "pending") {
    throw new ApiError(409, "This order can no longer be paid.");
  }
  if (order.paymentStatus === "paid") {
    throw new ApiError(409, "This order has already been paid.");
  }
  if (!["unpaid", "failed"].includes(order.paymentStatus || "unpaid")) {
    throw new ApiError(409, "This order can no longer be paid.");
  }
  if (!listing || !isPubliclyVisibleListing(listing)) {
    throw new ApiError(409, "Listing is no longer available for payment.");
  }

  const sold = await findSoldOrderForListing(order.listingId, order._id);
  if (sold) {
    throw new ApiError(409, "This listing has already been sold.");
  }

  // Recalculate from MongoDB — never trust a client-supplied amount.
  const quantity = Math.max(1, Number(order.quantity) || 1);
  const unitPrice = Number(listing.price);
  if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
    throw new ApiError(409, "Listing price is unavailable.");
  }
  const expectedAmount = Math.round(unitPrice * quantity * 100) / 100;

  if (Number(order.amount) !== expectedAmount || Number(order.unitPrice) !== unitPrice) {
    await collections.orders().updateOne(
      { _id: order._id, status: "pending" },
      { $set: { unitPrice, amount: expectedAmount, updatedAt: new Date() } },
    );
  }

  const orderId = String(order._id);
  const metadata = {
    type: "order",
    orderId,
    buyerId: String(buyer.id),
    listingId: String(order.listingId || ""),
    sellerId: String(order.sellerId || ""),
  };

  const base = getClientBaseUrl();
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    line_items: [
      {
        price_data: {
          currency: STRIPE_CURRENCY,
          product_data: {
            name: listing.title || listing.name || order.listingTitle || "Bechakena listing",
            description: `Order ${orderId}`,
          },
          unit_amount: amountToCents(expectedAmount),
        },
        quantity: 1,
      },
    ],
    customer_email: buyer.email || undefined,
    client_reference_id: orderId,
    metadata,
    payment_intent_data: { metadata },
    success_url: `${base}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}/checkout/cancel?session_id={CHECKOUT_SESSION_ID}&order_id=${orderId}`,
  });

  await collections.orders().updateOne(
    { _id: order._id, status: "pending" },
    {
      $set: {
        paymentProvider: "stripe",
        lastCheckoutSessionId: session.id,
        updatedAt: new Date(),
      },
    },
  );

  return session;
};


const buildOrderPaymentRecord = (session, { verifiedVia, status, paymentStatus }) => {
  const metadata = session.metadata || {};
  return {
    sessionId: session.id,
    paymentIntentId: extractId(session.payment_intent),
    stripeCustomerId: extractId(session.customer),
    userId: metadata.buyerId || session.client_reference_id || "",
    vendorEmail: session.customer_details?.email || session.customer_email || "",
    vendorName: session.customer_details?.name || "",
    sellerId: metadata.sellerId || "",
    sellerEmail: metadata.sellerEmail || "",
    orderId: metadata.orderId || "",
    listingId: metadata.listingId || "",
    plan: "order",
    planLabel: "Marketplace order",
    transactionType: "order",
    amount: session.amount_total ?? 0,
    currency: session.currency || STRIPE_CURRENCY,
    paymentStatus:
      paymentStatus ||
      (session.payment_status === "paid" ? "paid" : session.payment_status || "unpaid"),
    sessionStatus: session.status || "",
    status:
      status || (session.payment_status === "paid" ? "succeeded" : "failed"),
    integrationIdentifier: session.integration_identifier || "",
    verifiedVia,
  };
};

const refundSessionPayment = async (session, reason) => {
  const paymentIntentId = extractId(session.payment_intent);
  if (!stripe || !paymentIntentId) return false;
  try {
    await stripe.refunds.create({
      payment_intent: paymentIntentId,
      metadata: {
        orderId: session.metadata?.orderId || "",
        reason,
      },
    });
    return true;
  } catch (error) {
    console.error("Order payment auto-refund failed:", error.message);
    return false;
  }
};

// Failed/cancelled/expired checkout: keep the order in a separate order
// status (pending) while marking the payment attempt as failed so the buyer
// can retry. Never downgrades an already paid order/payment.
export const markOrderPaymentFailed = async (
  session,
  verifiedVia,
  reason = "Payment was cancelled or failed.",
) => {
  const metadata = session.metadata || {};
  if (metadata.type !== "order") return null;
  const orderId = toObjectId(metadata.orderId);
  if (!orderId) return null;

  const existing = await collections.payments().findOne({ sessionId: session.id });
  if (existing?.status === "succeeded") return existing;

  const record = buildOrderPaymentRecord(session, {
    verifiedVia,
    status: "failed",
    paymentStatus: session.payment_status === "paid" ? "failed" : session.payment_status || "failed",
  });
  if (reason) record.failureReason = reason;
  await savePaymentRecord(record);

  const now = new Date();
  await collections.orders().updateOne(
    {
      _id: orderId,
      status: "pending",
      paymentStatus: { $in: ["unpaid", "failed"] },
    },
    { $set: { paymentStatus: "failed", lastPaymentError: reason, updatedAt: now } },
  );

  return record;
};

// Verify/fulfill a Stripe Checkout Session for an order. Safe to call from
// both the authenticated verify API and the signed webhook (idempotent).
export const fulfillOrderPayment = async (session, verifiedVia) => {
  const metadata = session.metadata || {};
  if (metadata.type !== "order") {
    throw new ApiError(400, "Not an order payment session.");
  }

  const orderId = toObjectId(metadata.orderId);
  if (!orderId) throw new ApiError(400, "Invalid order reference in payment.");

  const order = await collections.orders().findOne({ _id: orderId });
  if (!order) throw new ApiError(404, "Order not found.");

  if (String(order.buyerId || "") !== String(metadata.buyerId || "")) {
    throw new ApiError(403, "This payment does not belong to this order.");
  }

  if (session.payment_status !== "paid") {
    await markOrderPaymentFailed(session, verifiedVia, "Payment is not complete yet.");
    return {
      verified: false,
      order: serializeOrder(order),
      message: "Payment is not complete yet.",
    };
  }

  // Amount/currency are always checked against the server-side order total.
  const expectedCents = amountToCents(order.amount);
  if (
    !Number.isFinite(expectedCents) ||
    expectedCents <= 0 ||
    Number(session.amount_total) !== expectedCents ||
    String(session.currency || "").toLowerCase() !== STRIPE_CURRENCY
  ) {
    // Never confirm an order for an amount other than the server total. Any
    // captured money is refunded and the payment attempt is marked failed.
    const mismatchRecord = buildOrderPaymentRecord(session, {
      verifiedVia,
      status: "succeeded",
      paymentStatus: "refunded",
    });
    mismatchRecord.failureReason = "Payment amount does not match the order total.";
    await savePaymentRecord(mismatchRecord);
    const refunded = await refundSessionPayment(session, "amount_mismatch");
    const now = new Date();
    await collections.orders().updateOne(
      { _id: order._id, status: "pending", paymentStatus: { $in: ["unpaid", "failed"] } },
      {
        $set: {
          paymentStatus: "failed",
          lastPaymentError: mismatchRecord.failureReason,
          updatedAt: now,
        },
      },
    );
    const fresh = await collections.orders().findOne({ _id: order._id });
    return {
      verified: false,
      refunded,
      order: serializeOrder(fresh),
      payment: mismatchRecord,
      message:
        "Payment amount did not match the order total. Any captured amount has been refunded.",
    };
  }

  // Idempotent replay of the same successful session.
  if (order.paymentStatus === "paid") {
    if (order.stripeSessionId && order.stripeSessionId !== session.id) {
      // A second successful charge for an already-paid order: record it and
      // refund automatically to prevent duplicate payment.
      const duplicateRecord = buildOrderPaymentRecord(session, {
        verifiedVia,
        status: "succeeded",
        paymentStatus: "paid",
      });
      duplicateRecord.duplicateForPaidOrder = true;
      await savePaymentRecord(duplicateRecord);
      const refunded = await refundSessionPayment(session, "duplicate_payment");
      return {
        verified: false,
        duplicatePayment: true,
        refunded,
        order: serializeOrder(order),
        payment: duplicateRecord,
        message: "This order was already paid. The duplicate payment has been refunded.",
      };
    }

    const record = await savePaymentRecord(
      buildOrderPaymentRecord(session, {
        verifiedVia,
        status: "succeeded",
        paymentStatus: "paid",
      }),
    );
    return {
      verified: true,
      alreadyProcessed: true,
      order: serializeOrder(order),
      payment: record,
      message: "Payment already verified.",
    };
  }

  if (order.status !== "pending") {
    throw new ApiError(409, "This order can no longer be paid.");
  }

  // Listing validity / sold check before confirming the order and payment.
  const listingOid = toObjectId(order.listingId);
  const listing = listingOid
    ? await collections.listings().findOne({ _id: listingOid })
    : null;
  const soldByOther = await findSoldOrderForListing(order.listingId, order._id);

  if (!listing || !isPubliclyVisibleListing(listing) || soldByOther) {
    const blockedRecord = buildOrderPaymentRecord(session, {
      verifiedVia,
      status: "succeeded",
      paymentStatus: "refunded",
    });
    blockedRecord.failureReason = soldByOther
      ? "Listing was already sold to another buyer."
      : "Listing is no longer available.";
    await savePaymentRecord(blockedRecord);
    const refunded = await refundSessionPayment(session, "listing_unavailable");
    const now = new Date();
    await collections.orders().updateOne(
      { _id: order._id, status: "pending", paymentStatus: { $in: ["unpaid", "failed"] } },
      {
        $set: {
          status: "cancelled",
          paymentStatus: "refunded",
          refundStatus: "approved",
          refundAmount: Number(order.amount) || 0,
          refundedAt: now,
          cancelledAt: now,
          lastPaymentError: blockedRecord.failureReason,
          updatedAt: now,
        },
      },
    );
    const fresh = await collections.orders().findOne({ _id: order._id });
    return {
      verified: false,
      refunded,
      order: serializeOrder(fresh),
      payment: blockedRecord,
      message: "This listing is no longer available. Your payment has been refunded.",
    };
  }

  const now = new Date();
  const paymentIntentId = extractId(session.payment_intent);
  const update = await collections.orders().updateOne(
    {
      _id: order._id,
      status: "pending",
      paymentStatus: { $in: ["unpaid", "failed"] },
    },
    {
      $set: {
        status: "confirmed",
        paymentStatus: "paid",
        paymentProvider: "stripe",
        paymentMethod: "stripe",
        paidAt: now,
        confirmedAt: now,
        stripeSessionId: session.id,
        paymentIntentId,
        lastPaymentError: "",
        updatedAt: now,
      },
    },
  );

  if (update.matchedCount === 0) {
    const latest = await collections.orders().findOne({ _id: order._id });
    if (latest?.paymentStatus === "paid" && latest?.stripeSessionId === session.id) {
      const record = await savePaymentRecord(
        buildOrderPaymentRecord(session, {
          verifiedVia,
          status: "succeeded",
          paymentStatus: "paid",
        }),
      );
      return {
        verified: true,
        alreadyProcessed: true,
        order: serializeOrder(latest),
        payment: record,
        message: "Payment already verified.",
      };
    }
    if (latest?.paymentStatus === "paid" && latest?.stripeSessionId !== session.id) {
      // Concurrent second successful charge for an already-paid order:
      // record it and refund automatically.
      const duplicateRecord = buildOrderPaymentRecord(session, {
        verifiedVia,
        status: "succeeded",
        paymentStatus: "paid",
      });
      duplicateRecord.duplicateForPaidOrder = true;
      await savePaymentRecord(duplicateRecord);
      const refunded = await refundSessionPayment(session, "duplicate_payment");
      return {
        verified: false,
        duplicatePayment: true,
        refunded,
        order: serializeOrder(latest),
        payment: duplicateRecord,
        message:
          "This order was already paid. The duplicate payment has been refunded.",
      };
    }
    throw new ApiError(409, "This order can no longer be paid.");
  }

  const record = await savePaymentRecord(
    buildOrderPaymentRecord(session, {
      verifiedVia,
      status: "succeeded",
      paymentStatus: "paid",
    }),
  );
  const updated = await collections.orders().findOne({ _id: order._id });

  return {
    verified: true,
    order: serializeOrder(updated),
    payment: record,
    message: "Payment verified. Your order is confirmed.",
  };
};
