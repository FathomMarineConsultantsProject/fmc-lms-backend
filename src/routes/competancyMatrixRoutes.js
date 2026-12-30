import express from 'express';
import * as competancyController from '../controller/competancyController.js';
import { requireAuth } from "../middleware/requireAuth.js";
import { allowRoles } from "../middleware/rbac.js";
import { getExecutiveDashboard, getVesselReadinessBreakdown, getSeafarersByStatus, getUserClearanceStatus } from '../controller/competancyController.js';
import {
    getCompetencyPillars,
    getCompetencyRanks
} from "../controller/competancyController.js";
import {

    getGapsOverview,

    getSeafarersWithGaps,

    getSeafarerGapDetails,

    createDevelopmentPlan,

    getDevelopmentPlans,

    getDevelopmentPlanById,

    updateDevelopmentPlan

} from "../controller/competencyGapsController.js";

import {
    getSignoffOverview,
    getSignoffSeafarers,
    getSignoffs,
    getSignoffById,
    createSignoff,
    signoffDevelopmentPlan
} from "../controller/competencySignoffController.js";
const router = express.Router();

router.use(requireAuth);

// my competancy matrix
router.get('/my-matrix', competancyController.getMyCompetancyMatrix);
router.get('/dashboard', allowRoles(1, 2, 3), getExecutiveDashboard);
router.get('/vessels', allowRoles(1, 2, 3), getVesselReadinessBreakdown);
router.get('/seafarers', allowRoles(1, 2, 3), getSeafarersByStatus);
router.get('/clearance/:user_id', allowRoles(1, 2, 3, 4), getUserClearanceStatus);

// get all matrices
router.get('/', allowRoles(1, 2, 3), competancyController.getAllCompetancyMatrices);

// get user specific competancy
router.get('/user/:user_id',
    allowRoles(1, 2, 3),
    competancyController.getUserCompetancyMatrixById
);
// ============================================================
// PILLARS AND RANKS
// ============================================================

router.get(
    "/pillars",
    requireAuth,
    getCompetencyPillars
);

router.get(
    "/ranks",
    requireAuth,
    getCompetencyRanks
);


// ============================================================
// GAPS ANALYTICS
// ============================================================

router.get(

    "/gaps/overview",

    allowRoles(1, 2),

    getGapsOverview

);

router.get(

    "/gaps/seafarers",

    allowRoles(1, 2),

    getSeafarersWithGaps

);

router.get(

    "/gaps/seafarers/:userId",

    allowRoles(1, 2),

    getSeafarerGapDetails

);

// ============================================================
// DEVELOPMENT PLANS
// ============================================================

router.post(

    "/development-plans",

    allowRoles(1, 2),

    createDevelopmentPlan

);

router.get(

    "/development-plans",

    allowRoles(1, 2),

    getDevelopmentPlans

);

router.get(

    "/development-plans/:id",

    allowRoles(1, 2),

    getDevelopmentPlanById

);

router.patch(

    "/development-plans/:id",

    allowRoles(1, 2),

    updateDevelopmentPlan

);


// ============================================================
// SIGN-OFFS
// ============================================================

// Get sign-off overview KPIs
router.get(
    "/signoffs/overview",
    allowRoles(1, 2),
    getSignoffOverview
);

// Search seafarers for sign-off modal
router.get(
    "/signoffs/seafarers",
    allowRoles(1, 2),
    getSignoffSeafarers
);

// Get all sign-offs
router.get(
    "/signoffs",
    allowRoles(1, 2),
    getSignoffs
);

// Get sign-off by ID
router.get(
    "/signoffs/:id",
    allowRoles(1, 2),
    getSignoffById
);

// Record manual sign-off
router.post(
    "/signoffs",
    allowRoles(1, 2),
    createSignoff
);

// Sign off development plan
router.post(
    "/development-plans/:id/signoff",
    allowRoles(1, 2),
    signoffDevelopmentPlan
);
export default router;