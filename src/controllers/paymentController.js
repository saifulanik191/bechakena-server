import { collections } from "../config/db.js";
import { ApiError } from "../middleware/error.js";
import { getUserIdFromToken } from "../middleware/auth.js";
import { listPayments } from "../models/payments.js";
import { serializeOrder } from "../models/orders.js";
import {
  FREE_ACTIVE_ITEM_LIMIT,
  findUserByToken,
  fulfillCheckoutSession,
  requireStripe,
  setPremiumStatus,
  stripe,
  syncUserBySubscriptionId,
} from "../services/paymentService.js";
import {
  createOrderPaymentSession,
  fulfillOrderPayment,
  markOrderPaymentFailed,
} from "../services/orderPaymentService.js";
import { PAYMENT_STATUSES } from "../models/schemas.js";
import { cleanString, escapeRegex, toObjectId } from "../utils/helpers.js";

// ---------- ORDER PAYMENTS (Phase 09) ----------
// POST /payments/orders/:id/checkout — buyer starts a Stripe Checkout Session
// for their own pending order. Amount is recalculated from MongoDB.
export const createOrderCheckout = async (req, res) => {
  if (!requireStripe(res)) return;

  const _id = toObjectId(req.params.id);
  if (!_id) throw new ApiError(404, "Order not found");

  const order = await collections.orders().findOne({ _id });
  if (!order) throw new ApiError(404, "Order not found");

  const requesterId = String(req.user.id || "");
  const requesterEmail = String(req.user.email || "").toLowerCase();
  const isOwner =
    String(order.buyerId || order.customerId || "") === requesterId ||
    (requesterEmail &&
      String(order.buyerEmail || order.customerEmail || "").toLowerCase() ===
        requesterEmail);
  if (!isOwner || req.user.role === "admin") {
    throw new ApiError(404, "Order not found");
  }

  const listingOid = toObjectId(order.listingId || order.itemId);
  const listing = listingOid
    ? await collections.listings().findOne({ _id: listingOid })
    : null;

  const session = await createOrderPaymentSession({
    order,
    listing,
    buyer: { id: req.user.id, email: req.user.email },
  });

  res.send({
    success: true,
    sessionId: session.id,
    url: session.url,
    amount: session.amount_total,
    currency: session.currency,
  });
};

// POST /payments/orders/verify — authenticated callback from the success page.
// Re-verifies the Stripe session server-side and confirms the order.
export const verifyOrderPayment = async (req, res) => {
  if (!requireStripe(res)) return;

  const sessionId = cleanString(req.body?.sessionId, {
    max: 200,
    required: true,
  });
  if (!sessionId) throw new ApiError(400, "sessionId is required.");

  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ["payment_intent"],
    });
  } catch {
    throw new ApiError(404, "Payment session not found.");
  }

  if (session.metadata?.type !== "order") {
    throw new ApiError(400, "Not an order payment session.");
  }

  if (String(session.metadata?.buyerId || "") !== String(req.user.id || "")) {
    throw new ApiError(403, "This payment does not belong to your account.");
  }

  const result = await fulfillOrderPayment(session, "api");

  res.send({
    success: result.verified === true,
    verified: result.verified === true,
    ...result,
  });
};

