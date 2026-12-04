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



router.delete(
    "/courses/:courseId",
    requireScormAuthor,
    deleteScormCourse
);



router.post(
    "/courses/:courseId/lessons",
    requireScormAuthor,
    createScormLesson
);



router.patch(
    "/lessons/:lessonId",
    requireScormAuthor,
    updateScormLesson
);



router.delete(
    "/lessons/:lessonId",
    requireScormAuthor,
    deleteScormLesson
);



router.post(
    "/lessons/:lessonId/duplicate",
    requireScormAuthor,
    duplicateScormLesson
);



router.patch(
    "/courses/:courseId/lessons/reorder",
    requireScormAuthor,
    reorderScormLessons
);



router.post(
    "/lessons/:lessonId/blocks",
    requireScormAuthor,
    createScormBlock
);



router.patch(
    "/blocks/:blockId",
    requireScormAuthor,
    updateScormBlock
);



router.delete(
    "/blocks/:blockId",
    requireScormAuthor,
    deleteScormBlock
);



router.post(
    "/blocks/:blockId/duplicate",
    requireScormAuthor,
    duplicateScormBlock
);



router.patch(
    "/lessons/:lessonId/blocks/reorder",
    requireScormAuthor,
    reorderScormBlocks
);




router.post(
    "/assets/upload-url",
    requireScormAuthor,
    createScormAssetUploadUrl
);



router.post(
    "/assets/:assetId/confirm",
    requireScormAuthor,
    confirmScormAssetUpload
);



router.get(
    "/assets",
    requireScormAuthor,
    getScormAssets
);



router.get(
    "/assets/:assetId",
    requireScormAuthor,
    getScormAssetById
);



router.patch(
    "/assets/:assetId",
    requireScormAuthor,
    updateScormAsset
);



router.delete(
    "/assets/:assetId",
    requireScormAuthor,
    deleteScormAsset
);



router.post(
    "/lessons/:lessonId/questions",
    requireScormAuthor,
    createScormQuestion
);



router.get(
    "/lessons/:lessonId/questions",
    requireScormAuthor,
    getScormQuestions
);



router.get(
    "/questions/:questionId",
    requireScormAuthor,
    getScormQuestionById
);



router.patch(
    "/questions/:questionId",
    requireScormAuthor,
    updateScormQuestion
);



router.delete(
    "/questions/:questionId",
    requireScormAuthor,
    deleteScormQuestion
);



router.patch(
    "/lessons/:lessonId/questions/reorder",
    requireScormAuthor,
    reorderScormQuestions
);



router.patch(
    "/lessons/:lessonId/assessment-settings",
    requireScormAuthor,
    updateScormAssessmentSettings
);




router.post(
    "/courses/:courseId/validate",
    requireScormAuthor,
    validateScormCourse
);




router.post(
    "/courses/:courseId/export",
    requireScormAuthor,
    exportScormCourse
);



router.get(
    "/packages/:packageId/download",
    requireScormAuthor,
    downloadScormPackage
);



router.post(
    "/assignments",
    createScormAssignment
);



router.get(
    "/assignments",
    getScormAssignments
);



router.get(
    "/assignments/my",
    getMyScormAssignments
);



router.patch(
    "/assignments/:assignmentId/cancel",
    cancelScormAssignment
);




router.post(
    "/assignments/:assignmentId/start",
    startScormAttempt
);



router.get(
    "/attempts/:attemptId/resume",
    resumeScormAttempt
);



router.patch(
    "/attempts/:attemptId/progress",
    updateScormAttemptProgress
);



router.post(
    "/attempts/:attemptId/assessments/submit",
    submitScormAssessment
);



router.post(
    "/attempts/:attemptId/finish",
    finishScormAttempt
);



router.post(
    "/attempts/:attemptId/assessments/start",
    startScormAssessment
);



router.post(
    "/attempts/:attemptId/knowledge-checks/:blockId/submit",
    submitScormKnowledgeCheck
);



router.patch(
    "/sessions/:sessionId/heartbeat",
    updateScormSessionHeartbeat
);



router.post(
    "/sessions/:sessionId/end",
    endScormSession
);




router.get(
    "/analytics/training-performance",
    getScormTrainingPerformance
);



router.get(
    "/analytics/learner-results",
    getScormLearnerResults
);

export { router };