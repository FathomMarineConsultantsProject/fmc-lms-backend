import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";

import {
    createScormCourse,
    getScormCourses,
    getScormCourseById,
    updateScormCourse,
    duplicateScormCourse,
    deleteScormCourse,

    // LESSON MANAGEMENT

    createScormLesson,
    updateScormLesson,
    deleteScormLesson,
    duplicateScormLesson,
    reorderScormLessons
} from "../controller/scormCourseController.js";

const router = express.Router();

// =====================================================
// AUTHENTICATION
// =====================================================

router.use(requireAuth);

// =====================================================
// SCORM AUTHOR AUTHORIZATION
// Superadmin: Role 1
// Admin: Role 2
// =====================================================

const requireScormAuthor = (req, res, next) => {
    const roleId = Number(req.user?.role_id);

    if (![1, 2].includes(roleId)) {
        return res.status(403).json({
            success: false,

            message:
                "You do not have permission to manage SCORM training"
        });
    }

    next();
};

// =====================================================
// SECTION 1 — COURSE MANAGEMENT
// =====================================================

// 1. CREATE SCORM COURSE

router.post(
    "/courses",
    requireScormAuthor,
    createScormCourse
);

// 2. GET ALL SCORM COURSES

router.get(
    "/courses",
    requireScormAuthor,
    getScormCourses
);

// 3. GET SCORM COURSE BY ID

router.get(
    "/courses/:courseId",
    requireScormAuthor,
    getScormCourseById
);

// 4. UPDATE SCORM COURSE

router.patch(
    "/courses/:courseId",
    requireScormAuthor,
    updateScormCourse
);

// 5. DUPLICATE SCORM COURSE

router.post(
    "/courses/:courseId/duplicate",
    requireScormAuthor,
    duplicateScormCourse
);

// 6. DELETE SCORM COURSE

router.delete(
    "/courses/:courseId",
    requireScormAuthor,
    deleteScormCourse
);

// =====================================================
// SECTION 2 — LESSON MANAGEMENT
// =====================================================

// 7. CREATE SCORM LESSON

router.post(
    "/courses/:courseId/lessons",
    requireScormAuthor,
    createScormLesson
);

// 8. UPDATE SCORM LESSON

router.patch(
    "/lessons/:lessonId",
    requireScormAuthor,
    updateScormLesson
);

// 9. DELETE SCORM LESSON

router.delete(
    "/lessons/:lessonId",
    requireScormAuthor,
    deleteScormLesson
);

// 10. DUPLICATE SCORM LESSON

router.post(
    "/lessons/:lessonId/duplicate",
    requireScormAuthor,
    duplicateScormLesson
);

// 11. REORDER SCORM LESSONS

router.patch(
    "/courses/:courseId/lessons/reorder",
    requireScormAuthor,
    reorderScormLessons
);

export { router };