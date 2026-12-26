import { createRemoteJWKSet, jwtVerify } from "jose";
import { collections } from "../config/db.js";
import {
  isApprovedSeller,
  normalizeRole,
  normalizeSellerStatus,
  toCanonicalRole,
} from "../models/users.js";
import { toObjectId } from "../utils/helpers.js";

// Better Auth 1.7 jwt plugin signs EdDSA tokens with:
//   iss = BETTER_AUTH_URL, aud = BETTER_AUTH_URL, sub = user.id
// The client publishes public keys at /api/auth/jwks. We verify signature,
// issuer, audience and algorithm here, then load the CURRENT user document
// from MongoDB. Role/sellerStatus come from the database, never from stale
// or client-controlled claims.
const clientUrls = (process.env.CLIENT_URL || "")
  .split(",")
  .map((url) => url.trim().replace(/\/+$/, ""))
  .filter(Boolean);

const authOrigin = clientUrls[0] || "http://localhost:3000";
const JWKS = createRemoteJWKSet(new URL(`${authOrigin}/api/auth/jwks`));
const JWT_VERIFY_OPTIONS = {
  issuer: authOrigin,
  audience: authOrigin,
  algorithms: ["EdDSA"],
};

export const getBearerToken = (req) => {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;

  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
};

export const verifyJwt = async (token) => {
  const { payload } = await jwtVerify(token, JWKS, JWT_VERIFY_OPTIONS);

  if (!payload.sub || typeof payload.sub !== "string") {
    throw new Error("JWT subject is missing");
  }

  return payload;
};

export const resolveAuthUser = async (payload) => {
  const subject = payload.sub;
  if (!subject) return null;

  const subjectId = toObjectId(subject);
  const doc = await collections
    .users()
    .findOne(subjectId ? { _id: subjectId } : { _id: subject });

  if (!doc) return null;

  return {
    id: String(doc._id),
    sub: String(doc._id),
    email: doc.email || "",
    name: doc.name || "",
    image: doc.image || "",
    phone: doc.phone || "",
    address: doc.address || "",
    emailVerified: doc.emailVerified === true,
    premium: doc.premium === true,
    banned: doc.banned === true,
    role: normalizeRole(doc.role),
    sellerStatus: normalizeSellerStatus(doc),
    sellerSuspended: doc.sellerSuspended === true,
  };
};

// Protected route middleware: rejects missing/invalid/expired tokens with
// 401 and users that no longer exist. Attaches the fresh DB-backed principal.
export const verifyToken = async (req, res, next) => {
  const token = getBearerToken(req);

  if (!token) {
    return res.status(401).send({ msg: "Unauthorized!" });
  }

  let payload;
  try {
    payload = await verifyJwt(token);
  } catch {
    return res
      .status(401)
      .send({ msg: "Unauthorized! Invalid or expired token." });
  }

  let user;
  try {
    user = await resolveAuthUser(payload);
  } catch (error) {
    console.error("Auth user lookup failed:", error);
    return res.status(500).send({ msg: "Authentication check failed." });
  }

  if (!user) {
    return res
      .status(401)
      .send({ msg: "Unauthorized! Account no longer exists." });
  }

  if (user.banned) {
    return res.status(403).send({
      code: "ACCOUNT_BANNED",
      msg: "Forbidden! This account has been banned by an administrator.",
    });
  }

  req.user = user;
  req.jwt = payload;
  next();
};

// Server-side role verification. Allowed role names are canonical
// ("user", "seller", "admin"); legacy "customer"/"vendor" aliases still work.
// "seller" means an APPROVED seller: pending/rejected sellers are rejected
// with 403 even if they hold a valid login token.
export const verifyRole =
  (...roles) =>
  async (req, res, next) => {
    const allowedRoles = roles.map(toCanonicalRole).filter(Boolean);
    if (allowedRoles.length === 0) {
      return res.status(500).send({ msg: "Server role configuration error." });
    }

    return verifyToken(req, res, () => {
      const user = req.user;

      const permitted = allowedRoles.some((requiredRole) => {
        if (requiredRole === "admin") return user.role === "admin";
        if (requiredRole === "seller") return isApprovedSeller(user);
        if (requiredRole === "user") return user.role === "user";
        return false;
      });

      if (permitted) return next();

      if (
        allowedRoles.includes("seller") &&
        user.role === "seller" &&
        user.sellerSuspended === true
      ) {
        return res.status(403).send({
          code: "SELLER_SUSPENDED",
          msg: "Forbidden! This seller account has been suspended by an administrator.",
        });
      }

      if (
        allowedRoles.includes("seller") &&
        user.role === "seller" &&
        !isApprovedSeller(user)
      ) {
        const pending = user.sellerStatus !== "rejected";
        return res.status(403).send({
          code: pending ? "SELLER_PENDING_APPROVAL" : "SELLER_NOT_APPROVED",
          msg: pending
            ? "Forbidden! Your seller account is pending admin approval."
            : "Forbidden! Your seller application was not approved.",
        });
      }

      return res.status(403).send({
        msg: "Forbidden! You don't have permission to perform this action.",
      });
    });
  };

export const verifyAdmin = verifyRole("admin");

// Optional token verify — public route where owner/admin can see extra data
// (e.g. pending listing details). Missing/invalid token -> null.
export const getVerifiedUser = async (req) => {
  const token = getBearerToken(req);
  if (!token) return null;

  try {
    const payload = await verifyJwt(token);
    return await resolveAuthUser(payload);
  } catch {
    return null;
  }
};

export const getUserIdFromToken = (reqUser) => reqUser?.id || reqUser?.sub || "";
