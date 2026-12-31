import { Router } from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { allowRoles } from "../middleware/rbac.js";

import {
    getMySeaMiles,
    getMySeaMilesWallet,
    getSeaMilesRules,
    updateSeaMilesRule,
    getSeaMilesResults,

    getSeaMilesInformation,
    createSeaMilesInformation,
    updateSeaMilesInformation,
    deleteSeaMilesInformation,
} from "../controller/seamilesController.js";

const router = Router();

router.use(requireAuth);

// ======================================================
// EXISTING ROUTES
// ======================================================

router.get("/balance", getMySeaMiles);

router.get("/wallet", getMySeaMilesWallet);

// ======================================================
// VIEW SEAMILES RULES
// ======================================================

router.get(
    "/rules",
    allowRoles(1, 2, 3, 4),
    getSeaMilesRules
);

// ======================================================
// UPDATE SEAMILES RULES
// ======================================================

router.patch(
    "/rules/:eventType",
    allowRoles(1, 2),
    updateSeaMilesRule
);
// ======================================================
// RESULTS SO FAR
// ======================================================

router.get(
    "/results",
    allowRoles(1, 2,3,4),
    getSeaMilesResults
);


// ======================================================
// VIEW REWARDS AND LIMITS
// ======================================================

router.get(
    "/information",
    allowRoles(1, 2, 3, 4),
    getSeaMilesInformation
);


// ======================================================
// ADD REWARDS AND LIMITS
// ======================================================

router.post(
    "/information",
    allowRoles(1, 2),
    createSeaMilesInformation
);


// ======================================================
// UPDATE REWARDS AND LIMITS
// ======================================================

router.patch(
    "/information/:id",
    allowRoles(1, 2),
    updateSeaMilesInformation
);


// ======================================================
// DELETE REWARDS AND LIMITS
// ======================================================

router.delete(
    "/information/:id",
    allowRoles(1, 2),
    deleteSeaMilesInformation
);

export default router;