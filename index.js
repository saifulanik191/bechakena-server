import express from "express";
import "dotenv/config";
import cors from "cors";

import { connectToMongoDB } from "./src/config/db.js";
import { errorHandler, notFoundHandler } from "./src/middleware/error.js";
import categoryRoutes from "./src/routes/categoryRoutes.js";
import {
  createAdminListingRouter,
  createListingRouter,
} from "./src/routes/listingRoutes.js";
import orderRoutes from "./src/routes/orderRoutes.js";
import paymentRoutes from "./src/routes/paymentRoutes.js";
import reviewRoutes from "./src/routes/reviewRoutes.js";
import { adminRouter, sellerRouter } from "./src/routes/adminRoutes.js";
import buyerRoutes from "./src/routes/buyerRoutes.js";
import wishlistRoutes from "./src/routes/wishlistRoutes.js";
import assistantRoutes from "./src/assistant/assistantRoutes.js";

const app = express();

// ============ CORS ============
// Restrict browser origins to the configured Next.js client URL(s).
const clientUrls = (process.env.CLIENT_URL || "")
  .split(",")
  .map((url) => url.trim().replace(/\/+$/, ""))
  .filter(Boolean);

const allowedOrigins = [
  ...clientUrls,
  "http://localhost:3000",
  "http://127.0.0.1:3000",
];
const restrictCors = clientUrls.length === 0;

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || restrictCors || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
  }),
);

// Keep raw bytes for Stripe webhook signature verification.
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

const port = process.env.PORT || 8000;

// Ensure MongoDB is connected before every request.
app.use(async (req, res, next) => {
  try {
    await connectToMongoDB();
    next();
  } catch {
    res.status(500).json({ error: "Database connection failed" });
  }
});

app.get("/", (req, res) => {
  res.send("Welcome to BechaKena API");
});

// Marketplace routes
app.use("/categories", categoryRoutes);
app.use("/listings", createListingRouter());
app.use("/menu-items", createListingRouter()); // legacy client path
app.use("/orders", orderRoutes);
app.use("/payments", paymentRoutes);
app.use("/reviews", reviewRoutes);
app.use("/buyer", buyerRoutes);
app.use("/wishlist", wishlistRoutes);
app.use("/seller", sellerRouter);
app.use("/admin", adminRouter);
app.use("/admin", createAdminListingRouter());

// AI Seller product search (Phase 10). The Gemini conversation itself runs
// server-side in the Next.js `/api/chat` route; this module only searches
// approved MongoDB listings for it.
app.use("/assistant", assistantRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

// Local dev listener; Vercel uses the exported app.
if (process.env.NODE_ENV !== "production") {
  app.listen(port, () => {
    console.log(`amar server chole ${port}`);
  });
}

export default app;
