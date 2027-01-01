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
} from "../controller/dashboardMainController.js";

const router = express.Router();

// Super Admin only
router.get(
  "/users/recent",
  requireAuth,
  allowRoles(1,2),
  getRecentUsers
);

router.get(
  "/users",
  requireAuth,
  allowRoles(1,2),
  getAllUsers
);

// Super Admin and Admin only
router.get(
  "/users/recent/all",
  requireAuth,
  allowRoles(1, 2),
  getNewUsersLast7Days
);

router.get(
  "/users/recent-activity",
  requireAuth,
  allowRoles(1, 2),
  getUsersWithRecentActivity
);
// General alerts

router.get(
  "/general-alerts",
  requireAuth,
  allowRoles(1, 2),
  getGeneralAlerts
);

// Latest five regular training courses

router.get(
  "/latest-training",
  requireAuth,
  allowRoles(1, 2),
  getLatestDashboardTraining
);

// Fleet KPIs and readiness analytics

router.get(
  "/fleet-in-numbers",
  requireAuth,
  allowRoles(1, 2),
  getFleetInNumbers
);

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


export default router;