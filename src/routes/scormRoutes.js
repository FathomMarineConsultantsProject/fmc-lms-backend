import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";

import {
    createScormCourse,
    getScormCourses,
    getScormCourseById,
    updateScormCourse,
    duplicateScormCourse,
    deleteScormCourse,
    getAvailableScormCourses,
    enrollScormCourse,

    // LESSON MANAGEMENT

    createScormLesson,
    updateScormLesson,
    deleteScormLesson,
    duplicateScormLesson,
    reorderScormLessons,

    //  BLOCK MANAGEMENT

    createScormBlock,
    updateScormBlock,
    deleteScormBlock,
    duplicateScormBlock,
    reorderScormBlocks,

    // ASSET MANAGEMENT

    createScormAssetUploadUrl,
    confirmScormAssetUpload,
    getScormAssets,
    getScormAssetById,
    updateScormAsset,
    deleteScormAsset,

    // ASSESSMENT BUILDER 

    createScormQuestion,
    getScormQuestions,
    getScormQuestionById,
    updateScormQuestion,
    deleteScormQuestion,
    reorderScormQuestions,
    updateScormAssessmentSettings,
    checkScormAssessmentAnswer,
    // COURSE VALIDATION 

    validateScormCourse,

    // SCORM PACKAGE GENERATION AND EXPORT

    exportScormCourse,
    downloadScormPackage,

    // =====================================================
    // TRAINING ASSIGNMENT MANAGEMENT
    // =====================================================

    createScormAssignment,
    getScormAssignments,
    getMyScormAssignments,
    cancelScormAssignment,


    // LEARNER RUNTIME AND PROGRESS TRACKING

    startScormAttempt,
    resumeScormAttempt,
    updateScormAttemptProgress,
    submitScormAssessment,
    finishScormAttempt,
    startScormAssessment,
    submitScormKnowledgeCheck,
    updateScormSessionHeartbeat,
    endScormSession,


// =====================================================
// SCORM ANALYTICS
// =====================================================

getScormTrainingPerformance,
getScormLearnerResults,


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

const requireScormLearner = (req, res, next) => {

    const roleId = Number(req.user?.role_id);

    if (![1, 2, 3, 4].includes(roleId)) {
        return res.status(403).json({
            success: false,
            message: "SCORM learning access denied"
        });
    }

    next();
};
// =====================================================
// SECTION 1 — COURSE MANAGEMENT
// =====================================================

//  CREATE SCORM COURSE

router.post(
    "/courses",
    requireScormAuthor,
    createScormCourse
);

//  GET ALL SCORM COURSES

router.get(
    "/courses",
    requireScormAuthor,
    getScormCourses
);
// =====================================================
// AVAILABLE TRAINING
// Roles: 1, 2, 3, 4
// =====================================================

router.get(
    "/courses/available",
    requireScormLearner,
    getAvailableScormCourses
);
//  GET SCORM COURSE BY ID

router.get(
    "/courses/:courseId",
    requireScormAuthor,
    getScormCourseById
);

//  UPDATE SCORM COURSE

router.patch(
    "/courses/:courseId",
    requireScormAuthor,
    updateScormCourse
);

//  DUPLICATE SCORM COURSE

router.post(
    "/courses/:courseId/duplicate",
    requireScormAuthor,
    duplicateScormCourse
);

//  DELETE SCORM COURSE

router.delete(
    "/courses/:courseId",
    requireScormAuthor,
    deleteScormCourse
);



// =====================================================
// SELF-ENROLLMENT
// Roles: 1, 2, 3, 4
// =====================================================

router.post(
    "/courses/:courseId/enroll",
    requireScormLearner,
    enrollScormCourse
);

// =====================================================
// SECTION 2 — LESSON MANAGEMENT
// =====================================================

//  CREATE SCORM LESSON

router.post(
    "/courses/:courseId/lessons",
    requireScormAuthor,
    createScormLesson
);

//  UPDATE SCORM LESSON

router.patch(
    "/lessons/:lessonId",
    requireScormAuthor,
    updateScormLesson
);

//  DELETE SCORM LESSON

router.delete(
    "/lessons/:lessonId",
    requireScormAuthor,
    deleteScormLesson
);

//  DUPLICATE SCORM LESSON

router.post(
    "/lessons/:lessonId/duplicate",
    requireScormAuthor,
    duplicateScormLesson
);

//  REORDER SCORM LESSONS

router.patch(
    "/courses/:courseId/lessons/reorder",
    requireScormAuthor,
    reorderScormLessons
);

// =====================================================
// SECTION 3 — BLOCK MANAGEMENT
// =====================================================

//  CREATE SCORM BLOCK

router.post(
    "/lessons/:lessonId/blocks",
    requireScormAuthor,
    createScormBlock
);

//  UPDATE SCORM BLOCK

router.patch(
    "/blocks/:blockId",
    requireScormAuthor,
    updateScormBlock
);

//  DELETE SCORM BLOCK

router.delete(
    "/blocks/:blockId",
    requireScormAuthor,
    deleteScormBlock
);

// 15. DUPLICATE SCORM BLOCK

router.post(
    "/blocks/:blockId/duplicate",
    requireScormAuthor,
    duplicateScormBlock
);

// 16. REORDER SCORM BLOCKS

router.patch(
    "/lessons/:lessonId/blocks/reorder",
    requireScormAuthor,
    reorderScormBlocks
);


// =====================================================
// SECTION 5 — ASSET AND MEDIA MANAGEMENT
// =====================================================

// 18. GENERATE ASSET UPLOAD URL

router.post(
    "/assets/upload-url",
    requireScormAuthor,
    createScormAssetUploadUrl
);

// 19. CONFIRM INITIAL OR REPLACEMENT UPLOAD

router.post(
    "/assets/:assetId/confirm",
    requireScormAuthor,
    confirmScormAssetUpload
);

// 20. GET ALL ASSETS

router.get(
    "/assets",
    requireScormAuthor,
    getScormAssets
);

// 21. GET ASSET BY ID

router.get(
    "/assets/:assetId",
    requireScormAuthor,
    getScormAssetById
);

// 17. UPDATE EXISTING ASSET

router.patch(
    "/assets/:assetId",
    requireScormAuthor,
    updateScormAsset
);

// 22. DELETE ASSET

router.delete(
    "/assets/:assetId",
    requireScormAuthor,
    deleteScormAsset
);

// =====================================================
// SECTION 6 — ASSESSMENT BUILDER
// =====================================================

// 23. CREATE SCORM QUESTION

router.post(
    "/lessons/:lessonId/questions",
    requireScormAuthor,
    createScormQuestion
);

// 24. GET ALL SCORM QUESTIONS

router.get(
    "/lessons/:lessonId/questions",
    requireScormAuthor,
    getScormQuestions
);

// 25. GET SCORM QUESTION BY ID

router.get(
    "/questions/:questionId",
    requireScormAuthor,
    getScormQuestionById
);

// 26. UPDATE SCORM QUESTION

router.patch(
    "/questions/:questionId",
    requireScormAuthor,
    updateScormQuestion
);

// 27. DELETE SCORM QUESTION

router.delete(
    "/questions/:questionId",
    requireScormAuthor,
    deleteScormQuestion
);

// 28. REORDER SCORM QUESTIONS

router.patch(
    "/lessons/:lessonId/questions/reorder",
    requireScormAuthor,
    reorderScormQuestions
);

// 29. UPDATE ASSESSMENT SETTINGS

router.patch(
    "/lessons/:lessonId/assessment-settings",
    requireScormAuthor,
    updateScormAssessmentSettings
);


// =====================================================
// SECTION 7 — COURSE VALIDATION
// =====================================================

// 31. VALIDATE SCORM COURSE

router.post(
    "/courses/:courseId/validate",
    requireScormAuthor,
    validateScormCourse
);


// =====================================================
// SECTION 8 — SCORM PACKAGE GENERATION AND EXPORT
// SYNCHRONOUS ZIP GENERATION
// =====================================================

// 32. GENERATE AND EXPORT SCORM PACKAGE

router.post(
    "/courses/:courseId/export",
    requireScormAuthor,
    exportScormCourse
);

// 35. DOWNLOAD GENERATED SCORM PACKAGE

router.get(
    "/packages/:packageId/download",
    requireScormAuthor,
    downloadScormPackage
);

// =====================================================
// SECTION 10 — TRAINING ASSIGNMENT MANAGEMENT
// =====================================================

// 36. ASSIGN SCORM TRAINING

router.post(
    "/assignments",
    createScormAssignment
);

// 37. GET SCORM ASSIGNMENTS

router.get(
    "/assignments",
    getScormAssignments
);

// 38. GET MY ASSIGNED SCORM TRAINING

router.get(
    "/assignments/my",
    getMyScormAssignments
);

// 39. CANCEL SCORM ASSIGNMENT

router.patch(
    "/assignments/:assignmentId/cancel",
    cancelScormAssignment
);


// =====================================================
// SECTION 11 — LEARNER RUNTIME AND PROGRESS TRACKING
// =====================================================

// 40. START SCORM TRAINING ATTEMPT

router.post(
    "/assignments/:assignmentId/start",
    startScormAttempt
);

// 41. RESUME SCORM TRAINING

router.get(
    "/attempts/:attemptId/resume",
    resumeScormAttempt
);

// 42. SAVE LEARNER PROGRESS

router.patch(
    "/attempts/:attemptId/progress",
    updateScormAttemptProgress
);

// 43. SUBMIT SCORM ASSESSMENT

router.post(
    "/attempts/:attemptId/assessments/submit",
    submitScormAssessment
);

// =====================================================
// CHECK INDIVIDUAL ASSESSMENT ANSWER
// =====================================================

router.post(
    "/attempts/:attemptId/assessments/:assessmentAttemptId/answer",
    requireScormLearner,
    checkScormAssessmentAnswer
);

// 44. FINISH SCORM TRAINING

router.post(
    "/attempts/:attemptId/finish",
    finishScormAttempt
);

// 45. START SCORM ASSESSMENT

router.post(
    "/attempts/:attemptId/assessments/start",
    startScormAssessment
);

// 46. SUBMIT KNOWLEDGE CHECK

router.post(
    "/attempts/:attemptId/knowledge-checks/:blockId/submit",
    submitScormKnowledgeCheck
);

// 47. UPDATE SESSION HEARTBEAT

router.patch(
    "/sessions/:sessionId/heartbeat",
    updateScormSessionHeartbeat
);

// 48. END LEARNING SESSION

router.post(
    "/sessions/:sessionId/end",
    endScormSession
);

// =====================================================
// SECTION 12 — SCORM ANALYTICS
// =====================================================

// 49. GET SCORM TRAINING PERFORMANCE

router.get(
    "/analytics/training-performance",
    getScormTrainingPerformance
);

// 50. GET SCORM INDIVIDUAL LEARNER RESULTS

router.get(
    "/analytics/learner-results",
    getScormLearnerResults
);

export { router };