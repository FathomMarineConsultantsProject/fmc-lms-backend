import { Router } from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { allowRoles } from "../middleware/rbac.js";

import {
    getMySeaMiles,
    getMySeaMilesWallet,
    getSeaMilesRules,
    updateSeaMilesRule,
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

export default router;