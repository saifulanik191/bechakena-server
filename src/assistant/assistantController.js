// ============================================================
// AI SELLER — HTTP CONTROLLERS (PRODUCT SEARCH ONLY)
// The browser never calls these directly for chat; the Next.js
// `/api/chat` route calls them server-to-server after verifying
// the Better Auth session and handling Gemini.
// ============================================================

import { ASSISTANT_NAME } from "./assistantConfig.js";
import { runProductSearch } from "./assistantService.js";

// GET /assistant/status — health check for the product search module.
export const getAssistantStatus = async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.send({
    assistant: ASSISTANT_NAME,
    available: true,
    role: "product-search",
  });
};

// POST /assistant/search — { plan } -> grounded public listings + categories.
export const postAssistantSearch = async (req, res) => {
  const result = await runProductSearch(req.body?.plan);

  res.set("Cache-Control", "no-store");
  res.send({ success: true, ...result });
};
