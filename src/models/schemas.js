// MongoDB $jsonSchema validators for every marketplace collection.
// `users` is intentionally owned by Better Auth (it creates/extends the
// document shape through its adapter), so its invariants are enforced in the
// backend's runtime validation helpers instead.

export const LISTING_STATUSES = ["pending", "approved", "rejected", "inactive"];
export const LISTING_CONDITIONS = ["new", "like_new", "used", "refurbished"];
export const ORDER_STATUSES = [
  "pending",
  "confirmed",
  "accepted",
  "shipped",
  "delivered",
  "rejected",
  "cancelled",
];
export const PAYMENT_STATUSES = ["unpaid", "paid", "refunded", "failed"];
export const REFUND_STATUSES = ["none", "requested", "approved", "rejected"];
export const APPLICATION_STATUSES = ["pending", "approved", "rejected"];

const objectId = { bsonType: "objectId" };
const date = { bsonType: "date" };
const string = { bsonType: "string" };

export const COLLECTION_VALIDATORS = {
  categories: {
    $jsonSchema: {
      bsonType: "object",
      required: ["name", "slug", "createdAt", "updatedAt"],
      properties: {
        name: string,
        slug: string,
        description: string,
        icon: string,
        image: string,
        isActive: { bsonType: "bool" },
        createdAt: date,
        updatedAt: date,
      },
    },
  },

  listings: {
    $jsonSchema: {
      bsonType: "object",
      required: [
        "title",
        "description",
        "images",
        "price",
        "categoryId",
        "categoryName",
        "condition",
        "location",
        "sellerId",
        "status",
        "isFeatured",
        "views",
        "createdAt",
        "updatedAt",
      ],
      properties: {
        title: { bsonType: "string", minLength: 1 },
        description: string,
        images: { bsonType: "array", items: string },
        price: { bsonType: "number", minimum: 0 },
        categoryId: objectId,
        categoryName: string,
        condition: { enum: LISTING_CONDITIONS },
        location: string,
        sellerId: objectId,
        sellerName: string,
        sellerEmail: string,
        status: { enum: LISTING_STATUSES },
        isFeatured: { bsonType: "bool" },
        views: { bsonType: "int", minimum: 0 },
        createdAt: date,
        updatedAt: date,
        reviewedAt: date,
      },
    },
  },

  orders: {
    $jsonSchema: {
      bsonType: "object",
      required: [
        "buyerId",
        "sellerId",
        "listingId",
        "amount",
        "status",
        "paymentStatus",
        "shippingAddress",
        "createdAt",
        "updatedAt",
      ],
      properties: {
        buyerId: objectId,
        sellerId: objectId,
        listingId: objectId,
        amount: { bsonType: "number", minimum: 0 },
        unitPrice: { bsonType: "number", minimum: 0 },
        quantity: { bsonType: "int", minimum: 1 },
        status: { enum: ORDER_STATUSES },
        paymentStatus: { enum: PAYMENT_STATUSES },
        paymentMethod: string,
        paidAt: date,
        deliveredAt: date,
        shippingAddress: string,
        deliveryDate: string,
        message: string,
        buyerName: string,
        buyerEmail: string,
        sellerName: string,
        sellerEmail: string,
        listingTitle: string,
        listingImage: string,
        refundStatus: { enum: REFUND_STATUSES },
        refundReason: string,
        refundNote: string,
        refundAmount: { bsonType: "number", minimum: 0 },
        refundRequestedAt: date,
        refundHandledAt: date,
        refundHandledBy: objectId,
        refundedAt: date,
        confirmedAt: date,
        shippedAt: date,
        stripeSessionId: string,
        paymentIntentId: string,
        lastPaymentError: string,
        createdAt: date,
        updatedAt: date,
        decidedAt: date,
        cancelledAt: date,
      },
    },
  },

  payments: {
    $jsonSchema: {
      bsonType: "object",
      required: [
        "sessionId",
        "userId",
        "amount",
        "paymentStatus",
        "status",
        "createdAt",
        "updatedAt",
      ],
      properties: {
        sessionId: { bsonType: "string", minLength: 1 },
        userId: string,
        amount: { bsonType: "number", minimum: 0 },
        currency: string,
        paymentStatus: string,
        status: string,
        plan: string,
        planLabel: string,
        paymentIntentId: string,
        stripeCustomerId: string,
        sessionStatus: string,
        orderId: string,
        listingId: string,
        sellerId: string,
        sellerEmail: string,
        transactionType: string,
        verifiedVia: string,
        createdAt: date,
        updatedAt: date,
      },
    },
  },

  reviews: {
    $jsonSchema: {
      bsonType: "object",
      required: [
        "listingId",
        "sellerId",
        "buyerId",
        "rating",
        "comment",
        "createdAt",
        "updatedAt",
      ],
      properties: {
        listingId: objectId,
        sellerId: objectId,
        buyerId: objectId,
        orderId: objectId,
        rating: { bsonType: "int", minimum: 1, maximum: 5 },
        comment: string,
        buyerName: string,
        buyerEmail: string,
        listingTitle: string,
        listingImage: string,
        createdAt: date,
        updatedAt: date,
      },
    },
  },

  sellerApplications: {
    $jsonSchema: {
      bsonType: "object",
      required: ["applicantId", "applicantEmail", "status", "createdAt", "updatedAt"],
      properties: {
        applicantId: objectId,
        applicantName: string,
        applicantEmail: string,
        businessName: string,
        businessDescription: string,
        documentUrl: string,
        documentType: string,
        documentName: string,
        note: string,
        status: { enum: APPLICATION_STATUSES },
        reviewedBy: objectId,
        reviewedAt: date,
        createdAt: date,
        updatedAt: date,
      },
    },
  },

  wishlists: {
    $jsonSchema: {
      bsonType: "object",
      required: ["userId", "listingId", "createdAt"],
      properties: {
        userId: objectId,
        listingId: objectId,
        createdAt: date,
      },
    },
  },
};
