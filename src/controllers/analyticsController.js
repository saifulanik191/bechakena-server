import {
  getAdminAnalyticsData,
  getSellerAnalyticsData,
} from "../services/analyticsService.js";

// ---------- GET /seller/analytics (approved seller JWT required) ----------
export const getSellerAnalytics = async (req, res) => {
  const analytics = await getSellerAnalyticsData(req.user);
  res.send({ success: true, ...analytics });
};

// ---------- GET /admin/analytics (admin JWT required) ----------
export const getAdminAnalytics = async (req, res) => {
  const analytics = await getAdminAnalyticsData();
  res.send({ success: true, ...analytics });
};
