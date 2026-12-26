import { collections } from "../config/db.js";

// Payments replace the legacy "transactions" collection. Document shape is a
// superset of the old transaction record so the admin transactions table
// continues to read the same fields.
export async function savePaymentRecord(record) {
  const now = new Date();

  await collections.payments().updateOne(
    { sessionId: record.sessionId },
    {
      $set: { ...record, updatedAt: now },
      $setOnInsert: { createdAt: now },
    },
    { upsert: true },
  );

  return collections.payments().findOne({ sessionId: record.sessionId });
}

export async function listPayments() {
  return collections.payments().find().sort({ createdAt: -1 }).toArray();
}
