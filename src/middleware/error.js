export class ApiError extends Error {
  constructor(status, message, { code, details } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    if (code) this.code = code;
    if (details) this.details = details;
  }
}

export const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

export const notFoundHandler = (req, res) => {
  res.status(404).send({ message: "Route not found" });
};

export const errorHandler = (err, req, res, _next) => {
  if (res.headersSent) return;

  // Duplicate key races (unique slug/session/review indexes).
  if (err?.code === 11000) {
    return res.status(409).send({
      message: "This record already exists.",
      code: "DUPLICATE_RECORD",
    });
  }

  // MongoDB schema validation failures.
  if (err?.code === 121 || err?.codeName === "DocumentValidationFailure") {
    console.error("MongoDB validation error:", err.message);
    return res.status(400).send({
      message: "Invalid document data.",
      code: "VALIDATION_FAILED",
    });
  }

  if (err instanceof ApiError) {
    return res.status(err.status).send({
      message: err.message,
      ...(err.code ? { code: err.code } : {}),
      ...(err.details ? { details: err.details } : {}),
    });
  }

  console.error("Unhandled API error:", err);
  return res.status(500).send({ message: "Internal server error" });
};
