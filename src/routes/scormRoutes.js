import express from "express";
import { requireAuth } from "../middleware/requireAuth.js";

import {
    // SECTION 1: COURSE MANAGEMENT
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

// Authentication middleware
router.use(requireAuth);

// =====================================================
// SCORM AUTHOR AUTHORIZATION MIDDLEWARE
// =====================================================

const requireScormAuthor = (req, res, next) => {
    const roleId = Number(req.user?.role_id);

    if (![1, 2].includes(roleId)) {
        return res.status(403).json({
            success: false,
            message: "You do not have permission to manage SCORM training"
        });
    }

    next();
};

// =====================================================
// SECTION 1: COURSE MANAGEMENT (6 APIs)
// =====================================================

router.post(
    "/courses",
    requireScormAuthor,
    createScormCourse
);

router.get(
    "/courses",
    requireScormAuthor,
    getScormCourses
);

router.get(
    "/courses/:courseId",
    requireScormAuthor,
    getScormCourseById
);

router.patch(
    "/courses/:courseId",
    requireScormAuthor,
    updateScormCourse
);

router.post(
    "/courses/:courseId/duplicate",
    requireScormAuthor,
    duplicateScormCourse
);

router.patch(
    "/courses/:courseId/archive",
    requireScormAuthor,
    archiveScormCourse
);

// =====================================================
// SECTION 2: VERSION MANAGEMENT (3 APIs)
// =====================================================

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