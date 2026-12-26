import Stripe from "stripe";
import { collections } from "../config/db.js";
import { savePaymentRecord } from "../models/payments.js";
import { findUserById, findUserByEmail } from "../models/users.js";

// Secret key lives only in the backend .env. If missing, the server still
// starts and payment routes return a clear configuration error.
export const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY)
  : null;

export const FREE_ACTIVE_ITEM_LIMIT = 3;

export const requireStripe = (res) => {
  if (!stripe) {
    res.status(500).send({
      message:
        "Stripe is not configured. Add STRIPE_SECRET_KEY to the backend .env file.",
    });
    return false;
  }
  return true;
};

// Always read the user from the database (the JWT/session may be stale).
export const findUserByToken = async (reqUser) => {
  if (reqUser?.id) {
    const byId = await findUserById(reqUser.id);
    if (byId) return byId;
  }
  if (reqUser?.email) return findUserByEmail(reqUser.email);
  return null;
};

export const setPremiumStatus = async (userId, premium, extra = {}) => {
  if (!userId) return null;
  const user = await findUserById(userId);
  if (!user) return null;

  return collections.users().updateOne(
    { _id: user._id },
    {
      $set: {
        premium,
        plan: premium ? "premium" : "free",
        updatedAt: new Date(),
        ...extra,
      },
    },
  );
};

// Upsert so Stripe verify + webhook retries never create duplicate records.
export const fulfillCheckoutSession = async (session, verifiedVia) => {
  const paymentIntent = session.payment_intent;
  const subscription = session.subscription;
  const userId = session.metadata?.userId;

  const userDoc = userId ? await findUserById(userId) : null;

  const record = {
    sessionId: session.id,
    paymentIntentId:
      typeof paymentIntent === "string"
        ? paymentIntent
        : paymentIntent?.id || "",
    subscriptionId:
      typeof subscription === "string" ? subscription : subscription?.id || "",
    stripeCustomerId:
      typeof session.customer === "string"
        ? session.customer
        : session.customer?.id || "",
    userId: userId ? String(userId) : "",
    // Legacy transaction-table fields (still consumed by the admin UI)
    vendorEmail:
      session.customer_details?.email ||
      session.customer_email ||
      userDoc?.email ||
      "",
    vendorName: userDoc?.name || "",
    plan: "premium",
    planLabel: "Premium Plan",
    amount: session.amount_total ?? 0,
    currency: session.currency || "usd",
    paymentStatus: session.payment_status,
    sessionStatus: session.status,
    status: session.payment_status === "paid" ? "succeeded" : "failed",
    integrationIdentifier: session.integration_identifier || "",
    verifiedVia,
  };

  await savePaymentRecord(record);

  if (userId) {
    await setPremiumStatus(userId, true, {
      premiumSince: new Date(),
      subscriptionId: record.subscriptionId,
      stripeCustomerId: record.stripeCustomerId,
      vendorEmail: record.vendorEmail,
    });
  }

  return record;
};

export const syncUserBySubscriptionId = async (subscriptionId, update) => {
  if (!subscriptionId) return null;
  return collections.users().updateOne({ subscriptionId }, { $set: update });
};
