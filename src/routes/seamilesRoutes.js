import { Router } from "express";
import { requireAuth } from "../middleware/requireAuth.js";
import { getMySeaMiles,getMySeaMilesWallet, } from "../controller/seamilesController.js";

const router = Router();

router.use(requireAuth);

router.get("/balance", getMySeaMiles);

router.get(
    "/wallet",
    getMySeaMilesWallet
);
export default router;