// POST /payments/orders/cancel — cancel/fail an unpaid checkout attempt.
export const cancelOrderPayment = async (req, res) => {
  if (!requireStripe(res)) return;

  const sessionId = cleanString(req.body?.sessionId, { max: 200 });
  let session = null;

  if (sessionId) {
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId, {
        expand: ["payment_intent"],
      });
    } catch {
      throw new ApiError(404, "Payment session not found.");
    }
    if (session.metadata?.type !== "order") {
      throw new ApiError(400, "Not an order payment session.");
    }
    if (String(session.metadata?.buyerId || "") !== String(req.user.id || "")) {
      throw new ApiError(403, "This payment does not belong to your account.");
    }
  }

  const orderId = toObjectId(session?.metadata?.orderId || req.body?.orderId);
  if (!orderId) throw new ApiError(400, "A valid order or payment session is required.");

  const order = await collections.orders().findOne({ _id: orderId });
  if (!order) throw new ApiError(404, "Order not found");

  const requesterId = String(req.user.id || "");
  const requesterEmail = String(req.user.email || "").toLowerCase();
  const isOwner =
    String(order.buyerId || order.customerId || "") === requesterId ||
    (requesterEmail &&
      String(order.buyerEmail || order.customerEmail || "").toLowerCase() ===
        requesterEmail);
  if (!isOwner) throw new ApiError(404, "Order not found");

  if (order.paymentStatus === "paid" || session?.payment_status === "paid") {
    throw new ApiError(409, "Payment already completed for this order.");
  }

  if (session) {
    await markOrderPaymentFailed(
      session,
      "cancel",
      "Payment was cancelled by the buyer.",
    );
  } else {
    const now = new Date();
    await collections.orders().updateOne(
      {
        _id: order._id,
        status: "pending",
        paymentStatus: { $in: ["unpaid", "failed"] },
      },
      {
        $set: {
          paymentStatus: "failed",
          lastPaymentError: "Payment was cancelled by the buyer.",
          updatedAt: now,
        },
      },
    );
  }

  const updated = await collections.orders().findOne({ _id: order._id });
  res.send({
    success: true,
    cancelled: true,
    paymentStatus: updated?.paymentStatus || "failed",
    order: serializeOrder(updated),
    message: "Payment cancelled. You can retry payment from your order.",
  });
};

// ---------- POST /payments/verify ----------
export const verifyPayment = async (req, res) => {
  if (!requireStripe(res)) return;

  const sessionId = cleanString(req.body?.sessionId, {
    max: 200,
    required: true,
  });
  if (!sessionId) throw new ApiError(400, "sessionId is required.");

  const session = await stripe.checkout.sessions.retrieve(sessionId, {
    expand: ["payment_intent", "subscription"],
  });

  const userId = session.metadata?.userId;
  const requesterId = getUserIdFromToken(req.user);

  if (!userId || userId !== requesterId) {
    throw new ApiError(
      403,
      "This payment does not belong to your account.",
    );
  }

  if (session.payment_status !== "paid") {
    return res.send({
      success: false,
      verified: false,
      message: "Payment is not complete yet.",
      payment: {
        sessionId: session.id,
        status: session.status,
        paymentStatus: session.payment_status,
      },
    });
  }

  const record = await fulfillCheckoutSession(session, "api");

  res.send({
    success: true,
    verified: true,
    message: "Payment verified. Premium is active.",
    payment: record,
  });
};

