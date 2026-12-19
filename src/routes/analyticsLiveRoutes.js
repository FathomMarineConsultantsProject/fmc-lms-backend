import { Router } from "express";
import { requireAuth } from "../middleware/requireAuth.js";
import { allowRoles } from "../middleware/rbac.js";
import {
  getAnalyticsLiveAll,
  getAnalyticsLiveSection,
} from "../controller/analyticsLiveController.js";

/**
 * Analytics Live Marine Dashboard (read-only). Roles 1 and 2 only.
 *
 * GET /api/analytics-live            every section in one response
 * GET /api/analytics-live/:section   one of: snapshot, trainingTrend,
 *   incidentRequests, pillars, pillarTrends, readiness, companies,
 *   companyFleet, companyComparison, departments, rankMatrix,
 *   certificates, attention, topGaps
 *
 * Query: companyId, shipId, dateFrom, dateTo, months (trend sections)
 */
export const router = Router();

router.use(requireAuth);
router.use(allowRoles(1, 2));

router.get("/", getAnalyticsLiveAll);
router.get("/:section", getAnalyticsLiveSection);

export default router;
