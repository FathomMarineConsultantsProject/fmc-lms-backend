import express from "express";
import { requireAuth } from "../middleware/requireAuth.js";

import {
    createScormCourse,
    getScormCourses,
    getScormCourseById,
    updateScormCourse,
    duplicateScormCourse,
    archiveScormCourse,
    // SECTION 2: VERSION MANAGEMENT
    getScormVersions,
    createScormVersion,
    getScormVersionById
} from "../controller/scormCourseController.js";

const router = express.Router();

router.use(requireAuth);

// SCORM authoring permissions
router.use((req, res, next) => {
    const roleId = Number(req.user?.role_id);

    if (![1, 2].includes(roleId)) {
        return res.status(403).json({
            success: false,
            message: "You do not have permission to manage SCORM training"
        });
    }

    next();
});

// 1. Create SCORM training
router.post("/courses", createScormCourse);

// 2. Get all SCORM training
router.get("/courses", getScormCourses);

// 3. Get individual SCORM training
router.get("/courses/:courseId", getScormCourseById);

// 4. Update SCORM training
router.patch("/courses/:courseId", updateScormCourse);

// 5. Duplicate SCORM training
router.post(
    "/courses/:courseId/duplicate",
    duplicateScormCourse
);

// 6. Archive SCORM training
router.patch(
    "/courses/:courseId/archive",
    archiveScormCourse
);

// ============================================
// SECTION 2: VERSION MANAGEMENT
// ============================================

router.get(
    "/courses/:courseId/versions",
    requireScormAuthor,
    getScormVersions
);

router.post(
    "/courses/:courseId/versions",
    requireScormAuthor,
    createScormVersion
);

router.get(
    "/versions/:versionId",
    requireScormAuthor,
    getScormVersionById
);
export { router };