// ---------- POST /payments/webhook ----------
export const paymentWebhook = async (req, res) => {
  if (!requireStripe(res)) return;

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    throw new ApiError(
      500,
      "STRIPE_WEBHOOK_SECRET is not set in the backend .env file.",
    );
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.rawBody || "",
      req.headers["stripe-signature"],
      webhookSecret,
    );
  } catch (err) {
    throw new ApiError(
      400,
      `Webhook signature verification failed: ${err.message}`,
    );
  }

  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object;
      if (session.metadata?.type === "order") {
        if (session.payment_status === "paid") {
          await fulfillOrderPayment(session, "webhook");
        } else {
          await markOrderPaymentFailed(
            session,
            "webhook",
            "Payment was not completed.",
          );
        }
      } else if (session.payment_status === "paid") {
        await fulfillCheckoutSession(session, "webhook");
      }
      break;
    }

    case "checkout.session.async_payment_succeeded": {
      const session = event.data.object;
      if (session.metadata?.type === "order" && session.payment_status === "paid") {
        await fulfillOrderPayment(session, "webhook");
      }
      break;
    }

    case "checkout.session.async_payment_failed": {
      const session = event.data.object;
      if (session.metadata?.type === "order") {
        await markOrderPaymentFailed(
          session,
          "webhook",
          "Payment failed.",
        );
      }
      break;
    }

    case "checkout.session.expired": {
      const session = event.data.object;
      if (session.metadata?.type === "order" && session.payment_status !== "paid") {
        await markOrderPaymentFailed(
          session,
          "webhook",
          "Payment session expired.",
        );
      }
      break;
    }

    case "payment_intent.payment_failed": {
      const intent = event.data.object;
      if (intent.metadata?.type === "order") {
        await markOrderPaymentFailed(
          {
            id: intent.id,
            metadata: intent.metadata,
            amount_total: intent.amount,
            currency: intent.currency,
            payment_status: "unpaid",
            status: "failed",
            payment_intent: intent.id,
            customer: intent.customer,
            customer_email: "",
            latest_charge: intent.latest_charge,
          },
          "webhook",
          intent.last_payment_error?.message || "Payment failed.",
        );
      }
      break;
    }

    case "customer.subscription.deleted": {
      const subscription = event.data.object;
      const userId = subscription.metadata?.userId;

      if (userId) {
        await setPremiumStatus(userId, false, {
          subscriptionId: subscription.id,
          subscriptionStatus: subscription.status,
          subscriptionEndedAt: new Date(),
        });
      } else {
        await syncUserBySubscriptionId(subscription.id, {
          premium: false,
          plan: "free",
          subscriptionStatus: subscription.status,
          subscriptionEndedAt: new Date(),
          updatedAt: new Date(),
        });
      }
      break;
    }

    case "invoice.paid": {
      const invoice = event.data.object;
      const subscriptionId =
        typeof invoice.subscription === "string"
          ? invoice.subscription
          : invoice.subscription?.id || "";

      if (subscriptionId) {
        await syncUserBySubscriptionId(subscriptionId, {
          premium: true,
          plan: "premium",
          subscriptionStatus: "active",
          updatedAt: new Date(),
        });
      }
      break;
    }

    default:
      console.log(`Stripe webhook ignored: ${event.type}`);
  }

  res.send({ received: true });
};

// ---------- GET /payments/subscription-status ----------
export const getSubscriptionStatus = async (req, res) => {
  const userId = getUserIdFromToken(req.user);
  const user = await findUserByToken(req.user);
  if (!user) throw new ApiError(404, "User not found");

  let premium = user.premium === true;
  let subscriptionStatus = user.subscriptionStatus || "";
  let currentPeriodEnd = null;

  if (premium && user.subscriptionId && stripe) {
    try {
      const subscription = await stripe.subscriptions.retrieve(
        user.subscriptionId,
      );
      subscriptionStatus = subscription.status;

      const periodEnd =
        subscription.current_period_end ||
        subscription.items?.data?.[0]?.current_period_end;
      currentPeriodEnd = periodEnd ? new Date(periodEnd * 1000) : null;

      const stillActive = ["trialing", "active", "past_due"].includes(
        subscription.status,
      );

      if (!stillActive) {
        premium = false;
        await setPremiumStatus(userId, false, {
          subscriptionStatus: subscription.status,
          subscriptionEndedAt: new Date(),
        });
      }
    } catch (err) {
      console.error("Subscription status check failed:", err.message);
    }
  }

  res.send({
    premium,
    plan: premium ? "premium" : "free",
    planLabel: premium ? "Premium" : "Free",
    subscriptionStatus,
    currentPeriodEnd,
    activeItemLimit: premium ? null : FREE_ACTIVE_ITEM_LIMIT,
  });
};

// ---------- POST /payments/cancel-subscription ----------
export const cancelSubscription = async (req, res) => {
  if (!requireStripe(res)) return;

  const userId = getUserIdFromToken(req.user);
  const user = await findUserByToken(req.user);

  if (!user?.subscriptionId) {
    throw new ApiError(400, "No active subscription found for your account.");
  }

  const subscription = await stripe.subscriptions.cancel(
    user.subscriptionId,
  );

  await setPremiumStatus(userId, false, {
    subscriptionId: subscription.id,
    subscriptionStatus: subscription.status,
    subscriptionEndedAt: new Date(),
  });

  res.send({
    success: true,
    message: "Subscription cancelled. You are back on the Free plan.",
    subscriptionStatus: subscription.status,
  });
};

