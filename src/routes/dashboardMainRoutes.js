import express from "express";
import { requireAuth } from "../middleware/requireAuth.js";
import { allowRoles } from "../middleware/rbac.js";

import {
    getRecentUsers,
    getAllUsers,
    getNewUsersLast7Days,
    getUsersWithRecentActivity,
    getGeneralAlerts,
    getLatestDashboardTraining,
    getFleetInNumbers,
    getDashboardKPIs,
    getCriticalIncidents,
    getDashboardSubscriptionRequests,
    getDashboardAlertRules,
    updateDashboardAlertRules,
    getDashboardAlertRankings,
} from "../controller/dashboardMainController.js";

const router = express.Router();

// ============================================================
// EXISTING USER ROUTES - SUPER ADMIN ONLY
// ============================================================

router.get(
    "/users/recent",
    requireAuth,
    allowRoles(1),
    getRecentUsers
);

router.get(
    "/users",
    requireAuth,
    allowRoles(1),
    getAllUsers
);

router.get(
    "/users/recent/all",
    requireAuth,
    allowRoles(1),
    getNewUsersLast7Days
);

// ============================================================
// RECENT USER ACTIVITY - SUPER ADMIN AND ADMIN
// ============================================================

router.get(
    "/users/recent-activity",
    requireAuth,
    allowRoles(1, 2),
    getUsersWithRecentActivity
);

// ============================================================
// TOP FOUR DASHBOARD KPIs
// ============================================================

router.get(
    "/kpis",
    requireAuth,
    allowRoles(1, 2),
    getDashboardKPIs
);

// ============================================================
// CRITICAL INCIDENTS WITHOUT TRAINING REQUESTS
// ============================================================

router.get(
    "/critical-incidents",
    requireAuth,
    allowRoles(1, 2),
    getCriticalIncidents
);

// ============================================================
// GENERAL ALERTS
// ============================================================

router.get(
    "/general-alerts",
    requireAuth,
    allowRoles(1, 2),
    getGeneralAlerts
);

// ============================================================
// LATEST FIVE REGULAR TRAINING COURSES
// ============================================================

router.get(
    "/latest-training",
    requireAuth,
    allowRoles(1, 2),
    getLatestDashboardTraining
);

// ============================================================
// FLEET IN NUMBERS
// ============================================================

router.get(
    "/fleet-in-numbers",
    requireAuth,
    allowRoles(1, 2),
    getFleetInNumbers
);

// ============================================================
// SUBSCRIPTION REQUESTS - SUPER ADMIN ONLY
// ============================================================

router.get(
    "/subscription-requests",
    requireAuth,
    allowRoles(1),
    getDashboardSubscriptionRequests
);


// ============================================================
// GET DASHBOARD ALERT RULES
// SUPER ADMIN AND COMPANY ADMIN
// ============================================================

router.get(
    "/alert-rules",
    requireAuth,
    allowRoles(1, 2),
    getDashboardAlertRules
);

// ============================================================
// UPDATE DASHBOARD ALERT RULES
// SUPER ADMIN ONLY
// ============================================================

router.patch(
    "/alert-rules",
    requireAuth,
    allowRoles(1),
    updateDashboardAlertRules
);

// ============================================================
// GET DASHBOARD ALERT RANKINGS
// SUPER ADMIN AND COMPANY ADMIN
// ============================================================

router.get(
    "/alert-rankings",
    requireAuth,
    allowRoles(1, 2),
    getDashboardAlertRankings
);


export default router;