// Small, dependency-free validation and sanitization helpers shared by
// models and controllers.
import { ObjectId } from "mongodb";

export function toObjectId(value) {
  if (value instanceof ObjectId) return value;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const str = String(value);
  if (!/^[a-f\d]{24}$/i.test(str)) return null;
  return new ObjectId(str);
}

export const isValidId = (value) => Boolean(toObjectId(value));

export const escapeRegex = (value = "") =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function cleanString(value, { max = 500, required = false } = {}) {
  if (value === undefined || value === null) {
    return required ? null : "";
  }
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).trim();
  if (required && !trimmed) return null;
  if (trimmed.length > max) return null;
  return trimmed;
}

export function parsePrice(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "boolean" || Array.isArray(value)) return null;
  const price = Number(value);
  if (!Number.isFinite(price) || price <= 0) return null;
  return Math.round((price + Number.EPSILON) * 100) / 100;
}

export function parsePositiveInt(value, { min = 1, max = 100, fallback = null } = {}) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

export function slugify(value = "") {
  const base = String(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 70);

  return base || "category";
}

export function normalizeStringArray(value, { maxItems = 10, maxLength = 1000 } = {}) {
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return list
    .filter((entry) => typeof entry === "string" && entry.trim())
    .map((entry) => entry.trim())
    .filter((entry) => entry.length <= maxLength)
    .slice(0, maxItems);
}