// ---------- GET /payments/transactions and GET /payments (admin, read-only) ----------
// Payment records are immutable: GET only, no update/delete API exists.
export const getPaymentTransactions = async (req, res) => {
  const payments = await listPayments();
  res.send(payments);
};

// ---------- GET /admin/transactions (admin, read-only + filters + summary) ----------
const parsePaymentDate = (value, { endOfDay = false } = {}) => {
  if (!value) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const date = new Date(
    dateOnly && endOfDay ? `${raw}T23:59:59.999Z` : raw,
  );
  return Number.isNaN(date.getTime()) ? null : date;
};

export const getAdminTransactions = async (req, res) => {
  const { search, status, paymentStatus, from, to, sort } = req.query;
  const conditions = [];

  if (status) {
    if (!["succeeded", "failed"].includes(status)) {
      throw new ApiError(400, "Invalid transaction status filter.");
    }
    conditions.push({ status });
  }

  if (paymentStatus) {
    if (!PAYMENT_STATUSES.includes(paymentStatus)) {
      throw new ApiError(400, "Invalid payment status filter.");
    }
    conditions.push({ paymentStatus });
  }

  if (from || to) {
    const range = {};
    if (from) {
      const date = parsePaymentDate(from);
      if (!date) throw new ApiError(400, "Invalid from date.");
      range.$gte = date;
    }
    if (to) {
      const date = parsePaymentDate(to, { endOfDay: true });
      if (!date) throw new ApiError(400, "Invalid to date.");
      range.$lte = date;
    }
    conditions.push({ createdAt: range });
  }

  if (search) {
    const raw = String(search).trim();
    const rx = { $regex: escapeRegex(raw), $options: "i" };
    const searchOr = [
      { sessionId: rx },
      { paymentIntentId: rx },
      { subscriptionId: rx },
      { stripeCustomerId: rx },
      { vendorEmail: rx },
      { vendorName: rx },
      { userId: rx },
      { plan: rx },
      { planLabel: rx },
      { orderId: rx },
      { listingId: rx },
      { transactionType: rx },
    ];
    const oid = toObjectId(raw);
    if (oid) searchOr.push({ _id: oid });
    conditions.push({ $or: searchOr });
  }

  const filter = conditions.length ? { $and: conditions } : {};
  let sortSpec = { createdAt: -1 };
  if (sort === "oldest") sortSpec = { createdAt: 1 };
  else if (sort === "amount_desc") sortSpec = { amount: -1 };
  else if (sort === "amount_asc") sortSpec = { amount: 1 };

  const [transactions, summaryRows] = await Promise.all([
    collections.payments().find(filter).sort(sortSpec).toArray(),
    collections
      .payments()
      .aggregate([
        {
          $group: {
            _id: null,
            totalTransactions: { $sum: 1 },
            succeededTransactions: {
              $sum: { $cond: [{ $eq: ["$status", "succeeded"] }, 1, 0] },
            },
            failedTransactions: {
              $sum: { $cond: [{ $ne: ["$status", "succeeded"] }, 1, 0] },
            },
            totalAmountCents: {
              $sum: {
                $cond: [
                  { $eq: ["$status", "succeeded"] },
                  { $ifNull: ["$amount", 0] },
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
    transactions: transactions.map((doc) => ({
      ...doc,
      _id: String(doc._id),
    })),
    summary: {
      totalTransactions: summary.totalTransactions || 0,
      succeededTransactions: summary.succeededTransactions || 0,
      failedTransactions: summary.failedTransactions || 0,
      totalAmountCents: summary.totalAmountCents || 0,
    },
  });
};
