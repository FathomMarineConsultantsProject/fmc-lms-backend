import { db } from "../db.js";
import { randomUUID } from "node:crypto";
import {
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    HeadObjectCommand
} from "@aws-sdk/client-s3";

import { createHash } from "node:crypto";
import JSZip from "jszip";
import { readFile } from "node:fs/promises";

import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
// =====================================================
// CONSTANTS
// =====================================================

const SUPERADMIN = 1;
const ADMIN = 2;

const UUID_REGEX =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const has = (obj, key) =>
    Object.prototype.hasOwnProperty.call(obj, key);

const json = (value) => JSON.stringify(value);

// =====================================================
// COMMON ERROR HANDLING
// =====================================================

function apiError(statusCode, message) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

function handleError(res, error, operation) {
    console.error(`[SCORM] ${operation}:`, error);

    if (error.statusCode) {
        return res.status(error.statusCode).json({
            success: false,
            message: error.message
        });
    }

    if (["23505", "23503", "23514"].includes(error.code)) {
        return res.status(409).json({
            success: false,
            message: "Operation conflicts with database constraints"
        });
    }

    return res.status(500).json({
        success: false,
        message: `Failed to ${operation}`
    });
}

// =====================================================
// REQUEST VALIDATION
// =====================================================

function validateUUID(value, fieldName) {
    if (
        typeof value !== "string" ||
        !UUID_REGEX.test(value)
    ) {
        throw apiError(400, `Invalid ${fieldName}`);
    }

    return value.toLowerCase();
}

function validateText(
    value,
    field,
    maxLength,
    nullable = false
) {
    if (value === null && nullable) {
        return null;
    }

    if (typeof value !== "string") {
        throw apiError(
            400,
            `${field} must be a string`
        );
    }

    const result = value.trim();

    if (!result && !nullable) {
        throw apiError(400, `${field} is required`);
    }

    if (result.length > maxLength) {
        throw apiError(
            400,
            `${field} cannot exceed ${maxLength} characters`
        );
    }

    return result;
}

function validateBody(body) {
    if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body)
    ) {
        throw apiError(400, "Invalid request body");
    }

    return body;
}

// =====================================================
// AUTHENTICATED USER
// =====================================================

function getActor(req) {
    const userId = Number(req.user?.user_id);
    const roleId = Number(req.user?.role_id);

    if (!Number.isInteger(userId) || userId <= 0) {
        throw apiError(401, "Authentication required");
    }

    if (![SUPERADMIN, ADMIN].includes(roleId)) {
        throw apiError(403, "Access denied");
    }

    const companyId = req.user?.company_id
        ? validateUUID(
            req.user.company_id,
            "company ID"
        )
        : null;

    if (roleId === ADMIN && !companyId) {
        throw apiError(
            403,
            "User has no assigned company"
        );
    }

    return {
        userId,
        roleId,
        companyId
    };
}

// =====================================================
// COMPANY-LEVEL DATA SCOPE
// =====================================================

function addCourseScope(actor, params, alias = "c") {
    if (actor.roleId === SUPERADMIN) {
        return "TRUE";
    }

    params.push(actor.companyId);

    return `${alias}.company_id = $${params.length}`;
}

function resolveCompany(actor, body) {

    if (actor.roleId === SUPERADMIN) {
        return null;
    }

    if (actor.roleId === ADMIN) {

        if (!actor.companyId) {
            throw apiError(
                403,
                "User has no assigned company"
            );
        }

        if (
            has(body, "company_id") &&
            body.company_id !== actor.companyId
        ) {
            throw apiError(
                403,
                "Cannot create training for another company"
            );
        }

        return actor.companyId;
    }

    throw apiError(403, "Access denied");
}

function addScormCourseReadScope(
    actor,
    params,
    alias = "c"
) {
    if (actor.roleId === SUPERADMIN) {
        return "TRUE";
    }

    params.push(actor.companyId);

    return `
        (
            ${alias}.company_id IS NULL
            OR ${alias}.company_id = $${params.length}::uuid
        )
    `;
}
// =====================================================
// DATABASE TRANSACTION
// =====================================================

async function withTransaction(callback) {
    const client = await db.connect();

    try {
        await client.query("BEGIN");

        const result = await callback(client);

        await client.query("COMMIT");

        return result;

    } catch (error) {
        try {
            await client.query("ROLLBACK");

        } catch (rollbackError) {
            console.error(
                "SCORM rollback failed:",
                rollbackError
            );
        }

        throw error;

    } finally {
        client.release();
    }
}

// =====================================================
// VALIDATE COMPANY
// =====================================================

async function validateCompany(client, companyId) {
    // NULL company_id represents global training.

    if (!companyId) {
        return;
    }

    const result = await client.query(
        `
        SELECT company_id
        FROM public.company
        WHERE company_id = $1
        AND is_active = TRUE
        `,
        [companyId]
    );

    if (!result.rows.length) {
        throw apiError(
            400,
            "Company not found or inactive"
        );
    }
}

// =====================================================
// VALIDATE MEDIA OWNERSHIP
// =====================================================

async function validateAssets(
    client,
    assetIds,
    companyId
) {
    const ids = [
        ...new Set(assetIds.filter(Boolean))
    ];

    if (!ids.length) {
        return;
    }

    const result = await client.query(
        `
        SELECT asset_id
        FROM public.scorm_assets
        WHERE asset_id = ANY($1::uuid[])
        AND status = 'ready'
        AND (
            company_id IS NULL
            OR company_id = $2::uuid
        )
        FOR SHARE
        `,
        [ids, companyId]
    );

    if (result.rows.length !== ids.length) {
        throw apiError(
            400,
            "One or more assets are unavailable or unauthorized"
        );
    }
}

// =====================================================
// VALIDATE COVER IMAGE
// =====================================================

async function validateCoverAsset(
    client,
    assetId,
    companyId
) {
    if (!assetId) {
        return;
    }

    await validateAssets(
        client,
        [assetId],
        companyId
    );

    const result = await client.query(
        `
        SELECT asset_id
        FROM public.scorm_assets
        WHERE asset_id = $1
        AND asset_type = 'image'
        `,
        [assetId]
    );

    if (!result.rows.length) {
        throw apiError(
            400,
            "Cover asset must be an image"
        );
    }
}

// =====================================================
// EDITABLE COURSE FIELDS
// =====================================================

const EDITABLE_FIELDS = [
    "title",
    "description",
    "category",
    "learning_objectives",
    "target_audience",
    "ship_types",
    "language",
    "estimated_duration_minutes",
    "cover_asset_id",
    "theme_config",
    "navigation_config",
    "completion_config"
];

// Fields stored as JSONB in PostgreSQL.

const JSON_FIELDS = new Set([
    "learning_objectives",
    "target_audience",
    "theme_config",
    "navigation_config",
    "completion_config"
]);

// =====================================================
// REJECT UNSUPPORTED REQUEST FIELDS
// =====================================================

function rejectUnknownFields(body, allowedFields) {
    const invalid = Object.keys(body).filter(
        key => !allowedFields.includes(key)
    );

    if (invalid.length) {
        throw apiError(
            400,
            `Unsupported fields: ${invalid.join(", ")}`
        );
    }
}

// =====================================================
// VALIDATE COURSE METADATA
// =====================================================

function getCourseMetadata(body, isCreate = false) {
    const data = {};

    // TITLE

    if (isCreate || has(body, "title")) {
        data.title = validateText(
            body.title,
            "title",
            255
        );
    }

    // DESCRIPTION

    if (has(body, "description")) {
        data.description = validateText(
            body.description,
            "description",
            50000,
            true
        );
    }

    // DEPARTMENT
    // Stored in the existing category column.

    if (has(body, "category")) {
        data.category = validateText(
            body.category,
            "category",
            150,
            true
        );
    }

    // LEARNING OBJECTIVES

    if (has(body, "learning_objectives")) {
        if (
            !Array.isArray(body.learning_objectives) ||
            !body.learning_objectives.every(
                item => typeof item === "string"
            )
        ) {
            throw apiError(
                400,
                "learning_objectives must be an array of strings"
            );
        }

        data.learning_objectives =
            body.learning_objectives;
    }

    // TARGET RANKS AND SHIP TYPES

    for (const field of [
        "target_audience",
        "ship_types"
    ]) {
        if (has(body, field)) {
            if (
                !Array.isArray(body[field]) ||
                !body[field].every(
                    item => typeof item === "string"
                )
            ) {
                throw apiError(
                    400,
                    `${field} must be an array of strings`
                );
            }

            // Remove blank values, whitespace
            // and duplicate selections.

            data[field] = [
                ...new Set(
                    body[field]
                        .map(item => item.trim())
                        .filter(Boolean)
                )
            ];
        }
    }

    // LANGUAGE
    // Retained for backward compatibility.

    if (has(body, "language")) {
        data.language = validateText(
            body.language,
            "language",
            20
        );
    }

    // ESTIMATED DURATION
    // Retained for backward compatibility.

    if (has(body, "estimated_duration_minutes")) {
        const duration =
            body.estimated_duration_minutes;

        if (
            duration !== null &&
            (
                !Number.isInteger(duration) ||
                duration < 0 ||
                duration > 2147483647
            )
        ) {
            throw apiError(
                400,
                "Invalid estimated_duration_minutes"
            );
        }

        data.estimated_duration_minutes = duration;
    }

    // COVER ASSET

    if (has(body, "cover_asset_id")) {
        data.cover_asset_id =
            body.cover_asset_id === null
                ? null
                : validateUUID(
                    body.cover_asset_id,
                    "cover_asset_id"
                );
    }

    // TRAINING CONFIGURATIONS

    for (const field of [
        "theme_config",
        "navigation_config",
        "completion_config"
    ]) {
        if (has(body, field)) {
            const value = body[field];

            if (
                !value ||
                typeof value !== "object" ||
                Array.isArray(value)
            ) {
                throw apiError(
                    400,
                    `${field} must be a JSON object`
                );
            }

            data[field] = value;
        }
    }

    return data;
}

// =====================================================
// GET AND LOCK AUTHORIZED COURSE
// =====================================================

async function lockCourse(
    client,
    actor,
    courseId,
    { includeDeleted = false } = {}
) {
    const params = [courseId];

    const scope = addCourseScope(
        actor,
        params
    );

    const result = await client.query(
        `
        SELECT c.*
        FROM public.scorm_courses c
        WHERE c.course_id = $1
        AND ${scope}
        ${includeDeleted
            ? ""
            : "AND c.is_deleted = FALSE"}
        FOR UPDATE OF c
        `,
        params
    );

    if (!result.rows.length) {
        throw apiError(
            404,
            "SCORM training not found"
        );
    }

    return result.rows[0];
}

// =====================================================
// REMAP JSON REFERENCES DURING DUPLICATION
// =====================================================

function remapReferences(value, idMap) {
    // Replace matching UUID string values.

    if (typeof value === "string") {
        return idMap.get(value.toLowerCase()) ?? value;
    }

    // Process arrays recursively.

    if (Array.isArray(value)) {
        return value.map(
            item => remapReferences(item, idMap)
        );
    }

    // Process object keys and values recursively.

    if (value !== null && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value).map(
                ([key, item]) => [
                    idMap.get(key.toLowerCase()) ?? key,
                    remapReferences(item, idMap)
                ]
            )
        );
    }

    return value;
}

// =====================================================
// REUSABLE COURSE INSERTION HELPER
// =====================================================

async function insertCourse(
    client,
    data,
    companyId,
    userId,
    courseId = randomUUID()
) {
    const result = await client.query(
        `
        INSERT INTO public.scorm_courses (
            course_id,
            company_id,
            title,
            description,
            category,
            learning_objectives,
            target_audience,
            ship_types,
            language,
            estimated_duration_minutes,
            cover_asset_id,
            theme_config,
            navigation_config,
            completion_config,
            schema_version,
            created_by,
            updated_by
        )
        VALUES (
            $1,
            $2,
            $3,
            $4,
            $5,
            $6::jsonb,
            $7::jsonb,
            $8::text[],
            $9,
            $10,
            $11,
            $12::jsonb,
            $13::jsonb,
            $14::jsonb,
            $15,
            $16,
            $16
        )
        RETURNING *
        `,
        [
            courseId,
            companyId,
            data.title,
            data.description ?? null,
            data.category ?? null,

            json(data.learning_objectives ?? []),

            json(data.target_audience ?? []),

            data.ship_types ?? [],

            data.language ?? "en",

            data.estimated_duration_minutes ?? null,

            data.cover_asset_id ?? null,

            json(data.theme_config ?? {}),

            json(data.navigation_config ?? {}),

            json(data.completion_config ?? {}),

            data.schema_version ?? 1,

            userId
        ]
    );

    return result.rows[0];
}

// =====================================================
// COMMON COURSE SUMMARY QUERY
// Used for training listing.
// =====================================================

const COURSE_SUMMARY_SQL = `
    SELECT
        c.*,

        co.company_name,

        u.full_name AS created_by_name,

        (
            SELECT COUNT(*)::INTEGER
            FROM public.scorm_lessons l
            WHERE l.course_id = c.course_id
            AND l.lesson_type = 'learning'
        ) AS total_lessons,

        (
            SELECT COUNT(*)::INTEGER
            FROM public.scorm_lessons l
            WHERE l.course_id = c.course_id
            AND l.lesson_type = 'assessment'
        ) AS total_assessments,

        (
            SELECT COUNT(*)::INTEGER
            FROM public.scorm_blocks b
            JOIN public.scorm_lessons l
                ON l.lesson_id = b.lesson_id
            WHERE l.course_id = c.course_id
        ) AS total_blocks,

        (
            SELECT COUNT(*)::INTEGER
            FROM public.scorm_questions q
            JOIN public.scorm_lessons l
                ON l.lesson_id = q.lesson_id
            WHERE l.course_id = c.course_id
        ) AS total_questions,

        (
            SELECT COUNT(*)::INTEGER
            FROM public.scorm_packages p
            WHERE p.course_id = c.course_id
            AND p.validation_status = 'valid'
        ) AS total_packages

    FROM public.scorm_courses c

    LEFT JOIN public.company co
        ON co.company_id = c.company_id

    LEFT JOIN public.users u
        ON u.user_id = c.created_by
`;

// =====================================================
// COMPLETE COURSE CONTENT QUERY
// Used for opening the training editor.
//
// AUTHORING ONLY:
// Includes correct assessment answers.
// Do not expose through learner-facing APIs.
// =====================================================

const COURSE_DETAIL_SQL = `
    SELECT
        c.*,

        co.company_name,

        u.full_name AS created_by_name,

        COALESCE(
            (
                SELECT jsonb_agg(

                    to_jsonb(l) ||

                    jsonb_build_object(

                        'blocks',

                        COALESCE(
                            (
                                SELECT jsonb_agg(

                                    to_jsonb(b) ||

                                    jsonb_build_object(

                                        'assets',

                                        COALESCE(
                                            (
                                                SELECT jsonb_agg(

                                                    jsonb_build_object(

                                                        'block_asset_id',
                                                        ba.block_asset_id,

                                                        'asset_id',
                                                        ba.asset_id,

                                                        'usage_role',
                                                        ba.usage_role,

                                                        'sort_order',
                                                        ba.sort_order,

                                                        'asset_type',
                                                        a.asset_type,

                                                        'original_filename',
                                                        a.original_filename,

                                                        'mime_type',
                                                        a.mime_type,

                                                        'file_size_bytes',
                                                        a.file_size_bytes,

                                                        'metadata',
                                                        a.metadata,

                                                        'status',
                                                        a.status

                                                    )

                                                    ORDER BY
                                                        ba.usage_role,
                                                        ba.sort_order,
                                                        ba.block_asset_id

                                                )

                                                FROM public.scorm_block_assets ba

                                                JOIN public.scorm_assets a
                                                    ON a.asset_id = ba.asset_id

                                                WHERE ba.block_id = b.block_id

                                                AND (
                                                    a.company_id IS NULL
                                                    OR
                                                    a.company_id = c.company_id
                                                )
                                            ),

                                            '[]'::jsonb
                                        )
                                    )

                                    ORDER BY
                                        b.sort_order,
                                        b.block_id
                                )

                                FROM public.scorm_blocks b

                                WHERE b.lesson_id = l.lesson_id
                            ),

                            '[]'::jsonb
                        ),

                        'questions',

                        COALESCE(
                            (
                                SELECT jsonb_agg(

                                    to_jsonb(q)

                                    ORDER BY
                                        q.sort_order,
                                        q.question_id
                                )

                                FROM public.scorm_questions q

                                WHERE q.lesson_id = l.lesson_id
                            ),

                            '[]'::jsonb
                        )
                    )

                    ORDER BY
                        l.sort_order,
                        l.lesson_id
                )

                FROM public.scorm_lessons l

                WHERE l.course_id = c.course_id
            ),

            '[]'::jsonb

        ) AS lessons,

        COALESCE(
            (
                SELECT jsonb_agg(

                    jsonb_build_object(

                        'package_id',
                        p.package_id,

                        'package_filename',
                        p.package_filename,

                        'scorm_standard',
                        p.scorm_standard,

                        'player_version',
                        p.player_version,

                        'package_size_bytes',
                        p.package_size_bytes,

                        'validation_status',
                        p.validation_status,

                        'generated_at',
                        p.generated_at,

                        'generated_by',
                        p.generated_by
                    )

                    ORDER BY
                        p.generated_at DESC,
                        p.package_id
                )

                FROM public.scorm_packages p

                WHERE p.course_id = c.course_id
            ),

            '[]'::jsonb

        ) AS packages

    FROM public.scorm_courses c

    LEFT JOIN public.company co
        ON co.company_id = c.company_id

    LEFT JOIN public.users u
        ON u.user_id = c.created_by
`;

// =====================================================
// BUILD COMPLETE COURSE SUMMARY
// =====================================================

function buildCourseSummary(lessons, packages) {
    const summary = {
        total_lessons: 0,
        total_assessments: 0,
        total_blocks: 0,
        total_questions: 0,
        total_asset_relationships: 0,

        total_packages: packages.filter(
            p => p.validation_status === "valid"
        ).length,

        total_generated_packages: packages.length
    };

    for (const lesson of lessons) {
        if (lesson.lesson_type === "learning") {
            summary.total_lessons++;
        }

        if (lesson.lesson_type === "assessment") {
            summary.total_assessments++;
        }

        summary.total_blocks +=
            lesson.blocks.length;

        summary.total_questions +=
            lesson.questions.length;

        for (const block of lesson.blocks) {
            summary.total_asset_relationships +=
                block.assets.length;
        }
    }

    return summary;
}







// =====================================================
// LESSON MANAGEMENT — COMMON HELPERS
// =====================================================

const SCORM_LESSON_TYPES = [
    "learning",
    "assessment"
];

const LESSON_EDITABLE_FIELDS = [
    "title",
    "description",
    "lesson_type",
    "settings",
    "estimated_duration_minutes",
    "is_mandatory"
];

// =====================================================
// VALIDATE LESSON DATA
// =====================================================

function getLessonMetadata(body, isCreate = false) {
    const data = {};

    // TITLE

    if (isCreate || has(body, "title")) {
        data.title = validateText(
            body.title,
            "title",
            255
        );
    }

    // DESCRIPTION

    if (has(body, "description")) {
        data.description = validateText(
            body.description,
            "description",
            50000,
            true
        );
    }

    // LESSON TYPE

    if (isCreate || has(body, "lesson_type")) {
        const lessonType = has(body, "lesson_type")
            ? body.lesson_type
            : "learning";

        if (!SCORM_LESSON_TYPES.includes(lessonType)) {
            throw apiError(
                400,
                "lesson_type must be learning or assessment"
            );
        }

        data.lesson_type = lessonType;
    }

    // LESSON SETTINGS

    if (has(body, "settings")) {
        const settings = body.settings;

        if (
            !settings ||
            typeof settings !== "object" ||
            Array.isArray(settings)
        ) {
            throw apiError(
                400,
                "settings must be a JSON object"
            );
        }

        data.settings = settings;
    }

    // ESTIMATED DURATION

    if (has(body, "estimated_duration_minutes")) {
        const duration =
            body.estimated_duration_minutes;

        if (
            duration !== null &&
            (
                !Number.isInteger(duration) ||
                duration < 0 ||
                duration > 2147483647
            )
        ) {
            throw apiError(
                400,
                "Invalid estimated_duration_minutes"
            );
        }

        data.estimated_duration_minutes = duration;
    }

    // MANDATORY LESSON

    if (has(body, "is_mandatory")) {
        if (typeof body.is_mandatory !== "boolean") {
            throw apiError(
                400,
                "is_mandatory must be a boolean"
            );
        }

        data.is_mandatory = body.is_mandatory;
    }

    return data;
}

// =====================================================
// GET AND LOCK AUTHORIZED LESSON
// =====================================================

async function lockScormLesson(
    client,
    actor,
    lessonId
) {
    const params = [lessonId];

    const scope = addCourseScope(
        actor,
        params,
        "c"
    );

    // Identify authorized parent course.

    const parentResult = await client.query(
        `
        SELECT l.course_id
        FROM public.scorm_lessons l
        JOIN public.scorm_courses c
            ON c.course_id = l.course_id
        WHERE l.lesson_id = $1
        AND c.is_deleted = FALSE
        AND ${scope}
        `,
        params
    );

    if (!parentResult.rows.length) {
        throw apiError(
            404,
            "SCORM lesson not found"
        );
    }

    const courseId =
        parentResult.rows[0].course_id;

    // Always lock the course before its content.
    // This maintains a consistent locking order.

    const course = await lockCourse(
        client,
        actor,
        courseId
    );

    // Retrieve and lock lesson after parent lock.

    const lessonResult = await client.query(
        `
        SELECT *
        FROM public.scorm_lessons
        WHERE lesson_id = $1
        AND course_id = $2
        FOR UPDATE
        `,
        [lessonId, courseId]
    );

    if (!lessonResult.rows.length) {
        throw apiError(
            404,
            "SCORM lesson not found"
        );
    }

    return {
        course,
        lesson: lessonResult.rows[0]
    };
}

// =====================================================
// GET NEXT LESSON SORT ORDER
// =====================================================

async function getNextScormLessonOrder(
    client,
    courseId
) {
    const result = await client.query(
        `
        SELECT
            COALESCE(
                MAX(sort_order)::BIGINT,
                -1
            ) + 1 AS next_sort_order
        FROM public.scorm_lessons
        WHERE course_id = $1
        `,
        [courseId]
    );

    const nextOrder = Number(
        result.rows[0].next_sort_order
    );

    if (
        !Number.isSafeInteger(nextOrder) ||
        nextOrder < 0 ||
        nextOrder > 2147483647
    ) {
        throw apiError(
            409,
            "Lesson ordering limit reached"
        );
    }

    return nextOrder;
}

// =====================================================
// UPDATE PARENT COURSE MODIFICATION DETAILS
// =====================================================

async function touchScormCourse(
    client,
    courseId,
    userId
) {
    await client.query(
        `
        UPDATE public.scorm_courses
        SET
            updated_by = $1,
            updated_at = NOW()
        WHERE course_id = $2
        AND is_deleted = FALSE
        `,
        [userId, courseId]
    );
}

// =====================================================
// VALIDATE LESSON ID ARRAY
// Used during lesson reordering.
// =====================================================

function validateScormLessonIds(lessonIds) {
    if (!Array.isArray(lessonIds)) {
        throw apiError(
            400,
            "lesson_ids must be an array"
        );
    }

    const ids = lessonIds.map(
        lessonId => validateUUID(
            lessonId,
            "lesson_id"
        )
    );

    if (new Set(ids).size !== ids.length) {
        throw apiError(
            400,
            "Duplicate lesson IDs are not allowed"
        );
    }

    return ids;
}

// =====================================================
// CHECK HISTORICAL LEARNER REFERENCES
// =====================================================

async function checkScormLessonUsage(
    client,
    lessonId
) {
    const result = await client.query(
        `
        SELECT
            EXISTS (
                SELECT 1
                FROM public.scorm_attempts a
                WHERE a.last_lesson_id = $1
                OR EXISTS (
                    SELECT 1
                    FROM public.scorm_blocks b
                    WHERE b.block_id = a.last_block_id
                    AND b.lesson_id = $1
                )
            ) AS has_learner_bookmarks,

            EXISTS (
                SELECT 1
                FROM public.scorm_assessment_attempts
                WHERE lesson_id = $1
            ) AS has_assessment_attempts,

            EXISTS (
                SELECT 1
                FROM public.scorm_responses
                WHERE lesson_id = $1
            ) AS has_learner_responses
        `,
        [lessonId]
    );

    return result.rows[0];
}











// =====================================================
// BLOCK MANAGEMENT — COMMON HELPERS
// =====================================================

const SCORM_BLOCK_TYPES = [
    "text",
    "image",
    "list",
    "interactive",
    "knowledge_check",
    "divider",
    "media"
];

const BLOCK_EDITABLE_FIELDS = [
    "block_type",
    "block_variant",
    "content",
    "settings",
    "styles",
    "is_mandatory"
];

const BLOCK_JSON_FIELDS = new Set([
    "content",
    "settings",
    "styles"
]);

// =====================================================
// VALIDATE BLOCK METADATA
// =====================================================

function getBlockMetadata(body, isCreate = false) {
    const data = {};

    // BLOCK TYPE

    if (isCreate || has(body, "block_type")) {
        const blockType = body.block_type;

        if (!SCORM_BLOCK_TYPES.includes(blockType)) {
            throw apiError(
                400,
                `block_type must be one of: ${SCORM_BLOCK_TYPES.join(", ")}`
            );
        }

        data.block_type = blockType;
    }

    // BLOCK VARIANT

    if (has(body, "block_variant")) {
        data.block_variant = validateText(
            body.block_variant,
            "block_variant",
            50,
            true
        );
    }

    // JSONB FIELDS

    for (const field of BLOCK_JSON_FIELDS) {
        if (has(body, field)) {
            const value = body[field];

            if (
                !value ||
                typeof value !== "object" ||
                Array.isArray(value)
            ) {
                throw apiError(
                    400,
                    `${field} must be a JSON object`
                );
            }

            data[field] = value;
        }
    }

    // MANDATORY BLOCK

    if (has(body, "is_mandatory")) {
        if (typeof body.is_mandatory !== "boolean") {
            throw apiError(
                400,
                "is_mandatory must be a boolean"
            );
        }

        data.is_mandatory = body.is_mandatory;
    }

    return data;
}

// =====================================================
// VALIDATE BLOCK ASSET REFERENCES
// =====================================================

function validateBlockAssetReferences(assets) {
    if (!Array.isArray(assets)) {
        throw apiError(
            400,
            "assets must be an array"
        );
    }

    if (assets.length > 100) {
        throw apiError(
            400,
            "A block cannot contain more than 100 asset relationships"
        );
    }

    const positions = new Set();
    const nextOrders = new Map();

    return assets.map(item => {
        const asset = validateBody(item);

        rejectUnknownFields(
            asset,
            [
                "asset_id",
                "usage_role",
                "sort_order"
            ]
        );

        const assetId = validateUUID(
            asset.asset_id,
            "asset_id"
        );

        const usageRole = has(asset, "usage_role")
            ? validateText(
                asset.usage_role,
                "usage_role",
                50
            )
            : "content";

        const sortOrder = has(asset, "sort_order")
            ? asset.sort_order
            : (nextOrders.get(usageRole) ?? 0);

        if (
            !Number.isInteger(sortOrder) ||
            sortOrder < 0 ||
            sortOrder > 2147483647
        ) {
            throw apiError(
                400,
                "Invalid asset sort_order"
            );
        }

        const positionKey = JSON.stringify([
            usageRole,
            sortOrder
        ]);

        if (positions.has(positionKey)) {
            throw apiError(
                400,
                "Duplicate asset position for the same usage_role"
            );
        }

        positions.add(positionKey);

        nextOrders.set(
            usageRole,
            Math.max(
                nextOrders.get(usageRole) ?? 0,
                sortOrder + 1
            )
        );

        return {
            asset_id: assetId,
            usage_role: usageRole,
            sort_order: sortOrder
        };
    });
}

// =====================================================
// GET AND LOCK AUTHORIZED BLOCK
// =====================================================

async function lockScormBlock(
    client,
    actor,
    blockId
) {
    const params = [blockId];

    const scope = addCourseScope(
        actor,
        params,
        "c"
    );

    // STEP 1: Identify parent lesson and course.

    const parentResult = await client.query(
        `
        SELECT
            b.lesson_id,
            l.course_id

        FROM public.scorm_blocks b

        JOIN public.scorm_lessons l
            ON l.lesson_id = b.lesson_id

        JOIN public.scorm_courses c
            ON c.course_id = l.course_id

        WHERE b.block_id = $1

        AND c.is_deleted = FALSE

        AND ${scope}
        `,
        params
    );

    if (!parentResult.rows.length) {
        throw apiError(
            404,
            "SCORM block not found"
        );
    }

    const lessonId =
        parentResult.rows[0].lesson_id;

    // STEP 2: Lock course and lesson first.

    const {
        course,
        lesson
    } = await lockScormLesson(
        client,
        actor,
        lessonId
    );

    // STEP 3: Lock block.

    const blockResult = await client.query(
        `
        SELECT *

        FROM public.scorm_blocks

        WHERE block_id = $1

        AND lesson_id = $2

        FOR UPDATE
        `,
        [blockId, lessonId]
    );

    if (!blockResult.rows.length) {
        throw apiError(
            404,
            "SCORM block not found"
        );
    }

    return {
        course,
        lesson,
        block: blockResult.rows[0]
    };
}

// =====================================================
// GET NEXT BLOCK SORT ORDER
// =====================================================

async function getNextScormBlockOrder(
    client,
    lessonId
) {
    const result = await client.query(
        `
        SELECT
            COALESCE(
                MAX(sort_order)::BIGINT,
                -1
            ) + 1 AS next_sort_order

        FROM public.scorm_blocks

        WHERE lesson_id = $1
        `,
        [lessonId]
    );

    const nextOrder = Number(
        result.rows[0].next_sort_order
    );

    if (
        !Number.isSafeInteger(nextOrder) ||
        nextOrder < 0 ||
        nextOrder > 2147483647
    ) {
        throw apiError(
            409,
            "Block ordering limit reached"
        );
    }

    return nextOrder;
}

// =====================================================
// INSERT SCORM BLOCK
// =====================================================

async function insertScormBlock(
    client,
    lessonId,
    data,
    sortOrder,
    blockId = randomUUID()
) {
    const result = await client.query(
        `
        INSERT INTO public.scorm_blocks (
            block_id,
            lesson_id,
            block_type,
            block_variant,
            schema_version,
            sort_order,
            content,
            settings,
            styles,
            is_mandatory
        )
        VALUES (
            $1,
            $2,
            $3,
            $4,
            $5,
            $6,
            $7::jsonb,
            $8::jsonb,
            $9::jsonb,
            $10
        )
        RETURNING *
        `,
        [
            blockId,
            lessonId,
            data.block_type,
            data.block_variant ?? null,
            data.schema_version ?? 1,
            sortOrder,
            json(data.content ?? {}),
            json(data.settings ?? {}),
            json(data.styles ?? {}),
            data.is_mandatory ?? false
        ]
    );

    return result.rows[0];
}

// =====================================================
// INSERT BLOCK ASSET RELATIONSHIPS
// =====================================================

async function insertScormBlockAssets(
    client,
    blockId,
    assets
) {
    for (const asset of assets) {
        await client.query(
            `
            INSERT INTO public.scorm_block_assets (
                block_asset_id,
                block_id,
                asset_id,
                usage_role,
                sort_order
            )
            VALUES (
                $1,
                $2,
                $3,
                $4,
                $5
            )
            `,
            [
                asset.block_asset_id ?? randomUUID(),
                blockId,
                asset.asset_id,
                asset.usage_role,
                asset.sort_order
            ]
        );
    }
}

// =====================================================
// GET BLOCK ASSET RELATIONSHIPS
// =====================================================

async function getScormBlockAssets(
    client,
    blockId
) {
    const result = await client.query(
        `
        SELECT *

        FROM public.scorm_block_assets

        WHERE block_id = $1

        ORDER BY
            usage_role,
            sort_order,
            block_asset_id
        `,
        [blockId]
    );

    return result.rows;
}

// =====================================================
// GET BLOCK WITH MEDIA INFORMATION
// =====================================================

async function getBlockWithAssets(
    client,
    block,
    companyId
) {
    const result = await client.query(
        `
        SELECT
            ba.block_asset_id,
            ba.block_id,
            ba.asset_id,
            ba.usage_role,
            ba.sort_order,

            a.asset_type,
            a.original_filename,
            a.mime_type,
            a.file_size_bytes,
            a.metadata,
            a.status

        FROM public.scorm_block_assets ba

        JOIN public.scorm_assets a
            ON a.asset_id = ba.asset_id

        WHERE ba.block_id = $1

        AND (
            a.company_id IS NULL
            OR a.company_id = $2::uuid
        )

        ORDER BY
            ba.usage_role,
            ba.sort_order,
            ba.block_asset_id
        `,
        [
            block.block_id,
            companyId
        ]
    );

    return {
        ...block,
        assets: result.rows
    };
}

// =====================================================
// UPDATE PARENT LESSON AND COURSE TIMESTAMPS
// =====================================================

async function touchScormLessonAndCourse(
    client,
    lessonId,
    courseId,
    userId
) {
    await client.query(
        `
        UPDATE public.scorm_lessons

        SET updated_at = NOW()

        WHERE lesson_id = $1

        AND course_id = $2
        `,
        [
            lessonId,
            courseId
        ]
    );

    await touchScormCourse(
        client,
        courseId,
        userId
    );
}

// =====================================================
// CHECK HISTORICAL BLOCK USAGE
// =====================================================

async function checkScormBlockUsage(
    client,
    blockId
) {
    const result = await client.query(
        `
        SELECT

            EXISTS (
                SELECT 1
                FROM public.scorm_attempts
                WHERE last_block_id = $1
            ) AS has_learner_bookmarks,

            EXISTS (
                SELECT 1
                FROM public.scorm_responses
                WHERE block_id = $1
            ) AS has_learner_responses
        `,
        [blockId]
    );

    return result.rows[0];
}

// =====================================================
// VALIDATE BLOCK IDS FOR REORDERING
// =====================================================

function validateScormBlockIds(blockIds) {
    if (!Array.isArray(blockIds)) {
        throw apiError(
            400,
            "block_ids must be an array"
        );
    }

    const ids = blockIds.map(
        blockId => validateUUID(
            blockId,
            "block_id"
        )
    );

    if (new Set(ids).size !== ids.length) {
        throw apiError(
            400,
            "Duplicate block IDs are not allowed"
        );
    }

    return ids;
}










// =====================================================
// SECTION 5 — ASSET AND MEDIA MANAGEMENT
// COMPLETE COMMON HELPERS
// =====================================================

// =====================================================
// 1. CONFIGURATION
// =====================================================

const SCORM_UPLOAD_URL_EXPIRY = 600;

const SCORM_REPLACEMENT_EXPIRY = 900;

const SCORM_REPLACEMENT_KEY = "pending_replacement";

const SCORM_MB = 1024 * 1024;

// =====================================================
// 2. SUPPORTED MEDIA TYPES
// =====================================================

const SCORM_ASSET_RULES = {
    image: {
        maxSize: 20 * SCORM_MB,
        mimeTypes: [
            "image/jpeg",
            "image/png",
            "image/webp",
            "image/gif"
        ]
    },

    video: {
        maxSize: 250 * SCORM_MB,
        mimeTypes: [
            "video/mp4",
            "video/webm"
        ]
    },

    audio: {
        maxSize: 50 * SCORM_MB,
        mimeTypes: [
            "audio/mpeg",
            "audio/mp4",
            "audio/wav",
            "audio/x-wav",
            "audio/ogg"
        ]
    },

    document: {
        maxSize: 30 * SCORM_MB,
        mimeTypes: [
            "application/pdf"
        ]
    },

    font: {
        maxSize: 10 * SCORM_MB,
        mimeTypes: [
            "font/woff",
            "font/woff2",
            "font/ttf",
            "font/otf"
        ]
    }
};

const SCORM_ASSET_TYPES = Object.keys(
    SCORM_ASSET_RULES
);

const SCORM_ASSET_STATUSES = [
    "pending",
    "processing",
    "ready",
    "rejected",
    "archived"
];

// =====================================================
// HELPER 1 — INITIALIZE AWS S3 CLIENT
// =====================================================

let scormS3Client;

function getScormS3() {
    if (!scormS3Client) {
        const region = process.env.AWS_REGION;

        if (!region) {
            throw apiError(
                500,
                "AWS_REGION is not configured"
            );
        }

        scormS3Client = new S3Client({
            region,

            maxAttempts: 2,

            requestChecksumCalculation: "WHEN_REQUIRED"
        });
    }

    return scormS3Client;
}

// =====================================================
// HELPER 2 — GET EXISTING S3 BUCKET
// =====================================================

function getScormAssetBucket() {
    const bucket = process.env.S3_BUCKET;

    if (!bucket) {
        throw apiError(
            500,
            "S3_BUCKET is not configured"
        );
    }

    return bucket;
}

// =====================================================
// HELPER 3 — GET SIGNED VIEW URL EXPIRY
// =====================================================

function getScormViewUrlExpiry() {
    const expiry = Number(
        process.env.SIGNED_URL_EXPIRES || 3600
    );

    if (
        !Number.isInteger(expiry) ||
        expiry <= 0 ||
        expiry > 604800
    ) {
        throw apiError(
            500,
            "Invalid SIGNED_URL_EXPIRES configuration"
        );
    }

    return expiry;
}

// =====================================================
// HELPER 4 — VALIDATE SHA-256 CHECKSUM
//
// S3 requires Base64.
// PostgreSQL stores hexadecimal.
// =====================================================

function validateScormChecksum(value) {
    if (
        typeof value !== "string" ||
        !/^[A-Za-z0-9+/]{43}=$/.test(value)
    ) {
        throw apiError(
            400,
            "checksum_sha256 must be a Base64 encoded SHA-256 checksum"
        );
    }

    const buffer = Buffer.from(
        value,
        "base64"
    );

    if (
        buffer.length !== 32 ||
        buffer.toString("base64") !== value
    ) {
        throw apiError(
            400,
            "Invalid SHA-256 checksum"
        );
    }

    return {
        base64: value,

        hex: buffer.toString("hex")
    };
}

// =====================================================
// HELPER 5 — VALIDATE ASSET UPLOAD REQUEST
// =====================================================

function getScormAssetUploadData(body) {
    rejectUnknownFields(
        body,
        [
            "original_filename",
            "asset_type",
            "mime_type",
            "file_size_bytes",
            "checksum_sha256",
            "company_id"
        ]
    );

    // -------------------------------------------------
    // Validate filename.
    // -------------------------------------------------

    const filename = validateText(
        body.original_filename,
        "original_filename",
        500
    );

    if (
        /[\\/]/.test(filename) ||
        /[\x00-\x1F\x7F]/.test(filename) ||
        filename === "." ||
        filename === ".."
    ) {
        throw apiError(
            400,
            "Invalid original_filename"
        );
    }

    // -------------------------------------------------
    // Validate asset type.
    // -------------------------------------------------

    const assetType = body.asset_type;

    if (!SCORM_ASSET_TYPES.includes(assetType)) {
        throw apiError(
            400,
            `asset_type must be one of: ${SCORM_ASSET_TYPES.join(", ")}`
        );
    }

    // -------------------------------------------------
    // Validate MIME type.
    // -------------------------------------------------

    const mimeType = validateText(
        body.mime_type,
        "mime_type",
        150
    ).toLowerCase();

    const rules = SCORM_ASSET_RULES[assetType];

    if (!rules.mimeTypes.includes(mimeType)) {
        throw apiError(
            400,
            "Unsupported MIME type for the selected asset type"
        );
    }

    // -------------------------------------------------
    // Validate file size.
    // -------------------------------------------------

    const fileSize = body.file_size_bytes;

    if (
        !Number.isSafeInteger(fileSize) ||
        fileSize <= 0
    ) {
        throw apiError(
            400,
            "Invalid file_size_bytes"
        );
    }

    if (fileSize > rules.maxSize) {
        throw apiError(
            400,
            `Maximum file size for ${assetType} is ${rules.maxSize / SCORM_MB} MiB`
        );
    }

    // -------------------------------------------------
    // Validate checksum.
    // -------------------------------------------------

    const checksum = validateScormChecksum(
        body.checksum_sha256
    );

    return {
        original_filename: filename,

        asset_type: assetType,

        mime_type: mimeType,

        file_size_bytes: fileSize,

        checksum_base64: checksum.base64,

        checksum_hex: checksum.hex
    };
}

// =====================================================
// HELPER 6 — GENERATE UNIQUE S3 OBJECT KEY
// =====================================================

function buildScormAssetKey(
    assetId,
    companyId,
    assetType
) {
    const ownerPath = companyId
        ? `companies/${companyId}`
        : "global";

    return [
        "scorm",
        "assets",
        ownerPath,
        assetType,
        assetId
    ].join("/");
}

// =====================================================
// HELPER 7 — ASSET-LEVEL AUTHORIZATION
//
// Superadmin:
// Access to all assets.
//
// Company Admin:
// Own company assets.
// Read access to ready global assets.
// No modification of global assets.
// =====================================================

function addScormAssetScope(
    actor,
    params,
    alias = "a",
    writeAccess = false
) {
    if (actor.roleId === SUPERADMIN) {
        return "TRUE";
    }

    params.push(actor.companyId);

    const companyParam = `$${params.length}`;

    if (writeAccess) {
        return `${alias}.company_id = ${companyParam}`;
    }

    return `
        (
            ${alias}.company_id = ${companyParam}

            OR (
                ${alias}.company_id IS NULL
                AND ${alias}.status = 'ready'
            )
        )
    `;
}

// =====================================================
// HELPER 8 — GET AND LOCK AUTHORIZED ASSET
// =====================================================

async function lockScormAsset(
    client,
    actor,
    assetId
) {
    const params = [assetId];

    const scope = addScormAssetScope(
        actor,
        params,
        "a",
        true
    );

    const result = await client.query(
        `
        SELECT a.*

        FROM public.scorm_assets a

        WHERE a.asset_id = $1

        AND ${scope}

        FOR UPDATE OF a
        `,
        params
    );

    if (!result.rows.length) {
        throw apiError(
            404,
            "SCORM asset not found"
        );
    }

    return result.rows[0];
}

// =====================================================
// HELPER 9 — REMOVE INTERNAL STORAGE DETAILS
//
// Updated to hide temporary replacement metadata.
// =====================================================

function getPublicScormAsset(asset) {
    const {
        s3_bucket,
        s3_key,
        object_version,
        metadata,
        ...publicAsset
    } = asset;

    return {
        ...publicAsset,

        metadata:
            removeScormReplacementMetadata(
                metadata
            )
    };
}

// =====================================================
// HELPER 10 — GENERATE PRESIGNED UPLOAD URL
//
// Supports both initial uploads and replacements.
// =====================================================

async function generateScormUploadUrl(
    bucket,
    key,
    data
) {
    const command = new PutObjectCommand({
        Bucket: bucket,

        Key: key,

        ContentType: data.mime_type,

        ContentLength: data.file_size_bytes,

        ChecksumSHA256: data.checksum_base64,

        // Prevent overwriting existing S3 objects.

        IfNoneMatch: "*"
    });

    const uploadUrl = await getSignedUrl(
        getScormS3(),
        command,
        {
            expiresIn: SCORM_UPLOAD_URL_EXPIRY,

            signableHeaders: new Set([
                "content-type",
                "content-length",
                "if-none-match"
            ]),

            unhoistableHeaders: new Set([
                "x-amz-checksum-sha256"
            ])
        }
    );

    // Verify required headers are signed.

    const signedHeaders = new Set(
        (
            new URL(uploadUrl)
                .searchParams
                .get("X-Amz-SignedHeaders") ?? ""
        ).split(";")
    );

    for (const header of [
        "content-type",
        "content-length",
        "if-none-match",
        "x-amz-checksum-sha256"
    ]) {
        if (!signedHeaders.has(header)) {
            throw apiError(
                500,
                "Unable to generate a secured upload URL"
            );
        }
    }

    return uploadUrl;
}

// =====================================================
// HELPER 11 — VERIFY S3 OBJECT METADATA
// =====================================================

async function getScormS3ObjectMetadata(asset) {
    try {
        return await getScormS3().send(
            new HeadObjectCommand({
                Bucket: asset.s3_bucket,

                Key: asset.s3_key,

                ChecksumMode: "ENABLED"
            }),

            {
                abortSignal:
                    AbortSignal.timeout(10000)
            }
        );

    } catch (error) {
        const statusCode =
            error.$metadata?.httpStatusCode;

        if (
            statusCode === 404 ||
            error.name === "NotFound" ||
            error.name === "NoSuchKey"
        ) {
            throw apiError(
                409,
                "File has not been uploaded to S3"
            );
        }

        console.error(
            "[SCORM] S3 verification failed:",
            error.name,
            statusCode
        );

        throw apiError(
            502,
            "Unable to verify uploaded S3 object"
        );
    }
}

// =====================================================
// HELPER 12 — GENERATE PRESIGNED VIEW URL
//
// Always retrieves the currently active S3 object.
// =====================================================

async function generateScormAssetViewUrl(asset) {
    if (asset.status !== "ready") {
        throw apiError(
            409,
            "Asset is not ready for viewing"
        );
    }

    const expiresIn = getScormViewUrlExpiry();

    const command = new GetObjectCommand({
        Bucket: asset.s3_bucket,
        Key: asset.s3_key,
        ResponseContentType: asset.mime_type,
        ResponseContentDisposition:
            asset.asset_type === "document"
                ? "attachment"
                : "inline",
        ResponseCacheControl: "private, no-store"
    });

    const viewUrl = await getSignedUrl(
        getScormS3(),
        command,
        { expiresIn }
    );

    return {
        viewUrl,
        expiresIn
    };
}

// =====================================================
// HELPER 13 — CHECK ASSET USAGE
//
// Prevent deletion of media referenced by training.
// Includes references in JSON configurations.
// =====================================================

async function checkScormAssetUsage(
    client,
    assetId
) {
    const result = await client.query(
        `
        SELECT

            EXISTS (
                SELECT 1

                FROM public.scorm_block_assets

                WHERE asset_id = $1::uuid

            ) AS used_in_blocks,

            EXISTS (
                SELECT 1

                FROM public.scorm_courses

                WHERE cover_asset_id = $1::uuid

            ) AS used_as_course_cover,

            EXISTS (
                SELECT 1

                FROM public.scorm_courses

                WHERE strpos(
                    lower(
                        concat_ws(
                            ' ',
                            theme_config::text,
                            navigation_config::text,
                            completion_config::text
                        )
                    ),
                    $1::uuid::text
                ) > 0

            ) AS used_in_course_config,

            EXISTS (
                SELECT 1

                FROM public.scorm_blocks

                WHERE strpos(
                    lower(
                        concat_ws(
                            ' ',
                            content::text,
                            settings::text,
                            styles::text
                        )
                    ),
                    $1::uuid::text
                ) > 0

            ) AS used_in_block_json,

            EXISTS (
                SELECT 1

                FROM public.scorm_lessons

                WHERE strpos(
                    lower(settings::text),
                    $1::uuid::text
                ) > 0

            ) AS used_in_lesson_settings,

            EXISTS (
                SELECT 1

                FROM public.scorm_questions

                WHERE strpos(
                    lower(
                        concat_ws(
                            ' ',
                            question_text,
                            options::text,
                            correct_answer::text,
                            settings::text,
                            correct_feedback,
                            incorrect_feedback
                        )
                    ),
                    $1::uuid::text
                ) > 0

            ) AS used_in_questions
        `,
        [assetId]
    );

    return result.rows[0];
}

// =====================================================
// ASSET REPLACEMENT — ADDITIONAL HELPERS
// =====================================================

// =====================================================
// HELPER 14 — VALIDATE REPLACEMENT FILE DATA
//
// Reuse upload validation.
// Asset type cannot change during replacement.
// =====================================================

function getScormReplacementData(
    body,
    asset
) {
    rejectUnknownFields(
        body,
        [
            "operation",
            "original_filename",
            "mime_type",
            "file_size_bytes",
            "checksum_sha256"
        ]
    );

    return getScormAssetUploadData({
        original_filename:
            body.original_filename,

        asset_type:
            asset.asset_type,

        mime_type:
            body.mime_type,

        file_size_bytes:
            body.file_size_bytes,

        checksum_sha256:
            body.checksum_sha256
    });
}

// =====================================================
// HELPER 15 — GET PENDING REPLACEMENT INFORMATION
// =====================================================

function getPendingScormReplacement(asset) {
    const pending =
        asset.metadata?.[SCORM_REPLACEMENT_KEY];

    if (
        !pending ||
        typeof pending !== "object" ||
        Array.isArray(pending)
    ) {
        return null;
    }

    return pending;
}

// =====================================================
// HELPER 16 — CHECK REPLACEMENT EXPIRY
// =====================================================

function isScormReplacementExpired(pending) {
    if (!pending) {
        return true;
    }

    const expiry = Date.parse(
        pending.expires_at
    );

    return (
        !Number.isFinite(expiry) ||
        Date.now() >= expiry
    );
}

// =====================================================
// HELPER 17 — REMOVE TEMPORARY REPLACEMENT METADATA
//
// Preserve all other metadata.
// =====================================================

function removeScormReplacementMetadata(metadata) {
    const result = {
        ...(metadata ?? {})
    };

    delete result[SCORM_REPLACEMENT_KEY];

    return result;
}

// =====================================================
// HELPER 18 — GENERATE REPLACEMENT S3 KEY
//
// Same asset_id, new S3 object key.
// Prevents overwriting the current file.
// =====================================================

function buildScormReplacementKey(
    asset,
    replacementToken
) {
    const baseKey = buildScormAssetKey(
        asset.asset_id,

        asset.company_id,

        asset.asset_type
    );

    return `${baseKey}/${replacementToken}`;
}

// =====================================================
// HELPER 19 — VERIFY UPLOADED OBJECT
//
// Used for:
// 1. Initial asset upload confirmation.
// 2. Existing asset replacement confirmation.
// =====================================================

function verifyScormUploadedObject(
    object,
    expected
) {
    const errors = [];

    // -------------------------------------------------
    // Verify file size.
    // -------------------------------------------------

    const actualSize =
        object.ContentLength;

    const expectedSize = Number(
        expected.file_size_bytes
    );

    if (
        !Number.isSafeInteger(actualSize) ||
        actualSize !== expectedSize
    ) {
        errors.push(
            "Uploaded file size does not match declared size"
        );
    }

    // -------------------------------------------------
    // Verify MIME type metadata.
    // -------------------------------------------------

    const actualMimeType =
        object.ContentType?.toLowerCase();

    if (
        actualMimeType !== expected.mime_type
    ) {
        errors.push(
            "Uploaded MIME type does not match declared MIME type"
        );
    }

    // -------------------------------------------------
    // Verify SHA-256 checksum.
    // -------------------------------------------------

    const actualChecksum =
        object.ChecksumSHA256
            ? Buffer.from(
                object.ChecksumSHA256,
                "base64"
            ).toString("hex")
            : null;

    if (
        !actualChecksum ||
        actualChecksum !== expected.checksum
    ) {
        errors.push(
            "Uploaded file checksum does not match"
        );
    }

    // -------------------------------------------------
    // Return verification result.
    // -------------------------------------------------

    return {
        valid: errors.length === 0,

        errors,

        mime_type: actualMimeType,

        file_size_bytes: actualSize,

        checksum: actualChecksum,

        object_version:
            object.VersionId ?? null,

        verified_metadata: {
            etag:
                object.ETag ?? null,

            last_modified:
                object.LastModified?.toISOString()
                ?? null,

            verified_at:
                new Date().toISOString()
        }
    };
}

// =====================================================
// HELPER 20 — BUILD UPLOAD INSTRUCTIONS
//
// Return required headers and upload URL.
// =====================================================

function buildScormUploadInstructions(
    uploadUrl,
    data
) {
    return {
        upload_url: uploadUrl,

        upload_method: "PUT",

        expires_in:
            SCORM_UPLOAD_URL_EXPIRY,

        upload_headers: {
            "Content-Type":
                data.mime_type,

            "Content-Length":
                String(data.file_size_bytes),

            "If-None-Match": "*",

            "x-amz-checksum-sha256":
                data.checksum_base64
        }
    };
}

// =====================================================
// HELPER 21 — VALIDATE ASSET AUTHORING METADATA
//
// Editable information without replacing the file.
// =====================================================

function getScormAssetAuthoringData(body) {
    rejectUnknownFields(
        body,
        [
            "operation",
            "display_name",
            "description",
            "alt_text",
            "tags"
        ]
    );

    const data = {};

    // -------------------------------------------------
    // DISPLAY NAME
    // -------------------------------------------------

    if (has(body, "display_name")) {
        data.display_name = validateText(
            body.display_name,

            "display_name",

            500
        );
    }

    // -------------------------------------------------
    // DESCRIPTION
    // -------------------------------------------------

    if (has(body, "description")) {
        data.description = validateText(
            body.description,

            "description",

            5000,

            true
        );
    }

    // -------------------------------------------------
    // ALTERNATIVE TEXT
    // -------------------------------------------------

    if (has(body, "alt_text")) {
        data.alt_text = validateText(
            body.alt_text,

            "alt_text",

            1000,

            true
        );
    }

    // -------------------------------------------------
    // TAGS
    // -------------------------------------------------

    if (has(body, "tags")) {
        if (
            !Array.isArray(body.tags) ||
            body.tags.length > 50
        ) {
            throw apiError(
                400,
                "tags must be an array containing at most 50 items"
            );
        }

        data.tags = [
            ...new Set(
                body.tags.map(tag =>
                    validateText(
                        tag,

                        "tag",

                        100
                    )
                )
            )
        ];
    }

    // -------------------------------------------------
    // ENSURE AT LEAST ONE EDITABLE FIELD
    // -------------------------------------------------

    if (!Object.keys(data).length) {
        throw apiError(
            400,
            "No editable metadata fields provided"
        );
    }

    return data;
}

// =====================================================
// END OF ASSET AND MEDIA MANAGEMENT HELPERS
// =====================================================
























// =====================================================
// SECTION 6 — ASSESSMENT BUILDER
// COMMON HELPERS
// =====================================================

const SCORM_QUESTION_TYPES = [
    "mcq_single",
    "mcq_multiple",
    "true_false"
];

const SCORM_QUESTION_FIELDS = [
    "question_type",
    "question_text",
    "options",
    "correct_answer",
    "correct_feedback",
    "incorrect_feedback",
    "marks",
    "settings"
];

const SCORM_ASSESSMENT_DEFAULTS = {
    passing_percentage: 80,
    maximum_attempts: null,
    shuffle_questions: true,
    shuffle_options: true,
    show_feedback: true,
    time_limit_minutes: null
};

// Validate JSON object.

function requireScormObject(value, field) {
    if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value)
    ) {
        throw apiError(400, `${field} must be an object`);
    }

    return value;
}

// Validate a positive PostgreSQL INTEGER.

function requireScormInteger(value, field, max = 2147483647) {
    if (
        !Number.isInteger(value) ||
        value <= 0 ||
        value > max
    ) {
        throw apiError(400, `Invalid ${field}`);
    }

    return value;
}

// Verify the lesson is an assessment.

function assertScormAssessmentLesson(lesson) {
    if (lesson.lesson_type !== "assessment") {
        throw apiError(
            400,
            "Questions can only be managed in assessment lessons"
        );
    }
}

// Retrieve and lock an individual question.
// Locking order: Course -> Lesson -> Question.

async function lockScormQuestion(client, actor, questionId) {
    const params = [questionId];

    const scope = addCourseScope(actor, params, "c");

    const parent = await client.query(
        `
        SELECT q.lesson_id
        FROM public.scorm_questions q
        JOIN public.scorm_lessons l
            ON l.lesson_id = q.lesson_id
        JOIN public.scorm_courses c
            ON c.course_id = l.course_id
        WHERE q.question_id = $1
        AND c.is_deleted = FALSE
        AND ${scope}
        `,
        params
    );

    if (!parent.rows.length) {
        throw apiError(404, "SCORM question not found");
    }

    const { course, lesson } = await lockScormLesson(
        client,
        actor,
        parent.rows[0].lesson_id
    );

    assertScormAssessmentLesson(lesson);

    const result = await client.query(
        `
        SELECT *
        FROM public.scorm_questions
        WHERE question_id = $1
        AND lesson_id = $2
        FOR UPDATE
        `,
        [questionId, lesson.lesson_id]
    );

    if (!result.rows.length) {
        throw apiError(404, "SCORM question not found");
    }

    return {
        course,
        lesson,
        question: result.rows[0]
    };
}

// Prevent modifications while a learner is taking
// the assessment.
//
// Future learner runtime controllers must acquire
// the same course lock before starting an assessment.

async function assertScormAssessmentEditable(client, lessonId) {
    const result = await client.query(
        `
        SELECT EXISTS (
            SELECT 1
            FROM public.scorm_assessment_attempts
            WHERE lesson_id = $1
            AND status = 'in_progress'
        ) AS has_active_attempt
        `,
        [lessonId]
    );

    if (result.rows[0].has_active_attempt) {
        throw apiError(
            409,
            "Assessment cannot be modified while a learner attempt is in progress"
        );
    }
}

// Get next question position.

async function getNextScormQuestionOrder(client, lessonId) {
    const result = await client.query(
        `
        SELECT
            COALESCE(MAX(sort_order)::BIGINT, -1) + 1
            AS next_sort_order
        FROM public.scorm_questions
        WHERE lesson_id = $1
        `,
        [lessonId]
    );

    const order = Number(result.rows[0].next_sort_order);

    if (
        !Number.isSafeInteger(order) ||
        order < 0 ||
        order > 2147483647
    ) {
        throw apiError(409, "Question ordering limit reached");
    }

    return order;
}

// Validate complete question structure.
//
// On update, combine the existing question with
// the new request before validating.

function getScormQuestionData(body, existing = null) {
    rejectUnknownFields(body, SCORM_QUESTION_FIELDS);

    const source = {
        ...(existing ?? {}),
        ...body
    };

    const questionType = source.question_type;

    if (!SCORM_QUESTION_TYPES.includes(questionType)) {
        throw apiError(
            400,
            "Unsupported question_type"
        );
    }

    const questionText = validateText(
        source.question_text,
        "question_text",
        20000
    );

    // Validate options.

    if (
        !Array.isArray(source.options) ||
        source.options.length < 2 ||
        source.options.length > 50
    ) {
        throw apiError(
            400,
            "A question must have between 2 and 50 options"
        );
    }

    const options = source.options.map(option => {
        requireScormObject(option, "option");

        rejectUnknownFields(
            option,
            ["id", "text", "asset_id"]
        );

        const normalized = {
            id: validateText(option.id, "option.id", 100),
            text: validateText(option.text, "option.text", 10000)
        };

        if (option.asset_id != null) {
            normalized.asset_id = validateUUID(
                option.asset_id,
                "option.asset_id"
            );
        }

        return normalized;
    });

    const optionIds = options.map(option => option.id);

    if (new Set(optionIds).size !== optionIds.length) {
        throw apiError(400, "Option IDs must be unique");
    }

    // Validate correct answers.

    if (
        !Array.isArray(source.correct_answer) ||
        !source.correct_answer.length
    ) {
        throw apiError(
            400,
            "correct_answer must be a non-empty array"
        );
    }

    const correctAnswer = source.correct_answer.map(answer =>
        validateText(answer, "correct_answer", 100)
    );

    if (
        new Set(correctAnswer).size !==
        correctAnswer.length
    ) {
        throw apiError(400, "Correct answers must be unique");
    }

    if (
        correctAnswer.some(
            answer => !optionIds.includes(answer)
        )
    ) {
        throw apiError(
            400,
            "Every correct answer must match an existing option ID"
        );
    }

    if (
        ["mcq_single", "true_false"].includes(questionType) &&
        correctAnswer.length !== 1
    ) {
        throw apiError(
            400,
            "This question type requires exactly one correct answer"
        );
    }

    if (questionType === "true_false") {
        const ids = [...optionIds].sort();

        if (
            ids.length !== 2 ||
            ids[0] !== "false" ||
            ids[1] !== "true"
        ) {
            throw apiError(
                400,
                "True/False questions require option IDs true and false"
            );
        }
    }

    // Marks must support NUMERIC(10,2).

    const marksInput = has(body, "marks")
        ? body.marks
        : Number(existing?.marks ?? 1);

    if (
        typeof marksInput !== "number" ||
        !Number.isFinite(marksInput) ||
        marksInput <= 0 ||
        marksInput > 99999999.99 ||
        Math.abs(
            marksInput * 100 - Math.round(marksInput * 100)
        ) > 0.00001
    ) {
        throw apiError(
            400,
            "marks must be positive with at most two decimal places"
        );
    }

    // Question-specific settings.

    const settings = requireScormObject(
        source.settings ?? {},
        "settings"
    );

    rejectUnknownFields(
        settings,
        [
            "image_asset_id",
            "shuffle_options",
            "show_feedback"
        ]
    );

    const normalizedSettings = { ...settings };

    if (settings.image_asset_id != null) {
        normalizedSettings.image_asset_id = validateUUID(
            settings.image_asset_id,
            "settings.image_asset_id"
        );
    }

    for (const field of ["shuffle_options", "show_feedback"]) {
        if (
            has(settings, field) &&
            typeof settings[field] !== "boolean"
        ) {
            throw apiError(400, `${field} must be boolean`);
        }
    }

    return {
        question_type: questionType,
        question_text: questionText,
        options,
        correct_answer: correctAnswer,

        correct_feedback: validateText(
            source.correct_feedback ?? null,
            "correct_feedback",
            10000,
            true
        ),

        incorrect_feedback: validateText(
            source.incorrect_feedback ?? null,
            "incorrect_feedback",
            10000,
            true
        ),

        marks: marksInput,
        settings: normalizedSettings
    };
}

// Validate assessment images and their tenant ownership.

async function validateScormQuestionAssets(
    client,
    data,
    companyId
) {
    const assetIds = [
        data.settings.image_asset_id,
        ...data.options.map(option => option.asset_id)
    ].filter(Boolean);

    const ids = [...new Set(assetIds)];

    if (!ids.length) return;

    // Existing helper validates ready status and tenant
    // ownership and takes a shared lock on asset rows.

    await validateAssets(client, ids, companyId);

    const result = await client.query(
        `
        SELECT asset_id
        FROM public.scorm_assets
        WHERE asset_id = ANY($1::uuid[])
        AND asset_type = 'image'
        `,
        [ids]
    );

    if (result.rows.length !== ids.length) {
        throw apiError(
            400,
            "Assessment image references must point to image assets"
        );
    }
}

// Validate assessment-level configuration.

function getScormAssessmentSettings(body, existing = {}) {
    rejectUnknownFields(
        body,
        Object.keys(SCORM_ASSESSMENT_DEFAULTS)
    );

    const settings = {
        ...SCORM_ASSESSMENT_DEFAULTS,
        ...existing,
        ...body
    };

    if (
        typeof settings.passing_percentage !== "number" ||
        !Number.isFinite(settings.passing_percentage) ||
        settings.passing_percentage < 0 ||
        settings.passing_percentage > 100
    ) {
        throw apiError(
            400,
            "passing_percentage must be between 0 and 100"
        );
    }

    // NULL represents unlimited assessment attempts.

    if (settings.maximum_attempts !== null) {
        requireScormInteger(
            settings.maximum_attempts,
            "maximum_attempts",
            100
        );
    }

    for (const field of [
        "shuffle_questions",
        "shuffle_options",
        "show_feedback"
    ]) {
        if (typeof settings[field] !== "boolean") {
            throw apiError(
                400,
                `${field} must be boolean`
            );
        }
    }

    if (settings.time_limit_minutes !== null) {
        requireScormInteger(
            settings.time_limit_minutes,
            "time_limit_minutes",
            1440
        );
    }

    return settings;
}











// =====================================================
// SECTION 7 — COURSE VALIDATION
// COMMON HELPERS
// =====================================================

const SCORM_ALLOWED_VARIANTS = {
    text: [
        "heading",
        "paragraph",
        "heading_paragraph"
    ],
    image: [
        "banner",
        "hero",
        "gallery"
    ],
    list: [
        "numbered",
        "bulleted"
    ],
    interactive: [
        "flashcard",
        "accordion",
        "tabs",
        "hotspot",
        "timeline"
    ],
    knowledge_check: [
        "mcq_single",
        "mcq_multiple",
        "true_false"
    ],
    divider: ["continue"],
    media: [
        "video",
        "audio",
        "document"
    ]
};

// Collect explicit asset references inside JSON objects.
//
// Supported conventions:
// asset_id, image_asset_id, front_asset_id, asset_ids, etc.

function collectScormAssetIds(value, ids = new Set()) {
    if (Array.isArray(value)) {
        for (const item of value) {
            collectScormAssetIds(item, ids);
        }

        return ids;
    }

    if (!value || typeof value !== "object") {
        return ids;
    }

    for (const [key, item] of Object.entries(value)) {
        if (
            key === "asset_id" ||
            key.endsWith("_asset_id")
        ) {
            if (item != null) {
                ids.add(validateUUID(item, key));
            }

        } else if (
            key === "asset_ids" ||
            key.endsWith("_asset_ids")
        ) {
            if (!Array.isArray(item)) {
                throw apiError(400, `${key} must be an array`);
            }

            for (const id of item) {
                ids.add(validateUUID(id, key));
            }

        } else {
            collectScormAssetIds(item, ids);
        }
    }

    return ids;
}

// Load the complete independent SCORM course.
//
// actor = null is reserved for trusted internal backend
// operations that have already checked authorization.

async function loadScormCourseContent(
    client,
    courseId,
    actor = null
) {
    const params = [courseId];

    const scope = actor
        ? addCourseScope(actor, params, "c")
        : "TRUE";

    const courseResult = await client.query(
        `
        SELECT c.*
        FROM public.scorm_courses c
        WHERE c.course_id = $1
        AND c.is_deleted = FALSE
        AND ${scope}
        `,
        params
    );

    if (!courseResult.rows.length) {
        throw apiError(404, "SCORM training not found");
    }

    const course = courseResult.rows[0];

    const lessonResult = await client.query(
        `
        SELECT *
        FROM public.scorm_lessons
        WHERE course_id = $1
        ORDER BY sort_order, lesson_id
        `,
        [courseId]
    );

    const blockResult = await client.query(
        `
        SELECT b.*
        FROM public.scorm_blocks b
        JOIN public.scorm_lessons l
            ON l.lesson_id = b.lesson_id
        WHERE l.course_id = $1
        ORDER BY b.sort_order, b.block_id
        `,
        [courseId]
    );

    const questionResult = await client.query(
        `
        SELECT q.*
        FROM public.scorm_questions q
        JOIN public.scorm_lessons l
            ON l.lesson_id = q.lesson_id
        WHERE l.course_id = $1
        ORDER BY q.sort_order, q.question_id
        `,
        [courseId]
    );

    const relationshipResult = await client.query(
        `
        SELECT ba.*
        FROM public.scorm_block_assets ba

        JOIN public.scorm_blocks b
            ON b.block_id = ba.block_id

        JOIN public.scorm_lessons l
            ON l.lesson_id = b.lesson_id

        WHERE l.course_id = $1

        ORDER BY
            ba.usage_role,
            ba.sort_order,
            ba.block_asset_id
        `,
        [courseId]
    );

    const lessons = lessonResult.rows;
    const blocks = blockResult.rows;
    const questions = questionResult.rows;
    const relationships = relationshipResult.rows;

    const assetIds = new Set();
    const referenceErrors = [];

    if (course.cover_asset_id) {
        assetIds.add(course.cover_asset_id);
    }

    for (const relationship of relationships) {
        assetIds.add(relationship.asset_id);
    }

    const collect = (value, path) => {
        try {
            collectScormAssetIds(value, assetIds);
        } catch (error) {
            referenceErrors.push({
                code: "INVALID_ASSET_REFERENCE",
                path,
                message: error.message
            });
        }
    };

    collect(course.theme_config, "course.theme_config");
    collect(course.navigation_config, "course.navigation_config");
    collect(course.completion_config, "course.completion_config");

    for (const lesson of lessons) {
        collect(
            lesson.settings,
            `lessons.${lesson.lesson_id}.settings`
        );
    }

    for (const block of blocks) {
        collect(
            {
                content: block.content,
                settings: block.settings,
                styles: block.styles
            },
            `blocks.${block.block_id}`
        );
    }

    for (const question of questions) {
        collect(
            {
                options: question.options,
                settings: question.settings
            },
            `questions.${question.question_id}`
        );
    }

    let assets = [];

    if (assetIds.size) {
        const result = await client.query(
            `
            SELECT
                a.asset_id,
                a.company_id,
                a.asset_type,
                a.original_filename,
                a.mime_type,
                a.file_size_bytes,
                a.checksum,
                a.s3_bucket,
                a.s3_key,
                a.object_version,
                a.status,

                (
                    a.metadata - 'pending_replacement'
                ) AS metadata

            FROM public.scorm_assets a

            WHERE a.asset_id = ANY($1::uuid[])
            `,
            [[...assetIds]]
        );

        assets = result.rows;
    }

    return {
        course,
        lessons,
        blocks,
        questions,
        relationships,
        assets,
        assetIds: [...assetIds],
        referenceErrors
    };
}

// Read consistent course content using a single
// PostgreSQL transaction.

async function readScormCourseContent(courseId, actor = null) {
    return withTransaction(async client => {
        await client.query(
            `
            SET TRANSACTION
                ISOLATION LEVEL REPEATABLE READ,
                READ ONLY
            `
        );

        return loadScormCourseContent(
            client,
            courseId,
            actor
        );
    });
}

// Validate course structure, question content and media.

function buildScormValidationReport(data) {
    const errors = [...data.referenceErrors];
    const warnings = [];

    const addError = (code, path, message) => {
        errors.push({ code, path, message });
    };

    const addWarning = (code, path, message) => {
        warnings.push({ code, path, message });
    };

    const {
        course,
        lessons,
        blocks,
        questions,
        relationships,
        assets,
        assetIds
    } = data;

    const assetMap = new Map(
        assets.map(asset => [asset.asset_id, asset])
    );

    // COURSE VALIDATION

    if (!course.title?.trim()) {
        addError(
            "MISSING_TITLE",
            "course.title",
            "Course title is required"
        );
    }

    if (!course.description?.trim()) {
        addWarning(
            "MISSING_DESCRIPTION",
            "course.description",
            "Course description is recommended"
        );
    }

    if (!course.cover_asset_id) {
        addWarning(
            "MISSING_COVER",
            "course.cover_asset_id",
            "Course cover image is recommended"
        );
    }

    if (!lessons.length) {
        addError(
            "NO_LESSONS",
            "course.lessons",
            "Course must contain at least one lesson"
        );
    }

    // LESSON VALIDATION

    for (const lesson of lessons) {
        const path = `lessons.${lesson.lesson_id}`;

        if (!lesson.title?.trim()) {
            addError(
                "MISSING_LESSON_TITLE",
                path,
                "Lesson title is required"
            );
        }

        const lessonBlocks = blocks.filter(
            block => block.lesson_id === lesson.lesson_id
        );

        const lessonQuestions = questions.filter(
            question => question.lesson_id === lesson.lesson_id
        );

        if (
            lesson.lesson_type === "learning" &&
            !lessonBlocks.length
        ) {
            addError(
                "EMPTY_LEARNING_LESSON",
                path,
                "Learning lesson must contain content blocks"
            );
        }

        if (lesson.lesson_type === "assessment") {
            if (!lessonQuestions.length) {
                addError(
                    "EMPTY_ASSESSMENT",
                    path,
                    "Assessment must contain questions"
                );
            }

            try {
                getScormAssessmentSettings(
                    {},
                    lesson.settings ?? {}
                );

            } catch (error) {
                addError(
                    "INVALID_ASSESSMENT_SETTINGS",
                    path,
                    error.message
                );
            }
        }

        if (
            lesson.lesson_type !== "assessment" &&
            lessonQuestions.length
        ) {
            addError(
                "INVALID_QUESTION_LOCATION",
                path,
                "Assessment questions belong in assessment lessons"
            );
        }
    }

    // BLOCK VALIDATION

    for (const block of blocks) {
        const path = `blocks.${block.block_id}`;
        const content = block.content ?? {};

        const variants =
            SCORM_ALLOWED_VARIANTS[block.block_type];

        if (!variants) {
            addError(
                "UNSUPPORTED_BLOCK_TYPE",
                path,
                "Unsupported content block type"
            );

            continue;
        }

        if (!variants.includes(block.block_variant)) {
            addError(
                "UNSUPPORTED_BLOCK_VARIANT",
                path,
                "Unsupported content block variant"
            );

            continue;
        }

        const blockAssets = relationships.filter(
            relation => relation.block_id === block.block_id
        );

        if (block.block_type === "text") {
            if (
                ![content.heading, content.paragraph, content.text]
                    .some(value =>
                        typeof value === "string" &&
                        value.trim()
                    )
            ) {
                addError(
                    "EMPTY_TEXT_BLOCK",
                    path,
                    "Text block must contain text"
                );
            }
        }

        if (block.block_type === "list") {
            if (
                !Array.isArray(content.items) ||
                !content.items.length
            ) {
                addError(
                    "EMPTY_LIST",
                    path,
                    "List block must contain items"
                );
            }
        }

        if (block.block_type === "interactive") {
            const items = block.block_variant === "flashcard"
                ? content.cards
                : content.items ?? content.hotspots;

            if (!Array.isArray(items) || !items.length) {
                addError(
                    "EMPTY_INTERACTIVE_BLOCK",
                    path,
                    "Interactive block must contain items"
                );
            }

            if (
                block.block_variant === "flashcard" &&
                Array.isArray(items)
            ) {
                for (const [index, card] of items.entries()) {
                    if (
                        !card ||
                        typeof card !== "object" ||
                        !(card.front || card.front_asset_id) ||
                        !(card.back || card.back_asset_id)
                    ) {
                        addError(
                            "INVALID_FLASHCARD",
                            `${path}.cards.${index}`,
                            "Each flashcard requires front and back content"
                        );
                    }
                }
            }
        }

        if (block.block_type === "knowledge_check") {
            try {
                getScormQuestionData({
                    question_type: block.block_variant,
                    question_text: content.question,
                    options: content.options,
                    correct_answer: content.correct_answer,
                    correct_feedback: content.correct_feedback,
                    incorrect_feedback: content.incorrect_feedback
                });

            } catch (error) {
                addError(
                    "INVALID_KNOWLEDGE_CHECK",
                    path,
                    error.message
                );
            }
        }

        if (block.block_type === "image") {
            if (
                !blockAssets.some(relation =>
                    assetMap.get(relation.asset_id)?.asset_type
                    === "image"
                )
            ) {
                addError(
                    "MISSING_IMAGE",
                    path,
                    "Image block requires an image asset"
                );
            }
        }

        if (block.block_type === "media") {
            if (
                !blockAssets.some(relation =>
                    assetMap.get(relation.asset_id)?.asset_type
                    === block.block_variant
                )
            ) {
                addError(
                    "MISSING_MEDIA",
                    path,
                    "Media block requires a matching asset type"
                );
            }
        }

        // JSON asset references inside blocks must also
        // appear in the explicit block-asset relationships.

        try {
            const references = collectScormAssetIds({
                content: block.content,
                settings: block.settings,
                styles: block.styles
            });

            const linked = new Set(
                blockAssets.map(relation => relation.asset_id)
            );

            for (const assetId of references) {
                if (!linked.has(assetId)) {
                    addError(
                        "UNLINKED_BLOCK_ASSET",
                        path,
                        `Asset ${assetId} has no block relationship`
                    );
                }
            }

        } catch (error) {
            addError(
                "INVALID_BLOCK_ASSET_REFERENCE",
                path,
                error.message
            );
        }
    }

    // QUESTION VALIDATION

    for (const question of questions) {
        try {
            const input = Object.fromEntries(
                SCORM_QUESTION_FIELDS.map(field => [
                    field,
                    question[field]
                ])
            );

            input.marks = Number(input.marks);

            const normalized = getScormQuestionData(input);

            const imageIds = [
                normalized.settings.image_asset_id,
                ...normalized.options.map(option => option.asset_id)
            ].filter(Boolean);

            for (const assetId of imageIds) {
                if (
                    assetMap.get(assetId)?.asset_type !== "image"
                ) {
                    addError(
                        "INVALID_ASSESSMENT_IMAGE",
                        `questions.${question.question_id}`,
                        "Question media must be an image asset"
                    );
                }
            }

        } catch (error) {
            addError(
                "INVALID_QUESTION",
                `questions.${question.question_id}`,
                error.message
            );
        }
    }

    // ASSET VALIDATION

    for (const assetId of assetIds) {
        const asset = assetMap.get(assetId);
        const path = `assets.${assetId}`;

        if (!asset) {
            addError(
                "ASSET_NOT_FOUND",
                path,
                "Referenced asset does not exist"
            );

            continue;
        }

        if (
            asset.company_id !== null &&
            asset.company_id !== course.company_id
        ) {
            addError(
                "UNAUTHORIZED_ASSET",
                path,
                "Asset does not belong to the authorized company"
            );
        }

        if (asset.status !== "ready") {
            addError(
                "ASSET_NOT_READY",
                path,
                "Referenced asset is not available"
            );
        }

        if (
            !asset.s3_bucket ||
            !asset.s3_key ||
            !asset.mime_type ||
            !/^[a-f0-9]{64}$/i.test(asset.checksum ?? "") ||
            !Number.isSafeInteger(Number(asset.file_size_bytes)) ||
            Number(asset.file_size_bytes) <= 0
        ) {
            addError(
                "INVALID_ASSET_METADATA",
                path,
                "Asset storage metadata is incomplete"
            );
        }
    }

    if (
        course.cover_asset_id &&
        assetMap.get(course.cover_asset_id)?.asset_type !== "image"
    ) {
        addError(
            "INVALID_COURSE_COVER",
            "course.cover_asset_id",
            "Course cover must be an image"
        );
    }

    return {
        valid: errors.length === 0,

        total_errors: errors.length,
        total_warnings: warnings.length,

        summary: {
            total_lessons: lessons.length,
            total_learning_lessons: lessons.filter(
                lesson => lesson.lesson_type === "learning"
            ).length,
            total_assessments: lessons.filter(
                lesson => lesson.lesson_type === "assessment"
            ).length,
            total_blocks: blocks.length,
            total_questions: questions.length,
            total_assets: assets.length
        },

        errors,
        warnings
    };
}










// =====================================================
// SECTION 8 — SCORM PACKAGE GENERATION AND EXPORT
// SYNCHRONOUS ZIP GENERATION — COMMON HELPERS
// =====================================================


// =====================================================
// CONFIGURATION
// =====================================================

const SCORM_EXPORT_STANDARD = "1.2";

const SCORM_PLAYER_BUILD = "studio-player-1";

// Maximum total uncompressed content: 100 MiB.

const SCORM_EXPORT_MAX_BYTES = 100 * 1024 * 1024;

// Application-level execution budget: 120 seconds.

const SCORM_EXPORT_TIMEOUT_MS = 120000;

// Maximum number of media assets per export.

const SCORM_EXPORT_MAX_ASSETS = 1000;


// =====================================================
// HELPER 1 — GENERATE SHA-256 CHECKSUM
// =====================================================

function sha256Hex(value) {
    return createHash("sha256")
        .update(value)
        .digest("hex");
}


// =====================================================
// HELPER 2 — VALIDATE EXPORT REQUEST
// =====================================================

function getScormExportRequest(body) {
    rejectUnknownFields(
        body,
        ["scorm_standard"]
    );

    const standard =
        body.scorm_standard ?? SCORM_EXPORT_STANDARD;

    if (standard !== SCORM_EXPORT_STANDARD) {
        throw apiError(
            400,
            "The current export engine supports SCORM 1.2 only"
        );
    }

    return {
        scorm_standard: standard,

        player_version: SCORM_PLAYER_BUILD,

        export_config: {}
    };
}


// =====================================================
// HELPER 3 — PREVENT CONCURRENT COURSE EXPORTS
//
// Uses a PostgreSQL session-level advisory lock.
//
// Prevents multiple simultaneous exports of the
// same training course across backend instances.
// =====================================================

async function withScormExportLock(
    courseId,
    callback
) {
    const client = await db.connect();

    let locked = false;

    let destroyConnection = false;

    try {

        const result = await client.query(
            `
            SELECT pg_try_advisory_lock(
                hashtextextended(
                    'scorm-export:' || $1::text,
                    0
                )
            ) AS acquired
            `,
            [courseId]
        );

        locked = result.rows[0].acquired;

        if (!locked) {
            throw apiError(
                409,
                "An export is already in progress for this training"
            );
        }

        return await callback(client);

    } catch (error) {

        // Discard the connection if the lock request
        // failed before its outcome could be confirmed.

        if (!locked && !error.statusCode) {
            destroyConnection = true;
        }

        throw error;

    } finally {

        if (locked) {

            try {

                const result = await client.query(
                    `
                    SELECT pg_advisory_unlock(
                        hashtextextended(
                            'scorm-export:' || $1::text,
                            0
                        )
                    ) AS released
                    `,
                    [courseId]
                );

                if (!result.rows[0].released) {
                    destroyConnection = true;
                }

            } catch (error) {

                console.error(
                    "[SCORM] Export lock release failed:",
                    error.message
                );

                destroyConnection = true;
            }
        }

        client.release(destroyConnection);
    }
}


// =====================================================
// HELPER 4 — EXECUTE EXPORT DATABASE TRANSACTION
//
// Reuses the connection holding the advisory lock.
//
// Read-only transactions provide consistent course
// content using REPEATABLE READ isolation.
// =====================================================

async function runScormExportTransaction(
    client,
    callback,
    readOnly = false
) {
    await client.query(
        readOnly
            ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
            : "BEGIN"
    );

    try {

        // Prevent database lock waits from consuming
        // the entire function execution budget.

        await client.query(
            "SET LOCAL lock_timeout = '5s'"
        );

        await client.query(
            "SET LOCAL statement_timeout = '30s'"
        );

        const result = await callback(client);

        await client.query("COMMIT");

        return result;

    } catch (error) {

        try {

            await client.query("ROLLBACK");

        } catch (rollbackError) {

            console.error(
                "[SCORM] Export rollback failed:",
                rollbackError.message
            );
        }

        throw error;
    }
}


// =====================================================
// HELPER 5 — BUILD PORTABLE SCORM PLAYER DATA
//
// Converts database content into the data structure
// required by the standalone SCORM player.
//
// Includes:
// - Course information
// - Lessons
// - Content blocks
// - Interactive blocks
// - Assessment questions
// - Media relationships
// - Relative asset paths
//
// Excludes:
// - Internal S3 bucket and key information
// - Signed URLs
// - Pending replacement information
// - Database audit information
// =====================================================

function buildScormPlayerData(data) {

    const {
        course,
        lessons,
        blocks,
        questions,
        relationships,
        assets
    } = data;

    // Supported file extensions.

    const extensions = {

        "image/jpeg": "jpg",
        "image/png": "png",
        "image/webp": "webp",
        "image/gif": "gif",

        "video/mp4": "mp4",
        "video/webm": "webm",

        "audio/mpeg": "mp3",
        "audio/mp4": "m4a",
        "audio/wav": "wav",
        "audio/x-wav": "wav",
        "audio/ogg": "ogg",

        "application/pdf": "pdf",

        "font/woff": "woff",
        "font/woff2": "woff2",
        "font/ttf": "ttf",
        "font/otf": "otf"
    };

    // Group content by parent ID to avoid repeatedly
    // filtering the entire course content collection.

    const blocksByLesson = new Map();

    const questionsByLesson = new Map();

    const assetsByBlock = new Map();

    for (const block of blocks) {

        if (!blocksByLesson.has(block.lesson_id)) {
            blocksByLesson.set(
                block.lesson_id,
                []
            );
        }

        blocksByLesson
            .get(block.lesson_id)
            .push(block);
    }

    for (const question of questions) {

        if (!questionsByLesson.has(question.lesson_id)) {
            questionsByLesson.set(
                question.lesson_id,
                []
            );
        }

        questionsByLesson
            .get(question.lesson_id)
            .push(question);
    }

    for (const relationship of relationships) {

        if (!assetsByBlock.has(relationship.block_id)) {
            assetsByBlock.set(
                relationship.block_id,
                []
            );
        }

        assetsByBlock
            .get(relationship.block_id)
            .push(relationship);
    }

    return {

        // =============================================
        // COURSE INFORMATION
        // =============================================

        course_id:
            course.course_id,

        title:
            course.title,

        description:
            course.description,

        category:
            course.category,

        language:
            course.language,

        learning_objectives:
            course.learning_objectives,

        target_audience:
            course.target_audience,

        cover_asset_id:
            course.cover_asset_id,

        estimated_duration_minutes:
            course.estimated_duration_minutes,

        schema_version:
            course.schema_version,

        theme_config:
            course.theme_config,

        navigation_config:
            course.navigation_config,

        completion_config:
            course.completion_config,

        // =============================================
        // LESSONS
        // =============================================

        lessons: lessons.map(lesson => ({

            lesson_id:
                lesson.lesson_id,

            title:
                lesson.title,

            description:
                lesson.description,

            lesson_type:
                lesson.lesson_type,

            sort_order:
                lesson.sort_order,

            is_mandatory:
                lesson.is_mandatory,

            estimated_duration_minutes:
                lesson.estimated_duration_minutes,

            settings:
                lesson.lesson_type === "assessment"

                    ? {
                        ...SCORM_ASSESSMENT_DEFAULTS,
                        ...lesson.settings
                    }

                    : lesson.settings,

            // =========================================
            // CONTENT BLOCKS
            // =========================================

            blocks: (
                blocksByLesson.get(lesson.lesson_id)
                ?? []
            ).map(block => ({

                block_id:
                    block.block_id,

                block_type:
                    block.block_type,

                block_variant:
                    block.block_variant,

                schema_version:
                    block.schema_version,

                sort_order:
                    block.sort_order,

                content:
                    block.content,

                settings:
                    block.settings,

                styles:
                    block.styles,

                is_mandatory:
                    block.is_mandatory,

                // =====================================
                // BLOCK MEDIA RELATIONSHIPS
                // =====================================

                assets: (
                    assetsByBlock.get(block.block_id)
                    ?? []
                ).map(relation => ({

                    asset_id:
                        relation.asset_id,

                    usage_role:
                        relation.usage_role,

                    sort_order:
                        relation.sort_order
                }))
            })),

            // =========================================
            // ASSESSMENT QUESTIONS
            // =========================================

            questions: (
                questionsByLesson.get(lesson.lesson_id)
                ?? []
            ).map(question => ({

                question_id:
                    question.question_id,

                question_type:
                    question.question_type,

                question_text:
                    question.question_text,

                options:
                    question.options,

                correct_answer:
                    question.correct_answer,

                correct_feedback:
                    question.correct_feedback,

                incorrect_feedback:
                    question.incorrect_feedback,

                marks:
                    Number(question.marks),

                sort_order:
                    question.sort_order,

                settings:
                    question.settings
            }))
        })),

        // =============================================
        // MEDIA ASSETS
        // =============================================

        assets: [...assets]

            .sort((a, b) =>
                a.asset_id.localeCompare(b.asset_id)
            )

            .map(asset => {

                const extension =
                    extensions[asset.mime_type];

                if (!extension) {
                    throw apiError(
                        422,
                        "Unsupported media format for SCORM export"
                    );
                }

                return {

                    asset_id:
                        asset.asset_id,

                    asset_type:
                        asset.asset_type,

                    original_filename:
                        asset.original_filename,

                    mime_type:
                        asset.mime_type,

                    file_size_bytes:
                        Number(asset.file_size_bytes),

                    checksum:
                        asset.checksum,

                    authoring:
                        asset.metadata?.authoring ?? {},

                    // Relative path inside generated ZIP.

                    path:
                        `assets/${asset.asset_id}.${extension}`
                };
            })
    };
}


// =====================================================
// HELPER 6 — CANONICAL JSON SERIALIZATION
//
// Ensures the same JSON content produces the same
// checksum regardless of object key ordering.
// =====================================================

function canonicalScormJson(value) {

    if (Array.isArray(value)) {

        return `[${value.map(
            canonicalScormJson
        ).join(",")}]`;
    }

    if (
        value !== null &&
        typeof value === "object"
    ) {

        const keys = Object.keys(value)

            .filter(
                key => value[key] !== undefined
            )

            .sort();

        return `{${keys.map(key =>

            `${JSON.stringify(key)}:${canonicalScormJson(value[key])}`

        ).join(",")}}`;
    }

    return JSON.stringify(value) ?? "null";
}


// =====================================================
// HELPER 7 — ESCAPE XML CONTENT
//
// Prevents invalid XML when course titles contain
// special characters such as &, < or >.
// =====================================================

function escapeScormXml(value) {

    return String(value ?? "")

        .replace(
            /[\x00-\x08\x0B\x0C\x0E-\x1F]/g,
            ""
        )

        .replace(
            /[\uD800-\uDFFF]/gu,
            "\uFFFD"
        )

        .replace(
            /[\uFFFE\uFFFF]/g,
            ""
        )

        .replaceAll("&", "&amp;")

        .replaceAll("<", "&lt;")

        .replaceAll(">", "&gt;")

        .replaceAll('"', "&quot;")

        .replaceAll("'", "&apos;");
}


// =====================================================
// HELPER 8 — GENERATE SAFE SCORM PACKAGE FILENAME
// =====================================================

function buildScormPackageFilename(
    title,
    packageId
) {

    const name = String(title ?? "")

        .replace(
            /[^a-zA-Z0-9_-]+/g,
            "_"
        )

        .replace(/^_+|_+$/g, "")

        .slice(0, 150);

    return `${name || "SCORM_Training"}_${packageId.slice(0, 8)}.zip`;
}


// =====================================================
// HELPER 9 — GENERATE SCORM 1.2 MANIFEST
//
// Creates the imsmanifest.xml file at the root
// of the exported package.
//
// Uses a single SCO containing the complete training.
// =====================================================

function buildScormManifest(
    playerData,
    packageId,
    files
) {

    const title = escapeScormXml(
        playerData.title
    );

    const entries = files

        .map(file =>
            `<file href="${escapeScormXml(file)}"/>`
        )

        .join("\n");

    return `<?xml version="1.0" encoding="UTF-8"?>

<manifest
    identifier="COURSE_${packageId}"
    version="1.0"
    xmlns="http://www.imsproject.org/xsd/imscp_rootv1p1p2"
    xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_rootv1p2">

    <metadata>

        <schema>ADL SCORM</schema>

        <schemaversion>1.2</schemaversion>

    </metadata>

    <organizations default="ORG_1">

        <organization identifier="ORG_1">

            <title>${title}</title>

            <item
                identifier="ITEM_1"
                identifierref="RES_1">

                <title>${title}</title>

            </item>

        </organization>

    </organizations>

    <resources>

        <resource
            identifier="RES_1"
            type="webcontent"
            adlcp:scormtype="sco"
            href="index.html">

            ${entries}

        </resource>

    </resources>

</manifest>`;
}


// =====================================================
// HELPER 10 — DOWNLOAD AND VERIFY S3 MEDIA ASSET
//
// Downloads the current media file from S3.
//
// Verifies:
// - Expected file size
// - Actual downloaded bytes
// - SHA-256 checksum
// - Maximum export size
// - Execution timeout
// =====================================================

async function downloadScormExportAsset(
    asset,
    maxBytes,
    signal
) {

    signal.throwIfAborted();

    // =============================================
    // STEP 1: VALIDATE EXPECTED SIZE
    // =============================================

    const expectedSize = Number(
        asset.file_size_bytes
    );

    if (
        !Number.isSafeInteger(expectedSize) ||
        expectedSize <= 0 ||
        expectedSize > maxBytes
    ) {

        throw apiError(
            413,
            "SCORM package exceeds the configured size limit"
        );
    }

    // =============================================
    // STEP 2: RETRIEVE CURRENT S3 OBJECT
    // =============================================

    const command = new GetObjectCommand({

        Bucket:
            asset.s3_bucket,

        Key:
            asset.s3_key,

        ...(asset.object_version

            ? {
                VersionId: asset.object_version
            }

            : {})
    });

    const object = await getScormS3().send(

        command,

        {
            abortSignal: signal
        }
    );

    // =============================================
    // STEP 3: VERIFY S3 OBJECT SIZE
    // =============================================

    if (
        !object.Body ||
        object.ContentLength !== expectedSize
    ) {

        object.Body?.destroy?.();

        throw apiError(
            422,
            "Export asset has an unexpected file size"
        );
    }

    // =============================================
    // STEP 4: DOWNLOAD MEDIA CONTENT
    // =============================================

    const chunks = [];

    let total = 0;

    const hash = createHash("sha256");

    const abortDownload = () => {

        object.Body.destroy?.();
    };

    signal.addEventListener(

        "abort",

        abortDownload,

        {
            once: true
        }
    );

    try {

        signal.throwIfAborted();

        for await (const chunk of object.Body) {

            signal.throwIfAborted();

            const buffer = Buffer.from(chunk);

            total += buffer.length;

            if (
                total > expectedSize ||
                total > maxBytes
            ) {

                throw apiError(
                    413,
                    "Export asset exceeded the allowed file size"
                );
            }

            hash.update(buffer);

            chunks.push(buffer);
        }

        signal.throwIfAborted();

        // =========================================
        // STEP 5: VERIFY SHA-256 CHECKSUM
        // =========================================

        const actualChecksum =
            hash.digest("hex");

        if (
            total !== expectedSize ||
            actualChecksum !==
                String(asset.checksum).toLowerCase()
        ) {

            throw apiError(
                422,
                "Export asset checksum verification failed"
            );
        }

        // =========================================
        // STEP 6: RETURN VERIFIED FILE BUFFER
        // =========================================

        return Buffer.concat(
            chunks,
            total
        );

    } finally {

        signal.removeEventListener(

            "abort",

            abortDownload
        );

        object.Body.destroy?.();
    }
}


// =====================================================
// HELPER 11 — LOAD STANDALONE SCORM PLAYER FILES
//
// Since this helper remains in scormController.js,
// the relative path is:
//
// ../scorm-player/
//
// Required files:
// - index.html
// - player.js
// - styles.css
// =====================================================

async function loadScormPlayerBundle() {

    const files = [
        "index.html",
        "player.js",
        "styles.css"
    ];

    const entries = await Promise.all(

        files.map(async filename => {

            let content;

            try {

                content = await readFile(

                    new URL(

                        `../scorm-player/${filename}`,

                        import.meta.url
                    )
                );

            } catch (error) {

                if (error.code === "ENOENT") {

                    throw apiError(
                        500,
                        `Required SCORM player file is missing: ${filename}`
                    );
                }

                throw error;
            }

            // Reject empty player files.

            if (!content.length) {

                throw apiError(
                    500,
                    `SCORM player file is empty: ${filename}`
                );
            }

            return [
                filename,
                content
            ];
        })
    );

    const bundle = Object.fromEntries(
        entries
    );

    // =============================================
    // VERIFY PLAYER ENTRY POINT
    // =============================================

    const html = bundle["index.html"]
        .toString("utf8");

    if (
        !html.includes("course-data.js") ||
        !html.includes("player.js") ||
        !html.includes("styles.css")
    ) {

        throw apiError(
            500,
            "SCORM player entry point is missing required resources"
        );
    }

    // course-data.js must load before player.js.

    if (
        html.indexOf("course-data.js") >
        html.indexOf("player.js")
    ) {

        throw apiError(
            500,
            "SCORM course data must load before the player"
        );
    }

    return bundle;
}


// =====================================================
// HELPER 12 — GENERATE PACKAGE DOWNLOAD RESPONSE
//
// Generates a temporary S3 signed download URL.
//
// Used by:
// - exportScormCourse()
// - downloadScormPackage()
// =====================================================

async function buildScormPackageDownloadResponse(
    pkg
) {

    // Generate safe attachment filename.

    const filename =
        pkg.package_filename.replace(
            /[^a-zA-Z0-9._-]/g,
            "_"
        );

    // Reuse existing environment configuration.

    const expiresIn =
        getScormViewUrlExpiry();

    const command = new GetObjectCommand({

        Bucket:
            pkg.zip_s3_bucket,

        Key:
            pkg.zip_s3_key,

        ResponseContentType:
            "application/zip",

        ResponseContentDisposition:
            `attachment; filename="${filename}"`,

        ResponseCacheControl:
            "private, no-store"
    });

    // Generate signed URL.

    const downloadUrl = await getSignedUrl(

        getScormS3(),

        command,

        {
            expiresIn
        }
    );

    return {

        package_id:
            pkg.package_id,

        course_id:
            pkg.course_id,

        package_filename:
            pkg.package_filename,

        package_size_bytes:
            pkg.package_size_bytes,

        package_checksum:
            pkg.package_checksum,

        content_checksum:
            pkg.content_checksum,

        scorm_standard:
            pkg.scorm_standard,

        player_version:
            pkg.player_version,

        validation_status:
            pkg.validation_status,

        generated_at:
            pkg.generated_at,

        download_url:
            downloadUrl,

        expires_in:
            expiresIn
    };
}


// =====================================================
// HELPER 13 — GENERATE COMPLETE SCORM ZIP
//
// Main synchronous package-generation function.
//
// Generates:
// - imsmanifest.xml
// - index.html
// - player.js
// - styles.css
// - course-data.js
// - assets/
//
// Returns ZIP buffer and package metadata.
// =====================================================

async function generateScormZipBuffer(
    content,
    config,
    packageId,
    signal
) {

    signal.throwIfAborted();

    // =============================================
    // STEP 1: VALIDATE ASSET COUNT
    // =============================================

    if (
        content.assets.length >
        SCORM_EXPORT_MAX_ASSETS
    ) {

        throw apiError(
            413,
            "Course exceeds the maximum export asset count"
        );
    }

    // =============================================
    // STEP 2: VALIDATE TOTAL MEDIA SIZE
    // =============================================

    const totalMediaBytes =
        content.assets.reduce(

            (sum, asset) =>

                sum + Number(asset.file_size_bytes),

            0
        );

    if (
        !Number.isSafeInteger(totalMediaBytes) ||
        totalMediaBytes < 0 ||
        totalMediaBytes > SCORM_EXPORT_MAX_BYTES
    ) {

        throw apiError(
            413,
            "Course exceeds the maximum SCORM export size of 100 MiB"
        );
    }

    // =============================================
    // STEP 3: BUILD PORTABLE COURSE CONTENT
    // =============================================

    const playerData =
        buildScormPlayerData(content);

    signal.throwIfAborted();

    // =============================================
    // STEP 4: LOAD PLAYER FILES
    // =============================================

    const bundle =
        await loadScormPlayerBundle();

    signal.throwIfAborted();

    // =============================================
    // STEP 5: GENERATE PLAYER FILE CHECKSUMS
    // =============================================

    const playerChecksums = Object.fromEntries(

        Object.entries(bundle).map(

            ([name, bytes]) => [

                name,

                sha256Hex(bytes)
            ]
        )
    );

    // =============================================
    // STEP 6: GENERATE CONTENT CHECKSUM
    //
    // Includes:
    // - Course data
    // - Lessons and blocks
    // - Assessment questions
    // - Current asset checksums
    // - Player files
    // - Export configuration
    //
    // Editing content or replacing an asset changes
    // the checksum.
    // =============================================

    const contentChecksum = sha256Hex(

        canonicalScormJson({

            player:
                playerData,

            player_checksums:
                playerChecksums,

            player_version:
                config.player_version,

            scorm_standard:
                config.scorm_standard,

            export_config:
                config.export_config
        })
    );

    // =============================================
    // STEP 7: INITIALIZE ZIP
    // =============================================

    const zip = new JSZip();

    let totalBytes = 0;

    // Add standalone player files.

    for (
        const [filename, bytes]
        of Object.entries(bundle)
    ) {

        totalBytes += bytes.length;

        zip.file(
            filename,
            bytes
        );
    }

    // =============================================
    // STEP 8: GENERATE COURSE DATA FILE
    //
    // The player reads window.SCORM_COURSE_DATA.
    //
    // External JavaScript file avoids requiring a
    // network request for course JSON.
    // =============================================

    const portableData = JSON.stringify(
        playerData
    )

        .replace(/\u2028/g, "\\u2028")

        .replace(/\u2029/g, "\\u2029");

    const courseDataBuffer = Buffer.from(

        `window.SCORM_COURSE_DATA = ${portableData};`,

        "utf8"
    );

    totalBytes += courseDataBuffer.length;

    zip.file(

        "course-data.js",

        courseDataBuffer
    );

    // Validate total content and expected media size.

    if (
        totalBytes + totalMediaBytes >
        SCORM_EXPORT_MAX_BYTES
    ) {

        throw apiError(
            413,
            "Course content and media exceed the SCORM export size limit"
        );
    }

    // =============================================
    // STEP 9: MAP CURRENT MEDIA ASSETS
    // =============================================

    const sourceAssets = new Map(

        content.assets.map(asset => [

            asset.asset_id,

            asset
        ])
    );

    // =============================================
    // STEP 10: DOWNLOAD AND ADD MEDIA FILES
    //
    // All actual media files are embedded inside
    // the generated SCORM ZIP.
    // =============================================

    for (const asset of playerData.assets) {

        signal.throwIfAborted();

        const source = sourceAssets.get(
            asset.asset_id
        );

        if (!source) {

            throw apiError(
                422,
                "Referenced export asset could not be found"
            );
        }

        const bytes =
            await downloadScormExportAsset(

                source,

                SCORM_EXPORT_MAX_BYTES -
                    totalBytes,

                signal
            );

        totalBytes += bytes.length;

        zip.file(

            asset.path,

            bytes
        );
    }

    // =============================================
    // STEP 11: GENERATE SCORM MANIFEST
    // =============================================

    const manifest = buildScormManifest(

        playerData,

        packageId,

        Object.keys(zip.files).filter(

            name => !zip.files[name].dir
        )
    );

    const manifestBytes = Buffer.byteLength(

        manifest,

        "utf8"
    );

    totalBytes += manifestBytes;

    if (totalBytes > SCORM_EXPORT_MAX_BYTES) {

        throw apiError(
            413,
            "Generated package exceeds the maximum content size"
        );
    }

    zip.file(

        "imsmanifest.xml",

        manifest
    );

    // =============================================
    // STEP 12: GENERATE COMPLETE ZIP BUFFER
    //
    // STORE avoids unnecessary recompression of
    // images, audio and video files.
    // =============================================

    signal.throwIfAborted();

    const zipBuffer = await zip.generateAsync(

        {
            type: "nodebuffer",

            compression: "STORE"
        },

        () => {

            signal.throwIfAborted();
        }
    );

    signal.throwIfAborted();

    // =============================================
    // STEP 13: VALIDATE GENERATED ZIP
    // =============================================

    if (
        !zipBuffer.length ||
        zipBuffer.length < 4 ||
        zipBuffer.readUInt32LE(0) !== 0x04034b50
    ) {

        throw apiError(
            500,
            "Generated SCORM ZIP is invalid"
        );
    }

    // =============================================
    // STEP 14: GENERATE PACKAGE CHECKSUM
    // =============================================

    const packageChecksum =
        sha256Hex(zipBuffer);

    // =============================================
    // STEP 15: RETURN GENERATED PACKAGE DATA
    // =============================================

    return {

        zipBuffer,

        manifest,

        contentChecksum,

        packageChecksum,

        totalAssets:
            playerData.assets.length,

        totalMediaBytes
    };
}


// =====================================================
// END OF SCORM PACKAGE GENERATION AND EXPORT HELPERS
// =====================================================









// =====================================================
// SECTION 10 — TRAINING ASSIGNMENT MANAGEMENT
// COMMON HELPERS
// =====================================================


// =====================================================
// CONFIGURATION
// =====================================================

const SCORM_ASSIGNMENT_TYPES = [
    "company",
    "ship",
    "individual"
];

const SCORM_ASSIGNMENT_STATUSES = [
    "active",
    "completed",
    "cancelled",
    "expired"
];

// Eligible training recipients.

const SCORM_ASSIGNMENT_RECIPIENT_ROLES = [3, 4];

// Maximum recipients per assignment request.

const SCORM_MAX_ASSIGNMENT_BATCH = 5000;


// =====================================================
// HELPER 1 — GET AUTHENTICATED ASSIGNMENT ACTOR
//
// Retrieve current role, company and ship from DB.
//
// Roles 1, 2, 3: Assignment management.
// Roles 1, 2, 3, 4: Own assignments.
// =====================================================

async function getScormAssignmentActor(
    req,
    requireManager = true
) {
    const userId = Number(req.user?.user_id);

    if (
        !Number.isInteger(userId) ||
        userId <= 0
    ) {
        throw apiError(
            401,
            "Authentication required"
        );
    }

    const result = await db.query(
        `
        SELECT
            user_id,
            role_id,
            company_id,
            ship_id

        FROM public.users

        WHERE user_id = $1
        `,
        [userId]
    );

    if (!result.rows.length) {
        throw apiError(
            401,
            "User not found"
        );
    }

    const user = result.rows[0];

    const actor = {
        userId: Number(user.user_id),

        roleId: Number(user.role_id),

        companyId: user.company_id ?? null,

        shipId: user.ship_id == null
            ? null
            : Number(user.ship_id)
    };

    if (![1, 2, 3, 4].includes(actor.roleId)) {
        throw apiError(
            403,
            "Access denied"
        );
    }

    if (requireManager) {

        if (![1, 2, 3].includes(actor.roleId)) {
            throw apiError(
                403,
                "You do not have permission to manage training assignments"
            );
        }

        if (
            [2, 3].includes(actor.roleId) &&
            !actor.companyId
        ) {
            throw apiError(
                403,
                "User has no assigned company"
            );
        }

        if (
            actor.roleId === 3 &&
            !actor.shipId
        ) {
            throw apiError(
                403,
                "User has no assigned ship"
            );
        }
    }

    return actor;
}


// =====================================================
// HELPER 2 — ASSIGNMENT AUTHORIZATION SCOPE
// =====================================================

function addScormAssignmentScope(
    actor,
    params,
    alias = "a",
    ownOnly = false
) {

    // My assignments.

    if (ownOnly) {
        params.push(actor.userId);

        return `${alias}.user_id = $${params.length}`;
    }

    // Superadmin.

    if (actor.roleId === 1) {
        return "TRUE";
    }

    // Company Admin.

    if (actor.roleId === 2) {

        params.push(actor.companyId);

        return `${alias}.company_id = $${params.length}`;
    }

    // Ship Subadmin.

    if (actor.roleId === 3) {

        params.push(actor.companyId);

        const companyParam = `$${params.length}`;

        params.push(actor.shipId);

        const shipParam = `$${params.length}`;

        return `
            ${alias}.company_id = ${companyParam}
            AND ${alias}.ship_id = ${shipParam}
        `;
    }

    throw apiError(
        403,
        "Access denied"
    );
}


// =====================================================
// HELPER 3 — VALIDATE ASSIGNMENT DUE DATE
//
// NULL represents no deadline.
// =====================================================

function validateScormDueDate(value) {

    if (value === undefined || value === null) {
        return null;
    }

    // Require ISO timestamp with timezone.

    if (
        typeof value !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ) {
        throw apiError(
            400,
            "due_date must be an ISO timestamp with timezone"
        );
    }

    const date = new Date(value);

    if (
        Number.isNaN(date.getTime()) ||
        date.getTime() <= Date.now()
    ) {
        throw apiError(
            400,
            "due_date must be a valid future date"
        );
    }

    const [year, month, day] = value
        .slice(0, 10)
        .split("-")
        .map(Number);

    const daysInMonth = new Date(
        Date.UTC(year, month, 0)
    ).getUTCDate();

    if (
        month < 1 ||
        month > 12 ||
        day < 1 ||
        day > daysInMonth
    ) {
        throw apiError(
            400,
            "Invalid due_date calendar date"
        );
    }

    return date.toISOString();
}


// =====================================================
// HELPER 4 — VALIDATE ASSIGNMENT REQUEST
// =====================================================

function getScormAssignmentData(body) {

    rejectUnknownFields(
        body,
        [
            "course_id",
            "assignment_type",
            "company_id",
            "ship_id",
            "user_id",
            "due_date"
        ]
    );

    const courseId = validateUUID(
        body.course_id,
        "course_id"
    );

    const assignmentType = body.assignment_type;

    if (
        !SCORM_ASSIGNMENT_TYPES.includes(
            assignmentType
        )
    ) {
        throw apiError(
            400,
            "assignment_type must be company, ship or individual"
        );
    }

    const data = {
        course_id: courseId,

        assignment_type: assignmentType,

        due_date: validateScormDueDate(
            body.due_date
        )
    };

    // =============================================
    // COMPANY ASSIGNMENT
    // =============================================

    if (assignmentType === "company") {

        if (
            has(body, "ship_id") ||
            has(body, "user_id")
        ) {
            throw apiError(
                400,
                "Company assignment only accepts company_id as its target"
            );
        }

        data.company_id = validateUUID(
            body.company_id,
            "company_id"
        );
    }

    // =============================================
    // SHIP ASSIGNMENT
    // =============================================

    if (assignmentType === "ship") {

        if (
            has(body, "company_id") ||
            has(body, "user_id")
        ) {
            throw apiError(
                400,
                "Ship assignment only accepts ship_id as its target"
            );
        }

        data.ship_id = requireScormInteger(
            body.ship_id,
            "ship_id"
        );
    }

    // =============================================
    // INDIVIDUAL ASSIGNMENT
    // =============================================

    if (assignmentType === "individual") {

        if (
            has(body, "company_id") ||
            has(body, "ship_id")
        ) {
            throw apiError(
                400,
                "Individual assignment only accepts user_id as its target"
            );
        }

        data.user_id = requireScormInteger(
            body.user_id,
            "user_id"
        );
    }

    return data;
}


// =====================================================
// HELPER 5 — LOCK AUTHORIZED COURSE FOR ASSIGNMENT
//
// Superadmin:
// All courses.
//
// Admin and Subadmin:
// Global courses and own-company courses.
// =====================================================

async function lockScormAssignableCourse(
    client,
    actor,
    courseId
) {
    const params = [courseId];

    let scope = "TRUE";

    if (actor.roleId !== 1) {

        params.push(actor.companyId);

        scope = `
            (
                c.company_id IS NULL

                OR c.company_id = $${params.length}
            )
        `;
    }

    const result = await client.query(
        `
        SELECT c.*

        FROM public.scorm_courses c

        WHERE c.course_id = $1

        AND c.is_deleted = FALSE

        AND ${scope}

        FOR UPDATE OF c
        `,
        params
    );

    if (!result.rows.length) {
        throw apiError(
            404,
            "SCORM training not found or unavailable for assignment"
        );
    }

    return result.rows[0];
}


// =====================================================
// HELPER 6 — RESOLVE ASSIGNMENT RECIPIENTS
//
// Retrieve individual eligible users based on:
// - Manager role
// - Manager company
// - Manager ship
// - Course ownership
// - Assignment target
// =====================================================

async function resolveScormAssignmentRecipients(
    client,
    actor,
    course,
    data
) {

    // Subadmin cannot assign company-wide training.

    if (
        actor.roleId === 3 &&
        data.assignment_type === "company"
    ) {
        throw apiError(
            403,
            "Subadmin cannot create company-wide assignments"
        );
    }

    const params = [
        SCORM_ASSIGNMENT_RECIPIENT_ROLES
    ];

    const conditions = [

        "u.role_id = ANY($1::integer[])",

        "u.company_id IS NOT NULL"
    ];

    const addCondition = (column, value) => {

        params.push(value);

        conditions.push(
            `${column} = $${params.length}`
        );
    };

    // =============================================
    // MANAGER AUTHORIZATION
    // =============================================

    if (actor.roleId !== 1) {

        addCondition(
            "u.company_id",
            actor.companyId
        );
    }

    if (actor.roleId === 3) {

        addCondition(
            "u.ship_id",
            actor.shipId
        );
    }

    // =============================================
    // COURSE OWNERSHIP
    // =============================================

    // Company-specific courses cannot be assigned
    // to another company's users.

    if (course.company_id) {

        addCondition(
            "u.company_id",
            course.company_id
        );
    }

    // =============================================
    // COMPANY ASSIGNMENT
    // =============================================

    if (data.assignment_type === "company") {

        if (
            actor.roleId !== 1 &&
            data.company_id !== actor.companyId
        ) {
            throw apiError(
                403,
                "Cannot assign training to another company"
            );
        }

        if (
            course.company_id &&
            course.company_id !== data.company_id
        ) {
            throw apiError(
                403,
                "Course is not available to this company"
            );
        }

        await validateCompany(
            client,
            data.company_id
        );

        addCondition(
            "u.company_id",
            data.company_id
        );
    }

    // =============================================
    // SHIP ASSIGNMENT
    // =============================================

    if (data.assignment_type === "ship") {

        const shipResult = await client.query(
            `
            SELECT
                ship_id,
                company_id

            FROM public.ships

            WHERE ship_id = $1

            FOR SHARE
            `,
            [data.ship_id]
        );

        if (!shipResult.rows.length) {
            throw apiError(
                404,
                "Ship not found"
            );
        }

        const ship = shipResult.rows[0];

        if (
            actor.roleId !== 1 &&
            ship.company_id !== actor.companyId
        ) {
            throw apiError(
                404,
                "Ship not found or unauthorized"
            );
        }

        if (
            actor.roleId === 3 &&
            Number(ship.ship_id) !== actor.shipId
        ) {
            throw apiError(
                403,
                "Subadmin can only assign training to their own ship"
            );
        }

        if (
            course.company_id &&
            course.company_id !== ship.company_id
        ) {
            throw apiError(
                403,
                "Course is not available to this ship"
            );
        }

        if (!ship.company_id) {
            throw apiError(
                400,
                "Ship has no assigned company"
            );
        }

        await validateCompany(
            client,
            ship.company_id
        );

        addCondition(
            "u.ship_id",
            data.ship_id
        );

        addCondition(
            "u.company_id",
            ship.company_id
        );
    }

    // =============================================
    // INDIVIDUAL ASSIGNMENT
    // =============================================

    if (data.assignment_type === "individual") {

        addCondition(
            "u.user_id",
            data.user_id
        );
    }

    // =============================================
    // VALIDATE USER SHIP AND COMPANY RELATIONSHIP
    // =============================================

    conditions.push(`
        (
            u.ship_id IS NULL

            OR EXISTS (
                SELECT 1

                FROM public.ships s

                WHERE s.ship_id = u.ship_id

                AND s.company_id = u.company_id
            )
        )
    `);

    // =============================================
    // RETRIEVE ELIGIBLE RECIPIENTS
    // =============================================

    const result = await client.query(
        `
        SELECT
            u.user_id,
            u.company_id,
            u.ship_id

        FROM public.users u

        WHERE ${conditions.join(" AND ")}

        ORDER BY u.user_id

        LIMIT ${SCORM_MAX_ASSIGNMENT_BATCH + 1}

        FOR SHARE OF u
        `,
        params
    );

    if (!result.rows.length) {
        throw apiError(
            404,
            "No eligible or authorized training recipients found"
        );
    }

    if (
        result.rows.length >
        SCORM_MAX_ASSIGNMENT_BATCH
    ) {
        throw apiError(
            400,
            `Assignment cannot exceed ${SCORM_MAX_ASSIGNMENT_BATCH} recipients`
        );
    }

    // =============================================
    // VALIDATE RECIPIENT COMPANIES
    // =============================================

    const companyIds = new Set(
        result.rows.map(user =>
            user.company_id
        )
    );

    for (const companyId of companyIds) {

        await validateCompany(
            client,
            companyId
        );
    }

    return result.rows;
}


// =====================================================
// HELPER 7 — VALIDATE PAGINATION
// =====================================================

function getScormAssignmentPagination(query) {

    const page = Number(
        query.page ?? 1
    );

    const limit = Number(
        query.limit ?? 20
    );

    if (
        !Number.isSafeInteger(page) ||
        page < 1 ||

        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100 ||

        !Number.isSafeInteger(
            (page - 1) * limit
        )
    ) {
        throw apiError(
            400,
            "Invalid pagination parameters"
        );
    }

    return {
        page,

        limit,

        offset: (page - 1) * limit
    };
}


// =====================================================
// HELPER 8 — LIST ASSIGNMENT RECORDS
//
// Shared by:
// getScormAssignments()
// getMyScormAssignments()
//
// Includes:
// - Training information
// - Company and ship
// - Learner name
// - Assignment status
// - Latest attempt
// - Progress and score
// =====================================================

async function listScormAssignmentRecords(
    actor,
    query,
    ownOnly = false
) {
    rejectUnknownFields(
        query,
        [
            "page",
            "limit",
            "course_id",
            "company_id",
            "ship_id",
            "user_id",
            "batch_id",
            "assignment_type",
            "status",
            ...(ownOnly ? ["include_assessments"] : [])
        ]
    );

    const {
        page,
        limit,
        offset
    } = getScormAssignmentPagination(query);

    const includeAssessments =
        ownOnly && query.include_assessments === "true";

    if (
        has(query, "include_assessments") &&
        !["true", "false"].includes(
            query.include_assessments
        )
    ) {
        throw apiError(
            400,
            "include_assessments must be true or false"
        );
    }

    const params = [];

    const conditions = [
        addScormAssignmentScope(
            actor,
            params,
            "a",
            ownOnly
        )
    ];

    const addCondition = (column, value) => {
        params.push(value);

        conditions.push(
            `${column} = $${params.length}`
        );
    };

    // =============================================
    // MY ASSIGNMENTS
    // =============================================

    if (ownOnly) {

        // Exclude deleted courses from learner library.

        conditions.push(
            "c.is_deleted = FALSE"
        );

        // Prevent access to private courses belonging
        // to a former company.

        if (actor.roleId !== 1) {
            params.push(actor.companyId);

            conditions.push(`
                (
                    c.company_id IS NULL
                    OR c.company_id = $${params.length}::uuid
                )
            `);
        }
    }

    // =============================================
    // COURSE FILTER
    // =============================================

    if (query.course_id !== undefined) {
        addCondition(
            "a.course_id",
            validateUUID(
                query.course_id,
                "course_id"
            )
        );
    }

    // =============================================
    // COMPANY FILTER
    // =============================================

    if (query.company_id !== undefined) {
        addCondition(
            "a.company_id",
            validateUUID(
                query.company_id,
                "company_id"
            )
        );
    }

    // =============================================
    // SHIP FILTER
    // =============================================

    if (query.ship_id !== undefined) {
        addCondition(
            "a.ship_id",
            requireScormInteger(
                Number(query.ship_id),
                "ship_id"
            )
        );
    }

    // =============================================
    // USER FILTER
    // =============================================

    if (query.user_id !== undefined) {
        addCondition(
            "a.user_id",
            requireScormInteger(
                Number(query.user_id),
                "user_id"
            )
        );
    }

    // =============================================
    // ASSIGNMENT BATCH FILTER
    // =============================================

    if (query.batch_id !== undefined) {
        addCondition(
            "a.batch_id",
            validateUUID(
                query.batch_id,
                "batch_id"
            )
        );
    }

    // =============================================
    // ASSIGNMENT TYPE FILTER
    // =============================================

    if (query.assignment_type !== undefined) {

        if (
            !SCORM_ASSIGNMENT_TYPES.includes(
                query.assignment_type
            )
        ) {
            throw apiError(
                400,
                "Invalid assignment_type"
            );
        }

        addCondition(
            "a.assignment_type",
            query.assignment_type
        );
    }

    // =============================================
    // EFFECTIVE ASSIGNMENT STATUS
    // =============================================

    const effectiveStatus = `
        CASE
            WHEN a.status = 'active'
            AND a.due_date IS NOT NULL
            AND a.due_date <= NOW()
            THEN 'expired'
            ELSE a.status
        END
    `;

    // =============================================
    // STATUS FILTER
    // =============================================

    if (
        query.status !== undefined &&
        query.status !== "all"
    ) {

        if (
            !SCORM_ASSIGNMENT_STATUSES.includes(
                query.status
            )
        ) {
            throw apiError(
                400,
                "Invalid assignment status"
            );
        }

        params.push(query.status);

        conditions.push(
            `(${effectiveStatus}) = $${params.length}`
        );
    }

    const whereClause = `
        WHERE ${conditions.join(" AND ")}
    `;

    // =============================================
    // EXECUTE CONSISTENT PAGINATED QUERY
    // =============================================

    return withTransaction(async client => {

        await client.query(`
            SET TRANSACTION
                ISOLATION LEVEL REPEATABLE READ,
                READ ONLY
        `);

        // =========================================
        // TOTAL ASSIGNMENT COUNT
        // =========================================

        const countResult = await client.query(
            `
            SELECT COUNT(*)::INTEGER AS total

            FROM public.scorm_assignments a

            JOIN public.scorm_courses c
                ON c.course_id = a.course_id

            ${whereClause}
            `,
            params
        );

        const total = Number(
            countResult.rows[0].total
        );

        // =========================================
        // GET ASSIGNMENTS AND ASSESSMENT HISTORY
        // =========================================

        const result = await client.query(
            `
            SELECT

                a.*,

                (${effectiveStatus})
                    AS effective_status,

                c.title AS course_title,

                c.description AS course_description,

                c.category,

                c.cover_asset_id,

                c.estimated_duration_minutes,

                c.is_deleted AS course_deleted,

                u.full_name AS learner_name,

                co.company_name,

                s.ship_name,

                author.full_name AS assigned_by_name,

                latest.attempt_id,

                COALESCE(
                    latest.completion_status,
                    'not_started'
                ) AS completion_status,

                COALESCE(
                    latest.success_status,
                    'unknown'
                ) AS success_status,

                COALESCE(
                    latest.progress_percentage,
                    0
                ) AS progress_percentage,

                latest.score_percentage,

                COALESCE(
                    latest.total_time_seconds,
                    0
                ) AS total_time_seconds,

                latest.last_accessed_at

                ${
                    includeAssessments
                        ? `
                        ,
                        COALESCE(
                            (
                                SELECT jsonb_agg(

                                    jsonb_build_object(

                                        'assessment_attempt_id',
                                        aa.assessment_attempt_id,

                                        'attempt_number',
                                        aa.attempt_number,

                                        'status',
                                        aa.status,

                                        'score_percentage',
                                        aa.score_percentage,

                                        'submitted_at',
                                        aa.submitted_at,

                                        'correct_answers_count',
                                        (
                                            SELECT COUNT(*)::int

                                            FROM public.scorm_responses r

                                            WHERE
                                                r.assessment_attempt_id =
                                                aa.assessment_attempt_id

                                            AND r.response_type =
                                                'assessment'

                                            AND r.result = 'correct'
                                        ),

                                        'total_questions',
                                        jsonb_array_length(
                                            aa.question_order
                                        )
                                    )

                                    ORDER BY
                                        aa.attempt_number DESC
                                )

                                FROM
                                    public.scorm_assessment_attempts aa

                                WHERE aa.attempt_id =
                                    latest.attempt_id

                                AND aa.status IN (
                                    'passed',
                                    'failed'
                                )
                            ),

                            '[]'::jsonb

                        ) AS assessment_history
                        `
                        : ""
                }

            FROM public.scorm_assignments a

            JOIN public.scorm_courses c
                ON c.course_id = a.course_id

            JOIN public.users u
                ON u.user_id = a.user_id

            LEFT JOIN public.company co
                ON co.company_id = a.company_id

            LEFT JOIN public.ships s
                ON s.ship_id = a.ship_id

            LEFT JOIN public.users author
                ON author.user_id = a.assigned_by

            LEFT JOIN LATERAL (

                SELECT

                    attempt_id,

                    completion_status,

                    success_status,

                    progress_percentage,

                    score_percentage,

                    total_time_seconds,

                    last_accessed_at

                FROM public.scorm_attempts

                WHERE assignment_id = a.assignment_id

                ORDER BY attempt_number DESC

                LIMIT 1

            ) latest ON TRUE

            ${whereClause}

            ORDER BY

                a.assigned_at DESC,

                a.assignment_id

            LIMIT $${params.length + 1}

            OFFSET $${params.length + 2}
            `,
            [
                ...params,
                limit,
                offset
            ]
        );

        return {

            count: result.rows.length,

            total,

            page,

            limit,

            total_pages: Math.ceil(
                total / limit
            ),

            data: result.rows
        };
    });
}


// =====================================================
// END OF TRAINING ASSIGNMENT MANAGEMENT HELPERS
// =====================================================








// =====================================================
// SECTION 11 — LEARNER RUNTIME AND PROGRESS TRACKING
// COMMON HELPERS
// =====================================================


// =====================================================
// CONFIGURATION
// =====================================================

const SCORM_SESSION_TIMEOUT_SECONDS = 120;

const SCORM_HEARTBEAT_INTERVAL_SECONDS = 30;

const SCORM_MAX_HEARTBEAT_CREDIT_SECONDS = 45;

// Maximum lifetime of an assessment without
// an explicitly configured time limit: 24 hours.

const SCORM_MAX_OPEN_ASSESSMENT_MINUTES = 1440;

const SCORM_MAX_PROGRESS_BLOCKS = 10000;


// =====================================================
// HELPER 1 — COMMON RUNTIME CONTROLLER WRAPPER
// =====================================================

function scormRuntimeHandler(operation, callback) {

    return async (req, res) => {

        try {

            const actor = await getScormAssignmentActor(
                req,
                false
            );

            const result = await callback(req, actor);

            res.set("Cache-Control", "no-store");

            return res.status(result.status ?? 200).json({

                success: result.success ?? true,

                message: result.message,

                data: result.data
            });

        } catch (error) {

            return handleError(
                res,
                error,
                operation
            );
        }
    };
}


// =====================================================
// HELPER 2 — LOCK LEARNER ASSIGNMENT
//
// Lock order:
// Course -> Assignment -> Attempt -> Session
//
// Always verify authenticated ownership.
// =====================================================

async function lockScormRuntimeAssignment(
    client,
    actor,
    assignmentId,
    allowClosed = false
) {

    const parent = await client.query(
        `
        SELECT course_id

        FROM public.scorm_assignments

        WHERE assignment_id = $1

        AND user_id = $2
        `,
        [assignmentId, actor.userId]
    );

    if (!parent.rows.length) {
        throw apiError(404, "SCORM assignment not found");
    }

    const courseId = parent.rows[0].course_id;

    const courseResult = await client.query(
        `
        SELECT *

        FROM public.scorm_courses

        WHERE course_id = $1

        FOR UPDATE
        `,
        [courseId]
    );

    if (!courseResult.rows.length) {
        throw apiError(404, "SCORM training not found");
    }

    const course = courseResult.rows[0];

    const assignmentResult = await client.query(
        `
        SELECT *

        FROM public.scorm_assignments

        WHERE assignment_id = $1

        AND user_id = $2

        AND course_id = $3

        FOR UPDATE
        `,
        [
            assignmentId,
            actor.userId,
            courseId
        ]
    );

    if (!assignmentResult.rows.length) {
        throw apiError(404, "SCORM assignment not found");
    }

    const assignment = assignmentResult.rows[0];

    // Recheck current company membership from DB.

    const currentUser = await client.query(
        `
        SELECT company_id, role_id

        FROM public.users

        WHERE user_id = $1

        FOR SHARE
        `,
        [actor.userId]
    );

    const user = currentUser.rows[0];

    if (
        !user ||
        ![1, 2, 3, 4].includes(Number(user.role_id))
    ) {
        throw apiError(403, "Access denied");
    }

    if (!allowClosed) {

        if (course.is_deleted) {
            throw apiError(
                404,
                "SCORM training is no longer available"
            );
        }

        if (
            course.company_id &&
            course.company_id !== user.company_id
        ) {
            throw apiError(
                403,
                "You no longer have access to this training"
            );
        }
    }

    return {
        course,
        assignment
    };
}


// =====================================================
// HELPER 3 — CHECK ACTIVE ASSIGNMENT
// =====================================================

function assertScormRuntimeActive(context) {

    const {
        assignment,
        course,
        attempt
    } = context;

    if (course.is_deleted) {
        throw apiError(409, "Training is no longer available");
    }

    if (assignment.status !== "active") {
        throw apiError(
            409,
            `Assignment is ${assignment.status}`
        );
    }

    if (
        assignment.due_date &&
        new Date(assignment.due_date).getTime() <= Date.now()
    ) {
        throw apiError(409, "Training assignment has expired");
    }

    if (
        attempt &&
        attempt.completion_status === "completed"
    ) {
        throw apiError(409, "Training is already completed");
    }
}


// =====================================================
// HELPER 4 — LOCK LEARNER ATTEMPT
// =====================================================

async function lockScormRuntimeAttempt(
    client,
    actor,
    attemptId,
    allowClosed = false
) {

    const parent = await client.query(
        `
        SELECT assignment_id

        FROM public.scorm_attempts

        WHERE attempt_id = $1

        AND user_id = $2
        `,
        [attemptId, actor.userId]
    );

    if (!parent.rows.length) {
        throw apiError(404, "SCORM attempt not found");
    }

    const context = await lockScormRuntimeAssignment(
        client,
        actor,
        parent.rows[0].assignment_id,
        allowClosed
    );

    const result = await client.query(
        `
        SELECT *

        FROM public.scorm_attempts

        WHERE attempt_id = $1

        AND assignment_id = $2

        AND course_id = $3

        AND user_id = $4

        FOR UPDATE
        `,
        [
            attemptId,
            context.assignment.assignment_id,
            context.course.course_id,
            actor.userId
        ]
    );

    if (!result.rows.length) {
        throw apiError(404, "SCORM attempt not found");
    }

    return {
        ...context,
        attempt: result.rows[0]
    };
}


// =====================================================
// HELPER 5 — CALCULATE SESSION IDLE TIME
// =====================================================

function getScormSessionIdleSeconds(session) {

    return Math.max(
        0,
        Math.floor(
            (
                Date.now() -
                new Date(session.last_heartbeat_at).getTime()
            ) / 1000
        )
    );
}

// =====================================================
// CHECK SIMPLIFIED ONLINE LEARNING MODE
// =====================================================

function isScormSimplifiedSession(session) {
    return (
        session?.device_info?.runtime_mode === "simplified"
    );
}

// =====================================================
// HELPER 6 — CHECK SESSION TIMEOUT
// =====================================================

function isScormSessionTimedOut(session) {

    if (isScormSimplifiedSession(session)) {
        return false;
    }

    return (
        getScormSessionIdleSeconds(session) >=
        SCORM_SESSION_TIMEOUT_SECONDS
    );
}


// =====================================================
// HELPER 7 — GET AND LOCK SPECIFIC SESSION
// =====================================================

async function lockScormRuntimeSession(
    client,
    attemptId,
    sessionId
) {

    const result = await client.query(
        `
        SELECT *

        FROM public.scorm_sessions

        WHERE session_id = $1

        AND attempt_id = $2

        FOR UPDATE
        `,
        [sessionId, attemptId]
    );

    if (!result.rows.length) {
        throw apiError(404, "SCORM session not found");
    }

    return result.rows[0];
}


// =====================================================
// HELPER 8 — REQUIRE ACTIVE LEARNING SESSION
// =====================================================

async function requireScormActiveSession(
    client,
    attemptId,
    sessionId
) {

    const id = validateUUID(
        sessionId,
        "session_id"
    );

    const session = await lockScormRuntimeSession(
        client,
        attemptId,
        id
    );

    if (
        session.status !== "active" ||
        isScormSessionTimedOut(session)
    ) {
        throw apiError(
            409,
            "Learning session has ended or expired. Start training again."
        );
    }

    return session;
}


// =====================================================
// HELPER 9 — VALIDATE DEVICE INFORMATION
// =====================================================

function getScormDeviceInfo(value = {}) {

    const body = requireScormObject(
        value,
        "device_info"
    );

    rejectUnknownFields(
        body,
        [
            "platform",
            "browser",
            "device_type"
        ]
    );

    const data = {};

    for (const key of [
        "platform",
        "browser",
        "device_type"
    ]) {

        if (has(body, key)) {
            data[key] = validateText(
                body[key],
                key,
                150
            );
        }
    }

    return data;
}


// =====================================================
// HELPER 10 — CREATE OR REUSE LEARNING SESSION
// =====================================================

async function openScormRuntimeSession(
    client,
    attemptId,
    deviceInfo = {}
) {

    // =============================================
    // FIND EXISTING ACTIVE SESSION
    // =============================================

    const existing = await client.query(
        `
        SELECT *

        FROM public.scorm_sessions

        WHERE attempt_id = $1

        AND status = 'active'

        FOR UPDATE
        `,
        [attemptId]
    );

    const active = existing.rows[0];

    const simplified =
        deviceInfo.runtime_mode === "simplified";

    // =============================================
    // REUSE EXISTING SESSION
    // =============================================

    if (
        active &&
        !isScormSessionTimedOut(active) &&
        (
            (
                !simplified &&
                !isScormSimplifiedSession(active)
            )
            ||
            (
                simplified &&
                isScormSimplifiedSession(active) &&
                active.device_info?.launch_id ===
                    deviceInfo.launch_id
            )
        )
    ) {
        return {
            session: active,
            reused: true
        };
    }

    // =============================================
    // CLOSE PREVIOUS SIMPLIFIED SESSION
    // =============================================

    if (
        simplified ||
        isScormSimplifiedSession(active)
    ) {

        // A fresh launch invalidates unfinished
        // assessments from previous sessions.
        //
        // Submitted assessment history is preserved.

        await client.query(
            `
            UPDATE public.scorm_assessment_attempts

            SET

                status = 'cancelled',

                submitted_at = clock_timestamp(),

                checked_answers = '{}'::jsonb

            WHERE attempt_id = $1

            AND status = 'in_progress'
            `,
            [attemptId]
        );

        // Close all previous active sessions.

        await client.query(
            `
            UPDATE public.scorm_sessions

            SET

                status = 'ended',

                ended_at = clock_timestamp(),

                exit_reason = 'learner_exit'

            WHERE attempt_id = $1

            AND status = 'active'
            `,
            [attemptId]
        );
    }

    // =============================================
    // LEGACY SESSION TIMEOUT
    // =============================================

    if (
        active &&
        !simplified &&
        !isScormSimplifiedSession(active)
    ) {

        await client.query(
            `
            UPDATE public.scorm_sessions

            SET

                status = 'timed_out',

                ended_at = NOW(),

                exit_reason = 'heartbeat_timeout'

            WHERE session_id = $1
            `,
            [active.session_id]
        );
    }

    // =============================================
    // CREATE NEW LEARNING SESSION
    // =============================================

    const inserted = await client.query(
        `
        INSERT INTO public.scorm_sessions (

            attempt_id,

            status,

            started_at,

            last_heartbeat_at,

            device_info
        )

        VALUES (
            $1,
            'active',
            NOW(),
            NOW(),
            $2::jsonb
        )

        RETURNING *
        `,
        [
            attemptId,
            json(deviceInfo)
        ]
    );

    return {
        session: inserted.rows[0],
        reused: false
    };
}


// =====================================================
// HELPER 11 — RECORD SESSION TIME
//
// Time is calculated on the server.
//
// A heartbeat can credit a maximum of 45 seconds.
// A timed-out session receives no additional credit.
// =====================================================

async function recordScormSessionTime(
    client,
    session,
    {
        close = false,
        exitReason = null,
        allowCredit = true
    } = {}
) {

    // =============================================
    // VALIDATE SESSION STATUS
    // =============================================

    if (session.status !== "active") {
        return session;
    }

    const timedOut =
        isScormSessionTimedOut(session);

    // =============================================
    // CALCULATE CREDITED DURATION
    // =============================================

    // Simplified sessions do not accumulate
    // heartbeat-based learning duration.

    const creditedSeconds = (
        allowCredit &&
        !timedOut &&
        !isScormSimplifiedSession(session)
    )
        ? Math.min(
            getScormSessionIdleSeconds(session),
            SCORM_MAX_HEARTBEAT_CREDIT_SECONDS
        )
        : 0;

    // =============================================
    // DETERMINE SESSION STATUS
    // =============================================

    const status = timedOut

        ? "timed_out"

        : close

            ? "ended"

            : "active";

    // =============================================
    // UPDATE LEARNING SESSION
    // =============================================

    const updated = await client.query(
        `
        UPDATE public.scorm_sessions

        SET

            duration_seconds =
                duration_seconds + $2,

            status = $3,

            last_heartbeat_at = CASE

                WHEN $3 = 'active'

                THEN NOW()

                ELSE last_heartbeat_at

            END,

            ended_at = CASE

                WHEN $3 = 'active'

                THEN NULL

                ELSE NOW()

            END,

            exit_reason = $4

        WHERE session_id = $1

        RETURNING *
        `,
        [
            session.session_id,

            creditedSeconds,

            status,

            timedOut
                ? "heartbeat_timeout"
                : exitReason
        ]
    );

    // =============================================
    // UPDATE TRAINING ATTEMPT
    // =============================================

    if (allowCredit && !timedOut) {

        await client.query(
            `
            UPDATE public.scorm_attempts

            SET

                total_time_seconds =
                    total_time_seconds + $2,

                last_accessed_at = NOW()

            WHERE attempt_id = $1
            `,
            [
                session.attempt_id,

                creditedSeconds
            ]
        );
    }

    return updated.rows[0];
}


// =====================================================
// HELPER 12 — FIND ATTEMPT FROM SESSION ID
// =====================================================

async function lockScormSessionContext(
    client,
    actor,
    sessionId,
    allowClosed = false
) {

    const result = await client.query(
        `
        SELECT s.attempt_id

        FROM public.scorm_sessions s

        JOIN public.scorm_attempts a
            ON a.attempt_id = s.attempt_id

        WHERE s.session_id = $1

        AND a.user_id = $2
        `,
        [
            sessionId,
            actor.userId
        ]
    );

    if (!result.rows.length) {
        throw apiError(404, "SCORM session not found");
    }

    const context = await lockScormRuntimeAttempt(
        client,
        actor,
        result.rows[0].attempt_id,
        allowClosed
    );

    const session = await lockScormRuntimeSession(
        client,
        context.attempt.attempt_id,
        sessionId
    );

    return {
        ...context,
        session
    };
}



// =====================================================
// HELPER 13 — GET LESSON BELONGING TO COURSE
// =====================================================

async function getScormRuntimeLesson(
    client,
    courseId,
    lessonId
) {

    const result = await client.query(
        `
        SELECT *

        FROM public.scorm_lessons

        WHERE lesson_id = $1

        AND course_id = $2
        `,
        [
            lessonId,
            courseId
        ]
    );

    if (!result.rows.length) {
        throw apiError(404, "Training lesson not found");
    }

    return result.rows[0];
}


// =====================================================
// HELPER 14 — GET BLOCK BELONGING TO COURSE
// =====================================================

async function getScormRuntimeBlock(
    client,
    courseId,
    blockId
) {

    const result = await client.query(
        `
        SELECT
            b.*,

            l.lesson_type,

            l.course_id

        FROM public.scorm_blocks b

        JOIN public.scorm_lessons l
            ON l.lesson_id = b.lesson_id

        WHERE b.block_id = $1

        AND l.course_id = $2
        `,
        [
            blockId,
            courseId
        ]
    );

    if (!result.rows.length) {
        throw apiError(404, "Training block not found");
    }

    return result.rows[0];
}


// =====================================================
// HELPER 15 — SHUFFLE ARRAY
//
// Fisher-Yates shuffle.
// =====================================================

function shuffleScormRuntimeArray(values) {

    const items = [...values];

    for (let i = items.length - 1; i > 0; i--) {

        const j = Math.floor(
            Math.random() * (i + 1)
        );

        [items[i], items[j]] = [
            items[j],
            items[i]
        ];
    }

    return items;
}


// =====================================================
// HELPER 16 — REMOVE KNOWN ANSWER FIELDS
//
// Do not expose assessment answer keys or internal
// storage information in learner-facing content.
// =====================================================

function sanitizeScormLearnerContent(value) {

    const hiddenFields = new Set([
        "correct_answer",
        "correct_answers",
        "correct_feedback",
        "incorrect_feedback",
        "is_correct",
        "correct_option_ids",
        "answer_key",
        "pending_replacement",
        "s3_bucket",
        "s3_key",
        "object_version"
    ]);

    if (Array.isArray(value)) {
        return value.map(
            sanitizeScormLearnerContent
        );
    }

    if (
        value !== null &&
        typeof value === "object"
    ) {

        return Object.fromEntries(

            Object.entries(value)

                .filter(([key]) =>
                    !hiddenFields.has(key)
                )

                .map(([key, item]) => [
                    key,
                    sanitizeScormLearnerContent(item)
                ])
        );
    }

    return value;
}


// =====================================================
// HELPER 17 — BUILD SAFE LEARNER COURSE CONTENT
//
// Assessment questions are loaded separately by
// the Start Assessment API.
//
// S3 media uses temporary signed viewing URLs.
// =====================================================

async function buildScormLearnerContent(content) {

    // Reuse the existing portable data helper.

    const portable = buildScormPlayerData(content);

    const lessons = portable.lessons.map(lesson => {

        const {
            questions,
            blocks,
            ...lessonData
        } = lesson;

        return {

            ...sanitizeScormLearnerContent(lessonData),

            total_questions: questions.length,

            blocks: blocks.map(block => {

                // Knowledge checks expose only
                // the question and answer choices.

                if (block.block_type === "knowledge_check") {

                    const {
                        content: blockContent,
                        ...blockData
                    } = block;

                    return {

                        ...sanitizeScormLearnerContent(blockData),

                        content: {

                            question:
                                blockContent.question,

                            options: (blockContent.options ?? [])
                                .map(option => ({

                                    id: option.id,

                                    text: option.text,

                                    ...(option.asset_id
                                        ? {
                                            asset_id:
                                                option.asset_id
                                        }
                                        : {})
                                }))
                        }
                    };
                }

                return sanitizeScormLearnerContent(block);
            })
        };
    });

    const assets = [];

    for (const asset of content.assets) {

        if (asset.status !== "ready") {
            throw apiError(
                422,
                "Training contains an unavailable media asset"
            );
        }

        if (
            asset.company_id &&
            asset.company_id !== content.course.company_id
        ) {
            throw apiError(
                403,
                "Training contains unauthorized media"
            );
        }

        const signed =
            await generateScormAssetViewUrl(asset);

        assets.push({

            asset_id: asset.asset_id,

            asset_type: asset.asset_type,

            original_filename:
                asset.original_filename,

            mime_type: asset.mime_type,

            authoring:
                asset.metadata?.authoring ?? {},

            view_url: signed.viewUrl,

            expires_in: signed.expiresIn
        });
    }

    const {
        lessons: ignoredLessons,
        assets: ignoredAssets,
        ...course
    } = portable;

    return {

        ...sanitizeScormLearnerContent(course),

        lessons,

        assets
    };
}


// =====================================================
// HELPER 18 — VALIDATE SELECTED ANSWERS
// =====================================================

function validateScormSelectedAnswers(
    selected,
    options,
    questionType
) {

    if (
        !Array.isArray(selected) ||
        selected.length > options.length
    ) {
        throw apiError(
            400,
            "selected_option_ids must be a valid array"
        );
    }

    const allowed = new Set(
        options.map(option => option.id)
    );

    if (
        selected.some(id =>
            typeof id !== "string" ||
            !allowed.has(id)
        )
    ) {
        throw apiError(400, "Invalid selected option");
    }

    if (new Set(selected).size !== selected.length) {
        throw apiError(400, "Duplicate selected options");
    }

    if (
        ["mcq_single", "true_false"].includes(questionType) &&
        selected.length > 1
    ) {
        throw apiError(
            400,
            "Only one option can be selected"
        );
    }

    return selected;
}


// =====================================================
// HELPER 19 — EVALUATE ANSWER
//
// Exact-match scoring:
// All correct options must be selected.
// No additional incorrect options are allowed.
// =====================================================

function evaluateScormRuntimeAnswer(
    selected,
    correctAnswer
) {

    if (
        !Array.isArray(correctAnswer) ||
        selected.length !== correctAnswer.length
    ) {
        return false;
    }

    const correct = new Set(correctAnswer);

    return (
        correct.size === correctAnswer.length &&

        selected.every(
            id => correct.has(id)
        )
    );
}


// =====================================================
// HELPER 20 — ASSESSMENT TIME LIMIT
// =====================================================

function getScormAssessmentTimeLimit(lesson) {

    const settings = getScormAssessmentSettings(
        {},
        lesson.settings ?? {}
    );

    return Math.min(

        settings.time_limit_minutes ??
            SCORM_MAX_OPEN_ASSESSMENT_MINUTES,

        SCORM_MAX_OPEN_ASSESSMENT_MINUTES
    );
}


function isScormAssessmentTimedOut(
    assessment,
    lesson
) {

    const elapsed = Math.max(
        0,
        Date.now() -
            new Date(assessment.started_at).getTime()
    );

    return elapsed >=

        getScormAssessmentTimeLimit(lesson) *
        60 *
        1000;
}


// =====================================================
// HELPER 21 — GET ASSESSMENT QUESTIONS
// =====================================================

async function getScormRuntimeQuestions(
    client,
    lessonId
) {

    const result = await client.query(
        `
        SELECT *

        FROM public.scorm_questions

        WHERE lesson_id = $1

        ORDER BY
            sort_order,
            question_id
        `,
        [lessonId]
    );

    if (!result.rows.length) {
        throw apiError(
            422,
            "Assessment does not contain any questions"
        );
    }

    return result.rows;
}


// =====================================================
// HELPER 22 — PREPARE ORDERED LEARNER QUESTIONS
// =====================================================

function buildScormRuntimeQuestions(
    questions,
    assessment
) {

    const questionMap = new Map(

        questions.map(question => [
            question.question_id,
            question
        ])
    );

    if (
        !Array.isArray(assessment.question_order) ||

        new Set(assessment.question_order).size !==
            assessment.question_order.length
    ) {
        throw apiError(
            409,
            "Invalid saved assessment question order"
        );
    }

    return assessment.question_order.map(questionId => {

        const question = questionMap.get(questionId);

        if (!question) {
            throw apiError(
                409,
                "Assessment content has changed"
            );
        }

        const optionMap = new Map(

            question.options.map(option => [
                option.id,
                option
            ])
        );

        const savedOrder =
            assessment.answer_order?.[questionId] ??
            question.options.map(option => option.id);

        if (
            !Array.isArray(savedOrder) ||

            savedOrder.length !== optionMap.size ||

            new Set(savedOrder).size !== savedOrder.length
        ) {
            throw apiError(
                409,
                "Assessment option order is invalid"
            );
        }

        return {

            question_id:
                question.question_id,

            question_type:
                question.question_type,

            question_text:
                question.question_text,

            marks:
                Number(question.marks),

            image_asset_id:
                question.settings?.image_asset_id ?? null,

            options: savedOrder.map(optionId => {

                const option = optionMap.get(optionId);

                if (!option) {
                    throw apiError(
                        409,
                        "Assessment options have changed"
                    );
                }

                return {

                    id: option.id,

                    text: option.text,

                    ...(option.asset_id
                        ? {
                            asset_id: option.asset_id
                        }
                        : {})
                };
            })
        };
    });
}


// =====================================================
// HELPER 23 — CANCEL INACTIVE ASSESSMENT ATTEMPTS
//
// Called before starting assessments and before
// modifying assessment content.
//
// An abandoned assessment must not permanently
// prevent the author from editing its questions.
// =====================================================

async function cleanupScormInactiveAssessments(
    client,
    lessonId
) {

    await client.query(
        `
        UPDATE public.scorm_assessment_attempts aa

        SET

            status = 'cancelled',

            checked_answers = '{}'::jsonb,

            submitted_at = NOW(),

            duration_seconds = GREATEST(
                0,
                FLOOR(
                    EXTRACT(
                        EPOCH FROM NOW() - aa.started_at
                    )
                )
            )::BIGINT

        FROM public.scorm_attempts a

        JOIN public.scorm_assignments ass
            ON ass.assignment_id = a.assignment_id

        JOIN public.scorm_courses c
            ON c.course_id = a.course_id

        JOIN public.users u
            ON u.user_id = a.user_id

        JOIN public.scorm_lessons l
            ON l.course_id = c.course_id

        WHERE aa.attempt_id = a.attempt_id

        AND aa.lesson_id = l.lesson_id

        AND aa.lesson_id = $1

        AND aa.status = 'in_progress'

        AND (

            -- Assignment cancelled or inactive

            ass.status <> 'active'

            -- Training already completed

            OR a.completion_status = 'completed'

            -- Assignment expired

            OR (
                ass.due_date IS NOT NULL

                AND ass.due_date <= NOW()
            )

            -- Course deleted

            OR c.is_deleted = TRUE

            -- Learner no longer belongs to
            -- the course's company

            OR (
                c.company_id IS NOT NULL

                AND u.company_id
                    IS DISTINCT FROM c.company_id
            )

            -- =====================================
            -- SIMPLIFIED ASSESSMENT CLEANUP
            -- =====================================

            OR (
                aa.learning_session_id IS NOT NULL

                AND (

                    NOT EXISTS (

                        SELECT 1

                        FROM public.scorm_sessions sess

                        WHERE sess.session_id =
                            aa.learning_session_id

                        AND sess.status = 'active'
                    )

                    OR aa.started_at <=
                        NOW() - INTERVAL '24 hours'
                )
            )

            -- =====================================
            -- LEGACY ASSESSMENT TIMEOUT
            -- =====================================

            OR (
                aa.learning_session_id IS NULL

                AND aa.started_at +

                    make_interval(
                        mins => CASE

                            WHEN
                                l.settings->>'time_limit_minutes'
                                ~ '^[0-9]{1,4}$'

                            THEN LEAST(
                                1440,

                                GREATEST(
                                    1,

                                    (
                                        l.settings->>'time_limit_minutes'
                                    )::INTEGER
                                )
                            )

                            ELSE 1440

                        END
                    )

                    <= NOW()
            )
        )
        `,
        [lessonId]
    );
}


// =====================================================
// HELPER 24 — CALCULATE LEARNER PROGRESS
//
// Completion requirements:
//
// 1. Mandatory learning lessons.
// 2. Mandatory blocks inside those lessons.
// 3. If a mandatory lesson has no explicitly
//    mandatory blocks, all its blocks are required.
// 4. Required knowledge checks must be correct.
// 5. Required assessments must be passed.
// =====================================================

async function calculateScormRuntimeProgress(
    client,
    attempt
) {

    const lessonResult = await client.query(
        `
        SELECT
            lesson_id,
            lesson_type,
            title,
            is_mandatory

        FROM public.scorm_lessons

        WHERE course_id = $1

        ORDER BY sort_order, lesson_id
        `,
        [attempt.course_id]
    );

    const blockResult = await client.query(
        `
        SELECT
            b.block_id,
            b.lesson_id,
            b.block_type,
            b.is_mandatory

        FROM public.scorm_blocks b

        JOIN public.scorm_lessons l
            ON l.lesson_id = b.lesson_id

        WHERE l.course_id = $1

        ORDER BY b.sort_order, b.block_id
        `,
        [attempt.course_id]
    );

    const knowledgeResult = await client.query(
        `
        SELECT DISTINCT block_id

        FROM public.scorm_responses

        WHERE attempt_id = $1

        AND response_type = 'knowledge_check'

        AND result = 'correct'
        `,
        [attempt.attempt_id]
    );

    const assessmentResult = await client.query(
        `
        SELECT

            lesson_id,

            BOOL_OR(status = 'passed') AS passed,

            MAX(score_percentage)
                FILTER (
                    WHERE status IN ('passed', 'failed')
                ) AS best_score

        FROM public.scorm_assessment_attempts

        WHERE attempt_id = $1

        GROUP BY lesson_id
        `,
        [attempt.attempt_id]
    );

    const lessons = lessonResult.rows;

    const blocks = blockResult.rows;

    const completedBlocks = new Set(

        attempt.progress_data?.completed_block_ids ??
        []
    );

    const correctKnowledgeChecks = new Set(

        knowledgeResult.rows.map(row => row.block_id)
    );

    const assessments = new Map(

        assessmentResult.rows.map(row => [
            row.lesson_id,
            row
        ])
    );

    const explicitlyRequired = lessons.filter(
        lesson => lesson.is_mandatory
    );

    // Prevent empty mandatory configuration from
    // automatically completing the entire course.

    const requiredLessons = explicitlyRequired.length

        ? explicitlyRequired

        : lessons;

    let totalRequired = 0;

    let totalCompleted = 0;

    let totalRequiredAssessments = 0;

    let passedAssessments = 0;

    let assessmentScoreSum = 0;

    const pending = [];

    const completedLessonIds = [];

    for (const lesson of requiredLessons) {

        if (lesson.lesson_type === "assessment") {

            totalRequired++;

            totalRequiredAssessments++;

            const result =
                assessments.get(lesson.lesson_id);

            assessmentScoreSum += Number(
                result?.best_score ?? 0
            );

            if (result?.passed) {

                totalCompleted++;

                passedAssessments++;

                completedLessonIds.push(
                    lesson.lesson_id
                );

            } else {

                pending.push({
                    lesson_id: lesson.lesson_id,

                    lesson_title: lesson.title,

                    reason: "assessment_not_passed"
                });
            }

            continue;
        }

        const lessonBlocks = blocks.filter(
            block => block.lesson_id === lesson.lesson_id
        );

        const mandatoryBlocks = lessonBlocks.filter(
            block => block.is_mandatory
        );

        const requiredBlocks = mandatoryBlocks.length

            ? mandatoryBlocks

            : lessonBlocks;

        if (!requiredBlocks.length) {

            totalRequired++;

            pending.push({

                lesson_id: lesson.lesson_id,

                lesson_title: lesson.title,

                reason: "lesson_has_no_content"
            });

            continue;
        }

        let lessonComplete = true;

        for (const block of requiredBlocks) {

            totalRequired++;

            const complete =
                block.block_type === "knowledge_check"

                    ? correctKnowledgeChecks.has(
                        block.block_id
                    )

                    : completedBlocks.has(
                        block.block_id
                    );

            if (complete) {

                totalCompleted++;

            } else {

                lessonComplete = false;

                pending.push({

                    lesson_id: lesson.lesson_id,

                    lesson_title: lesson.title,

                    block_id: block.block_id,

                    reason:
                        block.block_type === "knowledge_check"

                            ? "knowledge_check_not_passed"

                            : "block_not_completed"
                });
            }
        }

        if (lessonComplete) {

            completedLessonIds.push(
                lesson.lesson_id
            );
        }
    }

    const progressPercentage = totalRequired

        ? Number(
            (
                totalCompleted /
                totalRequired *
                100
            ).toFixed(2)
        )

        : 0;

    const scorePercentage = totalRequiredAssessments

        ? Number(
            (
                assessmentScoreSum /
                totalRequiredAssessments
            ).toFixed(2)
        )

        : null;

    const complete =

        totalRequired > 0 &&

        totalCompleted === totalRequired;

    return {

        progress_percentage:
            progressPercentage,

        score_percentage:
            scorePercentage,

        total_required_items:
            totalRequired,

        total_completed_items:
            totalCompleted,

        total_required_assessments:
            totalRequiredAssessments,

        passed_assessments:
            passedAssessments,

        completed_lesson_ids:
            completedLessonIds,

        pending_items:
            pending,

        ready_to_complete:
            complete
    };
}


// =====================================================
// HELPER 25 — STORE SERVER-CALCULATED PROGRESS
// =====================================================

async function saveScormCalculatedProgress(
    client,
    attempt
) {

    const progress =
        await calculateScormRuntimeProgress(
            client,
            attempt
        );

    const progressData = {

        ...attempt.progress_data,

        completed_lesson_ids:
            progress.completed_lesson_ids,

        total_required_items:
            progress.total_required_items,

        total_completed_items:
            progress.total_completed_items
    };

    const updated = await client.query(
        `
        UPDATE public.scorm_attempts

        SET

            progress_percentage = $2,

            score_percentage = $3,

            progress_data = $4::jsonb,

            last_accessed_at = NOW()

        WHERE attempt_id = $1

        RETURNING *
        `,
        [
            attempt.attempt_id,

            progress.progress_percentage,

            progress.score_percentage,

            json(progressData)
        ]
    );

    return {

        attempt: updated.rows[0],

        progress
    };
}


// =====================================================
// HELPER 26 — CLOSE RUNTIME FOR CANCELLED ASSIGNMENTS
//
// Preserves all historical attempts and answers.
// =====================================================

async function closeScormAssignmentRuntime(
    client,
    assignmentIds,
    reason = "assignment_cancelled"
) {

    // =============================================
    // VALIDATE ASSIGNMENT IDS
    // =============================================

    if (!assignmentIds.length) {
        return;
    }

    // =============================================
    // CLOSE ACTIVE LEARNING SESSIONS
    // =============================================

    await client.query(
        `
        UPDATE public.scorm_sessions s

        SET

            status = 'ended',

            ended_at = NOW(),

            exit_reason = $2

        FROM public.scorm_attempts a

        WHERE a.attempt_id = s.attempt_id

        AND a.assignment_id = ANY($1::uuid[])

        AND s.status = 'active'
        `,
        [
            assignmentIds,

            reason
        ]
    );

    // =============================================
    // CANCEL UNFINISHED ASSESSMENT ATTEMPTS
    // =============================================

    await client.query(
        `
        UPDATE public.scorm_assessment_attempts aa

        SET

            status = 'cancelled',

            checked_answers = '{}'::jsonb,

            submitted_at = NOW(),

            duration_seconds = GREATEST(
                0,

                FLOOR(
                    EXTRACT(
                        EPOCH FROM NOW() - aa.started_at
                    )
                )
            )::BIGINT

        FROM public.scorm_attempts a

        WHERE a.attempt_id = aa.attempt_id

        AND a.assignment_id = ANY($1::uuid[])

        AND aa.status = 'in_progress'
        `,
        [assignmentIds]
    );
}


// =====================================================
// END OF LEARNER RUNTIME COMMON HELPERS
// =====================================================










// =====================================================
// SECTION 12 — SCORM ANALYTICS
// COMMON HELPERS
// =====================================================


// =====================================================
// CONFIGURATION
// =====================================================

const SCORM_ANALYTICS_GROUPS = [
    "course",
    "company",
    "ship"
];

const SCORM_ANALYTICS_COMPLETION_STATUSES = [
    "not_started",
    "incomplete",
    "completed"
];

const SCORM_ANALYTICS_SUCCESS_STATUSES = [
    "unknown",
    "passed",
    "failed"
];

const SCORM_ANALYTICS_MAX_LIMIT = 100;


// =====================================================
// HELPER 1 — VALIDATE ANALYTICS DATE
//
// Accepted format: YYYY-MM-DD
// Date filters use UTC calendar boundaries.
// =====================================================

function validateScormAnalyticsDate(value, field) {

    if (
        typeof value !== "string" ||

        !/^\d{4}-\d{2}-\d{2}$/.test(value) ||

        value.startsWith("0000")
    ) {
        throw apiError(
            400,
            `${field} must be in YYYY-MM-DD format`
        );
    }

    const date = new Date(
        `${value}T00:00:00.000Z`
    );

    if (
        Number.isNaN(date.getTime()) ||

        date.toISOString().slice(0, 10) !== value
    ) {
        throw apiError(
            400,
            `Invalid ${field}`
        );
    }

    return value;
}


// =====================================================
// HELPER 2 — VALIDATE INTEGER QUERY PARAMETERS
// =====================================================

function getScormAnalyticsInteger(
    value,
    field,
    maximum = 2147483647
) {

    if (
        typeof value !== "string" ||

        !/^[0-9]+$/.test(value)
    ) {
        throw apiError(
            400,
            `Invalid ${field}`
        );
    }

    const number = Number(value);

    if (
        !Number.isSafeInteger(number) ||

        number <= 0 ||

        number > maximum
    ) {
        throw apiError(
            400,
            `Invalid ${field}`
        );
    }

    return number;
}


// =====================================================
// HELPER 3 — VALIDATE ANALYTICS PAGINATION
// =====================================================

function getScormAnalyticsPagination(query) {

    const page = getScormAnalyticsInteger(
        query.page ?? "1",
        "page"
    );

    const limit = getScormAnalyticsInteger(
        query.limit ?? "20",
        "limit",
        SCORM_ANALYTICS_MAX_LIMIT
    );

    const offset = (page - 1) * limit;

    if (!Number.isSafeInteger(offset)) {

        throw apiError(
            400,
            "Invalid pagination offset"
        );
    }

    return {
        page,
        limit,
        offset
    };
}


// =====================================================
// HELPER 4 — BUILD ANALYTICS FILTERS
//
// Supported filters:
//
// company_id
// ship_id
// user_id
// course_id
// assignment_type
// status
// completion_status
// success_status
// start_date
// end_date
// search
// include_deleted
// group_by
// page
// limit
// =====================================================

function getScormAnalyticsFilters(
    actor,
    query,
    allowGrouping = false
) {

    const allowedFields = [

        "company_id",

        "ship_id",

        "user_id",

        "course_id",

        "assignment_type",

        "status",

        "completion_status",

        "success_status",

        "start_date",

        "end_date",

        "search",

        "include_deleted",

        "page",

        "limit"
    ];

    if (allowGrouping) {

        allowedFields.push("group_by");
    }

    rejectUnknownFields(
        query,
        allowedFields
    );

    const params = [];

    // =============================================
    // BASE AUTHORIZATION SCOPE
    // =============================================

    const conditions = [

        `(${addScormAssignmentScope(
            actor,
            params,
            "a"
        )})`
    ];

    // Filters that depend on derived attempt data.

    const resultConditions = [];

    const addParam = value => {

        params.push(value);

        return `$${params.length}`;
    };

    const addCondition = (column, value) => {

        conditions.push(
            `${column} = ${addParam(value)}`
        );
    };

    // =============================================
    // COMPANY FILTER
    // =============================================

    if (query.company_id !== undefined) {

        addCondition(
            "a.company_id",

            validateUUID(
                query.company_id,
                "company_id"
            )
        );
    }

    // =============================================
    // SHIP FILTER
    // =============================================

    if (query.ship_id !== undefined) {

        addCondition(
            "a.ship_id",

            getScormAnalyticsInteger(
                query.ship_id,
                "ship_id"
            )
        );
    }

    // =============================================
    // INDIVIDUAL LEARNER FILTER
    // =============================================

    if (query.user_id !== undefined) {

        addCondition(
            "a.user_id",

            getScormAnalyticsInteger(
                query.user_id,
                "user_id"
            )
        );
    }

    // =============================================
    // COURSE FILTER
    // =============================================

    if (query.course_id !== undefined) {

        addCondition(
            "a.course_id",

            validateUUID(
                query.course_id,
                "course_id"
            )
        );
    }

    // =============================================
    // ASSIGNMENT TYPE FILTER
    // =============================================

    if (query.assignment_type !== undefined) {

        if (
            !SCORM_ASSIGNMENT_TYPES.includes(
                query.assignment_type
            )
        ) {

            throw apiError(
                400,
                "Invalid assignment_type"
            );
        }

        addCondition(
            "a.assignment_type",

            query.assignment_type
        );
    }

    // =============================================
    // ASSIGNMENT STATUS FILTER
    //
    // Uses effective_status to include assignments
    // whose due date has passed.
    // =============================================

    if (
        query.status !== undefined &&

        query.status !== "all"
    ) {

        if (
            !SCORM_ASSIGNMENT_STATUSES.includes(
                query.status
            )
        ) {

            throw apiError(
                400,
                "Invalid assignment status"
            );
        }

        resultConditions.push(
            `r.effective_status = ${addParam(query.status)}`
        );
    }

    // =============================================
    // COMPLETION STATUS FILTER
    // =============================================

    if (
        query.completion_status !== undefined &&

        query.completion_status !== "all"
    ) {

        if (
            !SCORM_ANALYTICS_COMPLETION_STATUSES.includes(
                query.completion_status
            )
        ) {

            throw apiError(
                400,
                "Invalid completion_status"
            );
        }

        resultConditions.push(
            `r.completion_status = ${addParam(
                query.completion_status
            )}`
        );
    }

    // =============================================
    // SUCCESS STATUS FILTER
    // =============================================

    if (
        query.success_status !== undefined &&

        query.success_status !== "all"
    ) {

        if (
            !SCORM_ANALYTICS_SUCCESS_STATUSES.includes(
                query.success_status
            )
        ) {

            throw apiError(
                400,
                "Invalid success_status"
            );
        }

        resultConditions.push(
            `r.success_status = ${addParam(
                query.success_status
            )}`
        );
    }

    // =============================================
    // DATE FILTERS
    //
    // Uses assignment date, not completion date.
    //
    // Both start_date and end_date are inclusive.
    // =============================================

    const startDate = query.start_date !== undefined

        ? validateScormAnalyticsDate(
            query.start_date,
            "start_date"
        )

        : null;

    const endDate = query.end_date !== undefined

        ? validateScormAnalyticsDate(
            query.end_date,
            "end_date"
        )

        : null;

    if (
        startDate &&
        endDate &&
        startDate > endDate
    ) {

        throw apiError(
            400,
            "start_date cannot be after end_date"
        );
    }

    if (startDate) {

        const parameter = addParam(startDate);

        conditions.push(`
            a.assigned_at >= (
                ${parameter}::date::timestamp
                AT TIME ZONE 'UTC'
            )
        `);
    }

    if (endDate) {

        const parameter = addParam(endDate);

        conditions.push(`
            a.assigned_at < (
                (${parameter}::date + 1)::timestamp
                AT TIME ZONE 'UTC'
            )
        `);
    }

    // =============================================
    // INCLUDE SOFT-DELETED TRAINING
    //
    // Default: retain historical analytics.
    // =============================================

    if (
        query.include_deleted !== undefined &&

        !["true", "false"].includes(
            query.include_deleted
        )
    ) {

        throw apiError(
            400,
            "include_deleted must be true or false"
        );
    }

    if (query.include_deleted === "false") {

        conditions.push(
            "c.is_deleted = FALSE"
        );
    }

    // =============================================
    // SEARCH FILTER
    // =============================================

    if (query.search !== undefined) {

        const search = validateText(
            query.search,
            "search",
            150
        );

        const parameter = addParam(
            `%${search}%`
        );

        conditions.push(`
            (
                u.full_name ILIKE ${parameter}

                OR c.title ILIKE ${parameter}

                OR co.company_name ILIKE ${parameter}

                OR s.ship_name ILIKE ${parameter}
            )
        `);
    }

    // =============================================
    // GROUPING
    // =============================================

    const groupBy = allowGrouping

        ? query.group_by ?? "course"

        : null;

    if (
        allowGrouping &&

        !SCORM_ANALYTICS_GROUPS.includes(groupBy)
    ) {

        throw apiError(
            400,
            "group_by must be course, company or ship"
        );
    }

    return {

        params,

        whereClause: `
            WHERE ${conditions.join(" AND ")}
        `,

        resultWhereClause: resultConditions.length

            ? `WHERE ${resultConditions.join(" AND ")}`

            : "",

        groupBy,

        dateBasis: "assigned_at",

        startDate,

        endDate,

        ...getScormAnalyticsPagination(query)
    };
}


// =====================================================
// HELPER 5 — BUILD COMMON SCORM ANALYTICS QUERY
//
// One record per assignment.
// Retrieves the latest training attempt.
// Aggregates assessment attempt statistics.
// Prevents duplicate assignment counts.
// =====================================================

function buildScormAnalyticsCTE(filters) {

    return `
        WITH assignment_rows AS (

            SELECT

                -- ASSIGNMENT INFORMATION
                a.assignment_id,
                a.course_id,
                a.user_id,
                a.company_id,
                a.ship_id,
                a.assignment_type,
                a.batch_id,
                a.assigned_by,
                a.assigned_at,
                a.due_date,

                a.completed_at AS assignment_completed_at,

                a.status AS assignment_status,

                -- EFFECTIVE ASSIGNMENT STATUS

                CASE

                    WHEN a.status = 'active'

                    AND a.due_date IS NOT NULL

                    AND a.due_date <= CURRENT_TIMESTAMP

                    THEN 'expired'

                    ELSE a.status

                END AS effective_status,

                -- COURSE INFORMATION

                c.title AS course_title,

                c.category,

                c.estimated_duration_minutes,

                c.is_deleted AS course_deleted,

                -- LEARNER INFORMATION

                u.full_name AS learner_name,

                co.company_name,

                s.ship_name,

                author.full_name AS assigned_by_name,

                -- LATEST TRAINING ATTEMPT

                latest.attempt_id,

                latest.attempt_number,

                COALESCE(
                    latest.completion_status,
                    'not_started'
                ) AS completion_status,

                COALESCE(
                    latest.success_status,
                    'unknown'
                ) AS success_status,

                COALESCE(
                    latest.progress_percentage,
                    0
                ) AS progress_percentage,

                latest.score_percentage,

                COALESCE(
                    latest.total_time_seconds,
                    0
                ) AS total_time_seconds,

                -- LEARNING TIMESTAMPS

                latest.started_at,

                latest.last_accessed_at,

                latest.completed_at AS attempt_completed_at,

                -- SAVED BOOKMARK

                latest.last_lesson_id,

                latest.last_block_id,

                -- TRAINING STARTED FLAG

                (
                    latest.attempt_id IS NOT NULL

                    AND (

                        latest.started_at IS NOT NULL

                        OR latest.completion_status
                            <> 'not_started'
                    )

                ) AS has_started,

                -- ASSESSMENT STATISTICS

                COALESCE(
                    assessment_stats.total_attempts,
                    0
                ) AS assessment_attempts,

                COALESCE(
                    assessment_stats.passed_attempts,
                    0
                ) AS assessment_passed_attempts,

                COALESCE(
                    assessment_stats.failed_attempts,
                    0
                ) AS assessment_failed_attempts,

                COALESCE(
                    assessment_stats.active_attempts,
                    0
                ) AS assessment_in_progress_attempts,

                COALESCE(
                    assessment_stats.cancelled_attempts,
                    0
                ) AS assessment_cancelled_attempts

            -- BASE ASSIGNMENT TABLE

            FROM public.scorm_assignments a

            -- COURSE DETAILS

            JOIN public.scorm_courses c
                ON c.course_id = a.course_id

            -- LEARNER DETAILS

            JOIN public.users u
                ON u.user_id = a.user_id

            -- COMPANY DETAILS

            LEFT JOIN public.company co
                ON co.company_id = a.company_id

            -- SHIP DETAILS

            LEFT JOIN public.ships s
                ON s.ship_id = a.ship_id

            -- ASSIGNED BY USER DETAILS

            LEFT JOIN public.users author
                ON author.user_id = a.assigned_by

            -- RETRIEVE LATEST TRAINING ATTEMPT

            LEFT JOIN LATERAL (

                SELECT

                    attempt_id,

                    attempt_number,

                    completion_status,

                    success_status,

                    progress_percentage,

                    score_percentage,

                    total_time_seconds,

                    started_at,

                    last_accessed_at,

                    completed_at,

                    last_lesson_id,

                    last_block_id

                FROM public.scorm_attempts

                WHERE assignment_id = a.assignment_id

                ORDER BY attempt_number DESC

                LIMIT 1

            ) latest ON TRUE

            -- AGGREGATE ASSESSMENT ATTEMPTS

            LEFT JOIN LATERAL (

                SELECT

                    COUNT(*) AS total_attempts,

                    COUNT(*) FILTER (
                        WHERE status = 'passed'
                    ) AS passed_attempts,

                    COUNT(*) FILTER (
                        WHERE status = 'failed'
                    ) AS failed_attempts,

                    COUNT(*) FILTER (
                        WHERE status = 'in_progress'
                    ) AS active_attempts,

                    COUNT(*) FILTER (
                        WHERE status = 'cancelled'
                    ) AS cancelled_attempts

                FROM public.scorm_assessment_attempts

                WHERE attempt_id = latest.attempt_id

            ) assessment_stats ON TRUE

            -- AUTHORIZATION AND BASE FILTERS

            ${filters.whereClause}
        ),

        -- FINAL FILTERED ANALYTICS DATASET

        analytics_rows AS MATERIALIZED (

            SELECT r.*

            FROM assignment_rows r

            ${filters.resultWhereClause}
        )
    `;
}


// =====================================================
// HELPER 6 — COMMON ANALYTICS AGGREGATION
//
// Used for:
// - Overall training statistics
// - Course-wise statistics
// - Company-wise statistics
// - Ship-wise statistics
// =====================================================

const SCORM_ANALYTICS_AGGREGATE_SQL = `

    COUNT(*) AS total_assignments,

    COUNT(DISTINCT user_id) AS total_learners,

    COUNT(DISTINCT course_id) AS total_courses,

    COUNT(DISTINCT company_id) AS total_companies,

    COUNT(DISTINCT ship_id) AS total_ships,

    -- =============================================
    -- ASSIGNMENT STATISTICS
    -- =============================================

    COUNT(*) FILTER (

        WHERE effective_status = 'active'

    ) AS active_assignments,

    COUNT(*) FILTER (

        WHERE effective_status = 'completed'

    ) AS completed_assignments,

    COUNT(*) FILTER (

        WHERE effective_status = 'cancelled'

    ) AS cancelled_assignments,

    COUNT(*) FILTER (

        WHERE effective_status = 'expired'

    ) AS expired_assignments,

    -- Active assignments awaiting completion.

    COUNT(*) FILTER (

        WHERE effective_status = 'active'

        AND completion_status <> 'completed'

    ) AS pending_assignments,

    -- =============================================
    -- TRAINING PROGRESS
    -- =============================================

    COUNT(*) FILTER (

        WHERE has_started

    ) AS started_training,

    COUNT(*) FILTER (

        WHERE NOT has_started

    ) AS not_started_training,

    COUNT(*) FILTER (

        WHERE effective_status = 'active'

        AND has_started

        AND completion_status = 'incomplete'

    ) AS in_progress_training,

    COUNT(*) FILTER (

        WHERE completion_status = 'completed'

    ) AS completed_training,

    -- Exclude cancelled assignments from the
    -- completion-rate denominator.

    ROUND(

        100.0 *

        COUNT(*) FILTER (

            WHERE effective_status = 'completed'
        )

        /

        NULLIF(

            COUNT(*) FILTER (

                WHERE effective_status <> 'cancelled'
            ),

            0
        ),

        2

    ) AS completion_rate,

    ROUND(

        AVG(progress_percentage)::NUMERIC,

        2

    ) AS average_progress_percentage,

    -- =============================================
    -- TRAINING SUCCESS STATISTICS
    -- =============================================

    COUNT(*) FILTER (

        WHERE success_status = 'passed'

    ) AS passed_training,

    COUNT(*) FILTER (

        WHERE success_status = 'failed'

    ) AS failed_training,

    COUNT(*) FILTER (

        WHERE success_status = 'unknown'

    ) AS unknown_training_results,

    ROUND(

        100.0 *

        COUNT(*) FILTER (

            WHERE success_status = 'passed'
        )

        /

        NULLIF(

            COUNT(*) FILTER (

                WHERE success_status IN (
                    'passed',
                    'failed'
                )
            ),

            0
        ),

        2

    ) AS training_pass_rate,

    -- =============================================
    -- ASSESSMENT STATISTICS
    -- =============================================

    COALESCE(

        SUM(assessment_attempts),

        0

    ) AS total_assessment_attempts,

    COALESCE(

        SUM(assessment_passed_attempts),

        0

    ) AS passed_assessment_attempts,

    COALESCE(

        SUM(assessment_failed_attempts),

        0

    ) AS failed_assessment_attempts,

    COALESCE(

        SUM(assessment_in_progress_attempts),

        0

    ) AS in_progress_assessment_attempts,

    COALESCE(

        SUM(assessment_cancelled_attempts),

        0

    ) AS cancelled_assessment_attempts,

    COUNT(DISTINCT user_id) FILTER (

        WHERE assessment_passed_attempts > 0

    ) AS learners_with_passed_assessments,

    COUNT(DISTINCT user_id) FILTER (

        WHERE assessment_failed_attempts > 0

    ) AS learners_with_failed_assessments,

    -- Passed assessments divided by submitted
    -- assessments. Cancelled and open attempts
    -- are excluded.

    ROUND(

        100.0 *

        SUM(assessment_passed_attempts)

        /

        NULLIF(

            SUM(

                assessment_passed_attempts +

                assessment_failed_attempts
            ),

            0
        ),

        2

    ) AS assessment_pass_rate,

    -- Exclude learners who have not yet submitted
    -- any assessment.

    ROUND(

        AVG(score_percentage) FILTER (

            WHERE (

                assessment_passed_attempts +

                assessment_failed_attempts

            ) > 0

        )::NUMERIC,

        2

    ) AS average_score_percentage,

    -- =============================================
    -- LEARNING ENGAGEMENT
    -- =============================================

    COALESCE(

        SUM(total_time_seconds),

        0

    ) AS total_learning_time_seconds,

    ROUND(

        COALESCE(

            SUM(total_time_seconds),

            0

        )::NUMERIC / 3600,

        2

    ) AS total_learning_hours,

    ROUND(

        AVG(total_time_seconds) FILTER (

            WHERE has_started

        )::NUMERIC,

        2

    ) AS average_learning_time_seconds,

    ROUND(

        (

            AVG(total_time_seconds) FILTER (

                WHERE has_started
            )

        )::NUMERIC / 60,

        2

    ) AS average_learning_time_minutes
`;


// =====================================================
// HELPER 7 — GET ANALYTICS GROUPING CONFIGURATION
//
// SQL expressions are selected from a fixed
// allowlist. User input never becomes raw SQL.
// =====================================================

function getScormAnalyticsGroupConfig(groupBy) {

    const groups = {

        course: {

            select: `
                course_id AS group_id,

                course_title AS group_name,

                category,

                course_deleted
            `,

            groupBy: `
                course_id,

                course_title,

                category,

                course_deleted
            `
        },

        company: {

            select: `
                company_id AS group_id,

                COALESCE(
                    company_name,
                    'Unassigned company'
                ) AS group_name
            `,

            groupBy: `
                company_id,

                company_name
            `
        },

        ship: {

            select: `
                ship_id AS group_id,

                COALESCE(
                    ship_name,
                    'Unassigned ship'
                ) AS group_name,

                company_id,

                company_name
            `,

            groupBy: `
                ship_id,

                ship_name,

                company_id,

                company_name
            `
        }
    };

    if (
        !SCORM_ANALYTICS_GROUPS.includes(groupBy)
    ) {

        throw apiError(
            400,
            "Unsupported analytics grouping"
        );
    }

    return groups[groupBy];
}


// =====================================================
// END OF SCORM ANALYTICS HELPERS
// =====================================================











// =====================================================
// 1. CREATE SCORM COURSE
// POST /courses
// =====================================================

export const createScormCourse = async (req, res) => {
    try {
        const actor = getActor(req);

        const body = validateBody(req.body);

        rejectUnknownFields(
            body,
            [...EDITABLE_FIELDS, "company_id"]
        );

        // Determine company ownership.

        const companyId = resolveCompany(
            actor,
            body
        );

        // Validate course information.

        const data = getCourseMetadata(
            body,
            true
        );

        const course = await withTransaction(
            async client => {

                // Validate company.

                await validateCompany(
                    client,
                    companyId
                );

                // Validate optional cover image.

                await validateCoverAsset(
                    client,
                    data.cover_asset_id,
                    companyId
                );

                // Create only the course record.

                return insertCourse(
                    client,
                    data,
                    companyId,
                    actor.userId
                );
            }
        );

        return res.status(201).json({
            success: true,
            message: "SCORM training created successfully",

            data: {
                course
            }
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "create SCORM training"
        );
    }
};

// =====================================================
// 2. GET ALL SCORM COURSES
// GET /courses
// =====================================================

export const getScormCourses = async (req, res) => {
    try {
        const actor = getActor(req);

        const {
            search,
            category,
            company_id
        } = req.query;

        // PAGINATION

        const page = Number(
            req.query.page ?? 1
        );

        const limit = Number(
            req.query.limit ?? 20
        );

        if (
            !Number.isSafeInteger(page) ||
            page < 1 ||
            !Number.isInteger(limit) ||
            limit < 1 ||
            limit > 100 ||
            !Number.isSafeInteger(
                (page - 1) * limit
            )
        ) {
            throw apiError(
                400,
                "Invalid pagination parameters"
            );
        }

        // Reject old lifecycle filter.

        if (has(req.query, "status")) {
            throw apiError(
                400,
                "Training status filter is no longer supported"
            );
        }

        const params = [];

        const conditions = [
            "c.is_deleted = FALSE",
            addCourseScope(actor, params)
        ];

        // SEARCH FILTER

        if (search) {
            const keyword = validateText(
                search,
                "search",
                255
            );

            params.push(`%${keyword}%`);

            const p = `$${params.length}`;

            conditions.push(
                `
                (
                    c.title ILIKE ${p}
                    OR c.description ILIKE ${p}
                    OR c.category ILIKE ${p}
                )
                `
            );
        }

        // CATEGORY FILTER

        if (category) {
            params.push(
                validateText(
                    category,
                    "category",
                    150
                )
            );

            conditions.push(
                `c.category = $${params.length}`
            );
        }

        // COMPANY FILTER

        if (company_id) {
            if (actor.roleId !== SUPERADMIN) {
                throw apiError(
                    403,
                    "Company filter is restricted to superadmin"
                );
            }

            params.push(
                validateUUID(
                    company_id,
                    "company_id"
                )
            );

            conditions.push(
                `c.company_id = $${params.length}`
            );
        }

        // BUILD WHERE CLAUSE

        const whereClause =
            `WHERE ${conditions.join(" AND ")}`;

        // GET TOTAL COURSE COUNT

        const countResult = await db.query(
            `
            SELECT COUNT(*)::INTEGER AS total

            FROM public.scorm_courses c

            ${whereClause}
            `,
            params
        );

        const total =
            countResult.rows[0].total;

        // GET PAGINATED COURSE RECORDS

        const result = await db.query(
            `
            ${COURSE_SUMMARY_SQL}

            ${whereClause}

            ORDER BY
                c.updated_at DESC,
                c.course_id

            LIMIT $${params.length + 1}

            OFFSET $${params.length + 2}
            `,
            [
                ...params,
                limit,
                (page - 1) * limit
            ]
        );

        return res.status(200).json({
            success: true,

            message: "SCORM training retrieved successfully",

            count: result.rows.length,

            total,

            page,

            limit,

            total_pages: Math.ceil(total / limit),

            data: result.rows
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "retrieve SCORM training"
        );
    }
};

async function attachScormLearnerCoverUrls(rows) {

    const ids = [
        ...new Set(
            rows
                .filter(row => row.cover_asset_id)
                .map(row => row.course_id)
        )
    ];

    // Courses without a cover image.

    if (!ids.length) {
        return rows.map(row => ({
            ...row,
            cover_url: null
        }));
    }

    // Retrieve authorized course cover assets.

    const result = await db.query(
        `
        SELECT
            c.course_id,
            a.*

        FROM public.scorm_courses c

        JOIN public.scorm_assets a
            ON a.asset_id = c.cover_asset_id

        WHERE c.course_id = ANY($1::uuid[])

        AND c.is_deleted = FALSE

        AND a.status = 'ready'

        AND a.asset_type = 'image'

        AND (
            a.company_id IS NULL
            OR a.company_id = c.company_id
        )
        `,
        [ids]
    );

    const urls = new Map();

    // Generate signed URLs in parallel.

    await Promise.all(
        result.rows.map(async asset => {

            try {

                const signed =
                    await generateScormAssetViewUrl(asset);

                urls.set(
                    asset.course_id,
                    signed.viewUrl
                );

            } catch (error) {

                console.warn(
                    "[SCORM] Cover image signing failed",
                    asset.course_id,
                    error.message
                );
            }
        })
    );

    // Attach signed URL to each course.

    return rows.map(row => ({
        ...row,

        cover_url:
            urls.get(row.course_id) ?? null
    }));
}
export const getAvailableScormCourses = async (req, res) => {
    try {
        const actor = await getScormAssignmentActor(
            req,
            false
        );

        const params = [];

        const scope = addScormCourseReadScope(
            actor,
            params
        );

        params.push(actor.companyId);

        const companyParam = `$${params.length}`;

        const result = await db.query(
            `
            SELECT
                c.course_id,
                c.company_id,
                c.title,
                c.description,
                c.category,
                c.learning_objectives,
                c.target_audience,
                c.ship_types,
                c.language,
                c.estimated_duration_minutes,
                c.cover_asset_id,
                c.created_at,
                c.updated_at,

                CASE
                    WHEN c.company_id IS NULL
                    THEN 'global'
                    ELSE 'company'
                END AS course_scope,

                (
                    c.company_id IS NULL
                    OR c.company_id IS NOT DISTINCT FROM
                        ${companyParam}::uuid
                ) AS can_start

            FROM public.scorm_courses c

            WHERE c.is_deleted = FALSE
            AND ${scope}

            ORDER BY
                c.updated_at DESC,
                c.course_id
            `,
            params
        );

        res.set("Cache-Control", "no-store");

        return res.status(200).json({
            success: true,

            message:
                "Available training retrieved successfully",

            count: result.rows.length,

            data: await attachScormLearnerCoverUrls(
                result.rows
            )
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "retrieve available SCORM training"
        );
    }
};
// =====================================================
// 3. GET SCORM COURSE BY ID
// GET /courses/:courseId
// =====================================================

export const getScormCourseById = async (req, res) => {
    try {
        const actor = getActor(req);

        const courseId = validateUUID(
            req.params.courseId,
            "course ID"
        );

        const params = [courseId];

        const scope = addCourseScope(
            actor,
            params
        );

        // Retrieve the complete training structure.

        const result = await db.query(
            `
            ${COURSE_DETAIL_SQL}

            WHERE c.course_id = $1

            AND c.is_deleted = FALSE

            AND ${scope}
            `,
            params
        );

        if (!result.rows.length) {
            throw apiError(
                404,
                "SCORM training not found"
            );
        }

        const data = result.rows[0];

        // Calculate training summary.

        const summary = buildCourseSummary(
            data.lessons,
            data.packages
        );

        return res.status(200).json({
            success: true,

            message: "SCORM training retrieved successfully",

            data: {
                ...data,

                ...summary,

                summary
            }
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "retrieve SCORM training details"
        );
    }
};

// =====================================================
// 4. UPDATE SCORM COURSE
// PATCH /courses/:courseId
// =====================================================

export const updateScormCourse = async (req, res) => {
    try {
        const actor = getActor(req);

        const courseId = validateUUID(
            req.params.courseId,
            "course ID"
        );

        const body = validateBody(req.body);

        // Prevent modification of protected fields.

        rejectUnknownFields(
            body,
            EDITABLE_FIELDS
        );

        const data = getCourseMetadata(body);

        if (!Object.keys(data).length) {
            throw apiError(
                400,
                "No editable fields provided"
            );
        }

        const course = await withTransaction(
            async client => {

                // STEP 1: Retrieve authorized course.

                const current = await lockCourse(
                    client,
                    actor,
                    courseId
                );

                // STEP 2: Validate cover image
                // if it is being modified.

                if (has(data, "cover_asset_id")) {
                    await validateCoverAsset(
                        client,
                        data.cover_asset_id,
                        current.company_id
                    );
                }

                // STEP 3: Build dynamic update query.

                const params = [];

                const fields = [];

                for (
                    const [key, value]
                    of Object.entries(data)
                ) {
                    const isJson =
                        JSON_FIELDS.has(key);

                    params.push(
                        isJson
                            ? json(value)
                            : value
                    );

                    fields.push(
                        `${key} = $${params.length}` +
                        (isJson ? "::jsonb" : "")
                    );
                }

                // STEP 4: Update modification information.

                params.push(actor.userId);

                fields.push(
                    `updated_by = $${params.length}`,
                    "updated_at = NOW()"
                );

                params.push(courseId);

                // STEP 5: Update the original course.

                const result = await client.query(
                    `
                    UPDATE public.scorm_courses

                    SET ${fields.join(", ")}

                    WHERE course_id = $${params.length}

                    AND is_deleted = FALSE

                    RETURNING *
                    `,
                    params
                );

                if (!result.rows.length) {
                    throw apiError(
                        404,
                        "SCORM training not found"
                    );
                }

                return result.rows[0];
            }
        );

        return res.status(200).json({
            success: true,

            message: "SCORM training updated successfully",

            data: {
                course
            }
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "update SCORM training"
        );
    }
};

// =====================================================
// 5. DUPLICATE SCORM COURSE
// POST /courses/:courseId/duplicate
// =====================================================

export const duplicateScormCourse = async (req, res) => {
    try {
        const actor = getActor(req);

        const courseId = validateUUID(
            req.params.courseId,
            "course ID"
        );

        const body = validateBody(
            req.body ?? {}
        );

        // Only a custom title is accepted.

        rejectUnknownFields(
            body,
            ["title"]
        );

        const requestedTitle = has(body, "title")
            ? validateText(
                body.title,
                "title",
                255
            )
            : null;

        const result = await withTransaction(
            async client => {

                // STEP 1: Retrieve original course.

                const source = await lockCourse(
                    client,
                    actor,
                    courseId
                );

                await validateCompany(
                    client,
                    source.company_id
                );

                // STEP 2: Retrieve original lessons.

                const {
                    rows: lessons
                } = await client.query(
                    `
                    SELECT *

                    FROM public.scorm_lessons

                    WHERE course_id = $1

                    ORDER BY sort_order
                    `,
                    [courseId]
                );

                // STEP 3: Retrieve original content blocks.

                const {
                    rows: blocks
                } = await client.query(
                    `
                    SELECT b.*

                    FROM public.scorm_blocks b

                    JOIN public.scorm_lessons l
                        ON l.lesson_id = b.lesson_id

                    WHERE l.course_id = $1

                    ORDER BY
                        l.sort_order,
                        b.sort_order
                    `,
                    [courseId]
                );

                // STEP 4: Retrieve assessment questions.

                const {
                    rows: questions
                } = await client.query(
                    `
                    SELECT q.*

                    FROM public.scorm_questions q

                    JOIN public.scorm_lessons l
                        ON l.lesson_id = q.lesson_id

                    WHERE l.course_id = $1

                    ORDER BY
                        l.sort_order,
                        q.sort_order
                    `,
                    [courseId]
                );

                // STEP 5: Retrieve media relationships.

                const {
                    rows: blockAssets
                } = await client.query(
                    `
                    SELECT ba.*

                    FROM public.scorm_block_assets ba

                    JOIN public.scorm_blocks b
                        ON b.block_id = ba.block_id

                    JOIN public.scorm_lessons l
                        ON l.lesson_id = b.lesson_id

                    WHERE l.course_id = $1
                    `,
                    [courseId]
                );

                // STEP 6: Validate cover image and assets.

                await validateCoverAsset(
                    client,
                    source.cover_asset_id,
                    source.company_id
                );

                await validateAssets(
                    client,

                    blockAssets.map(
                        asset => asset.asset_id
                    ),

                    source.company_id
                );

                // STEP 7: Generate new course ID.

                const newCourseId = randomUUID();

                // STEP 8: Generate replacement identifiers.

                const idMap = new Map([
                    [
                        source.course_id,
                        newCourseId
                    ]
                ]);

                for (const lesson of lessons) {
                    idMap.set(
                        lesson.lesson_id,
                        randomUUID()
                    );
                }

                for (const block of blocks) {
                    idMap.set(
                        block.block_id,
                        randomUUID()
                    );
                }

                for (const question of questions) {
                    idMap.set(
                        question.question_id,
                        randomUUID()
                    );
                }

                for (const asset of blockAssets) {
                    idMap.set(
                        asset.block_asset_id,
                        randomUUID()
                    );
                }

                // Helper to remap JSONB content.

                const copyJson = value =>
                    json(
                        remapReferences(
                            value,
                            idMap
                        )
                    );

                // STEP 9: Determine duplicated title.

                const newTitle =
                    requestedTitle ??
                    `${Array.from(source.title)
                        .slice(0, 248)
                        .join("")} (Copy)`;

                // STEP 10: Create new independent course.

                const course = await insertCourse(
                    client,

                    {
                        ...source,

                        title: newTitle,

                        theme_config:
                            remapReferences(
                                source.theme_config,
                                idMap
                            ),

                        navigation_config:
                            remapReferences(
                                source.navigation_config,
                                idMap
                            ),

                        completion_config:
                            remapReferences(
                                source.completion_config,
                                idMap
                            )
                    },

                    source.company_id,

                    actor.userId,

                    newCourseId
                );

                // STEP 11: Copy lessons.

                for (const lesson of lessons) {
                    await client.query(
                        `
                        INSERT INTO public.scorm_lessons (
                            lesson_id,
                            course_id,
                            title,
                            description,
                            lesson_type,
                            sort_order,
                            settings,
                            estimated_duration_minutes,
                            is_mandatory
                        )
                        VALUES (
                            $1,
                            $2,
                            $3,
                            $4,
                            $5,
                            $6,
                            $7::jsonb,
                            $8,
                            $9
                        )
                        `,
                        [
                            idMap.get(lesson.lesson_id),

                            newCourseId,

                            lesson.title,

                            lesson.description,

                            lesson.lesson_type,

                            lesson.sort_order,

                            copyJson(lesson.settings),

                            lesson.estimated_duration_minutes,

                            lesson.is_mandatory
                        ]
                    );
                }

                // STEP 12: Copy content blocks.

                for (const block of blocks) {
                    await client.query(
                        `
                        INSERT INTO public.scorm_blocks (
                            block_id,
                            lesson_id,
                            block_type,
                            block_variant,
                            schema_version,
                            sort_order,
                            content,
                            settings,
                            styles,
                            is_mandatory
                        )
                        VALUES (
                            $1,
                            $2,
                            $3,
                            $4,
                            $5,
                            $6,
                            $7::jsonb,
                            $8::jsonb,
                            $9::jsonb,
                            $10
                        )
                        `,
                        [
                            idMap.get(block.block_id),

                            idMap.get(block.lesson_id),

                            block.block_type,

                            block.block_variant,

                            block.schema_version,

                            block.sort_order,

                            copyJson(block.content),

                            copyJson(block.settings),

                            copyJson(block.styles),

                            block.is_mandatory
                        ]
                    );
                }

                // STEP 13: Copy assessment questions.

                for (const question of questions) {
                    await client.query(
                        `
                        INSERT INTO public.scorm_questions (
                            question_id,
                            lesson_id,
                            question_type,
                            question_text,
                            options,
                            correct_answer,
                            correct_feedback,
                            incorrect_feedback,
                            marks,
                            sort_order,
                            settings
                        )
                        VALUES (
                            $1,
                            $2,
                            $3,
                            $4,
                            $5::jsonb,
                            $6::jsonb,
                            $7,
                            $8,
                            $9,
                            $10,
                            $11::jsonb
                        )
                        `,
                        [
                            idMap.get(
                                question.question_id
                            ),

                            idMap.get(
                                question.lesson_id
                            ),

                            question.question_type,

                            question.question_text,

                            copyJson(
                                question.options
                            ),

                            copyJson(
                                question.correct_answer
                            ),

                            question.correct_feedback,

                            question.incorrect_feedback,

                            question.marks,

                            question.sort_order,

                            copyJson(
                                question.settings
                            )
                        ]
                    );
                }

                // STEP 14: Copy media relationships.
                //
                // Actual S3 files are reused.
                // New assets are not uploaded.

                for (const asset of blockAssets) {
                    await client.query(
                        `
                        INSERT INTO public.scorm_block_assets (
                            block_asset_id,
                            block_id,
                            asset_id,
                            usage_role,
                            sort_order
                        )
                        VALUES (
                            $1,
                            $2,
                            $3,
                            $4,
                            $5
                        )
                        `,
                        [
                            idMap.get(
                                asset.block_asset_id
                            ),

                            idMap.get(
                                asset.block_id
                            ),

                            asset.asset_id,

                            asset.usage_role,

                            asset.sort_order
                        ]
                    );
                }

                // Assignments, packages and learner records
                // are deliberately not duplicated.

                return {
                    course,

                    source_course_id: courseId,

                    duplicated_content: {
                        lessons: lessons.length,

                        blocks: blocks.length,

                        questions: questions.length,

                        asset_relationships:
                            blockAssets.length
                    }
                };
            }
        );

        return res.status(201).json({
            success: true,

            message: "SCORM training duplicated successfully",

            data: result
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "duplicate SCORM training"
        );
    }
};

// =====================================================
// 6. DELETE SCORM COURSE
// DELETE /courses/:courseId
// =====================================================

export const deleteScormCourse = async (req, res) => {
    try {
        const actor = getActor(req);

        const courseId = validateUUID(
            req.params.courseId,
            "course ID"
        );

        const result = await withTransaction(
            async client => {

                // STEP 1: Retrieve authorized course.
                //
                // Include deleted courses to support
                // repeated delete requests safely.

                const course = await lockCourse(
                    client,
                    actor,
                    courseId,
                    {
                        includeDeleted: true
                    }
                );

                // STEP 2: Handle repeated delete request.

                if (course.is_deleted) {
                    return {
                        course,
                        alreadyDeleted: true
                    };
                }

                // STEP 3: Soft-delete original course.

                const updated = await client.query(
                    `
                    UPDATE public.scorm_courses

                    SET
                        is_deleted = TRUE,

                        deleted_at = NOW(),

                        deleted_by = $1,

                        updated_by = $1,

                        updated_at = NOW()

                    WHERE course_id = $2

                    AND is_deleted = FALSE

                    RETURNING *
                    `,
                    [
                        actor.userId,
                        courseId
                    ]
                );

                return {
                    course: updated.rows[0],
                    alreadyDeleted: false
                };
            }
        );

        return res.status(200).json({
            success: true,

            message: result.alreadyDeleted
                ? "SCORM training is already deleted"
                : "SCORM training deleted successfully",

            data: result.course
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "delete SCORM training"
        );
    }
};


/// =====================================================
// SELF-ENROLLMENT AND TRAINING RETAKES
// POST /courses/:courseId/enroll
//
// Allowed roles: 1, 2, 3, 4
//
// Supports:
// 1. First-time enrollment
// 2. Resume existing active assignment
// 3. Retake completed training
// 4. Preserve previous training and assessment history
// 5. Prevent duplicate active assignments
// 6. Enforce company-level access
// =====================================================

export const enrollScormCourse = scormRuntimeHandler(
    "enroll in SCORM training",

    async (req, actor) => {

        // =============================================
        // STEP 1: VALIDATE REQUEST
        // =============================================

        const courseId = validateUUID(
            req.params.courseId,
            "course ID"
        );

        const body = validateBody(req.body ?? {});

        rejectUnknownFields(body, ["retake"]);

        // Validate optional retake flag.

        if (
            has(body, "retake") &&
            typeof body.retake !== "boolean"
        ) {
            throw apiError(
                400,
                "retake must be a boolean"
            );
        }

        const retake = body.retake === true;

        return withTransaction(async client => {

            // =========================================
            // STEP 2: RETRIEVE AND LOCK COURSE
            // =========================================

            const courseResult = await client.query(
                `
                SELECT *
                FROM public.scorm_courses

                WHERE course_id = $1
                AND is_deleted = FALSE

                FOR UPDATE
                `,
                [courseId]
            );

            if (!courseResult.rows.length) {
                throw apiError(
                    404,
                    "SCORM training not found"
                );
            }

            const course = courseResult.rows[0];

            // Initial company eligibility check.

            if (
                course.company_id &&
                course.company_id !== actor.companyId
            ) {
                throw apiError(
                    404,
                    "SCORM training not found or unavailable"
                );
            }

            // =========================================
            // STEP 3: CHECK EXISTING ASSIGNMENT
            //
            // Active assignments receive priority.
            // Otherwise, retrieve latest assignment.
            // =========================================

            const existingResult = await client.query(
                `
                SELECT *
                FROM public.scorm_assignments

                WHERE course_id = $1
                AND user_id = $2

                ORDER BY
                    (status = 'active') DESC,
                    assigned_at DESC,
                    assignment_id DESC

                LIMIT 1

                FOR UPDATE
                `,
                [
                    courseId,
                    actor.userId
                ]
            );

            const existing = existingResult.rows[0];

            // =========================================
            // STEP 4: RECHECK CURRENT USER MEMBERSHIP
            // =========================================

            const userResult = await client.query(
                `
                SELECT
                    user_id,
                    role_id,
                    company_id,
                    ship_id

                FROM public.users

                WHERE user_id = $1

                FOR SHARE
                `,
                [actor.userId]
            );

            const user = userResult.rows[0];

            if (
                !user ||
                ![1, 2, 3, 4].includes(
                    Number(user.role_id)
                )
            ) {
                throw apiError(
                    403,
                    "Access denied"
                );
            }

            // Recheck current company eligibility.

            if (
                course.company_id &&
                course.company_id !== user.company_id
            ) {
                throw apiError(
                    404,
                    "SCORM training not found or unavailable"
                );
            }

            // =========================================
            // STEP 5: HANDLE EXISTING ASSIGNMENT
            // =========================================

            let isRetake = false;

            let previousAssignmentId = null;

            if (existing) {

                // =====================================
                // CASE 1: ACTIVE ASSIGNMENT
                //
                // Always reuse active assignment,
                // even when retake is true.
                // =====================================

                if (existing.status === "active") {

                    if (
                        existing.due_date &&
                        new Date(
                            existing.due_date
                        ).getTime() <= Date.now()
                    ) {
                        throw apiError(
                            409,
                            "Training assignment has expired"
                        );
                    }

                    if (
                        existing.company_id !==
                        user.company_id
                    ) {
                        throw apiError(
                            409,
                            "Existing assignment requires company membership review"
                        );
                    }

                    return {
                        status: 200,

                        message:
                            "Existing assignment retrieved",

                        data: {
                            assignment: existing,

                            reused_assignment: true,

                            is_retake: false,

                            previous_assignment_id: null
                        }
                    };
                }

                // =====================================
                // CASE 2: COMPLETED ASSIGNMENT
                //
                // Create new assignment only when
                // user explicitly requests a retake.
                // =====================================

                else if (
                    existing.status === "completed"
                ) {

                    if (!retake) {
                        throw apiError(
                            409,
                            "Training has already been completed. Use retake: true to start again."
                        );
                    }

                    isRetake = true;

                    previousAssignmentId =
                        existing.assignment_id;

                    // Continue to create a new assignment.
                    //
                    // Previous assignment, training attempt,
                    // assessment attempts and responses
                    // remain unchanged.
                }

                // =====================================
                // CASE 3: CANCELLED OR EXPIRED
                // =====================================

                else if (
                    ["cancelled", "expired"].includes(
                        existing.status
                    )
                ) {
                    throw apiError(
                        409,
                        `Previous assignment is ${existing.status}`
                    );
                }

                // =====================================
                // CASE 4: UNSUPPORTED STATUS
                // =====================================

                else {
                    throw apiError(
                        409,
                        "Existing assignment cannot be reused"
                    );
                }
            }

            // =========================================
            // STEP 6: VALIDATE COURSE CONTENT
            //
            // Applies to first-time enrollment
            // as well as training retakes.
            // =========================================

            const content = await loadScormCourseContent(
                client,
                courseId
            );

            const report =
                buildScormValidationReport(content);

            if (!report.valid) {
                throw apiError(
                    422,
                    "Training is not ready for learning"
                );
            }

            // =========================================
            // STEP 7: CREATE INDIVIDUAL ASSIGNMENT
            //
            // Each retake generates a new assignment.
            //
            // The partial unique index prevents
            // multiple active assignments for the
            // same user and course.
            // =========================================

            const inserted = await client.query(
                `
                INSERT INTO public.scorm_assignments (
                    course_id,
                    user_id,
                    company_id,
                    ship_id,
                    assignment_type,
                    batch_id,
                    assigned_by,
                    status,
                    assigned_at,
                    due_date
                )

                VALUES (
                    $1,
                    $2,
                    $3,
                    $4,
                    'individual',
                    $5,
                    $2,
                    'active',
                    NOW(),
                    NULL
                )

                ON CONFLICT (
                    course_id,
                    user_id
                )

                WHERE status = 'active'

                DO NOTHING

                RETURNING *
                `,
                [
                    courseId,
                    actor.userId,
                    user.company_id ?? null,
                    user.ship_id ?? null,
                    randomUUID()
                ]
            );

            // =========================================
            // STEP 8: HANDLE CONCURRENT ENROLLMENT
            // =========================================

            if (!inserted.rows.length) {
                throw apiError(
                    409,
                    "An active assignment already exists. Retry enrollment."
                );
            }

            // =========================================
            // STEP 9: RETURN CREATED ASSIGNMENT
            // =========================================

            return {
                status: 201,

                message: isRetake
                    ? "Training retake enrollment successful"
                    : "Training enrollment successful",

                data: {
                    assignment: inserted.rows[0],

                    reused_assignment: false,

                    is_retake: isRetake,

                    previous_assignment_id:
                        previousAssignmentId
                }
            };
        });
    }
);

// =====================================================
// 7. CREATE SCORM LESSON
// POST /courses/:courseId/lessons
// =====================================================

export const createScormLesson = async (req, res) => {
    try {
        const actor = getActor(req);

        const courseId = validateUUID(
            req.params.courseId,
            "course ID"
        );

        const body = validateBody(req.body);

        rejectUnknownFields(
            body,
            LESSON_EDITABLE_FIELDS
        );

        const data = getLessonMetadata(
            body,
            true
        );

        const lesson = await withTransaction(
            async client => {

                // STEP 1: Validate and lock parent course.

                await lockCourse(
                    client,
                    actor,
                    courseId
                );

                // STEP 2: Determine next lesson position.

                const sortOrder =
                    await getNextScormLessonOrder(
                        client,
                        courseId
                    );

                // STEP 3: Create lesson.

                const result = await client.query(
                    `
                    INSERT INTO public.scorm_lessons (
                        course_id,
                        title,
                        description,
                        lesson_type,
                        sort_order,
                        settings,
                        estimated_duration_minutes,
                        is_mandatory
                    )
                    VALUES (
                        $1,
                        $2,
                        $3,
                        $4,
                        $5,
                        $6::jsonb,
                        $7,
                        $8
                    )
                    RETURNING *
                    `,
                    [
                        courseId,
                        data.title,
                        data.description ?? null,
                        data.lesson_type,
                        sortOrder,
                        json(data.settings ?? {}),
                        data.estimated_duration_minutes ?? null,
                        data.is_mandatory ?? true
                    ]
                );

                // STEP 4: Update parent course timestamp.

                await touchScormCourse(
                    client,
                    courseId,
                    actor.userId
                );

                return result.rows[0];
            }
        );

        return res.status(201).json({
            success: true,
            message: "SCORM lesson created successfully",
            data: lesson
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "create SCORM lesson"
        );
    }
};


// =====================================================
// 8. UPDATE SCORM LESSON
// PATCH /lessons/:lessonId
// =====================================================

export const updateScormLesson = async (req, res) => {
    try {
        const actor = getActor(req);

        const lessonId = validateUUID(
            req.params.lessonId,
            "lesson ID"
        );

        const body = validateBody(req.body);

        rejectUnknownFields(
            body,
            LESSON_EDITABLE_FIELDS
        );

        const data = getLessonMetadata(body);

        if (!Object.keys(data).length) {
            throw apiError(
                400,
                "No editable fields provided"
            );
        }

        const lesson = await withTransaction(
            async client => {

                // STEP 1: Retrieve authorized lesson.

                const {
                    course,
                    lesson: current
                } = await lockScormLesson(
                    client,
                    actor,
                    lessonId
                );

                // STEP 2: Validate lesson type change.

                if (
                    current.lesson_type === "assessment" &&
                    data.lesson_type === "learning"
                ) {
                    const result = await client.query(
                        `
                        SELECT
                            EXISTS (
                                SELECT 1
                                FROM public.scorm_questions
                                WHERE lesson_id = $1
                            ) AS has_questions,

                            EXISTS (
                                SELECT 1
                                FROM public.scorm_assessment_attempts
                                WHERE lesson_id = $1
                            ) AS has_assessment_attempts,

                            EXISTS (
                                SELECT 1
                                FROM public.scorm_responses
                                WHERE lesson_id = $1
                                AND response_type = 'assessment'
                            ) AS has_assessment_responses
                        `,
                        [lessonId]
                    );

                    const usage = result.rows[0];

                    if (usage.has_questions) {
                        throw apiError(
                            409,
                            "Remove assessment questions before changing lesson type"
                        );
                    }

                    if (
                        usage.has_assessment_attempts ||
                        usage.has_assessment_responses
                    ) {
                        throw apiError(
                            409,
                            "Lesson type cannot be changed because historical assessment records exist"
                        );
                    }
                }

                // STEP 3: Prepare dynamic update query.

                const params = [];
                const fields = [];

                for (
                    const [key, value]
                    of Object.entries(data)
                ) {
                    const isJson = key === "settings";

                    params.push(
                        isJson
                            ? json(value)
                            : value
                    );

                    fields.push(
                        `${key} = $${params.length}` +
                        (isJson ? "::jsonb" : "")
                    );
                }

                fields.push("updated_at = NOW()");

                params.push(lessonId);

                const lessonParam = params.length;

                params.push(course.course_id);

                const courseParam = params.length;

                // STEP 4: Update existing lesson.

                const result = await client.query(
                    `
                    UPDATE public.scorm_lessons
                    SET ${fields.join(", ")}
                    WHERE lesson_id = $${lessonParam}
                    AND course_id = $${courseParam}
                    RETURNING *
                    `,
                    params
                );

                if (!result.rows.length) {
                    throw apiError(
                        404,
                        "SCORM lesson not found"
                    );
                }

                // STEP 5: Update parent course timestamp.

                await touchScormCourse(
                    client,
                    course.course_id,
                    actor.userId
                );

                return result.rows[0];
            }
        );

        return res.status(200).json({
            success: true,
            message: "SCORM lesson updated successfully",
            data: lesson
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "update SCORM lesson"
        );
    }
};


// =====================================================
// 9. DELETE SCORM LESSON
// DELETE /lessons/:lessonId
// =====================================================

export const deleteScormLesson = async (req, res) => {
    try {
        const actor = getActor(req);

        const lessonId = validateUUID(
            req.params.lessonId,
            "lesson ID"
        );

        const result = await withTransaction(
            async client => {

                // STEP 1: Retrieve authorized lesson.

                const {
                    course,
                    lesson
                } = await lockScormLesson(
                    client,
                    actor,
                    lessonId
                );

                // STEP 2: Check historical learner usage.

                const usage = await checkScormLessonUsage(
                    client,
                    lessonId
                );

                if (
                    usage.has_learner_bookmarks ||
                    usage.has_assessment_attempts ||
                    usage.has_learner_responses
                ) {
                    throw apiError(
                        409,
                        "Lesson cannot be deleted because it is referenced by learner records"
                    );
                }

                // STEP 3: Delete media relationships.
                // Actual media assets remain unchanged.

                const deletedAssets = await client.query(
                    `
                    DELETE FROM public.scorm_block_assets ba
                    USING public.scorm_blocks b
                    WHERE ba.block_id = b.block_id
                    AND b.lesson_id = $1
                    `,
                    [lessonId]
                );

                // STEP 4: Delete assessment questions.

                const deletedQuestions = await client.query(
                    `
                    DELETE FROM public.scorm_questions
                    WHERE lesson_id = $1
                    `,
                    [lessonId]
                );

                // STEP 5: Delete lesson content blocks.

                const deletedBlocks = await client.query(
                    `
                    DELETE FROM public.scorm_blocks
                    WHERE lesson_id = $1
                    `,
                    [lessonId]
                );

                // STEP 6: Delete lesson record.

                const deletedLesson = await client.query(
                    `
                    DELETE FROM public.scorm_lessons
                    WHERE lesson_id = $1
                    AND course_id = $2
                    RETURNING lesson_id
                    `,
                    [
                        lessonId,
                        course.course_id
                    ]
                );

                if (!deletedLesson.rows.length) {
                    throw apiError(
                        404,
                        "SCORM lesson not found"
                    );
                }

                // STEP 7: Defer unique ordering constraint
                // until the transaction completes.

                await client.query(
                    `
                    SET CONSTRAINTS
                        public.uq_scorm_lesson_order
                    DEFERRED
                    `
                );

                // STEP 8: Normalize remaining lesson order.
                // Example: 0, 1, 3, 4 becomes 0, 1, 2, 3.

                await client.query(
                    `
                    WITH ordered_lessons AS (
                        SELECT
                            lesson_id,
                            (
                                ROW_NUMBER() OVER (
                                    ORDER BY
                                        sort_order,
                                        lesson_id
                                ) - 1
                            )::INTEGER AS new_sort_order
                        FROM public.scorm_lessons
                        WHERE course_id = $1
                    )
                    UPDATE public.scorm_lessons l
                    SET
                        sort_order = ol.new_sort_order,
                        updated_at = NOW()
                    FROM ordered_lessons ol
                    WHERE l.lesson_id = ol.lesson_id
                    AND l.course_id = $1
                    AND l.sort_order
                        IS DISTINCT FROM ol.new_sort_order
                    `,
                    [course.course_id]
                );

                // STEP 9: Update parent course timestamp.

                await touchScormCourse(
                    client,
                    course.course_id,
                    actor.userId
                );

                return {
                    course_id: course.course_id,

                    lesson_id: lessonId,

                    title: lesson.title,

                    deleted_content: {
                        lessons: 1,

                        blocks:
                            deletedBlocks.rowCount,

                        questions:
                            deletedQuestions.rowCount,

                        asset_relationships:
                            deletedAssets.rowCount
                    }
                };
            }
        );

        return res.status(200).json({
            success: true,
            message: "SCORM lesson deleted successfully",
            data: result
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "delete SCORM lesson"
        );
    }
};

// =====================================================
// 10. DUPLICATE SCORM LESSON
// POST /lessons/:lessonId/duplicate
// =====================================================

export const duplicateScormLesson = async (req, res) => {
    try {
        const actor = getActor(req);

        const lessonId = validateUUID(
            req.params.lessonId,
            "lesson ID"
        );

        const body = validateBody(
            req.body ?? {}
        );

        rejectUnknownFields(
            body,
            ["title"]
        );

        const requestedTitle = has(body, "title")
            ? validateText(
                body.title,
                "title",
                255
            )
            : null;

        const result = await withTransaction(
            async client => {

                // STEP 1: Retrieve source lesson.

                const {
                    course,
                    lesson: source
                } = await lockScormLesson(
                    client,
                    actor,
                    lessonId
                );

                // STEP 2: Retrieve source blocks.

                const {
                    rows: blocks
                } = await client.query(
                    `
                    SELECT *
                    FROM public.scorm_blocks
                    WHERE lesson_id = $1
                    ORDER BY sort_order
                    `,
                    [lessonId]
                );

                // STEP 3: Retrieve source questions.

                const {
                    rows: questions
                } = await client.query(
                    `
                    SELECT *
                    FROM public.scorm_questions
                    WHERE lesson_id = $1
                    ORDER BY sort_order
                    `,
                    [lessonId]
                );

                // STEP 4: Retrieve media relationships.

                const {
                    rows: blockAssets
                } = await client.query(
                    `
                    SELECT ba.*
                    FROM public.scorm_block_assets ba
                    JOIN public.scorm_blocks b
                        ON b.block_id = ba.block_id
                    WHERE b.lesson_id = $1
                    ORDER BY
                        ba.block_id,
                        ba.usage_role,
                        ba.sort_order
                    `,
                    [lessonId]
                );

                // STEP 5: Validate media ownership.

                await validateAssets(
                    client,

                    blockAssets.map(
                        asset => asset.asset_id
                    ),

                    course.company_id
                );

                // STEP 6: Generate new identifiers.

                const newLessonId = randomUUID();

                const idMap = new Map([
                    [
                        source.lesson_id,
                        newLessonId
                    ]
                ]);

                for (const block of blocks) {
                    idMap.set(
                        block.block_id,
                        randomUUID()
                    );
                }

                for (const question of questions) {
                    idMap.set(
                        question.question_id,
                        randomUUID()
                    );
                }

                for (const asset of blockAssets) {
                    idMap.set(
                        asset.block_asset_id,
                        randomUUID()
                    );
                }

                // Helper to remap references inside JSON.

                const copyJson = value =>
                    json(
                        remapReferences(
                            value,
                            idMap
                        )
                    );

                // STEP 7: Determine new lesson position.

                const sortOrder =
                    await getNextScormLessonOrder(
                        client,
                        course.course_id
                    );

                // STEP 8: Generate duplicated title.

                const newTitle =
                    requestedTitle ??
                    `${Array.from(source.title)
                        .slice(0, 248)
                        .join("")} (Copy)`;

                // STEP 9: Create duplicated lesson.

                const lessonResult = await client.query(
                    `
                    INSERT INTO public.scorm_lessons (
                        lesson_id,
                        course_id,
                        title,
                        description,
                        lesson_type,
                        sort_order,
                        settings,
                        estimated_duration_minutes,
                        is_mandatory
                    )
                    VALUES (
                        $1,
                        $2,
                        $3,
                        $4,
                        $5,
                        $6,
                        $7::jsonb,
                        $8,
                        $9
                    )
                    RETURNING *
                    `,
                    [
                        newLessonId,

                        course.course_id,

                        newTitle,

                        source.description,

                        source.lesson_type,

                        sortOrder,

                        copyJson(source.settings),

                        source.estimated_duration_minutes,

                        source.is_mandatory
                    ]
                );

                // STEP 10: Duplicate all content blocks.

                for (const block of blocks) {
                    await client.query(
                        `
                        INSERT INTO public.scorm_blocks (
                            block_id,
                            lesson_id,
                            block_type,
                            block_variant,
                            schema_version,
                            sort_order,
                            content,
                            settings,
                            styles,
                            is_mandatory
                        )
                        VALUES (
                            $1,
                            $2,
                            $3,
                            $4,
                            $5,
                            $6,
                            $7::jsonb,
                            $8::jsonb,
                            $9::jsonb,
                            $10
                        )
                        `,
                        [
                            idMap.get(block.block_id),

                            newLessonId,

                            block.block_type,

                            block.block_variant,

                            block.schema_version,

                            block.sort_order,

                            copyJson(block.content),

                            copyJson(block.settings),

                            copyJson(block.styles),

                            block.is_mandatory
                        ]
                    );
                }

                // STEP 11: Duplicate assessment questions.

                for (const question of questions) {
                    await client.query(
                        `
                        INSERT INTO public.scorm_questions (
                            question_id,
                            lesson_id,
                            question_type,
                            question_text,
                            options,
                            correct_answer,
                            correct_feedback,
                            incorrect_feedback,
                            marks,
                            sort_order,
                            settings
                        )
                        VALUES (
                            $1,
                            $2,
                            $3,
                            $4,
                            $5::jsonb,
                            $6::jsonb,
                            $7,
                            $8,
                            $9,
                            $10,
                            $11::jsonb
                        )
                        `,
                        [
                            idMap.get(
                                question.question_id
                            ),

                            newLessonId,

                            question.question_type,

                            question.question_text,

                            copyJson(
                                question.options
                            ),

                            copyJson(
                                question.correct_answer
                            ),

                            question.correct_feedback,

                            question.incorrect_feedback,

                            question.marks,

                            question.sort_order,

                            copyJson(
                                question.settings
                            )
                        ]
                    );
                }

                // STEP 12: Duplicate media relationships.
                // Reuse the original asset IDs.

                for (const asset of blockAssets) {
                    await client.query(
                        `
                        INSERT INTO public.scorm_block_assets (
                            block_asset_id,
                            block_id,
                            asset_id,
                            usage_role,
                            sort_order
                        )
                        VALUES (
                            $1,
                            $2,
                            $3,
                            $4,
                            $5
                        )
                        `,
                        [
                            idMap.get(
                                asset.block_asset_id
                            ),

                            idMap.get(
                                asset.block_id
                            ),

                            asset.asset_id,

                            asset.usage_role,

                            asset.sort_order
                        ]
                    );
                }

                // STEP 13: Update parent course timestamp.

                await touchScormCourse(
                    client,
                    course.course_id,
                    actor.userId
                );

                // Learner attempts and responses
                // are intentionally not duplicated.

                return {
                    lesson: lessonResult.rows[0],

                    source_lesson_id: lessonId,

                    duplicated_content: {
                        blocks: blocks.length,

                        questions: questions.length,

                        asset_relationships:
                            blockAssets.length
                    }
                };
            }
        );

        return res.status(201).json({
            success: true,
            message: "SCORM lesson duplicated successfully",
            data: result
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "duplicate SCORM lesson"
        );
    }
};

// =====================================================
// 11. REORDER SCORM LESSONS
// PATCH /courses/:courseId/lessons/reorder
// =====================================================

export const reorderScormLessons = async (req, res) => {
    try {
        const actor = getActor(req);

        const courseId = validateUUID(
            req.params.courseId,
            "course ID"
        );

        const body = validateBody(req.body);

        rejectUnknownFields(
            body,
            ["lesson_ids"]
        );

        const lessonIds = validateScormLessonIds(
            body.lesson_ids
        );

        const result = await withTransaction(
            async client => {

                // STEP 1: Lock authorized parent course.

                await lockCourse(
                    client,
                    actor,
                    courseId
                );

                // STEP 2: Retrieve existing lesson IDs.

                const existingResult = await client.query(
                    `
                    SELECT
                        lesson_id,
                        sort_order
                    FROM public.scorm_lessons
                    WHERE course_id = $1
                    ORDER BY sort_order
                    FOR UPDATE
                    `,
                    [courseId]
                );

                const existingIds = new Set(
                    existingResult.rows.map(
                        lesson => lesson.lesson_id
                    )
                );

                // STEP 3: Ensure all lessons are included.

                if (
                    lessonIds.length !== existingIds.size
                ) {
                    throw apiError(
                        400,
                        "lesson_ids must contain all lessons in the course"
                    );
                }

                // STEP 4: Validate lesson ownership.

                for (const lessonId of lessonIds) {
                    if (!existingIds.has(lessonId)) {
                        throw apiError(
                            400,
                            "One or more lessons do not belong to this course"
                        );
                    }
                }

                // Handle an empty course.

                if (!lessonIds.length) {
                    return {
                        course_id: courseId,
                        total_lessons: 0,
                        lessons: []
                    };
                }

                // STEP 5: Defer unique ordering constraint.
                //
                // Prevent temporary conflicts when two
                // lessons exchange sort_order values.

                await client.query(
                    `
                    SET CONSTRAINTS
                        public.uq_scorm_lesson_order
                    DEFERRED
                    `
                );

                // STEP 6: Update all lesson positions
                // using a single SQL query.

                await client.query(
                    `
                    WITH new_order AS (
                        SELECT
                            item.lesson_id,
                            (
                                item.position - 1
                            )::INTEGER AS sort_order
                        FROM unnest($1::UUID[])
                        WITH ORDINALITY
                        AS item(lesson_id, position)
                    )
                    UPDATE public.scorm_lessons l
                    SET
                        sort_order = n.sort_order,
                        updated_at = NOW()
                    FROM new_order n
                    WHERE l.lesson_id = n.lesson_id
                    AND l.course_id = $2
                    AND l.sort_order
                        IS DISTINCT FROM n.sort_order
                    `,
                    [
                        lessonIds,
                        courseId
                    ]
                );

                // STEP 7: Update course timestamp.

                await touchScormCourse(
                    client,
                    courseId,
                    actor.userId
                );

                // STEP 8: Retrieve updated lesson order.

                const updatedResult = await client.query(
                    `
                    SELECT
                        lesson_id,
                        course_id,
                        title,
                        lesson_type,
                        sort_order,
                        is_mandatory
                    FROM public.scorm_lessons
                    WHERE course_id = $1
                    ORDER BY sort_order
                    `,
                    [courseId]
                );

                return {
                    course_id: courseId,

                    total_lessons:
                        updatedResult.rows.length,

                    lessons:
                        updatedResult.rows
                };
            }
        );

        return res.status(200).json({
            success: true,
            message: "SCORM lessons reordered successfully",
            data: result
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "reorder SCORM lessons"
        );
    }
};

// =====================================================
// 12. CREATE SCORM BLOCK
// POST /lessons/:lessonId/blocks
// =====================================================

export const createScormBlock = async (req, res) => {
    try {
        const actor = getActor(req);

        const lessonId = validateUUID(
            req.params.lessonId,
            "lesson ID"
        );

        const body = validateBody(req.body);

        rejectUnknownFields(
            body,
            [
                ...BLOCK_EDITABLE_FIELDS,
                "assets"
            ]
        );

        const data = getBlockMetadata(
            body,
            true
        );

        const assets = validateBlockAssetReferences(
            has(body, "assets")
                ? body.assets
                : []
        );

        const result = await withTransaction(
            async client => {

                // STEP 1: Validate and lock parent lesson.

                const {
                    course,
                    lesson
                } = await lockScormLesson(
                    client,
                    actor,
                    lessonId
                );

                // STEP 2: Validate referenced media.

                await validateAssets(
                    client,
                    assets.map(asset => asset.asset_id),
                    course.company_id
                );

                // STEP 3: Determine next block position.

                const sortOrder =
                    await getNextScormBlockOrder(
                        client,
                        lessonId
                    );

                // STEP 4: Create block.

                const block = await insertScormBlock(
                    client,
                    lessonId,
                    data,
                    sortOrder
                );

                // STEP 5: Create media relationships.

                await insertScormBlockAssets(
                    client,
                    block.block_id,
                    assets
                );

                // STEP 6: Update parent timestamps.

                await touchScormLessonAndCourse(
                    client,
                    lessonId,
                    course.course_id,
                    actor.userId
                );

                // STEP 7: Retrieve complete block.

                return getBlockWithAssets(
                    client,
                    block,
                    course.company_id
                );
            }
        );

        return res.status(201).json({
            success: true,
            message: "SCORM block created successfully",
            data: result
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "create SCORM block"
        );
    }
};

// =====================================================
// 13. UPDATE SCORM BLOCK
// PATCH /blocks/:blockId
// =====================================================

export const updateScormBlock = async (req, res) => {
    try {
        const actor = getActor(req);

        const blockId = validateUUID(
            req.params.blockId,
            "block ID"
        );

        const body = validateBody(req.body);

        rejectUnknownFields(
            body,
            [
                ...BLOCK_EDITABLE_FIELDS,
                "assets"
            ]
        );

        const data = getBlockMetadata(body);

        const shouldUpdateAssets = has(
            body,
            "assets"
        );

        const assets = shouldUpdateAssets
            ? validateBlockAssetReferences(
                body.assets
            )
            : [];

        if (
            !Object.keys(data).length &&
            !shouldUpdateAssets
        ) {
            throw apiError(
                400,
                "No editable fields provided"
            );
        }

        const result = await withTransaction(
            async client => {

                // STEP 1: Retrieve authorized block.

                const {
                    course,
                    lesson,
                    block: current
                } = await lockScormBlock(
                    client,
                    actor,
                    blockId
                );

                // STEP 2: Validate block type changes.

                if (
                    has(data, "block_type") &&
                    data.block_type !== current.block_type
                ) {
                    const usage =
                        await checkScormBlockUsage(
                            client,
                            blockId
                        );

                    if (usage.has_learner_responses) {
                        throw apiError(
                            409,
                            "Block type cannot be changed because historical learner responses exist"
                        );
                    }

                    if (!has(data, "content")) {
                        throw apiError(
                            400,
                            "Provide new content when changing block_type"
                        );
                    }

                    if (!shouldUpdateAssets) {
                        throw apiError(
                            400,
                            "Provide assets when changing block_type. Use an empty array if no assets are required"
                        );
                    }

                    // Prevent retaining an incompatible variant.

                    if (!has(data, "block_variant")) {
                        data.block_variant = null;
                    }
                }

                // STEP 3: Validate new media references.

                if (shouldUpdateAssets) {
                    await validateAssets(
                        client,
                        assets.map(
                            asset => asset.asset_id
                        ),
                        course.company_id
                    );
                }

                // STEP 4: Build dynamic update query.

                const params = [];
                const fields = [];

                for (
                    const [key, value]
                    of Object.entries(data)
                ) {
                    const isJson =
                        BLOCK_JSON_FIELDS.has(key);

                    params.push(
                        isJson
                            ? json(value)
                            : value
                    );

                    fields.push(
                        `${key} = $${params.length}` +
                        (isJson ? "::jsonb" : "")
                    );
                }

                fields.push(
                    "updated_at = NOW()"
                );

                params.push(blockId);

                const blockParam = params.length;

                params.push(lesson.lesson_id);

                const lessonParam = params.length;

                // STEP 5: Update block.

                const updateResult = await client.query(
                    `
                    UPDATE public.scorm_blocks

                    SET ${fields.join(", ")}

                    WHERE block_id = $${blockParam}

                    AND lesson_id = $${lessonParam}

                    RETURNING *
                    `,
                    params
                );

                if (!updateResult.rows.length) {
                    throw apiError(
                        404,
                        "SCORM block not found"
                    );
                }

                const updatedBlock =
                    updateResult.rows[0];

                // STEP 6: Replace asset relationships
                // only when assets is supplied.

                if (shouldUpdateAssets) {

                    const existingAssets =
                        await getScormBlockAssets(
                            client,
                            blockId
                        );

                    // Preserve IDs for unchanged relationships.

                    const relationshipKey = asset =>
                        JSON.stringify([
                            asset.asset_id,
                            asset.usage_role,
                            asset.sort_order
                        ]);

                    const existingMap = new Map(
                        existingAssets.map(asset => [
                            relationshipKey(asset),
                            asset.block_asset_id
                        ])
                    );

                    const replacementAssets = assets.map(
                        asset => ({
                            ...asset,

                            block_asset_id:
                                existingMap.get(
                                    relationshipKey(asset)
                                ) ?? randomUUID()
                        })
                    );

                    await client.query(
                        `
                        DELETE FROM public.scorm_block_assets

                        WHERE block_id = $1
                        `,
                        [blockId]
                    );

                    await insertScormBlockAssets(
                        client,
                        blockId,
                        replacementAssets
                    );
                }

                // STEP 7: Update parent timestamps.

                await touchScormLessonAndCourse(
                    client,
                    lesson.lesson_id,
                    course.course_id,
                    actor.userId
                );

                return getBlockWithAssets(
                    client,
                    updatedBlock,
                    course.company_id
                );
            }
        );

        return res.status(200).json({
            success: true,
            message: "SCORM block updated successfully",
            data: result
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "update SCORM block"
        );
    }
};


// =====================================================
// 14. DELETE SCORM BLOCK
// DELETE /blocks/:blockId
// =====================================================

export const deleteScormBlock = async (req, res) => {
    try {
        const actor = getActor(req);

        const blockId = validateUUID(
            req.params.blockId,
            "block ID"
        );

        const result = await withTransaction(
            async client => {

                // STEP 1: Retrieve authorized block.

                const {
                    course,
                    lesson,
                    block
                } = await lockScormBlock(
                    client,
                    actor,
                    blockId
                );

                // STEP 2: Check historical learner usage.

                const usage =
                    await checkScormBlockUsage(
                        client,
                        blockId
                    );

                if (
                    usage.has_learner_bookmarks ||
                    usage.has_learner_responses
                ) {
                    throw apiError(
                        409,
                        "Block cannot be deleted because it is referenced by learner records"
                    );
                }

                // STEP 3: Delete media relationships.
                // Do not delete actual media assets.

                const deletedAssets = await client.query(
                    `
                    DELETE FROM public.scorm_block_assets

                    WHERE block_id = $1
                    `,
                    [blockId]
                );

                // STEP 4: Delete block.

                const deletedBlock = await client.query(
                    `
                    DELETE FROM public.scorm_blocks

                    WHERE block_id = $1

                    AND lesson_id = $2

                    RETURNING block_id
                    `,
                    [
                        blockId,
                        lesson.lesson_id
                    ]
                );

                if (!deletedBlock.rows.length) {
                    throw apiError(
                        404,
                        "SCORM block not found"
                    );
                }

                // STEP 5: Defer ordering constraint.

                await client.query(
                    `
                    SET CONSTRAINTS
                        public.uq_scorm_block_order
                    DEFERRED
                    `
                );

                // STEP 6: Normalize remaining block order.

                await client.query(
                    `
                    WITH ordered_blocks AS (
                        SELECT
                            block_id,

                            (
                                ROW_NUMBER() OVER (
                                    ORDER BY
                                        sort_order,
                                        block_id
                                ) - 1
                            )::INTEGER AS new_sort_order

                        FROM public.scorm_blocks

                        WHERE lesson_id = $1
                    )

                    UPDATE public.scorm_blocks b

                    SET
                        sort_order = ob.new_sort_order,
                        updated_at = NOW()

                    FROM ordered_blocks ob

                    WHERE b.block_id = ob.block_id

                    AND b.lesson_id = $1

                    AND b.sort_order
                        IS DISTINCT FROM ob.new_sort_order
                    `,
                    [lesson.lesson_id]
                );

                // STEP 7: Update parent timestamps.

                await touchScormLessonAndCourse(
                    client,
                    lesson.lesson_id,
                    course.course_id,
                    actor.userId
                );

                return {
                    course_id: course.course_id,

                    lesson_id: lesson.lesson_id,

                    block_id: blockId,

                    block_type: block.block_type,

                    deleted_content: {
                        blocks: 1,

                        asset_relationships:
                            deletedAssets.rowCount
                    }
                };
            }
        );

        return res.status(200).json({
            success: true,
            message: "SCORM block deleted successfully",
            data: result
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "delete SCORM block"
        );
    }
};


// =====================================================
// 15. DUPLICATE SCORM BLOCK
// POST /blocks/:blockId/duplicate
// =====================================================

export const duplicateScormBlock = async (req, res) => {
    try {
        const actor = getActor(req);

        const blockId = validateUUID(
            req.params.blockId,
            "block ID"
        );

        const body = validateBody(
            req.body ?? {}
        );

        // No request fields required for duplication.

        rejectUnknownFields(
            body,
            []
        );

        const result = await withTransaction(
            async client => {

                // STEP 1: Retrieve source block.

                const {
                    course,
                    lesson,
                    block: source
                } = await lockScormBlock(
                    client,
                    actor,
                    blockId
                );

                // STEP 2: Retrieve source media relationships.

                const sourceAssets =
                    await getScormBlockAssets(
                        client,
                        blockId
                    );

                // STEP 3: Validate media ownership.

                await validateAssets(
                    client,

                    sourceAssets.map(
                        asset => asset.asset_id
                    ),

                    course.company_id
                );

                // STEP 4: Generate new identifiers.

                const newBlockId = randomUUID();

                const idMap = new Map([
                    [
                        source.block_id,
                        newBlockId
                    ]
                ]);

                for (const asset of sourceAssets) {
                    idMap.set(
                        asset.block_asset_id,
                        randomUUID()
                    );
                }

                // STEP 5: Determine new block position.

                const sortOrder =
                    await getNextScormBlockOrder(
                        client,
                        lesson.lesson_id
                    );

                // STEP 6: Create duplicated block.

                const newBlock = await insertScormBlock(
                    client,

                    lesson.lesson_id,

                    {
                        block_type: source.block_type,

                        block_variant:
                            source.block_variant,

                        schema_version:
                            source.schema_version,

                        content: remapReferences(
                            source.content,
                            idMap
                        ),

                        settings: remapReferences(
                            source.settings,
                            idMap
                        ),

                        styles: remapReferences(
                            source.styles,
                            idMap
                        ),

                        is_mandatory:
                            source.is_mandatory
                    },

                    sortOrder,

                    newBlockId
                );

                // STEP 7: Copy media relationships.

                const duplicatedAssets =
                    sourceAssets.map(asset => ({
                        block_asset_id: idMap.get(
                            asset.block_asset_id
                        ),

                        asset_id: asset.asset_id,

                        usage_role: asset.usage_role,

                        sort_order: asset.sort_order
                    }));

                await insertScormBlockAssets(
                    client,
                    newBlockId,
                    duplicatedAssets
                );

                // STEP 8: Update parent timestamps.

                await touchScormLessonAndCourse(
                    client,
                    lesson.lesson_id,
                    course.course_id,
                    actor.userId
                );

                // STEP 9: Retrieve duplicated block.

                const completeBlock =
                    await getBlockWithAssets(
                        client,
                        newBlock,
                        course.company_id
                    );

                return {
                    block: completeBlock,

                    source_block_id: blockId,

                    duplicated_content: {
                        blocks: 1,

                        asset_relationships:
                            duplicatedAssets.length
                    }
                };
            }
        );

        return res.status(201).json({
            success: true,
            message: "SCORM block duplicated successfully",
            data: result
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "duplicate SCORM block"
        );
    }
};


// =====================================================
// 16. REORDER SCORM BLOCKS
// PATCH /lessons/:lessonId/blocks/reorder
// =====================================================

export const reorderScormBlocks = async (req, res) => {
    try {
        const actor = getActor(req);

        const lessonId = validateUUID(
            req.params.lessonId,
            "lesson ID"
        );

        const body = validateBody(req.body);

        rejectUnknownFields(
            body,
            ["block_ids"]
        );

        const blockIds = validateScormBlockIds(
            body.block_ids
        );

        const result = await withTransaction(
            async client => {

                // STEP 1: Validate and lock parent lesson.

                const {
                    course,
                    lesson
                } = await lockScormLesson(
                    client,
                    actor,
                    lessonId
                );

                // STEP 2: Retrieve existing blocks.

                const existingResult = await client.query(
                    `
                    SELECT
                        block_id,
                        sort_order

                    FROM public.scorm_blocks

                    WHERE lesson_id = $1

                    ORDER BY sort_order

                    FOR UPDATE
                    `,
                    [lessonId]
                );

                const existingIds = new Set(
                    existingResult.rows.map(
                        block => block.block_id
                    )
                );

                // STEP 3: Identify missing and invalid IDs.

                const submittedIds = new Set(
                    blockIds
                );

                const missingIds = [
                    ...existingIds
                ].filter(
                    id => !submittedIds.has(id)
                );

                const invalidIds = blockIds.filter(
                    id => !existingIds.has(id)
                );

                if (
                    missingIds.length ||
                    invalidIds.length
                ) {
                    return {
                        validation_failed: true,

                        expected_count:
                            existingIds.size,

                        received_count:
                            blockIds.length,

                        missing_block_ids:
                            missingIds,

                        invalid_block_ids:
                            invalidIds
                    };
                }

                // Handle empty lesson.

                if (!blockIds.length) {
                    return {
                        lesson_id: lessonId,
                        total_blocks: 0,
                        blocks: []
                    };
                }

                // STEP 4: Defer unique ordering constraint.

                await client.query(
                    `
                    SET CONSTRAINTS
                        public.uq_scorm_block_order
                    DEFERRED
                    `
                );

                // STEP 5: Update all block positions
                // using one SQL query.

                await client.query(
                    `
                    WITH new_order AS (
                        SELECT
                            item.block_id,

                            (
                                item.position - 1
                            )::INTEGER AS sort_order

                        FROM unnest($1::UUID[])

                        WITH ORDINALITY

                        AS item(block_id, position)
                    )

                    UPDATE public.scorm_blocks b

                    SET
                        sort_order = n.sort_order,

                        updated_at = NOW()

                    FROM new_order n

                    WHERE b.block_id = n.block_id

                    AND b.lesson_id = $2

                    AND b.sort_order
                        IS DISTINCT FROM n.sort_order
                    `,
                    [
                        blockIds,
                        lessonId
                    ]
                );

                // STEP 6: Update parent timestamps.

                await touchScormLessonAndCourse(
                    client,
                    lessonId,
                    course.course_id,
                    actor.userId
                );

                // STEP 7: Retrieve updated block sequence.

                const updatedResult = await client.query(
                    `
                    SELECT
                        block_id,
                        lesson_id,
                        block_type,
                        block_variant,
                        sort_order,
                        is_mandatory

                    FROM public.scorm_blocks

                    WHERE lesson_id = $1

                    ORDER BY sort_order
                    `,
                    [lessonId]
                );

                return {
                    lesson_id: lessonId,

                    total_blocks:
                        updatedResult.rows.length,

                    blocks:
                        updatedResult.rows
                };
            }
        );

        // Return detailed validation errors.

        if (result.validation_failed) {
            return res.status(400).json({
                success: false,

                message:
                    "block_ids must contain all blocks belonging to the lesson",

                details: {
                    expected_count:
                        result.expected_count,

                    received_count:
                        result.received_count,

                    missing_block_ids:
                        result.missing_block_ids,

                    invalid_block_ids:
                        result.invalid_block_ids
                }
            });
        }

        return res.status(200).json({
            success: true,

            message:
                "SCORM blocks reordered successfully",

            data: result
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "reorder SCORM blocks"
        );
    }
};


// =====================================================
// SECTION 5 — ASSET AND MEDIA MANAGEMENT
// COMPLETE CONTROLLERS — 6 APIs
// =====================================================


// =====================================================
// 18. CREATE SCORM ASSET UPLOAD URL
// POST /assets/upload-url
// =====================================================

export const createScormAssetUploadUrl = async (req, res) => {
    try {
        const actor = getActor(req);
        const body = validateBody(req.body);

        // STEP 1: Validate file details.

        const data = getScormAssetUploadData(body);

        // STEP 2: Determine company ownership.

        const companyId = resolveCompany(actor, body);

        // STEP 3: Generate unique asset ID and S3 key.

        const assetId = randomUUID();

        const bucket = getScormAssetBucket();

        const key = buildScormAssetKey(
            assetId,
            companyId,
            data.asset_type
        );

        const result = await withTransaction(async client => {

            // STEP 4: Validate company.

            await validateCompany(client, companyId);

            // STEP 5: Create pending asset record.

            const assetResult = await client.query(
                `
                INSERT INTO public.scorm_assets (
                    asset_id,
                    company_id,
                    uploaded_by,
                    original_filename,
                    asset_type,
                    mime_type,
                    s3_bucket,
                    s3_key,
                    file_size_bytes,
                    checksum,
                    metadata,
                    status
                )
                VALUES (
                    $1,
                    $2,
                    $3,
                    $4,
                    $5,
                    $6,
                    $7,
                    $8,
                    $9,
                    $10,
                    '{}'::jsonb,
                    'pending'
                )
                RETURNING *
                `,
                [
                    assetId,
                    companyId,
                    actor.userId,
                    data.original_filename,
                    data.asset_type,
                    data.mime_type,
                    bucket,
                    key,
                    data.file_size_bytes,
                    data.checksum_hex
                ]
            );

            // STEP 6: Generate secure upload URL.

            const uploadUrl = await generateScormUploadUrl(
                bucket,
                key,
                data
            );

            return {
                asset: getPublicScormAsset(
                    assetResult.rows[0]
                ),

                ...buildScormUploadInstructions(
                    uploadUrl,
                    data
                )
            };
        });

        res.set("Cache-Control", "no-store");

        return res.status(201).json({
            success: true,
            message: "SCORM asset upload URL generated successfully",
            data: result
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "generate SCORM asset upload URL"
        );
    }
};


// =====================================================
// 19. CONFIRM SCORM ASSET UPLOAD
// POST /assets/:assetId/confirm
//
// Supports:
// 1. Initial upload confirmation
// 2. Existing asset replacement confirmation
// =====================================================

export const confirmScormAssetUpload = async (req, res) => {
    try {
        const actor = getActor(req);

        const assetId = validateUUID(
            req.params.assetId,
            "asset ID"
        );

        const body = validateBody(req.body ?? {});

        rejectUnknownFields(
            body,
            ["replacement_token"]
        );

        const replacementToken = has(
            body,
            "replacement_token"
        )
            ? validateUUID(
                body.replacement_token,
                "replacement_token"
            )
            : null;

        const result = await withTransaction(async client => {

            // STEP 1: Retrieve and lock authorized asset.

            const asset = await lockScormAsset(
                client,
                actor,
                assetId
            );

            // =============================================
            // CASE 1 — CONFIRM ASSET REPLACEMENT
            // =============================================

            if (replacementToken) {

                if (asset.status !== "ready") {
                    throw apiError(
                        409,
                        "Asset is not available for replacement"
                    );
                }

                const pending =
                    getPendingScormReplacement(asset);

                const expectedKey =
                    buildScormReplacementKey(
                        asset,
                        replacementToken
                    );

                // Handle repeated confirmation.

                if (asset.s3_key === expectedKey) {
                    return {
                        operation: "replace_file",
                        asset,
                        alreadyConfirmed: true,
                        rejected: false
                    };
                }

                // Validate replacement token.

                if (
                    !pending ||
                    pending.token !== replacementToken
                ) {
                    throw apiError(
                        409,
                        "Invalid or inactive replacement token"
                    );
                }

                // Validate replacement expiry.

                if (isScormReplacementExpired(pending)) {
                    throw apiError(
                        409,
                        "Asset replacement request has expired"
                    );
                }

                // Verify replacement configuration.

                if (
                    pending.asset_type !== asset.asset_type ||
                    pending.s3_key !== expectedKey ||
                    pending.s3_bucket !== getScormAssetBucket()
                ) {
                    throw apiError(
                        409,
                        "Invalid replacement configuration"
                    );
                }

                // STEP 2: Verify replacement S3 object.

                const object =
                    await getScormS3ObjectMetadata({
                        s3_bucket: pending.s3_bucket,
                        s3_key: pending.s3_key
                    });

                const verification =
                    verifyScormUploadedObject(
                        object,
                        pending
                    );

                // STEP 3: Handle failed verification.
                //
                // Original asset remains ready and available.

                if (!verification.valid) {

                    const metadata =
                        removeScormReplacementMetadata(
                            asset.metadata
                        );

                    const unchanged = await client.query(
                        `
                        UPDATE public.scorm_assets
                        SET
                            metadata = $1::jsonb,
                            updated_at = NOW()
                        WHERE asset_id = $2
                        RETURNING *
                        `,
                        [
                            json(metadata),
                            assetId
                        ]
                    );

                    return {
                        operation: "replace_file",
                        asset: unchanged.rows[0],
                        rejected: true,
                        errors: verification.errors
                    };
                }

                // STEP 4: Prepare updated metadata.

                const metadata =
                    removeScormReplacementMetadata(
                        asset.metadata
                    );

                // Remove obsolete file-specific metadata.

                for (const field of [
                    "etag",
                    "last_modified",
                    "verified_at",
                    "width",
                    "height",
                    "duration_seconds",
                    "page_count"
                ]) {
                    delete metadata[field];
                }

                const updatedMetadata = {
                    ...metadata,
                    ...verification.verified_metadata
                };

                // STEP 5: Update existing asset record.
                //
                // asset_id remains unchanged.
                // block_asset relationships remain unchanged.
                // Old S3 file is retained for safe cleanup later.

                const updated = await client.query(
                    `
                    UPDATE public.scorm_assets
                    SET
                        original_filename = $1,
                        mime_type = $2,
                        file_size_bytes = $3,
                        checksum = $4,
                        s3_bucket = $5,
                        s3_key = $6,
                        object_version = $7,
                        metadata = $8::jsonb,
                        status = 'ready',
                        rejection_reason = NULL,
                        updated_at = NOW()
                    WHERE asset_id = $9
                    RETURNING *
                    `,
                    [
                        pending.original_filename,
                        verification.mime_type,
                        verification.file_size_bytes,
                        verification.checksum,
                        pending.s3_bucket,
                        pending.s3_key,
                        verification.object_version,
                        json(updatedMetadata),
                        assetId
                    ]
                );

                return {
                    operation: "replace_file",
                    asset: updated.rows[0],
                    alreadyConfirmed: false,
                    rejected: false
                };
            }

            // =============================================
            // CASE 2 — CONFIRM INITIAL ASSET UPLOAD
            // =============================================

            // Handle repeated initial confirmation.

            if (asset.status === "ready") {
                return {
                    operation: "initial_upload",
                    asset,
                    alreadyConfirmed: true,
                    rejected: false
                };
            }

            // Only pending assets can be confirmed.

            if (asset.status !== "pending") {
                throw apiError(
                    409,
                    `Asset cannot be confirmed while its status is ${asset.status}`
                );
            }

            // STEP 2: Retrieve actual S3 object metadata.

            const object =
                await getScormS3ObjectMetadata(asset);

            const verification =
                verifyScormUploadedObject(
                    object,
                    asset
                );

            // STEP 3: Reject invalid initial upload.

            if (!verification.valid) {

                const rejected = await client.query(
                    `
                    UPDATE public.scorm_assets
                    SET
                        status = 'rejected',
                        rejection_reason = $1,
                        updated_at = NOW()
                    WHERE asset_id = $2
                    RETURNING *
                    `,
                    [
                        verification.errors.join("; "),
                        assetId
                    ]
                );

                // Return instead of throwing so the
                // rejected status is committed.

                return {
                    operation: "initial_upload",
                    asset: rejected.rows[0],
                    rejected: true,
                    errors: verification.errors
                };
            }

            // STEP 4: Prepare verified metadata.

            const metadata = {
                ...removeScormReplacementMetadata(
                    asset.metadata
                ),

                ...verification.verified_metadata
            };

            // STEP 5: Mark asset ready.

            const updated = await client.query(
                `
                UPDATE public.scorm_assets
                SET
                    status = 'ready',
                    mime_type = $1,
                    file_size_bytes = $2,
                    checksum = $3,
                    object_version = $4,
                    metadata = $5::jsonb,
                    rejection_reason = NULL,
                    updated_at = NOW()
                WHERE asset_id = $6
                RETURNING *
                `,
                [
                    verification.mime_type,
                    verification.file_size_bytes,
                    verification.checksum,
                    verification.object_version,
                    json(metadata),
                    assetId
                ]
            );

            return {
                operation: "initial_upload",
                asset: updated.rows[0],
                alreadyConfirmed: false,
                rejected: false
            };
        });

        res.set("Cache-Control", "no-store");

        // =============================================
        // RETURN VERIFICATION FAILURE AFTER COMMIT
        // =============================================

        if (result.rejected) {
            return res.status(422).json({
                success: false,

                message:
                    result.operation === "replace_file"
                        ? "Replacement verification failed. Original asset remains available."
                        : "SCORM asset verification failed",

                errors: result.errors,

                data: getPublicScormAsset(
                    result.asset
                )
            });
        }

        // =============================================
        // RETURN SUCCESS
        // =============================================

        let message;

        if (result.operation === "replace_file") {

            message = result.alreadyConfirmed
                ? "Asset replacement is already confirmed"
                : "SCORM asset replaced successfully";

        } else {

            message = result.alreadyConfirmed
                ? "SCORM asset is already confirmed"
                : "SCORM asset uploaded and verified successfully";
        }

        return res.status(200).json({
            success: true,
            message,

            data: getPublicScormAsset(
                result.asset
            )
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "confirm SCORM asset upload"
        );
    }
};


// =====================================================
// 20. GET ALL SCORM ASSETS
// GET /assets
// =====================================================

export const getScormAssets = async (req, res) => {
    try {
        const actor = getActor(req);

        const {
            search,
            asset_type,
            company_id
        } = req.query;

        const status = req.query.status ?? "ready";

        // =============================================
        // PAGINATION
        // =============================================

        const page = Number(req.query.page ?? 1);

        const limit = Number(req.query.limit ?? 20);

        if (
            !Number.isSafeInteger(page) ||
            page < 1 ||
            !Number.isInteger(limit) ||
            limit < 1 ||
            limit > 100 ||
            !Number.isSafeInteger(
                (page - 1) * limit
            )
        ) {
            throw apiError(
                400,
                "Invalid pagination parameters"
            );
        }

        const params = [];

        const conditions = [
            addScormAssetScope(
                actor,
                params,
                "a"
            )
        ];

        // =============================================
        // STATUS FILTER
        // =============================================

        if (
            ![
                ...SCORM_ASSET_STATUSES,
                "all"
            ].includes(status)
        ) {
            throw apiError(
                400,
                "Invalid asset status"
            );
        }

        if (status !== "all") {

            params.push(status);

            conditions.push(
                `a.status = $${params.length}`
            );
        }

        // =============================================
        // ASSET TYPE FILTER
        // =============================================

        if (asset_type !== undefined) {

            if (!SCORM_ASSET_TYPES.includes(asset_type)) {
                throw apiError(
                    400,
                    "Invalid asset_type"
                );
            }

            params.push(asset_type);

            conditions.push(
                `a.asset_type = $${params.length}`
            );
        }

        // =============================================
        // SEARCH FILTER
        //
        // Search by:
        // 1. Original filename
        // 2. Display name
        // 3. Description
        // 4. Tags
        // =============================================

        if (search !== undefined) {

            const keyword = validateText(
                search,
                "search",
                255
            );

            params.push(`%${keyword}%`);

            const searchParam = `$${params.length}`;

            conditions.push(
                `(
                    a.original_filename ILIKE ${searchParam}

                    OR (
                        a.metadata
                        -> 'authoring'
                        ->> 'display_name'
                    ) ILIKE ${searchParam}

                    OR (
                        a.metadata
                        -> 'authoring'
                        ->> 'description'
                    ) ILIKE ${searchParam}

                    OR (
                        a.metadata
                        -> 'authoring'
                        ->> 'tags'
                    ) ILIKE ${searchParam}
                )`
            );
        }

        // =============================================
        // COMPANY FILTER
        // =============================================

        if (company_id !== undefined) {

            if (actor.roleId !== SUPERADMIN) {
                throw apiError(
                    403,
                    "Company filter is restricted to superadmin"
                );
            }

            // Retrieve globally available assets.

            if (company_id === "global") {

                conditions.push(
                    "a.company_id IS NULL"
                );

            } else {

                params.push(
                    validateUUID(
                        company_id,
                        "company_id"
                    )
                );

                conditions.push(
                    `a.company_id = $${params.length}`
                );
            }
        }

        const whereClause =
            `WHERE ${conditions.join(" AND ")}`;

        // =============================================
        // STEP 1: GET TOTAL ASSET COUNT
        // =============================================

        const countResult = await db.query(
            `
            SELECT COUNT(*)::INTEGER AS total

            FROM public.scorm_assets a

            ${whereClause}
            `,
            params
        );

        const total = countResult.rows[0].total;

        // =============================================
        // STEP 2: GET ASSET RECORDS
        // =============================================

        const result = await db.query(
            `
            SELECT
                a.asset_id,
                a.company_id,
                c.company_name,
                a.uploaded_by,
                u.full_name AS uploaded_by_name,
                a.original_filename,
                a.asset_type,
                a.mime_type,
                a.file_size_bytes,
                a.checksum,

                (
                    a.metadata - 'pending_replacement'
                ) AS metadata,

                a.status,
                a.rejection_reason,
                a.created_at,
                a.updated_at,
                a.archived_at,

                (
                    SELECT COUNT(*)::INTEGER
                    FROM public.scorm_block_assets ba
                    WHERE ba.asset_id = a.asset_id
                ) AS block_reference_count,

                (
                    SELECT COUNT(*)::INTEGER
                    FROM public.scorm_courses sc
                    WHERE sc.cover_asset_id = a.asset_id
                ) AS cover_reference_count

            FROM public.scorm_assets a

            LEFT JOIN public.company c
                ON c.company_id = a.company_id

            LEFT JOIN public.users u
                ON u.user_id = a.uploaded_by

            ${whereClause}

            ORDER BY
                a.created_at DESC,
                a.asset_id

            LIMIT $${params.length + 1}

            OFFSET $${params.length + 2}
            `,
            [
                ...params,
                limit,
                (page - 1) * limit
            ]
        );

        // =============================================
        // STEP 3: PREPARE PUBLIC RESPONSE
        // =============================================

        const assets = result.rows.map(asset => {

            const publicAsset =
                getPublicScormAsset(asset);

            // Prevent exposing cross-company usage
            // information for global assets.

            if (
                actor.roleId === ADMIN &&
                asset.company_id === null
            ) {
                return {
                    ...publicAsset,
                    block_reference_count: null,
                    cover_reference_count: null
                };
            }

            return publicAsset;
        });

        res.set("Cache-Control", "no-store");

        return res.status(200).json({
            success: true,

            message:
                "SCORM assets retrieved successfully",

            count: assets.length,

            total,

            page,

            limit,

            total_pages:
                Math.ceil(total / limit),

            data: assets
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "retrieve SCORM assets"
        );
    }
};


// =====================================================
// 21. GET SCORM ASSET BY ID
// GET /assets/:assetId
//
// Always returns the current active media file.
// =====================================================

export const getScormAssetById = async (req, res) => {
    try {
        const actor = getActor(req);

        const assetId = validateUUID(
            req.params.assetId,
            "asset ID"
        );

        const params = [assetId];

        const scope = addScormAssetScope(
            actor,
            params,
            "a"
        );

        // STEP 1: Retrieve authorized asset.

        const result = await db.query(
            `
            SELECT
                a.*,
                c.company_name,
                u.full_name AS uploaded_by_name

            FROM public.scorm_assets a

            LEFT JOIN public.company c
                ON c.company_id = a.company_id

            LEFT JOIN public.users u
                ON u.user_id = a.uploaded_by

            WHERE a.asset_id = $1

            AND a.status <> 'archived'

            AND ${scope}
            `,
            params
        );

        if (!result.rows.length) {
            throw apiError(
                404,
                "SCORM asset not found"
            );
        }

        const asset = result.rows[0];

        // STEP 2: Generate signed URL for current file.

        let viewUrl = null;

        let expiresIn = null;

        if (asset.status === "ready") {

            const signed =
                await generateScormAssetViewUrl(asset);

            viewUrl = signed.viewUrl;

            expiresIn = signed.expiresIn;
        }

        res.set("Cache-Control", "no-store");

        // STEP 3: Return asset details.
        //
        // Pending replacement information is hidden.
        // Existing asset remains available until confirmation.

        return res.status(200).json({
            success: true,

            message:
                "SCORM asset retrieved successfully",

            data: {
                ...getPublicScormAsset(asset),

                view_url: viewUrl,

                expires_in: expiresIn
            }
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "retrieve SCORM asset"
        );
    }
};


// =====================================================
// 17. UPDATE SCORM ASSET
// PATCH /assets/:assetId
//
// Supports:
// 1. replace_file
// 2. update_metadata
// 3. cancel_replacement
// =====================================================

export const updateScormAsset = async (req, res) => {
    try {
        const actor = getActor(req);

        const assetId = validateUUID(
            req.params.assetId,
            "asset ID"
        );

        const body = validateBody(req.body);

        const operation =
            body.operation ?? "update_metadata";

        const supportedOperations = [
            "replace_file",
            "update_metadata",
            "cancel_replacement"
        ];

        if (!supportedOperations.includes(operation)) {
            throw apiError(
                400,
                "Unsupported asset update operation"
            );
        }

        const result = await withTransaction(async client => {

            // STEP 1: Retrieve and lock asset.

            const asset = await lockScormAsset(
                client,
                actor,
                assetId
            );

            // Only ready assets can be updated.

            if (asset.status !== "ready") {
                throw apiError(
                    409,
                    "Only ready assets can be updated"
                );
            }

            const pending =
                getPendingScormReplacement(asset);

            // =============================================
            // OPERATION 1 — UPDATE ASSET METADATA
            // =============================================

            if (operation === "update_metadata") {

                const data =
                    getScormAssetAuthoringData(body);

                const existingMetadata =
                    asset.metadata ?? {};

                const existingAuthoring =
                    existingMetadata.authoring;

                const authoring =
                    existingAuthoring &&
                    typeof existingAuthoring === "object" &&
                    !Array.isArray(existingAuthoring)
                        ? existingAuthoring
                        : {};

                // Preserve verified metadata and any
                // active replacement request.

                const updatedMetadata = {
                    ...existingMetadata,

                    authoring: {
                        ...authoring,
                        ...data
                    }
                };

                const updated = await client.query(
                    `
                    UPDATE public.scorm_assets
                    SET
                        metadata = $1::jsonb,
                        updated_at = NOW()
                    WHERE asset_id = $2
                    RETURNING *
                    `,
                    [
                        json(updatedMetadata),
                        assetId
                    ]
                );

                return {
                    operation,

                    asset: getPublicScormAsset(
                        updated.rows[0]
                    )
                };
            }

            // =============================================
            // OPERATION 2 — CANCEL ASSET REPLACEMENT
            // =============================================

            if (operation === "cancel_replacement") {

                rejectUnknownFields(
                    body,
                    [
                        "operation",
                        "replacement_token"
                    ]
                );

                const token = validateUUID(
                    body.replacement_token,
                    "replacement_token"
                );

                if (
                    !pending ||
                    pending.token !== token
                ) {
                    throw apiError(
                        409,
                        "Replacement request is no longer active"
                    );
                }

                const metadata =
                    removeScormReplacementMetadata(
                        asset.metadata
                    );

                const updated = await client.query(
                    `
                    UPDATE public.scorm_assets
                    SET
                        metadata = $1::jsonb,
                        updated_at = NOW()
                    WHERE asset_id = $2
                    RETURNING *
                    `,
                    [
                        json(metadata),
                        assetId
                    ]
                );

                // Original asset remains available.
                // Cancelled upload objects are cleaned later.

                return {
                    operation,

                    asset: getPublicScormAsset(
                        updated.rows[0]
                    )
                };
            }

            // =============================================
            // OPERATION 3 — REPLACE ACTUAL MEDIA FILE
            // =============================================

            // STEP 2: Prevent simultaneous replacements.

            if (
                pending &&
                !isScormReplacementExpired(pending)
            ) {
                throw apiError(
                    409,
                    "An asset replacement is already in progress"
                );
            }

            // STEP 3: Validate replacement file.
            //
            // Image can only replace image.
            // Video can only replace video, etc.

            const data =
                getScormReplacementData(
                    body,
                    asset
                );

            // STEP 4: Generate replacement token.

            const replacementToken = randomUUID();

            // STEP 5: Generate unique replacement S3 key.
            //
            // Existing asset_id remains unchanged.

            const replacementKey =
                buildScormReplacementKey(
                    asset,
                    replacementToken
                );

            const bucket = getScormAssetBucket();

            // STEP 6: Generate presigned upload URL.

            const uploadUrl =
                await generateScormUploadUrl(
                    bucket,
                    replacementKey,
                    data
                );

            const now = Date.now();

            // STEP 7: Store temporary replacement data.

            const replacement = {
                token: replacementToken,

                requested_by: actor.userId,

                original_filename:
                    data.original_filename,

                asset_type:
                    asset.asset_type,

                mime_type:
                    data.mime_type,

                file_size_bytes:
                    data.file_size_bytes,

                checksum:
                    data.checksum_hex,

                s3_bucket:
                    bucket,

                s3_key:
                    replacementKey,

                requested_at:
                    new Date(now).toISOString(),

                expires_at:
                    new Date(
                        now +
                        SCORM_REPLACEMENT_EXPIRY * 1000
                    ).toISOString()
            };

            const metadata = {
                ...removeScormReplacementMetadata(
                    asset.metadata
                ),

                [SCORM_REPLACEMENT_KEY]:
                    replacement
            };

            // STEP 8: Save replacement information.
            //
            // Do not modify the current S3 key, checksum,
            // file size or filename until confirmation.

            const updated = await client.query(
                `
                UPDATE public.scorm_assets
                SET
                    metadata = $1::jsonb,
                    updated_at = NOW()
                WHERE asset_id = $2
                RETURNING *
                `,
                [
                    json(metadata),
                    assetId
                ]
            );

            // STEP 9: Return upload instructions.

            return {
                operation,

                asset: getPublicScormAsset(
                    updated.rows[0]
                ),

                replacement_token:
                    replacementToken,

                confirmation_expires_at:
                    replacement.expires_at,

                ...buildScormUploadInstructions(
                    uploadUrl,
                    data
                )
            };
        });

        res.set("Cache-Control", "no-store");

        const messages = {
            replace_file:
                "Asset replacement upload URL generated successfully",

            update_metadata:
                "SCORM asset metadata updated successfully",

            cancel_replacement:
                "SCORM asset replacement cancelled successfully"
        };

        return res.status(200).json({
            success: true,

            message:
                messages[result.operation],

            data: result
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "update SCORM asset"
        );
    }
};


// =====================================================
// 22. DELETE SCORM ASSET
// DELETE /assets/:assetId
//
// Logical deletion only.
// Physical S3 files are retained.
// =====================================================

export const deleteScormAsset = async (req, res) => {
    try {
        const actor = getActor(req);

        const assetId = validateUUID(
            req.params.assetId,
            "asset ID"
        );

        const result = await withTransaction(async client => {

            // STEP 1: Retrieve and lock authorized asset.

            const asset = await lockScormAsset(
                client,
                actor,
                assetId
            );

            // STEP 2: Handle repeated deletion.

            if (asset.status === "archived") {
                return {
                    asset,
                    alreadyDeleted: true
                };
            }

            // STEP 3: Check ongoing asset replacement.

            const pending =
                getPendingScormReplacement(asset);

            if (
                pending &&
                !isScormReplacementExpired(pending)
            ) {
                throw apiError(
                    409,
                    "Cancel the active asset replacement before deleting this asset"
                );
            }

            // STEP 4: Check existing training references.

            const usage =
                await checkScormAssetUsage(
                    client,
                    assetId
                );

            const inUse =
                Object.values(usage).some(Boolean);

            if (inUse) {
                throw apiError(
                    409,
                    "Asset cannot be deleted because it is referenced by training content"
                );
            }

            // STEP 5: Remove expired replacement data.

            const metadata =
                removeScormReplacementMetadata(
                    asset.metadata
                );

            // STEP 6: Archive unused asset.
            //
            // Do not physically delete the S3 object.

            const updated = await client.query(
                `
                UPDATE public.scorm_assets
                SET
                    status = 'archived',
                    metadata = $1::jsonb,
                    archived_at = NOW(),
                    updated_at = NOW()
                WHERE asset_id = $2
                RETURNING *
                `,
                [
                    json(metadata),
                    assetId
                ]
            );

            return {
                asset: updated.rows[0],
                alreadyDeleted: false
            };
        });

        res.set("Cache-Control", "no-store");

        return res.status(200).json({
            success: true,

            message: result.alreadyDeleted
                ? "SCORM asset is already deleted"
                : "SCORM asset deleted successfully",

            data: getPublicScormAsset(
                result.asset
            )
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "delete SCORM asset"
        );
    }
};


// =====================================================
// END OF ASSET AND MEDIA MANAGEMENT CONTROLLERS
// =====================================================


// =====================================================
// 23. CREATE SCORM QUESTION
// POST /lessons/:lessonId/questions
// =====================================================

export const createScormQuestion = async (req, res) => {
    try {
        const actor = getActor(req);

        const lessonId = validateUUID(
            req.params.lessonId,
            "lesson ID"
        );

        const body = validateBody(req.body);

        const data = getScormQuestionData(body);

        const result = await withTransaction(async client => {
            const { course, lesson } = await lockScormLesson(
                client,
                actor,
                lessonId
            );

            assertScormAssessmentLesson(lesson);

            await assertScormAssessmentEditable(
                client,
                lessonId
            );

            await validateScormQuestionAssets(
                client,
                data,
                course.company_id
            );

            const order = await getNextScormQuestionOrder(
                client,
                lessonId
            );

            const inserted = await client.query(
                `
                INSERT INTO public.scorm_questions (
                    lesson_id,
                    question_type,
                    question_text,
                    options,
                    correct_answer,
                    correct_feedback,
                    incorrect_feedback,
                    marks,
                    sort_order,
                    settings
                )
                VALUES (
                    $1, $2, $3, $4::jsonb, $5::jsonb,
                    $6, $7, $8, $9, $10::jsonb
                )
                RETURNING *
                `,
                [
                    lessonId,
                    data.question_type,
                    data.question_text,
                    json(data.options),
                    json(data.correct_answer),
                    data.correct_feedback,
                    data.incorrect_feedback,
                    data.marks,
                    order,
                    json(data.settings)
                ]
            );

            await touchScormLessonAndCourse(
                client,
                lessonId,
                course.course_id,
                actor.userId
            );

            return inserted.rows[0];
        });

        return res.status(201).json({
            success: true,
            message: "SCORM question created successfully",
            data: result
        });

    } catch (error) {
        return handleError(res, error, "create SCORM question");
    }
};


// =====================================================
// 24. GET ALL ASSESSMENT QUESTIONS
// GET /lessons/:lessonId/questions
// =====================================================

export const getScormQuestions = async (req, res) => {
    try {
        const actor = getActor(req);

        const lessonId = validateUUID(
            req.params.lessonId,
            "lesson ID"
        );

        const params = [lessonId];

        const scope = addCourseScope(actor, params, "c");

        const result = await db.query(
            `
            SELECT
                l.*,

                COALESCE(
                    (
                        SELECT jsonb_agg(
                            to_jsonb(q)
                            ORDER BY q.sort_order, q.question_id
                        )
                        FROM public.scorm_questions q
                        WHERE q.lesson_id = l.lesson_id
                    ),
                    '[]'::jsonb
                ) AS questions

            FROM public.scorm_lessons l

            JOIN public.scorm_courses c
                ON c.course_id = l.course_id

            WHERE l.lesson_id = $1
            AND c.is_deleted = FALSE
            AND ${scope}
            `,
            params
        );

        if (!result.rows.length) {
            throw apiError(404, "SCORM lesson not found");
        }

        const lesson = result.rows[0];

        assertScormAssessmentLesson(lesson);

        const questions = lesson.questions;

        const totalMarks = questions.reduce(
            (sum, question) =>
                sum + Math.round(Number(question.marks) * 100),
            0
        ) / 100;

        res.set("Cache-Control", "no-store");

        return res.status(200).json({
            success: true,
            message: "SCORM questions retrieved successfully",
            data: {
                lesson_id: lesson.lesson_id,
                course_id: lesson.course_id,
                title: lesson.title,
                settings: {
                    ...SCORM_ASSESSMENT_DEFAULTS,
                    ...lesson.settings
                },
                total_questions: questions.length,
                total_marks: totalMarks,
                questions
            }
        });

    } catch (error) {
        return handleError(res, error, "retrieve SCORM questions");
    }
};


// =====================================================
// 25. GET SCORM QUESTION BY ID
// GET /questions/:questionId
// =====================================================

export const getScormQuestionById = async (req, res) => {
    try {
        const actor = getActor(req);

        const questionId = validateUUID(
            req.params.questionId,
            "question ID"
        );

        const params = [questionId];

        const scope = addCourseScope(actor, params, "c");

        const result = await db.query(
            `
            SELECT
                q.*,
                l.title AS lesson_title,
                c.course_id,
                c.title AS course_title

            FROM public.scorm_questions q

            JOIN public.scorm_lessons l
                ON l.lesson_id = q.lesson_id

            JOIN public.scorm_courses c
                ON c.course_id = l.course_id

            WHERE q.question_id = $1
            AND l.lesson_type = 'assessment'
            AND c.is_deleted = FALSE
            AND ${scope}
            `,
            params
        );

        if (!result.rows.length) {
            throw apiError(404, "SCORM question not found");
        }

        res.set("Cache-Control", "no-store");

        return res.status(200).json({
            success: true,
            message: "SCORM question retrieved successfully",
            data: result.rows[0]
        });

    } catch (error) {
        return handleError(res, error, "retrieve SCORM question");
    }
};


// =====================================================
// 26. UPDATE SCORM QUESTION
// PATCH /questions/:questionId
// =====================================================

export const updateScormQuestion = async (req, res) => {
    try {
        const actor = getActor(req);

        const questionId = validateUUID(
            req.params.questionId,
            "question ID"
        );

        const body = validateBody(req.body);

        rejectUnknownFields(body, SCORM_QUESTION_FIELDS);

        if (!Object.keys(body).length) {
            throw apiError(400, "No editable fields provided");
        }

        const result = await withTransaction(async client => {
            const { course, lesson, question } =
                await lockScormQuestion(
                    client,
                    actor,
                    questionId
                );

            await assertScormAssessmentEditable(
                client,
                lesson.lesson_id
            );

            const data = getScormQuestionData(
                body,
                question
            );

            await validateScormQuestionAssets(
                client,
                data,
                course.company_id
            );

            const updated = await client.query(
                `
                UPDATE public.scorm_questions
                SET
                    question_type = $1,
                    question_text = $2,
                    options = $3::jsonb,
                    correct_answer = $4::jsonb,
                    correct_feedback = $5,
                    incorrect_feedback = $6,
                    marks = $7,
                    settings = $8::jsonb,
                    updated_at = NOW()
                WHERE question_id = $9
                RETURNING *
                `,
                [
                    data.question_type,
                    data.question_text,
                    json(data.options),
                    json(data.correct_answer),
                    data.correct_feedback,
                    data.incorrect_feedback,
                    data.marks,
                    json(data.settings),
                    questionId
                ]
            );

            await touchScormLessonAndCourse(
                client,
                lesson.lesson_id,
                course.course_id,
                actor.userId
            );

            return updated.rows[0];
        });

        return res.status(200).json({
            success: true,
            message: "SCORM question updated successfully",
            data: result
        });

    } catch (error) {
        return handleError(res, error, "update SCORM question");
    }
};


// =====================================================
// 27. DELETE SCORM QUESTION
// DELETE /questions/:questionId
// =====================================================

export const deleteScormQuestion = async (req, res) => {
    try {
        const actor = getActor(req);

        const questionId = validateUUID(
            req.params.questionId,
            "question ID"
        );

        const result = await withTransaction(async client => {
            const { course, lesson } =
                await lockScormQuestion(
                    client,
                    actor,
                    questionId
                );

            await assertScormAssessmentEditable(
                client,
                lesson.lesson_id
            );

            // Protect historical learner responses and
            // previously generated question sequences.

            const usage = await client.query(
                `
                SELECT
                    EXISTS (
                        SELECT 1
                        FROM public.scorm_responses
                        WHERE question_id = $1::uuid
                    ) AS has_responses,

                    EXISTS (
                        SELECT 1
                        FROM public.scorm_assessment_attempts
                        WHERE lesson_id = $2
                        AND strpos(
                            lower(question_order::text),
                            $1::uuid::text
                        ) > 0
                    ) AS used_in_attempt
                `,
                [questionId, lesson.lesson_id]
            );

            if (
                usage.rows[0].has_responses ||
                usage.rows[0].used_in_attempt
            ) {
                throw apiError(
                    409,
                    "Question is referenced by learner assessment history"
                );
            }

            await client.query(
                `
                DELETE FROM public.scorm_questions
                WHERE question_id = $1
                `,
                [questionId]
            );

            // Normalize the remaining question positions.

            await client.query(
                `
                SET CONSTRAINTS
                    public.uq_scorm_question_order
                DEFERRED
                `
            );

            await client.query(
                `
                WITH ordered AS (
                    SELECT
                        question_id,

                        (
                            ROW_NUMBER() OVER (
                                ORDER BY sort_order, question_id
                            ) - 1
                        )::INTEGER AS new_order

                    FROM public.scorm_questions

                    WHERE lesson_id = $1
                )

                UPDATE public.scorm_questions q

                SET sort_order = ordered.new_order

                FROM ordered

                WHERE q.question_id = ordered.question_id

                AND q.sort_order <> ordered.new_order
                `,
                [lesson.lesson_id]
            );

            await touchScormLessonAndCourse(
                client,
                lesson.lesson_id,
                course.course_id,
                actor.userId
            );

            return {
                question_id: questionId,
                lesson_id: lesson.lesson_id,
                course_id: course.course_id
            };
        });

        return res.status(200).json({
            success: true,
            message: "SCORM question deleted successfully",
            data: result
        });

    } catch (error) {
        return handleError(res, error, "delete SCORM question");
    }
};


// =====================================================
// 28. REORDER SCORM QUESTIONS
// PATCH /lessons/:lessonId/questions/reorder
// =====================================================

export const reorderScormQuestions = async (req, res) => {
    try {
        const actor = getActor(req);

        const lessonId = validateUUID(
            req.params.lessonId,
            "lesson ID"
        );

        const body = validateBody(req.body);

        rejectUnknownFields(body, ["question_ids"]);

        if (!Array.isArray(body.question_ids)) {
            throw apiError(400, "question_ids must be an array");
        }

        const questionIds = body.question_ids.map(id =>
            validateUUID(id, "question ID")
        );

        if (new Set(questionIds).size !== questionIds.length) {
            throw apiError(400, "Duplicate question IDs are not allowed");
        }

        const result = await withTransaction(async client => {
            const { course, lesson } =
                await lockScormLesson(
                    client,
                    actor,
                    lessonId
                );

            assertScormAssessmentLesson(lesson);

            await assertScormAssessmentEditable(
                client,
                lessonId
            );

            const existing = await client.query(
                `
                SELECT question_id
                FROM public.scorm_questions
                WHERE lesson_id = $1
                FOR UPDATE
                `,
                [lessonId]
            );

            const existingIds = existing.rows.map(
                row => row.question_id
            );

            const expectedSet = new Set(existingIds);
            const requestedSet = new Set(questionIds);

            const missingIds = existingIds.filter(
                id => !requestedSet.has(id)
            );

            const invalidIds = questionIds.filter(
                id => !expectedSet.has(id)
            );

            if (missingIds.length || invalidIds.length) {
                return {
                    validation_failed: true,
                    expected_count: existingIds.length,
                    received_count: questionIds.length,
                    missing_question_ids: missingIds,
                    invalid_question_ids: invalidIds
                };
            }

            await client.query(
                `
                SET CONSTRAINTS
                    public.uq_scorm_question_order
                DEFERRED
                `
            );

            await client.query(
                `
                UPDATE public.scorm_questions q

                SET sort_order = (
                    ordering.position - 1
                )::INTEGER

                FROM unnest($1::uuid[])
                WITH ORDINALITY
                AS ordering(question_id, position)

                WHERE q.question_id = ordering.question_id

                AND q.lesson_id = $2

                AND q.sort_order <> ordering.position - 1
                `,
                [questionIds, lessonId]
            );

            await touchScormLessonAndCourse(
                client,
                lessonId,
                course.course_id,
                actor.userId
            );

            const ordered = await client.query(
                `
                SELECT *
                FROM public.scorm_questions
                WHERE lesson_id = $1
                ORDER BY sort_order, question_id
                `,
                [lessonId]
            );

            return {
                lesson_id: lessonId,
                total_questions: ordered.rows.length,
                questions: ordered.rows
            };
        });

        if (result.validation_failed) {
            return res.status(400).json({
                success: false,
                message: "question_ids must contain every assessment question",
                details: result
            });
        }

        return res.status(200).json({
            success: true,
            message: "SCORM questions reordered successfully",
            data: result
        });

    } catch (error) {
        return handleError(res, error, "reorder SCORM questions");
    }
};


// =====================================================
// 29. UPDATE ASSESSMENT SETTINGS
// PATCH /lessons/:lessonId/assessment-settings
// =====================================================

export const updateScormAssessmentSettings = async (req, res) => {
    try {
        const actor = getActor(req);

        const lessonId = validateUUID(
            req.params.lessonId,
            "lesson ID"
        );

        const body = validateBody(req.body);

        if (!Object.keys(body).length) {
            throw apiError(400, "No assessment settings provided");
        }

        const result = await withTransaction(async client => {
            const { course, lesson } =
                await lockScormLesson(
                    client,
                    actor,
                    lessonId
                );

            assertScormAssessmentLesson(lesson);

            await assertScormAssessmentEditable(
                client,
                lessonId
            );

            const settings = getScormAssessmentSettings(
                body,
                lesson.settings ?? {}
            );

            const updated = await client.query(
                `
                UPDATE public.scorm_lessons
                SET
                    settings = $1::jsonb,
                    updated_at = NOW()
                WHERE lesson_id = $2
                RETURNING *
                `,
                [json(settings), lessonId]
            );

            await touchScormLessonAndCourse(
                client,
                lessonId,
                course.course_id,
                actor.userId
            );

            return updated.rows[0];
        });

        return res.status(200).json({
            success: true,
            message: "SCORM assessment settings updated successfully",
            data: result
        });

    } catch (error) {
        return handleError(res, error, "update SCORM assessment settings");
    }
};




// =====================================================
// 31. VALIDATE SCORM COURSE
// POST /courses/:courseId/validate
// =====================================================

export const validateScormCourse = async (req, res) => {
    try {
        const actor = getActor(req);

        const courseId = validateUUID(
            req.params.courseId,
            "course ID"
        );

        const body = validateBody(req.body ?? {});

        rejectUnknownFields(body, []);

        const content = await readScormCourseContent(
            courseId,
            actor
        );

        const report = buildScormValidationReport(content);

        return res.status(200).json({
            success: true,

            message: report.valid
                ? "SCORM course passed structural validation"
                : "SCORM course contains validation errors",

            data: {
                course_id: courseId,
                ...report
            }
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "validate SCORM course"
        );
    }
};


// =====================================================
// SECTION 8 — SCORM PACKAGE GENERATION AND EXPORT
// SYNCHRONOUS ZIP GENERATION
// =====================================================


// =====================================================
// 32. EXPORT SCORM COURSE
// POST /courses/:courseId/export
//
// 1. Authorize course
// 2. Validate course
// 3. Retrieve latest course content
// 4. Download media from S3
// 5. Generate SCORM ZIP
// 6. Upload ZIP to S3
// 7. Save package information in PostgreSQL
// 8. Return signed download URL
// =====================================================

export const exportScormCourse = async (req, res) => {

    const signal = AbortSignal.timeout(
        SCORM_EXPORT_TIMEOUT_MS
    );

    try {

        const actor = getActor(req);

        const courseId = validateUUID(
            req.params.courseId,
            "course ID"
        );

        const body = validateBody(
            req.body ?? {}
        );

        const config = getScormExportRequest(body);

        // =============================================
        // STEP 1: PREVENT CONCURRENT COURSE EXPORTS
        // =============================================

        const result = await withScormExportLock(
            courseId,

            async client => {

                signal.throwIfAborted();

                // =====================================
                // STEP 2: RETRIEVE CURRENT COURSE DATA
                //
                // Includes latest lessons, blocks,
                // assessments and confirmed assets.
                // =====================================

                const content =
                    await runScormExportTransaction(
                        client,

                        async transactionClient => {

                            return loadScormCourseContent(
                                transactionClient,
                                courseId,
                                actor
                            );
                        },

                        true
                    );

                // =====================================
                // STEP 3: VALIDATE COURSE
                // =====================================

                const report =
                    buildScormValidationReport(content);

                if (!report.valid) {
                    return {
                        validation_failed: true,
                        report
                    };
                }

                signal.throwIfAborted();

                // =====================================
                // STEP 4: GENERATE UNIQUE PACKAGE ID
                // =====================================

                const packageId = randomUUID();

                // =====================================
                // STEP 5: GENERATE SCORM ZIP
                //
                // Includes:
                // imsmanifest.xml
                // index.html
                // player.js
                // styles.css
                // course-data.js
                // assets/
                // =====================================

                const generated =
                    await generateScormZipBuffer(
                        content,
                        config,
                        packageId,
                        signal
                    );

                signal.throwIfAborted();

                // =====================================
                // STEP 6: GENERATE PACKAGE FILENAME
                // =====================================

                const packageFilename =
                    buildScormPackageFilename(
                        content.course.title,
                        packageId
                    );

                // =====================================
                // STEP 7: DETERMINE S3 STORAGE PATH
                // =====================================

                const bucket = getScormAssetBucket();

                const key = [
                    "scorm",
                    "packages",
                    courseId,
                    `${packageId}.zip`
                ].join("/");

                // =====================================
                // STEP 8: UPLOAD GENERATED ZIP TO S3
                //
                // ZIP is uploaded directly to S3.
                // ZIP binary is not returned through
                // the HTTP response.
                // =====================================

                await getScormS3().send(

                    new PutObjectCommand({

                        Bucket: bucket,

                        Key: key,

                        Body: generated.zipBuffer,

                        ContentType: "application/zip",

                        ContentLength:
                            generated.zipBuffer.length,

                        ChecksumSHA256: Buffer.from(
                            generated.packageChecksum,
                            "hex"
                        ).toString("base64"),

                        // Prevent accidental overwrite.

                        IfNoneMatch: "*"
                    }),

                    {
                        abortSignal: signal
                    }
                );

                signal.throwIfAborted();

                // =====================================
                // STEP 9: PREPARE VALIDATION REPORT
                // =====================================

                const packageReport = {
                    ...report,

                    validation_scope:
                        "local_structure_and_media",

                    formal_conformance_tested:
                        false,

                    total_exported_assets:
                        generated.totalAssets,

                    total_media_bytes:
                        generated.totalMediaBytes,

                    export_mode:
                        "synchronous"
                };

                // =====================================
                // STEP 10: GENERATE SIGNED DOWNLOAD URL
                // =====================================

                const download =
                    await buildScormPackageDownloadResponse({

                        package_id:
                            packageId,

                        course_id:
                            courseId,

                        package_filename:
                            packageFilename,

                        package_size_bytes:
                            generated.zipBuffer.length,

                        package_checksum:
                            generated.packageChecksum,

                        content_checksum:
                            generated.contentChecksum,

                        scorm_standard:
                            config.scorm_standard,

                        player_version:
                            config.player_version,

                        validation_status:
                            "valid",

                        zip_s3_bucket:
                            bucket,

                        zip_s3_key:
                            key
                    });

                signal.throwIfAborted();

                // =====================================
                // STEP 11: SAVE PACKAGE INFORMATION
                // =====================================

                const pkg =
                    await runScormExportTransaction(

                        client,

                        async transactionClient => {

                            // Recheck course authorization.
                            // Prevent registering a package
                            // for a deleted course.

                            await lockCourse(
                                transactionClient,
                                actor,
                                courseId
                            );

                            signal.throwIfAborted();

                            const inserted =
                                await transactionClient.query(

                                    `
                                    INSERT INTO public.scorm_packages (

                                        package_id,
                                        course_id,
                                        content_checksum,
                                        scorm_standard,
                                        player_version,
                                        package_filename,
                                        zip_s3_bucket,
                                        zip_s3_key,
                                        launch_file,
                                        manifest_content,
                                        package_size_bytes,
                                        package_checksum,
                                        export_config,
                                        validation_status,
                                        validation_report,
                                        generated_by

                                    )

                                    VALUES (

                                        $1,
                                        $2,
                                        $3,
                                        $4,
                                        $5,
                                        $6,
                                        $7,
                                        $8,
                                        'index.html',
                                        $9,
                                        $10,
                                        $11,
                                        $12::jsonb,
                                        'valid',
                                        $13::jsonb,
                                        $14

                                    )

                                    RETURNING *
                                    `,

                                    [
                                        packageId,

                                        courseId,

                                        generated.contentChecksum,

                                        config.scorm_standard,

                                        config.player_version,

                                        packageFilename,

                                        bucket,

                                        key,

                                        generated.manifest,

                                        generated.zipBuffer.length,

                                        generated.packageChecksum,

                                        json(config.export_config),

                                        json(packageReport),

                                        actor.userId
                                    ]
                                );

                            return inserted.rows[0];
                        }
                    );

                // =====================================
                // STEP 12: PREPARE FINAL RESPONSE
                // =====================================

                return {

                    validation_failed: false,

                    package: {

                        ...download,

                        generated_at:
                            pkg.generated_at,

                        package_size_bytes:
                            pkg.package_size_bytes
                    }
                };
            }
        );

        // =============================================
        // RETURN COURSE VALIDATION FAILURE
        // =============================================

        if (result.validation_failed) {

            return res.status(422).json({

                success: false,

                message:
                    "Course validation failed",

                data:
                    result.report
            });
        }

        // =============================================
        // RETURN SUCCESSFUL PACKAGE GENERATION
        // =============================================

        res.set(
            "Cache-Control",
            "no-store"
        );

        return res.status(201).json({

            success: true,

            message:
                "SCORM package generated successfully",

            data:
                result.package
        });

    } catch (error) {

        // Handle application-level generation timeout.

        if (signal.aborted) {

            return res.status(504).json({

                success: false,

                message:
                    "SCORM generation exceeded the configured execution time"
            });
        }

        return handleError(
            res,
            error,
            "export SCORM course"
        );
    }
};


// =====================================================
// 35. DOWNLOAD SCORM PACKAGE
// GET /packages/:packageId/download
//
// Retrieves previously generated ZIP.
// Generates a fresh signed S3 download URL.
// Does not regenerate the package.
// =====================================================

export const downloadScormPackage = async (req, res) => {

    try {

        const actor = getActor(req);

        const packageId = validateUUID(
            req.params.packageId,
            "package ID"
        );

        // =============================================
        // STEP 1: DETERMINE AUTHORIZATION SCOPE
        // =============================================

        const params = [packageId];

        const scope = addCourseScope(
            actor,
            params,
            "c"
        );

        // =============================================
        // STEP 2: RETRIEVE GENERATED PACKAGE
        // =============================================

        const result = await db.query(

            `
            SELECT

                p.*

            FROM public.scorm_packages p

            JOIN public.scorm_courses c

                ON c.course_id = p.course_id

            WHERE p.package_id = $1

            AND c.is_deleted = FALSE

            AND ${scope}
            `,

            params
        );

        // =============================================
        // STEP 3: VERIFY PACKAGE EXISTS
        // =============================================

        if (!result.rows.length) {

            throw apiError(
                404,
                "SCORM package not found"
            );
        }

        const pkg = result.rows[0];

        // =============================================
        // STEP 4: VERIFY PACKAGE STATUS
        // =============================================

        if (pkg.validation_status !== "valid") {

            throw apiError(
                409,
                "SCORM package is not available for download"
            );
        }

        // =============================================
        // STEP 5: GENERATE FRESH SIGNED DOWNLOAD URL
        // =============================================

        const download =
            await buildScormPackageDownloadResponse(
                pkg
            );

        // =============================================
        // STEP 6: RETURN DOWNLOAD INFORMATION
        // =============================================

        res.set(
            "Cache-Control",
            "no-store"
        );

        return res.status(200).json({

            success: true,

            message:
                "SCORM package download URL generated successfully",

            data:
                download
        });

    } catch (error) {

        return handleError(
            res,
            error,
            "download SCORM package"
        );
    }
};


// =====================================================
// END OF SCORM PACKAGE GENERATION AND EXPORT
// =====================================================



// =====================================================
// SECTION 10 — TRAINING ASSIGNMENT MANAGEMENT
// =====================================================


// =====================================================
// 36. CREATE SCORM ASSIGNMENT
// POST /assignments
//
// Supported assignment types:
//
// 1. Company
// 2. Ship
// 3. Individual
//
// Creates individual assignment records for
// every eligible recipient.
// =====================================================

export const createScormAssignment = async (req, res) => {

    try {

        const actor =
            await getScormAssignmentActor(req);

        const body = validateBody(req.body);

        const data =
            getScormAssignmentData(body);

        const result = await withTransaction(async client => {

            // =========================================
            // STEP 1: RETRIEVE AUTHORIZED COURSE
            // =========================================

            const course =
                await lockScormAssignableCourse(
                    client,
                    actor,
                    data.course_id
                );

            // =========================================
            // STEP 2: RETRIEVE CURRENT COURSE CONTENT
            // =========================================

            const content =
                await loadScormCourseContent(
                    client,
                    course.course_id
                );

            // =========================================
            // STEP 3: VALIDATE TRAINING
            //
            // Prevent assignment of incomplete or
            // invalid training content.
            // =========================================

            const report =
                buildScormValidationReport(content);

            if (!report.valid) {

                return {

                    validation_failed: true,

                    report
                };
            }

            // =========================================
            // STEP 4: RESOLVE ASSIGNMENT RECIPIENTS
            // =========================================

            const recipients =
                await resolveScormAssignmentRecipients(

                    client,

                    actor,

                    course,

                    data
                );

            const userIds = recipients.map(
                user => user.user_id
            );

            // Recheck deadline after validation.

            if (
                data.due_date &&
                new Date(data.due_date).getTime() <= Date.now()
            ) {
                throw apiError(
                    400,
                    "Assignment due date has already passed"
                );
            }

            // =========================================
            // STEP 5: GENERATE ASSIGNMENT BATCH ID
            //
            // All recipients in this request share
            // the same batch ID.
            // =========================================

            const batchId = randomUUID();

            // =========================================
            // STEP 6: EXPIRE OLD ASSIGNMENTS
            //
            // Existing active assignments with passed
            // deadlines should not prevent reassignment.
            // =========================================

            await client.query(
                `
                UPDATE public.scorm_assignments

                SET

                    status = 'expired',

                    updated_at = NOW()

                WHERE course_id = $1

                AND user_id = ANY($2::integer[])

                AND status = 'active'

                AND due_date IS NOT NULL

                AND due_date <= NOW()
                `,
                [
                    course.course_id,

                    userIds
                ]
            );

            // =========================================
            // STEP 7: CREATE INDIVIDUAL ASSIGNMENTS
            //
            // Prevent duplicate active assignments
            // using the existing partial unique index.
            //
            // Previously completed, cancelled or
            // expired assignments do not prevent
            // new assignments.
            // =========================================

            const inserted = await client.query(
                `
                INSERT INTO public.scorm_assignments (

                    course_id,

                    user_id,

                    company_id,

                    ship_id,

                    assignment_type,

                    batch_id,

                    assigned_by,

                    status,

                    assigned_at,

                    due_date
                )

                SELECT

                    $1,

                    u.user_id,

                    u.company_id,

                    u.ship_id,

                    $3,

                    $4,

                    $5,

                    'active',

                    NOW(),

                    $6

                FROM public.users u

                WHERE u.user_id = ANY($2::integer[])

                ON CONFLICT (

                    course_id,

                    user_id

                )

                WHERE status = 'active'

                DO NOTHING

                RETURNING

                    assignment_id,

                    course_id,

                    user_id,

                    company_id,

                    ship_id,

                    assignment_type,

                    batch_id,

                    status,

                    assigned_at,

                    due_date
                `,
                [
                    course.course_id,

                    userIds,

                    data.assignment_type,

                    batchId,

                    actor.userId,

                    data.due_date
                ]
            );

            // =========================================
            // STEP 8: IDENTIFY SKIPPED RECIPIENTS
            // =========================================

            const assignedUserIds = new Set(

                inserted.rows.map(
                    row => row.user_id
                )
            );

            const skippedUserIds = userIds.filter(

                userId =>
                    !assignedUserIds.has(userId)
            );

            // =========================================
            // STEP 9: RETURN ASSIGNMENT SUMMARY
            // =========================================

            return {

                validation_failed: false,

                course_id:
                    course.course_id,

                course_title:
                    course.title,

                assignment_type:
                    data.assignment_type,

                batch_id:
                    inserted.rows.length
                        ? batchId
                        : null,

                total_eligible_recipients:
                    userIds.length,

                total_assigned:
                    inserted.rows.length,

                total_skipped:
                    skippedUserIds.length,

                skipped_user_ids:
                    skippedUserIds,

                assignments:
                    inserted.rows,

                due_date:
                    data.due_date
            };
        });

        // =============================================
        // COURSE VALIDATION FAILURE
        // =============================================

        if (result.validation_failed) {

            return res.status(422).json({

                success: false,

                message:
                    "Invalid training cannot be assigned",

                data:
                    result.report
            });
        }

        // =============================================
        // SUCCESSFUL ASSIGNMENT
        // =============================================

        const {
            validation_failed,
            ...responseData
        } = result;

        return res.status(

            result.total_assigned > 0

                ? 201

                : 200

        ).json({

            success: true,

            message:
                result.total_assigned > 0

                    ? "SCORM training assigned successfully"

                    : "All selected recipients already have active assignments",

            data:
                responseData
        });

    } catch (error) {

        return handleError(

            res,

            error,

            "create SCORM assignment"
        );
    }
};


// =====================================================
// 37. GET SCORM ASSIGNMENTS
// GET /assignments
//
// Superadmin: All assignments.
// Admin: Own company assignments.
// Subadmin: Own ship assignments.
//
// Supports:
// - Pagination
// - Course filter
// - Company filter
// - Ship filter
// - User filter
// - Assignment type filter
// - Batch filter
// - Assignment status filter
// =====================================================

export const getScormAssignments = async (req, res) => {

    try {

        // =============================================
        // STEP 1: VALIDATE MANAGER
        // =============================================

        const actor =
            await getScormAssignmentActor(
                req,
                true
            );

        // =============================================
        // STEP 2: RETRIEVE ASSIGNMENTS
        // =============================================

        const result =
            await listScormAssignmentRecords(

                actor,

                req.query,

                false
            );

        // =============================================
        // STEP 3: RETURN PAGINATED RESPONSE
        // =============================================

        res.set(
            "Cache-Control",
            "no-store"
        );

        return res.status(200).json({

            success: true,

            message:
                "SCORM assignments retrieved successfully",

            ...result
        });

    } catch (error) {

        return handleError(

            res,

            error,

            "retrieve SCORM assignments"
        );
    }
};


// =====================================================
// 38. GET MY SCORM ASSIGNMENTS
// GET /assignments/my
//
// Returns only assignments belonging to the
// authenticated user.
//
// Includes:
// - Course information
// - Assignment date
// - Due date
// - Assignment status
// - Latest training attempt
// - Completion status
// - Success status
// - Progress percentage
// - Score percentage
// - Total learning time
// =====================================================
async function listScormGroupedCourses(actor, query) {

    // =====================================================
    // STEP 1 — VALIDATE QUERY PARAMETERS
    // =====================================================

    rejectUnknownFields(query, [
        "group_by",
        "page",
        "limit",
        "status",
        "course_id"
    ]);

    const {
        page,
        limit,
        offset
    } = getScormAssignmentPagination(query);

    const status = query.status ?? "all";

    if (
        ![
            "all",
            ...SCORM_ASSIGNMENT_STATUSES
        ].includes(status)
    ) {
        throw apiError(
            400,
            "Invalid assignment status"
        );
    }

    const courseId =
        query.course_id === undefined

            ? null

            : validateUUID(
                query.course_id,
                "course_id"
            );

    const params = [
        actor.userId,
        actor.companyId,
        actor.roleId,
        courseId,
        status
    ];

    // =====================================================
    // STEP 2 — BUILD GROUPED COURSE QUERY
    // =====================================================

    const cte = `

        WITH scoped AS (

            SELECT

                a.assignment_id,

                a.course_id,

                a.assigned_at,

                a.completed_at,

                c.title AS course_title,

                c.description AS course_description,

                c.category,

                c.cover_asset_id,

                CASE

                    WHEN a.status = 'active'

                    AND a.due_date <= NOW()

                    THEN 'expired'

                    ELSE a.status

                END AS effective_status,

                t.attempt_id,

                COALESCE(
                    t.completion_status,
                    'not_started'
                ) AS completion_status,

                t.success_status,

                t.score_percentage

            FROM public.scorm_assignments a

            JOIN public.scorm_courses c
                ON c.course_id = a.course_id

            LEFT JOIN LATERAL (

                SELECT

                    attempt_id,

                    completion_status,

                    success_status,

                    score_percentage

                FROM public.scorm_attempts

                WHERE assignment_id = a.assignment_id

                ORDER BY attempt_number DESC

                LIMIT 1

            ) t ON TRUE

            WHERE a.user_id = $1

            AND c.is_deleted = FALSE

            AND (

                $3::int = 1

                OR c.company_id IS NULL

                OR c.company_id = $2::uuid

            )

            AND (

                $4::uuid IS NULL

                OR c.course_id = $4::uuid

            )

        ),

        -- =================================================
        -- SELECT CURRENT ASSIGNMENT FOR EACH COURSE
        -- Prioritize an active assignment.
        -- =================================================

        latest AS (

            SELECT DISTINCT ON (course_id) *

            FROM scoped

            ORDER BY

                course_id,

                (effective_status = 'active') DESC,

                assigned_at DESC,

                assignment_id DESC

        ),

        -- =================================================
        -- GET MOST RECENT COMPLETED TRAINING
        -- =================================================

        last_completed AS (

            SELECT DISTINCT ON (course_id)

                course_id,

                assignment_id,

                attempt_id,

                score_percentage,

                completed_at

            FROM scoped

            WHERE effective_status = 'completed'

            ORDER BY

                course_id,

                completed_at DESC NULLS LAST,

                assigned_at DESC,

                assignment_id DESC

        ),

        -- =================================================
        -- CALCULATE COURSE-LEVEL STATISTICS
        -- =================================================

        stats AS (

            SELECT

                course_id,

                COUNT(*)::int
                    AS total_assignments,

                COUNT(attempt_id)::int
                    AS total_training_attempts,

                COUNT(*) FILTER (

                    WHERE effective_status = 'completed'

                )::int
                    AS completed_training_attempts,

                MAX(score_percentage) FILTER (

                    WHERE effective_status = 'completed'

                ) AS best_completed_score

            FROM scoped

            GROUP BY course_id

        ),

        -- =================================================
        -- ASSEMBLE GROUPED COURSE RECORD
        -- =================================================

        grouped AS (

            SELECT

                latest.*,

                stats.total_assignments,

                stats.total_training_attempts,

                stats.completed_training_attempts,

                stats.best_completed_score,

                last_completed.assignment_id
                    AS latest_completed_assignment_id,

                last_completed.attempt_id
                    AS latest_completed_attempt_id,

                last_completed.score_percentage
                    AS latest_completed_score,

                last_completed.completed_at
                    AS latest_completed_at,

                la.status
                    AS latest_assessment_status,

                la.score_percentage
                    AS latest_assessment_score,

                la.total_questions
                    AS latest_total_questions,

                la.correct_answers_count
                    AS latest_correct_answers_count

            FROM latest

            JOIN stats USING (course_id)

            LEFT JOIN last_completed USING (course_id)

            LEFT JOIN LATERAL (

                SELECT

                    aa.status,

                    aa.score_percentage,

                    jsonb_array_length(
                        aa.question_order
                    ) AS total_questions,

                    (

                        SELECT COUNT(*)::int

                        FROM public.scorm_responses r

                        WHERE r.assessment_attempt_id =
                            aa.assessment_attempt_id

                        AND r.response_type = 'assessment'

                        AND r.result = 'correct'

                    ) AS correct_answers_count

                FROM public.scorm_assessment_attempts aa

                WHERE aa.attempt_id = latest.attempt_id

                AND aa.status IN (
                    'passed',
                    'failed'
                )

                ORDER BY

                    aa.submitted_at DESC NULLS LAST,

                    aa.attempt_number DESC

                LIMIT 1

            ) la ON TRUE

            WHERE $5 = 'all'

            OR latest.effective_status = $5

        )

    `;

    // =====================================================
    // STEP 3 — EXECUTE PAGINATED QUERY
    // =====================================================

    const result = await withTransaction(async client => {

        await client.query(
            `
            SET TRANSACTION
                ISOLATION LEVEL REPEATABLE READ,
                READ ONLY
            `
        );

        // Count unique courses.

        const countResult = await client.query(
            `
            ${cte}

            SELECT COUNT(*)::int AS total

            FROM grouped
            `,
            params
        );

        const total = Number(
            countResult.rows[0].total
        );

        // Retrieve current page.

        const records = await client.query(
            `
            ${cte}

            SELECT *

            FROM grouped

            ORDER BY

                assigned_at DESC,

                course_id

            LIMIT $6

            OFFSET $7
            `,
            [
                ...params,
                limit,
                offset
            ]
        );

        return {

            count: records.rows.length,

            total,

            page,

            limit,

            total_pages: Math.ceil(
                total / limit
            ),

            data: records.rows
        };
    });

    // =====================================================
    // STEP 4 — ATTACH COURSE COVER IMAGES
    // =====================================================

    return {

        ...result,

        data: await attachScormLearnerCoverUrls(
            result.data
        )
    };
}
export const getMyScormAssignments = async (req, res) => {
    try {
        const actor = await getScormAssignmentActor(req, false);

        if (
            has(req.query, "group_by") &&
            req.query.group_by !== "course"
        ) {
            throw apiError(400, "group_by must be course");
        }

        const result = req.query.group_by === "course"

            ? await listScormGroupedCourses(
                actor,
                req.query
            )

            : await listScormAssignmentRecords(
                actor,
                req.query,
                true
            );

        res.set("Cache-Control", "no-store");

        return res.status(200).json({
            success: true,
            message: "Your SCORM assignments retrieved successfully",
            ...result
        });

    } catch (error) {
        return handleError(
            res,
            error,
            "retrieve my SCORM assignments"
        );
    }
};


// =====================================================
// 39. CANCEL SCORM ASSIGNMENT
// PATCH /assignments/:assignmentId/cancel
//
// Only active, unexpired assignments can be cancelled.
//
// Existing learner attempts, assessment results
// and responses are preserved.
// =====================================================

export const cancelScormAssignment = async (req, res) => {

    try {

        const actor =
            await getScormAssignmentActor(
                req,
                true
            );

        const assignmentId = validateUUID(

            req.params.assignmentId,

            "assignment ID"
        );

        const body = validateBody(
            req.body ?? {}
        );

        rejectUnknownFields(
            body,
            []
        );

        const result = await withTransaction(async client => {

            // =========================================
            // STEP 1: DETERMINE AUTHORIZATION SCOPE
            // =========================================

            const params = [assignmentId];

            const scope =
                addScormAssignmentScope(

                    actor,

                    params,

                    "a"
                );

            // =========================================
            // STEP 2: RETRIEVE PARENT COURSE ID
            // =========================================

            const parent = await client.query(
                `
                SELECT

                    a.course_id

                FROM public.scorm_assignments a

                WHERE a.assignment_id = $1

                AND ${scope}
                `,
                params
            );

            if (!parent.rows.length) {
                throw apiError(
                    404,
                    "SCORM assignment not found"
                );
            }

            const courseId =
                parent.rows[0].course_id;

            // =========================================
            // STEP 3: LOCK PARENT COURSE
            //
            // Maintain consistent locking order:
            // Course -> Assignment
            //
            // Cancellation is permitted even when
            // the course has been soft-deleted.
            // =========================================

            await client.query(
                `
                SELECT course_id

                FROM public.scorm_courses

                WHERE course_id = $1

                FOR UPDATE
                `,
                [courseId]
            );

            // =========================================
            // STEP 4: RETRIEVE AND LOCK ASSIGNMENT
            // =========================================

            const assignmentResult =
                await client.query(
                    `
                    SELECT a.*

                    FROM public.scorm_assignments a

                    WHERE a.assignment_id = $1

                    AND ${scope}

                    FOR UPDATE OF a
                    `,
                    params
                );

            if (!assignmentResult.rows.length) {
                throw apiError(
                    404,
                    "SCORM assignment not found"
                );
            }

            const assignment =
                assignmentResult.rows[0];

            // =========================================
            // STEP 5: HANDLE REPEATED CANCELLATION
            // =========================================

            if (assignment.status === "cancelled") {

                return {

                    assignment,

                    alreadyCancelled: true
                };
            }

            // =========================================
            // STEP 6: VALIDATE ASSIGNMENT STATUS
            // =========================================

            if (assignment.status !== "active") {

                throw apiError(

                    409,

                    `Cannot cancel a ${assignment.status} assignment`
                );
            }

            // =========================================
            // STEP 7: CHECK ASSIGNMENT DEADLINE
            // =========================================

            if (
                assignment.due_date &&

                new Date(
                    assignment.due_date
                ).getTime() <= Date.now()
            ) {

                throw apiError(
                    409,
                    "Cannot cancel an expired assignment"
                );
            }

            // =========================================
            // STEP 8: CANCEL ASSIGNMENT
            //
            // Do not delete assignment history.
            // Do not delete completed attempts.
            // Do not delete assessment results.
            // =========================================

            const updated = await client.query(
                `
                UPDATE public.scorm_assignments

                SET

                    status = 'cancelled',

                    updated_at = NOW()

                WHERE assignment_id = $1

                RETURNING *
                `,
                [assignmentId]
            );

            return {

                assignment:
                    updated.rows[0],

                alreadyCancelled: false
            };
        });

        // =============================================
        // STEP 9: RETURN CANCELLED ASSIGNMENT
        // =============================================

        return res.status(200).json({

            success: true,

            message:
                result.alreadyCancelled

                    ? "SCORM assignment is already cancelled"

                    : "SCORM assignment cancelled successfully",

            data:
                result.assignment
        });

    } catch (error) {

        return handleError(

            res,

            error,

            "cancel SCORM assignment"
        );
    }
};


// =====================================================
// END OF TRAINING ASSIGNMENT MANAGEMENT
// =====================================================



// =====================================================
// SECTION 11 — LEARNER RUNTIME AND PROGRESS TRACKING
// =====================================================


// =====================================================
// 40. START SCORM TRAINING ATTEMPT
// POST /assignments/:assignmentId/start
// =====================================================

export const startScormAttempt = scormRuntimeHandler(
    "start SCORM attempt",

    async (req, actor) => {
        const assignmentId = validateUUID(
            req.params.assignmentId,
            "assignment ID"
        );

        const body = validateBody(req.body ?? {});

        rejectUnknownFields(body, [
            "device_info",
            "runtime_mode",
            "launch_id"
        ]);

        const mode = body.runtime_mode ?? "legacy";

        if (!["legacy", "simplified"].includes(mode)) {
            throw apiError(400, "Invalid runtime_mode");
        }

        if (mode === "simplified") {
            validateUUID(body.launch_id, "launch_id");
        } else if (has(body, "launch_id")) {
            throw apiError(
                400,
                "launch_id requires simplified mode"
            );
        }

        const deviceInfo = getScormDeviceInfo(
            body.device_info ?? {}
        );

        return withTransaction(async client => {

            // STEP 1: Verify assignment ownership.

            const context = await lockScormRuntimeAssignment(
                client,
                actor,
                assignmentId
            );

            assertScormRuntimeActive(context);

            const { course } = context;

            // STEP 2: Validate training content.

            const content = await loadScormCourseContent(
                client,
                course.course_id
            );

            const report = buildScormValidationReport(content);

            if (!report.valid) {
                return {
                    status: 422,
                    success: false,
                    message: "Training content is invalid",
                    data: report
                };
            }

            if (
                mode === "simplified" &&
                (
                    content.lessons.filter(
                        lesson => lesson.lesson_type === "assessment"
                    ).length !== 1 ||

                    !content.lessons.some(
                        lesson => lesson.lesson_type === "learning"
                    )
                )
            ) {
                throw apiError(
                    422,
                    "Simplified training requires learning lessons and exactly one final assessment"
                );
            }

            // STEP 3: Retrieve existing attempt.

            const existing = await client.query(
                `
                SELECT *
                FROM public.scorm_attempts
                WHERE assignment_id = $1
                ORDER BY attempt_number DESC
                LIMIT 1
                FOR UPDATE
                `,
                [assignmentId]
            );

            let attempt = existing.rows[0];

            const reusedAttempt = Boolean(attempt);

            if (attempt?.completion_status === "completed") {
                throw apiError(
                    409,
                    "Training has already been completed"
                );
            }

            // STEP 4: Create or reuse training attempt.

            if (!attempt) {
                const inserted = await client.query(
                    `
                    INSERT INTO public.scorm_attempts (
                        assignment_id,
                        course_id,
                        user_id,
                        attempt_number,
                        completion_status,
                        success_status,
                        progress_percentage,
                        last_lesson_id,
                        started_at,
                        last_accessed_at,
                        progress_data
                    )
                    VALUES (
                        $1,
                        $2,
                        $3,
                        1,
                        'incomplete',
                        'unknown',
                        0,
                        $4,
                        clock_timestamp(),
                        clock_timestamp(),
                        $5::jsonb
                    )
                    RETURNING *
                    `,
                    [
                        assignmentId,
                        course.course_id,
                        actor.userId,
                        content.lessons[0]?.lesson_id ?? null,
                        json({
                            completed_block_ids: [],
                            completed_lesson_ids: []
                        })
                    ]
                );

                attempt = inserted.rows[0];

            } else {
                const updated = await client.query(
                    `
                    UPDATE public.scorm_attempts
                    SET
                        completion_status = 'incomplete',
                        started_at = COALESCE(
                            started_at,
                            clock_timestamp()
                        ),
                        last_accessed_at = clock_timestamp()
                    WHERE attempt_id = $1
                    RETURNING *
                    `,
                    [attempt.attempt_id]
                );

                attempt = updated.rows[0];
            }

            // STEP 5: Open learning session.

            const sessionResult = await openScormRuntimeSession(
                client,
                attempt.attempt_id,

                mode === "simplified"
                    ? {
                        ...deviceInfo,
                        runtime_mode: "simplified",
                        launch_id: validateUUID(
                            body.launch_id,
                            "launch_id"
                        )
                    }
                    : deviceInfo
            );

            // STEP 6: Return attempt and session.

            return {
                status:
                    !reusedAttempt || !sessionResult.reused
                        ? 201
                        : 200,

                message: reusedAttempt
                    ? "Training attempt resumed successfully"
                    : "Training attempt started successfully",

                data: {
                    assignment_id: assignmentId,
                    course_id: course.course_id,
                    course_title: course.title,

                    attempt,

                    session: sessionResult.session,

                    reused_attempt: reusedAttempt,

                    reused_session: sessionResult.reused,

                    heartbeat_interval_seconds:
                        SCORM_HEARTBEAT_INTERVAL_SECONDS,

                    session_timeout_seconds:
                        SCORM_SESSION_TIMEOUT_SECONDS
                }
            };
        });
    }
);


// =====================================================
// 41. RESUME SCORM TRAINING ATTEMPT
// GET /attempts/:attemptId/resume
// =====================================================

export const resumeScormAttempt = scormRuntimeHandler(
    "resume SCORM attempt",

    async (req, actor) => {
        const attemptId = validateUUID(
            req.params.attemptId,
            "attempt ID"
        );

        const result = await withTransaction(async client => {

            // STEP 1: Verify attempt ownership.

            const context = await lockScormRuntimeAttempt(
                client,
                actor,
                attemptId
            );

            const {
                attempt,
                assignment,
                course
            } = context;

            if (attempt.completion_status !== "completed") {
                assertScormRuntimeActive(context);
            }

            // STEP 2: Retrieve course content.

            const content = await loadScormCourseContent(
                client,
                course.course_id
            );

            const report = buildScormValidationReport(content);

            if (!report.valid) {
                return {
                    invalid: true,
                    report
                };
            }

            // STEP 3: Retrieve active session.

            const sessionResult = await client.query(
                `
                SELECT *
                FROM public.scorm_sessions
                WHERE attempt_id = $1
                AND status = 'active'
                LIMIT 1
                `,
                [attemptId]
            );

            let session = sessionResult.rows[0] ?? null;

            if (
                session &&
                (
                    isScormSessionTimedOut(session) ||
                    attempt.completion_status === "completed"
                )
            ) {
                session = null;
            }

            // STEP 4: Prepare runtime progress.

            let progress;

            if (attempt.completion_status === "completed") {

                progress = {
                    progress_percentage:
                        Number(attempt.progress_percentage),

                    score_percentage:
                        attempt.score_percentage == null
                            ? null
                            : Number(attempt.score_percentage),

                    ready_to_complete: true,
                    pending_items: []
                };

            } else if (isScormSimplifiedSession(session)) {

                progress = {
                    progress_percentage: 0,
                    score_percentage: null,
                    ready_to_complete: false,
                    pending_items: [],
                    completed_lesson_ids: [],
                    total_required_items: 0,
                    total_completed_items: 0,
                    total_required_assessments: 1,
                    passed_assessments: 0
                };

            } else {

                progress = await calculateScormRuntimeProgress(
                    client,
                    attempt
                );
            }

            return {
                attempt,
                assignment,
                session,
                progress,
                content
            };
        });

        if (result.invalid) {
            return {
                status: 422,
                success: false,
                message: "Training content is invalid",
                data: result.report
            };
        }

        // STEP 5: Sanitize learner-facing content.

        const learnerContent = await buildScormLearnerContent(
            result.content
        );

        // STEP 6: Return training content and runtime state.

        return {
            message: "Training content retrieved successfully",

            data: {
                assignment: result.assignment,
                attempt: result.attempt,
                session: result.session,

                course: learnerContent,

                progress: result.progress,

                requires_new_session:
                    !result.session &&
                    result.attempt.completion_status !== "completed",

                heartbeat_interval_seconds:
                    SCORM_HEARTBEAT_INTERVAL_SECONDS
            }
        };
    }
);


// =====================================================
// 42. UPDATE SCORM ATTEMPT PROGRESS
// PATCH /attempts/:attemptId/progress
// =====================================================

export const updateScormAttemptProgress = scormRuntimeHandler(
    "update SCORM attempt progress",

    async (req, actor) => {
        const attemptId = validateUUID(
            req.params.attemptId,
            "attempt ID"
        );

        const body = validateBody(req.body);

        rejectUnknownFields(body, [
            "session_id",
            "last_lesson_id",
            "last_block_id",
            "lesson_location",
            "completed_block_ids",
            "suspend_data"
        ]);

        return withTransaction(async client => {

            // STEP 1: Verify attempt and session.

            const context = await lockScormRuntimeAttempt(
                client,
                actor,
                attemptId
            );

            assertScormRuntimeActive(context);

            const { course, attempt } = context;

            const session = await requireScormActiveSession(
                client,
                attemptId,
                body.session_id
            );

            // Simplified mode does not save incremental progress.

            if (isScormSimplifiedSession(session)) {
                throw apiError(
                    409,
                    "Incremental progress is disabled in simplified mode"
                );
            }

            // STEP 2: Validate bookmark.

            let lessonId = attempt.last_lesson_id;
            let blockId = attempt.last_block_id;

            if (has(body, "last_lesson_id")) {
                lessonId = body.last_lesson_id === null

                    ? null

                    : validateUUID(
                        body.last_lesson_id,
                        "last_lesson_id"
                    );

                if (lessonId !== attempt.last_lesson_id) {
                    blockId = null;
                }
            }

            if (has(body, "last_block_id")) {
                blockId = body.last_block_id === null

                    ? null

                    : validateUUID(
                        body.last_block_id,
                        "last_block_id"
                    );
            }

            if (lessonId) {
                await getScormRuntimeLesson(
                    client,
                    course.course_id,
                    lessonId
                );
            }

            if (blockId) {
                const block = await getScormRuntimeBlock(
                    client,
                    course.course_id,
                    blockId
                );

                if (!lessonId || block.lesson_id !== lessonId) {
                    throw apiError(
                        400,
                        "Block does not belong to the selected lesson"
                    );
                }
            }

            // STEP 3: Retrieve eligible learning blocks.

            const allowed = await client.query(
                `
                SELECT b.block_id
                FROM public.scorm_blocks b
                JOIN public.scorm_lessons l
                    ON l.lesson_id = b.lesson_id
                WHERE l.course_id = $1
                AND l.lesson_type = 'learning'
                AND b.block_type <> 'knowledge_check'
                `,
                [course.course_id]
            );

            const allowedIds = new Set(
                allowed.rows.map(row => row.block_id)
            );

            const completedIds = new Set(
                (
                    attempt.progress_data?.completed_block_ids
                    ?? []
                ).filter(id => allowedIds.has(id))
            );

            // STEP 4: Validate newly completed blocks.

            if (has(body, "completed_block_ids")) {
                if (
                    !Array.isArray(body.completed_block_ids) ||
                    body.completed_block_ids.length >
                        SCORM_MAX_PROGRESS_BLOCKS
                ) {
                    throw apiError(
                        400,
                        "Invalid completed_block_ids"
                    );
                }

                for (const value of body.completed_block_ids) {
                    const id = validateUUID(
                        value,
                        "completed block ID"
                    );

                    if (!allowedIds.has(id)) {
                        throw apiError(
                            400,
                            "Invalid learning block or knowledge check"
                        );
                    }

                    completedIds.add(id);
                }
            }

            if (completedIds.size > SCORM_MAX_PROGRESS_BLOCKS) {
                throw apiError(
                    413,
                    "Maximum saved block count exceeded"
                );
            }

            // STEP 5: Prepare progress data.

            const progressData = {
                ...attempt.progress_data,
                completed_block_ids: [...completedIds]
            };

            const lessonLocation = has(body, "lesson_location")

                ? validateText(
                    body.lesson_location,
                    "lesson_location",
                    2000,
                    true
                )

                : attempt.lesson_location;

            const suspendData = has(body, "suspend_data")

                ? validateText(
                    body.suspend_data,
                    "suspend_data",
                    16000,
                    true
                )

                : attempt.suspend_data;

            // STEP 6: Save progress for legacy runtime.

            const saved = await client.query(
                `
                UPDATE public.scorm_attempts
                SET
                    last_lesson_id = $2,
                    last_block_id = $3,
                    lesson_location = $4,
                    suspend_data = $5,
                    progress_data = $6::jsonb,
                    last_accessed_at = clock_timestamp()
                WHERE attempt_id = $1
                RETURNING *
                `,
                [
                    attemptId,
                    lessonId,
                    blockId,
                    lessonLocation,
                    suspendData,
                    json(progressData)
                ]
            );

            // STEP 7: Recalculate progress.

            const result = await saveScormCalculatedProgress(
                client,
                saved.rows[0]
            );

            return {
                message: "Training progress saved successfully",
                data: result
            };
        });
    }
);


// =====================================================
// 43. SUBMIT SCORM ASSESSMENT
// POST /attempts/:attemptId/assessments/submit
// =====================================================
async function lockScormSimplifiedAssessment(
    client,
    context,
    assessmentId,
    sessionId
) {

    const result = await client.query(
        `
        SELECT *

        FROM public.scorm_assessment_attempts

        WHERE assessment_attempt_id = $1

        AND attempt_id = $2

        AND course_id = $3

        AND learning_session_id = $4

        FOR UPDATE
        `,
        [
            assessmentId,

            context.attempt.attempt_id,

            context.course.course_id,

            sessionId
        ]
    );

    if (!result.rows.length) {

        throw apiError(
            404,
            "Assessment not found in this learning session"
        );
    }

    return result.rows[0];
}
export const checkScormAssessmentAnswer =
    scormRuntimeHandler(

        "check SCORM assessment answer",

        async (req, actor) => {

            // =============================================
            // STEP 1 — VALIDATE REQUEST PARAMETERS
            // =============================================

            const attemptId = validateUUID(
                req.params.attemptId,
                "attempt ID"
            );

            const assessmentId = validateUUID(
                req.params.assessmentAttemptId,
                "assessment attempt ID"
            );

            const body = validateBody(req.body);

            rejectUnknownFields(body, [
                "session_id",
                "question_id",
                "selected_option_ids"
            ]);

            const questionId = validateUUID(
                body.question_id,
                "question_id"
            );

            return withTransaction(async client => {

                // =========================================
                // STEP 2 — VALIDATE TRAINING ATTEMPT
                // =========================================

                const context =
                    await lockScormRuntimeAttempt(
                        client,
                        actor,
                        attemptId
                    );

                assertScormRuntimeActive(context);

                // =========================================
                // STEP 3 — VALIDATE LEARNING SESSION
                // =========================================

                const session =
                    await requireScormActiveSession(
                        client,
                        attemptId,
                        body.session_id
                    );

                if (!isScormSimplifiedSession(session)) {

                    throw apiError(
                        409,
                        "Check Answer requires simplified runtime mode"
                    );
                }

                // =========================================
                // STEP 4 — LOCK ASSESSMENT ATTEMPT
                // =========================================

                const aa =
                    await lockScormSimplifiedAssessment(
                        client,
                        context,
                        assessmentId,
                        session.session_id
                    );

                if (aa.status !== "in_progress") {

                    throw apiError(
                        409,
                        "Assessment is no longer active"
                    );
                }

                // =========================================
                // STEP 5 — RETRIEVE QUESTIONS
                // =========================================

                const questions =
                    await getScormRuntimeQuestions(
                        client,
                        aa.lesson_id
                    );

                // Verify the saved assessment question
                // and option ordering.

                buildScormRuntimeQuestions(
                    questions,
                    aa
                );

                const question = questions.find(
                    item =>
                        item.question_id === questionId
                );

                if (
                    !question ||

                    !aa.question_order.includes(questionId)
                ) {

                    throw apiError(
                        400,
                        "Question does not belong to assessment"
                    );
                }

                // =========================================
                // STEP 6 — VALIDATE SELECTED ANSWERS
                // =========================================

                const selected =
                    validateScormSelectedAnswers(
                        body.selected_option_ids,
                        question.options,
                        question.question_type
                    );

                if (!selected.length) {

                    throw apiError(
                        400,
                        "Select at least one answer"
                    );
                }

                // =========================================
                // STEP 7 — CHECK IF ANSWER IS LOCKED
                // =========================================

                const locked =
                    aa.checked_answers ?? {};

                if (has(locked, questionId)) {

                    // Return the previously checked answer.
                    // Do not allow changes after revealing
                    // the correct answer.

                    return {

                        message: "Answer already checked",

                        data: locked[questionId]
                    };
                }

                // =========================================
                // STEP 8 — EVALUATE ANSWER
                // =========================================

                const correct =
                    evaluateScormRuntimeAnswer(
                        selected,
                        question.correct_answer
                    );

                const answer = {

                    question_id: questionId,

                    selected_option_ids: selected,

                    correct_option_ids:
                        question.correct_answer,

                    result: correct

                        ? "correct"

                        : "incorrect",

                    marks_obtained: correct

                        ? Number(question.marks)

                        : 0,

                    feedback: correct

                        ? question.correct_feedback

                        : question.incorrect_feedback
                };

                // =========================================
                // STEP 9 — SAVE TEMPORARY CHECKED ANSWER
                // =========================================

                await client.query(
                    `
                    UPDATE
                        public.scorm_assessment_attempts

                    SET checked_answers =
                        checked_answers || $2::jsonb

                    WHERE assessment_attempt_id = $1
                    `,
                    [
                        assessmentId,

                        json({
                            [questionId]: answer
                        })
                    ]
                );

                // =========================================
                // STEP 10 — RETURN IMMEDIATE FEEDBACK
                // =========================================

                return {

                    message: correct

                        ? "Correct answer"

                        : "Incorrect answer",

                    data: answer
                };
            });
        }
    );
async function simplifiedAssessmentResult(
    client,
    aa,
    alreadySubmitted = false
) {

    // =====================================================
    // STEP 1 — COUNT CORRECT ANSWERS
    // =====================================================

    const count = await client.query(
        `
        SELECT

            COUNT(*)::int
                AS total_questions,

            COUNT(*) FILTER (

                WHERE result = 'correct'

            )::int
                AS correct_answers_count

        FROM public.scorm_responses

        WHERE assessment_attempt_id = $1

        AND response_type = 'assessment'
        `,
        [
            aa.assessment_attempt_id
        ]
    );

    // =====================================================
    // STEP 2 — REMOVE TEMPORARY ANSWERS FROM RESPONSE
    // =====================================================

    const {
        checked_answers,
        ...assessment
    } = aa;

    const passed = aa.status === "passed";

    // =====================================================
    // STEP 3 — RETURN FINAL RESULT
    // =====================================================

    return {

        message: passed

            ? "Training completed successfully"

            : "Assessment submitted. Passing score not achieved.",

        data: {

            assessment,

            passed,

            training_completed: passed,

            completion_status: passed

                ? "completed"

                : "incomplete",

            already_submitted: alreadySubmitted,

            attempts_remaining: null,

            ...count.rows[0]
        }
    };
}
async function submitScormSimplifiedTraining(
    actor,
    attemptId,
    assessmentId,
    body
) {

    // =====================================================
    // STEP 1 — VALIDATE SESSION ID
    // =====================================================

    const sessionId = validateUUID(
        body.session_id,
        "session_id"
    );

    // Preserve compatibility with clients that
    // optionally send an answers array.

    if (

        has(body, "answers") &&

        (

            !Array.isArray(body.answers) ||

            body.answers.length > 10000

        )

    ) {

        throw apiError(
            400,
            "answers must be a valid array when supplied"
        );
    }

    // =====================================================
    // STEP 2 — START DATABASE TRANSACTION
    // =====================================================

    return withTransaction(async client => {

        // =================================================
        // STEP 3 — LOCK TRAINING ATTEMPT
        // =================================================

        const context =
            await lockScormRuntimeAttempt(
                client,
                actor,
                attemptId
            );

        // =================================================
        // STEP 4 — LOCK LEARNING SESSION
        // =================================================

        const session =
            await lockScormRuntimeSession(
                client,
                attemptId,
                sessionId
            );

        if (!isScormSimplifiedSession(session)) {

            throw apiError(
                409,
                "Simplified learning session required"
            );
        }

        // =================================================
        // STEP 5 — LOCK ASSESSMENT ATTEMPT
        // =================================================

        const aa =
            await lockScormSimplifiedAssessment(
                client,
                context,
                assessmentId,
                sessionId
            );

        // =================================================
        // STEP 6 — PREVENT DUPLICATE SUBMISSION
        // =================================================

        if (
            ["passed", "failed"].includes(aa.status)
        ) {

            return simplifiedAssessmentResult(
                client,
                aa,
                true
            );
        }

        // =================================================
        // STEP 7 — VALIDATE ACTIVE RUNTIME
        // =================================================

        assertScormRuntimeActive(context);

        if (

            session.status !== "active" ||

            aa.status !== "in_progress"

        ) {

            throw apiError(
                409,
                "Assessment session is no longer active"
            );
        }

        // =================================================
        // STEP 8 — VALIDATE FINAL ASSESSMENT LESSON
        // =================================================

        const assessmentLessons =
            await client.query(
                `
                SELECT lesson_id

                FROM public.scorm_lessons

                WHERE course_id = $1

                AND lesson_type = 'assessment'
                `,
                [
                    context.course.course_id
                ]
            );

        if (

            assessmentLessons.rows.length !== 1 ||

            assessmentLessons.rows[0].lesson_id !==
                aa.lesson_id

        ) {

            throw apiError(
                409,
                "Final assessment has changed; restart training"
            );
        }

        // =================================================
        // STEP 9 — RETRIEVE ASSESSMENT QUESTIONS
        // =================================================

        const questions =
            await getScormRuntimeQuestions(
                client,
                aa.lesson_id
            );

        const ordered =
            buildScormRuntimeQuestions(
                questions,
                aa
            );

        if (

            ordered.length !== questions.length ||

            !questions.length

        ) {

            throw apiError(
                409,
                "Assessment questions have changed"
            );
        }

        // =================================================
        // STEP 10 — VERIFY ALL ANSWERS HAVE BEEN CHECKED
        // =================================================

        const checked =
            aa.checked_answers ?? {};

        if (

            Object.keys(checked).length !==
                questions.length

            ||

            ordered.some(

                question =>
                    !has(
                        checked,
                        question.question_id
                    )

            )

        ) {

            throw apiError(
                400,
                "Check every answer before completing training"
            );
        }

        // =================================================
        // STEP 11 — CALCULATE TOTAL AND OBTAINED MARKS
        // =================================================

        let total = 0;

        let obtained = 0;

        const evaluation = questions.map(question => {

            // Use only answers previously locked
            // by the server.

            const selected =
                validateScormSelectedAnswers(

                    checked[
                        question.question_id
                    ].selected_option_ids,

                    question.options,

                    question.question_type
                );

            if (!selected.length) {

                throw apiError(
                    409,
                    "Invalid checked answer"
                );
            }

            // Calculate using integer hundredths
            // to reduce floating-point accumulation errors.

            const marks = Math.round(
                Number(question.marks) * 100
            );

            if (

                !Number.isSafeInteger(marks) ||

                marks <= 0

            ) {

                throw apiError(
                    422,
                    "Invalid assessment marks"
                );
            }

            const correct =
                evaluateScormRuntimeAnswer(
                    selected,
                    question.correct_answer
                );

            total += marks;

            obtained += correct ? marks : 0;

            return {

                question_id:
                    question.question_id,

                selected_option_ids:
                    selected,

                result: correct

                    ? "correct"

                    : "incorrect",

                marks_obtained: correct

                    ? marks / 100

                    : 0
            };
        });

        // =================================================
        // STEP 12 — VALIDATE TOTAL MARKS
        // =================================================

        if (

            !Number.isSafeInteger(total) ||

            total <= 0 ||

            total !== Math.round(
                Number(aa.total_marks) * 100
            )

        ) {

            throw apiError(
                409,
                "Assessment marks have changed"
            );
        }

        // =================================================
        // STEP 13 — CALCULATE FINAL PERCENTAGE
        // =================================================

        const score = Number(
            (
                obtained /
                total *
                100
            ).toFixed(2)
        );

        const passed =
            score >= Number(
                aa.passing_percentage
            );

        // =================================================
        // STEP 14 — SAVE PERMANENT ASSESSMENT RESPONSES
        // =================================================

        await client.query(
            `
            INSERT INTO public.scorm_responses (

                attempt_id,

                course_id,

                lesson_id,

                assessment_attempt_id,

                question_id,

                response_type,

                learner_response,

                result,

                marks_obtained,

                response_sequence

            )

            SELECT

                $1,

                $2,

                $3,

                $4,

                r.question_id,

                'assessment',

                r.selected_option_ids,

                r.result,

                r.marks_obtained,

                1

            FROM jsonb_to_recordset(
                $5::jsonb
            ) AS r(

                question_id UUID,

                selected_option_ids JSONB,

                result TEXT,

                marks_obtained NUMERIC

            )
            `,
            [
                attemptId,

                context.course.course_id,

                aa.lesson_id,

                assessmentId,

                json(evaluation)
            ]
        );

        // =================================================
        // STEP 15 — SAVE FINAL ASSESSMENT RESULT
        // =================================================

        const updated =
            await client.query(
                `
                UPDATE public.scorm_assessment_attempts

                SET

                    marks_obtained = $2,

                    score_percentage = $3,

                    status = $4,

                    submitted_at = clock_timestamp(),

                    checked_answers = '{}'::jsonb

                WHERE assessment_attempt_id = $1

                RETURNING *
                `,
                [

                    assessmentId,

                    obtained / 100,

                    score,

                    passed
                        ? "passed"
                        : "failed"

                ]
            );

        // =================================================
        // STEP 16 — HANDLE PASSED ASSESSMENT
        // =================================================

        if (passed) {

            // Complete training attempt.

            await client.query(
                `
                UPDATE public.scorm_attempts

                SET

                    completion_status = 'completed',

                    success_status = 'passed',

                    progress_percentage = 100,

                    score_percentage = $2,

                    completed_at = clock_timestamp(),

                    last_accessed_at = clock_timestamp()

                WHERE attempt_id = $1
                `,
                [
                    attemptId,
                    score
                ]
            );

            // Complete training assignment.

            await client.query(
                `
                UPDATE public.scorm_assignments

                SET

                    status = 'completed',

                    completed_at = clock_timestamp()

                WHERE assignment_id = $1
                `,
                [
                    context.assignment.assignment_id
                ]
            );

            // Close all related active sessions
            // and unfinished assessment drafts.

            await closeScormAssignmentRuntime(
                client,

                [
                    context.assignment.assignment_id
                ],

                "training_completed"
            );

        } else {

            // =============================================
            // STEP 17 — HANDLE FAILED ASSESSMENT
            // =============================================

            // Save score and failure status,
            // but keep training incomplete.

            await client.query(
                `
                UPDATE public.scorm_attempts

                SET

                    success_status = 'failed',

                    score_percentage = $2,

                    last_accessed_at = clock_timestamp()

                WHERE attempt_id = $1
                `,
                [
                    attemptId,
                    score
                ]
            );

            // Close current learning session.

            await client.query(
                `
                UPDATE public.scorm_sessions

                SET

                    status = 'ended',

                    ended_at = clock_timestamp(),

                    exit_reason = 'learner_exit'

                WHERE session_id = $1
                `,
                [
                    sessionId
                ]
            );
        }

        // =================================================
        // STEP 18 — RETURN FINAL RESULT
        // =================================================

        return simplifiedAssessmentResult(
            client,
            updated.rows[0]
        );

    });
}
export const submitScormAssessment = scormRuntimeHandler(
    "submit SCORM assessment",

    async (req, actor) => {
        const attemptId = validateUUID(
            req.params.attemptId,
            "attempt ID"
        );

        const body = validateBody(req.body);

        rejectUnknownFields(body, [
            "session_id",
            "assessment_attempt_id",
            "answers",
            "complete_training"
        ]);

        const assessmentAttemptId = validateUUID(
            body.assessment_attempt_id,
            "assessment_attempt_id"
        );

        if (
            has(body, "complete_training") &&
            typeof body.complete_training !== "boolean"
        ) {
            throw apiError(
                400,
                "complete_training must be a boolean"
            );
        }

        // =============================================
        // SIMPLIFIED ONLINE TRAINING
        // =============================================

        if (body.complete_training === true) {
            return submitScormSimplifiedTraining(
                actor,
                attemptId,
                assessmentAttemptId,
                body
            );
        }

        // =============================================
        // LEGACY ASSESSMENT SUBMISSION
        // =============================================

        if (
            !Array.isArray(body.answers) ||
            body.answers.length > 10000
        ) {
            throw apiError(
                400,
                "answers must be a valid array"
            );
        }

        return withTransaction(async client => {

            // STEP 1: Verify attempt and session.

            const context = await lockScormRuntimeAttempt(
                client,
                actor,
                attemptId
            );

            assertScormRuntimeActive(context);

            const { course, attempt } = context;

            const session = await requireScormActiveSession(
                client,
                attemptId,
                body.session_id
            );

            if (isScormSimplifiedSession(session)) {
                throw apiError(
                    409,
                    "Use complete_training: true for simplified sessions"
                );
            }

            // STEP 2: Retrieve assessment attempt.

            const result = await client.query(
                `
                SELECT *
                FROM public.scorm_assessment_attempts
                WHERE assessment_attempt_id = $1
                AND attempt_id = $2
                AND course_id = $3
                FOR UPDATE
                `,
                [
                    assessmentAttemptId,
                    attemptId,
                    course.course_id
                ]
            );

            if (!result.rows.length) {
                throw apiError(
                    404,
                    "Assessment attempt not found"
                );
            }

            const assessment = result.rows[0];

            if (["passed", "failed"].includes(assessment.status)) {
                return {
                    message: "Assessment already submitted",
                    data: {
                        assessment,
                        already_submitted: true
                    }
                };
            }

            if (assessment.status !== "in_progress") {
                throw apiError(
                    409,
                    "Assessment attempt is no longer active"
                );
            }

            // STEP 3: Retrieve assessment settings.

            const lesson = await getScormRuntimeLesson(
                client,
                course.course_id,
                assessment.lesson_id
            );

            assertScormAssessmentLesson(lesson);

            const settings = getScormAssessmentSettings(
                {},
                lesson.settings ?? {}
            );

            // STEP 4: Validate legacy assessment time limit.

            if (isScormAssessmentTimedOut(assessment, lesson)) {
                await cleanupScormInactiveAssessments(
                    client,
                    lesson.lesson_id
                );

                return {
                    status: 409,
                    success: false,
                    message: "Assessment time limit exceeded"
                };
            }

            // STEP 5: Retrieve assessment questions.

            const questions = await getScormRuntimeQuestions(
                client,
                lesson.lesson_id
            );

            const questionMap = new Map(
                questions.map(question => [
                    question.question_id,
                    question
                ])
            );

            const order = assessment.question_order;

            if (
                !Array.isArray(order) ||
                order.length !== questions.length ||
                new Set(order).size !== order.length ||
                order.some(id => !questionMap.has(id))
            ) {
                throw apiError(
                    409,
                    "Assessment questions have changed"
                );
            }

            buildScormRuntimeQuestions(
                questions,
                assessment
            );

            // STEP 6: Validate submitted answers.

            const submittedAnswers = new Map();

            for (const item of body.answers) {
                const answer = validateBody(item);

                rejectUnknownFields(answer, [
                    "question_id",
                    "selected_option_ids"
                ]);

                const questionId = validateUUID(
                    answer.question_id,
                    "question_id"
                );

                const question = questionMap.get(questionId);

                if (!question) {
                    throw apiError(
                        400,
                        "Question does not belong to this assessment"
                    );
                }

                if (submittedAnswers.has(questionId)) {
                    throw apiError(
                        400,
                        "Duplicate question response"
                    );
                }

                const selected = validateScormSelectedAnswers(
                    answer.selected_option_ids,
                    question.options,
                    question.question_type
                );

                submittedAnswers.set(
                    questionId,
                    selected
                );
            }

            // STEP 7: Evaluate answers.

            let totalMarksCents = 0;
            let obtainedMarksCents = 0;
            let correctCount = 0;

            const evaluation = [];

            for (const questionId of order) {
                const question = questionMap.get(questionId);

                const selected =
                    submittedAnswers.get(questionId) ?? [];

                const correct = evaluateScormRuntimeAnswer(
                    selected,
                    question.correct_answer
                );

                const marksCents = Math.round(
                    Number(question.marks) * 100
                );

                if (
                    !Number.isSafeInteger(marksCents) ||
                    marksCents <= 0
                ) {
                    throw apiError(
                        422,
                        "Assessment contains invalid marks"
                    );
                }

                const awardedCents = correct
                    ? marksCents
                    : 0;

                totalMarksCents += marksCents;
                obtainedMarksCents += awardedCents;

                if (correct) {
                    correctCount++;
                }

                evaluation.push({
                    question_id: questionId,

                    selected_option_ids: selected,

                    result: correct
                        ? "correct"
                        : "incorrect",

                    marks_obtained: awardedCents / 100,

                    feedback: correct
                        ? question.correct_feedback
                        : question.incorrect_feedback
                });
            }

            if (
                !Number.isSafeInteger(totalMarksCents) ||
                totalMarksCents <= 0 ||
                totalMarksCents > 9999999999 ||
                totalMarksCents !== Math.round(
                    Number(assessment.total_marks) * 100
                )
            ) {
                throw apiError(
                    409,
                    "Assessment marks have changed or are invalid"
                );
            }

            // STEP 8: Save individual responses.

            await client.query(
                `
                INSERT INTO public.scorm_responses (
                    attempt_id,
                    course_id,
                    lesson_id,
                    assessment_attempt_id,
                    question_id,
                    response_type,
                    learner_response,
                    result,
                    marks_obtained,
                    response_sequence
                )
                SELECT
                    $1,
                    $2,
                    $3,
                    $4,
                    r.question_id,
                    'assessment',
                    r.selected_option_ids,
                    r.result,
                    r.marks_obtained,
                    1

                FROM jsonb_to_recordset($5::jsonb) AS r(
                    question_id UUID,
                    selected_option_ids JSONB,
                    result TEXT,
                    marks_obtained NUMERIC
                )
                `,
                [
                    attemptId,
                    course.course_id,
                    lesson.lesson_id,
                    assessmentAttemptId,
                    json(evaluation)
                ]
            );

            // STEP 9: Calculate final score.

            const scorePercentage = Number(
                (
                    obtainedMarksCents /
                    totalMarksCents *
                    100
                ).toFixed(2)
            );

            const passed =
                scorePercentage >= Number(
                    assessment.passing_percentage
                );

            // STEP 10: Save assessment result.

            const updated = await client.query(
                `
                UPDATE public.scorm_assessment_attempts
                SET
                    total_marks = $2,
                    marks_obtained = $3,
                    score_percentage = $4,
                    status = $5,
                    submitted_at = clock_timestamp(),

                    duration_seconds = GREATEST(
                        0,
                        FLOOR(
                            EXTRACT(
                                EPOCH FROM
                                clock_timestamp() - started_at
                            )
                        )
                    )::BIGINT

                WHERE assessment_attempt_id = $1
                RETURNING *
                `,
                [
                    assessmentAttemptId,
                    totalMarksCents / 100,
                    obtainedMarksCents / 100,
                    scorePercentage,
                    passed ? "passed" : "failed"
                ]
            );

            // STEP 11: Recalculate legacy training progress.

            const progress = await saveScormCalculatedProgress(
                client,
                attempt
            );

            const attemptCount = await client.query(
                `
                SELECT COUNT(*)::INTEGER AS total
                FROM public.scorm_assessment_attempts
                WHERE attempt_id = $1
                AND lesson_id = $2
                `,
                [
                    attemptId,
                    lesson.lesson_id
                ]
            );

            const attemptsRemaining = passed

                ? 0

                : settings.maximum_attempts === null

                    ? null

                    : Math.max(
                        0,
                        settings.maximum_attempts -
                            Number(attemptCount.rows[0].total)
                    );

            // STEP 12: Return assessment result.

            return {
                message: passed
                    ? "Assessment passed successfully"
                    : "Assessment submitted. Passing score not achieved.",

                data: {
                    assessment: updated.rows[0],

                    passed,

                    correct_answers_count: correctCount,

                    total_questions: questions.length,

                    attempts_remaining: attemptsRemaining,

                    progress: progress.progress,

                    ...(settings.show_feedback
                        ? { responses: evaluation }
                        : {})
                }
            };
        });
    }
);


// =====================================================
// 44. FINISH SCORM TRAINING ATTEMPT
// POST /attempts/:attemptId/finish
// =====================================================

export const finishScormAttempt = scormRuntimeHandler(
    "finish SCORM attempt",

    async (req, actor) => {
        const attemptId = validateUUID(
            req.params.attemptId,
            "attempt ID"
        );

        const body = validateBody(req.body ?? {});

        rejectUnknownFields(body, [
            "session_id"
        ]);

        return withTransaction(async client => {

            // STEP 1: Verify attempt ownership.

            const context = await lockScormRuntimeAttempt(
                client,
                actor,
                attemptId
            );

            const {
                attempt,
                assignment
            } = context;

            // Prevent duplicate completion.

            if (
                attempt.completion_status === "completed" &&
                assignment.status === "completed"
            ) {
                return {
                    message: "Training is already completed",
                    data: {
                        attempt,
                        assignment,
                        already_completed: true
                    }
                };
            }

            assertScormRuntimeActive(context);

            const session = await requireScormActiveSession(
                client,
                attemptId,
                body.session_id
            );

            // Simplified mode completes through assessment submission.

            if (isScormSimplifiedSession(session)) {
                throw apiError(
                    409,
                    "Use Complete Training via assessment submission in simplified mode"
                );
            }

            // STEP 2: Validate legacy completion requirements.

            const calculated = await saveScormCalculatedProgress(
                client,
                attempt
            );

            if (!calculated.progress.ready_to_complete) {
                return {
                    status: 409,
                    success: false,
                    message:
                        "Training completion requirements have not been satisfied",
                    data: calculated.progress
                };
            }

            // STEP 3: Close session.

            const endedSession = await recordScormSessionTime(
                client,
                session,
                {
                    close: true,
                    exitReason: "training_completed"
                }
            );

            const successStatus =
                calculated.progress.total_required_assessments > 0
                    ? "passed"
                    : "unknown";

            // STEP 4: Complete training attempt.

            const attemptResult = await client.query(
                `
                UPDATE public.scorm_attempts
                SET
                    completion_status = 'completed',
                    success_status = $2,
                    progress_percentage = 100,
                    score_percentage = $3,
                    completed_at = clock_timestamp(),
                    last_accessed_at = clock_timestamp()
                WHERE attempt_id = $1
                RETURNING *
                `,
                [
                    attemptId,
                    successStatus,
                    calculated.progress.score_percentage
                ]
            );

            // STEP 5: Complete training assignment.

            const assignmentResult = await client.query(
                `
                UPDATE public.scorm_assignments
                SET
                    status = 'completed',
                    completed_at = clock_timestamp()
                WHERE assignment_id = $1
                RETURNING *
                `,
                [assignment.assignment_id]
            );

            // STEP 6: Close remaining runtime records.

            await closeScormAssignmentRuntime(
                client,
                [assignment.assignment_id],
                "training_completed"
            );

            // STEP 7: Return completion details.

            return {
                message: "SCORM training completed successfully",

                data: {
                    attempt: attemptResult.rows[0],
                    assignment: assignmentResult.rows[0],
                    session: endedSession,
                    progress: calculated.progress
                }
            };
        });
    }
);


// =====================================================
// 45. START SCORM ASSESSMENT
// POST /attempts/:attemptId/assessments/start
// =====================================================

export const startScormAssessment = scormRuntimeHandler(
    "start SCORM assessment",

    async (req, actor) => {
        const attemptId = validateUUID(
            req.params.attemptId,
            "attempt ID"
        );

        const body = validateBody(req.body);

        rejectUnknownFields(body, [
            "session_id",
            "lesson_id"
        ]);

        const lessonId = validateUUID(
            body.lesson_id,
            "lesson_id"
        );

        return withTransaction(async client => {

            // =============================================
            // STEP 1: VERIFY ATTEMPT AND SESSION
            // =============================================

            const context = await lockScormRuntimeAttempt(
                client,
                actor,
                attemptId
            );

            assertScormRuntimeActive(context);

            const { course } = context;

            const session = await requireScormActiveSession(
                client,
                attemptId,
                body.session_id
            );

            // =============================================
            // STEP 2: RETRIEVE ASSESSMENT LESSON
            // =============================================

            const lesson = await getScormRuntimeLesson(
                client,
                course.course_id,
                lessonId
            );

            assertScormAssessmentLesson(lesson);

            const settings = getScormAssessmentSettings(
                {},
                lesson.settings ?? {}
            );

            const simplified = isScormSimplifiedSession(session);

            if (simplified) {

                const assessments = await client.query(
                    `
                    SELECT lesson_id
                    FROM public.scorm_lessons
                    WHERE course_id = $1
                    AND lesson_type = 'assessment'
                    `,
                    [course.course_id]
                );

                if (
                    assessments.rows.length !== 1 ||
                    assessments.rows[0].lesson_id !== lessonId
                ) {
                    throw apiError(
                        422,
                        "Simplified training requires exactly one final assessment"
                    );
                }
            }

            // =============================================
            // STEP 3: CLEAN UP INACTIVE ASSESSMENTS
            // =============================================

            await cleanupScormInactiveAssessments(
                client,
                lessonId
            );

            // =============================================
            // STEP 4: RETRIEVE ASSESSMENT HISTORY
            // =============================================

            const previous = await client.query(
                `
                SELECT *
                FROM public.scorm_assessment_attempts
                WHERE attempt_id = $1
                AND lesson_id = $2
                ORDER BY attempt_number DESC
                FOR UPDATE
                `,
                [
                    attemptId,
                    lessonId
                ]
            );

            const history = previous.rows;

            // Only legacy mode blocks starting after a pass.

            if (
                !simplified &&
                history.some(row => row.status === "passed")
            ) {
                throw apiError(
                    409,
                    "This assessment has already been passed"
                );
            }

            // =============================================
            // STEP 5: RETRIEVE AND VALIDATE QUESTIONS
            // =============================================

            const questions = await getScormRuntimeQuestions(
                client,
                lessonId
            );

            for (const question of questions) {
                getScormQuestionData(
                    {},
                    {
                        ...question,
                        marks: Number(question.marks)
                    }
                );
            }

            let assessment = history.find(
                row =>
                    row.status === "in_progress" &&
                    (
                        !simplified ||
                        row.learning_session_id === session.session_id
                    )
            );

            const reusedAttempt = Boolean(assessment);

            // =============================================
            // STEP 6: CREATE NEW ASSESSMENT ATTEMPT
            // =============================================

            if (!assessment) {

                // Maximum attempts apply only to legacy mode.

                if (
                    !simplified &&
                    settings.maximum_attempts !== null &&
                    history.length >= settings.maximum_attempts
                ) {
                    throw apiError(
                        409,
                        "Maximum assessment attempts exceeded"
                    );
                }

                const attemptNumber = history.length

                    ? Number(history[0].attempt_number) + 1

                    : 1;

                const totalMarksCents = questions.reduce(
                    (sum, question) =>
                        sum + Math.round(
                            Number(question.marks) * 100
                        ),
                    0
                );

                if (
                    !Number.isSafeInteger(totalMarksCents) ||
                    totalMarksCents <= 0 ||
                    totalMarksCents > 9999999999
                ) {
                    throw apiError(
                        422,
                        "Invalid total assessment marks"
                    );
                }

                // =========================================
                // STEP 7: SHUFFLE QUESTIONS
                // =========================================

                const questionIds = questions.map(
                    question => question.question_id
                );

                const questionOrder = settings.shuffle_questions

                    ? shuffleScormRuntimeArray(questionIds)

                    : questionIds;

                // =========================================
                // STEP 8: SHUFFLE ANSWER OPTIONS
                // =========================================

                const answerOrder = {};

                for (const question of questions) {

                    const optionIds = question.options.map(
                        option => option.id
                    );

                    const shouldShuffle =
                        question.settings?.shuffle_options ??
                        settings.shuffle_options;

                    answerOrder[question.question_id] =
                        shouldShuffle

                            ? shuffleScormRuntimeArray(optionIds)

                            : optionIds;
                }

                // =========================================
                // STEP 9: SAVE ASSESSMENT ATTEMPT
                // =========================================

                const inserted = await client.query(
                    `
                    INSERT INTO public.scorm_assessment_attempts (
                        attempt_id,
                        course_id,
                        lesson_id,
                        attempt_number,
                        total_marks,
                        passing_percentage,
                        status,
                        question_order,
                        answer_order,
                        started_at,
                        learning_session_id
                    )
                    VALUES (
                        $1,
                        $2,
                        $3,
                        $4,
                        $5,
                        $6,
                        'in_progress',
                        $7::jsonb,
                        $8::jsonb,
                        clock_timestamp(),
                        $9
                    )
                    RETURNING *
                    `,
                    [
                        attemptId,
                        course.course_id,
                        lessonId,
                        attemptNumber,
                        totalMarksCents / 100,
                        settings.passing_percentage,
                        json(questionOrder),
                        json(answerOrder),
                        simplified
                            ? session.session_id
                            : null
                    ]
                );

                assessment = inserted.rows[0];
            }

            // =============================================
            // STEP 10: PREPARE LEARNER-SAFE QUESTIONS
            // =============================================

            const learnerQuestions = buildScormRuntimeQuestions(
                questions,
                assessment
            );

            const timeLimitMinutes = getScormAssessmentTimeLimit(
                lesson
            );

            const deadline = new Date(
                new Date(assessment.started_at).getTime() +
                timeLimitMinutes * 60 * 1000
            );

            // =============================================
            // STEP 11: RETURN ASSESSMENT DATA
            // =============================================

            return {
                status: reusedAttempt ? 200 : 201,

                message: reusedAttempt
                    ? "Assessment resumed successfully"
                    : "Assessment started successfully",

                data: {
                    assessment_attempt_id:
                        assessment.assessment_attempt_id,

                    attempt_id: attemptId,

                    lesson_id: lessonId,

                    assessment_title: lesson.title,

                    attempt_number:
                        assessment.attempt_number,

                    maximum_attempts: simplified
                        ? null
                        : settings.maximum_attempts,

                    passing_percentage:
                        Number(assessment.passing_percentage),

                    total_marks:
                        Number(assessment.total_marks),

                    total_questions:
                        learnerQuestions.length,

                    started_at:
                        assessment.started_at,

                    time_limit_minutes: simplified
                        ? null
                        : timeLimitMinutes,

                    deadline_at: simplified
                        ? null
                        : deadline.toISOString(),

                    remaining_seconds: simplified
                        ? null
                        : Math.max(
                            0,
                            Math.floor(
                                (
                                    deadline.getTime() -
                                    Date.now()
                                ) / 1000
                            )
                        ),

                    show_feedback: simplified
                        ? true
                        : settings.show_feedback,

                    reused_attempt: reusedAttempt,

                    ...(simplified
                        ? {
                            submitted_answers: Object.values(
                                assessment.checked_answers ?? {}
                            )
                        }
                        : {}),

                    questions: learnerQuestions
                }
            };
        });
    }
);


// =====================================================
// 46. SUBMIT SCORM KNOWLEDGE CHECK
// POST /attempts/:attemptId/knowledge-checks/:blockId/submit
// =====================================================

export const submitScormKnowledgeCheck = scormRuntimeHandler(
    "submit SCORM knowledge check",

    async (req, actor) => {
        const attemptId = validateUUID(
            req.params.attemptId,
            "attempt ID"
        );

        const blockId = validateUUID(
            req.params.blockId,
            "block ID"
        );

        const body = validateBody(req.body);

        rejectUnknownFields(body, [
            "session_id",
            "selected_option_ids"
        ]);

        return withTransaction(async client => {

            // =============================================
            // STEP 1: VERIFY ATTEMPT AND SESSION
            // =============================================

            const context = await lockScormRuntimeAttempt(
                client,
                actor,
                attemptId
            );

            assertScormRuntimeActive(context);

            const {
                course,
                attempt
            } = context;

            const session = await requireScormActiveSession(
                client,
                attemptId,
                body.session_id
            );

            // =============================================
            // STEP 2: RETRIEVE KNOWLEDGE CHECK BLOCK
            // =============================================

            const block = await getScormRuntimeBlock(
                client,
                course.course_id,
                blockId
            );

            if (
                block.block_type !== "knowledge_check" ||
                block.lesson_type !== "learning"
            ) {
                throw apiError(
                    400,
                    "Selected block is not a learning knowledge check"
                );
            }

            // =============================================
            // STEP 3: VALIDATE KNOWLEDGE CHECK CONTENT
            // =============================================

            const knowledgeCheck = getScormQuestionData({
                question_type:
                    block.block_variant,

                question_text:
                    block.content.question,

                options:
                    block.content.options,

                correct_answer:
                    block.content.correct_answer,

                correct_feedback:
                    block.content.correct_feedback ?? null,

                incorrect_feedback:
                    block.content.incorrect_feedback ?? null,

                marks: 1
            });

            // =============================================
            // STEP 4: VALIDATE SELECTED ANSWERS
            // =============================================

            const selected = validateScormSelectedAnswers(
                body.selected_option_ids,
                knowledgeCheck.options,
                knowledgeCheck.question_type
            );

            if (!selected.length) {
                throw apiError(
                    400,
                    "Select at least one option"
                );
            }

            // =============================================
            // STEP 5: EVALUATE RESPONSE
            // =============================================

            const correct = evaluateScormRuntimeAnswer(
                selected,
                knowledgeCheck.correct_answer
            );

            // =============================================
            // SIMPLIFIED MODE
            // Return feedback without persisting progress.
            // =============================================

            if (isScormSimplifiedSession(session)) {

                return {
                    message: correct
                        ? "Correct answer"
                        : "Incorrect answer",

                    data: {
                        block_id: blockId,

                        correct,

                        correct_option_ids:
                            knowledgeCheck.correct_answer,

                        feedback: correct
                            ? knowledgeCheck.correct_feedback
                            : knowledgeCheck.incorrect_feedback
                    }
                };
            }

            // =============================================
            // LEGACY MODE
            // Preserve existing response persistence.
            // =============================================

            // STEP 6: Determine response sequence.

            const sequenceResult = await client.query(
                `
                SELECT
                    COALESCE(
                        MAX(response_sequence)::BIGINT,
                        0
                    ) + 1 AS next_sequence

                FROM public.scorm_responses

                WHERE attempt_id = $1
                AND block_id = $2
                AND response_type = 'knowledge_check'
                `,
                [
                    attemptId,
                    blockId
                ]
            );

            const sequence = Number(
                sequenceResult.rows[0].next_sequence
            );

            if (
                !Number.isSafeInteger(sequence) ||
                sequence > 2147483647
            ) {
                throw apiError(
                    409,
                    "Knowledge check response limit reached"
                );
            }

            // STEP 7: Save legacy knowledge check response.

            const inserted = await client.query(
                `
                INSERT INTO public.scorm_responses (
                    attempt_id,
                    course_id,
                    lesson_id,
                    block_id,
                    response_type,
                    learner_response,
                    result,
                    marks_obtained,
                    response_sequence
                )
                VALUES (
                    $1,
                    $2,
                    $3,
                    $4,
                    'knowledge_check',
                    $5::jsonb,
                    $6,
                    $7,
                    $8
                )
                RETURNING
                    response_id,
                    result,
                    response_sequence,
                    submitted_at
                `,
                [
                    attemptId,
                    course.course_id,
                    block.lesson_id,
                    blockId,
                    json(selected),
                    correct ? "correct" : "incorrect",
                    correct ? 1 : 0,
                    sequence
                ]
            );

            // STEP 8: Recalculate legacy training progress.

            const calculated = await saveScormCalculatedProgress(
                client,
                attempt
            );

            // STEP 9: Return knowledge check result.

            return {
                message: correct
                    ? "Correct answer"
                    : "Incorrect answer",

                data: {
                    ...inserted.rows[0],

                    block_id: blockId,

                    correct,

                    feedback: correct
                        ? knowledgeCheck.correct_feedback
                        : knowledgeCheck.incorrect_feedback,

                    progress: calculated.progress
                }
            };
        });
    }
);


// =====================================================
// 47. UPDATE SCORM SESSION HEARTBEAT
// PATCH /sessions/:sessionId/heartbeat
// =====================================================

export const updateScormSessionHeartbeat = scormRuntimeHandler(
    "update SCORM session heartbeat",

    async (req, actor) => {

        const sessionId = validateUUID(
            req.params.sessionId,
            "session ID"
        );

        const body = validateBody(req.body ?? {});

        rejectUnknownFields(body, []);

        return withTransaction(async client => {

            // STEP 1: Verify session ownership.

            const context =
                await lockScormSessionContext(
                    client,
                    actor,
                    sessionId
                );

            assertScormRuntimeActive(context);

            const { session, attempt } = context;

            if (session.status !== "active") {
                throw apiError(
                    409,
                    "Learning session is no longer active"
                );
            }

            // STEP 2: Update heartbeat and learning time.

            const updated =
                await recordScormSessionTime(
                    client,
                    session
                );

            // STEP 3: Check session expiration.

            if (updated.status === "timed_out") {
                return {
                    status: 409,
                    success: false,

                    message:
                        "Learning session expired. Start training again.",

                    data: {
                        session: updated,
                        requires_new_session: true
                    }
                };
            }

            // STEP 4: Retrieve total learning time.

            const attemptResult = await client.query(
                `
                SELECT total_time_seconds

                FROM public.scorm_attempts

                WHERE attempt_id = $1
                `,
                [attempt.attempt_id]
            );

            // STEP 5: Return heartbeat information.

            return {
                message: "Session heartbeat recorded successfully",

                data: {
                    session_id: sessionId,

                    attempt_id:
                        attempt.attempt_id,

                    status:
                        updated.status,

                    last_heartbeat_at:
                        updated.last_heartbeat_at,

                    session_duration_seconds:
                        Number(updated.duration_seconds),

                    total_time_seconds:
                        Number(
                            attemptResult.rows[0].total_time_seconds
                        ),

                    heartbeat_interval_seconds:
                        SCORM_HEARTBEAT_INTERVAL_SECONDS,

                    session_timeout_seconds:
                        SCORM_SESSION_TIMEOUT_SECONDS
                }
            };
        });
    }
);


// =====================================================
// 48. END SCORM LEARNING SESSION
// POST /sessions/:sessionId/end
// =====================================================

export const endScormSession = scormRuntimeHandler(
    "end SCORM session",

    async (req, actor) => {
        const sessionId = validateUUID(
            req.params.sessionId,
            "session ID"
        );

        const body = validateBody(req.body ?? {});

        rejectUnknownFields(body, [
            "exit_reason"
        ]);

        const exitReason = validateText(
            body.exit_reason ?? "learner_exit",
            "exit_reason",
            100
        );

        const allowedReasons = [
            "learner_exit",
            "navigation",
            "logout",
            "browser_closed"
        ];

        if (!allowedReasons.includes(exitReason)) {
            throw apiError(
                400,
                "Unsupported session exit reason"
            );
        }

        return withTransaction(async client => {

            // =============================================
            // STEP 1: VERIFY SESSION OWNERSHIP
            // =============================================

            // Allow closing expired or cancelled sessions.

            const context = await lockScormSessionContext(
                client,
                actor,
                sessionId,
                true
            );

            const {
                session,
                attempt,
                course,
                assignment
            } = context;

            // =============================================
            // STEP 2: PREVENT DUPLICATE SESSION CLOSURE
            // =============================================

            if (session.status !== "active") {

                return {
                    message: "Learning session is already closed",

                    data: {
                        session,
                        already_closed: true
                    }
                };
            }

            // =============================================
            // STEP 3: VERIFY CURRENT COMPANY MEMBERSHIP
            // =============================================

            const userResult = await client.query(
                `
                SELECT company_id
                FROM public.users
                WHERE user_id = $1
                `,
                [actor.userId]
            );

            const currentCompanyId =
                userResult.rows[0]?.company_id ?? null;

            // =============================================
            // STEP 4: DETERMINE LEGACY TIME CREDIT
            // =============================================

            const allowCredit =

                assignment.status === "active" &&

                attempt.completion_status !== "completed" &&

                !course.is_deleted &&

                (
                    !assignment.due_date ||
                    new Date(
                        assignment.due_date
                    ).getTime() > Date.now()
                ) &&

                (
                    !course.company_id ||
                    course.company_id === currentCompanyId
                );

            // =============================================
            // STEP 5: CLOSE SESSION
            // =============================================

            const updated = await recordScormSessionTime(
                client,
                session,
                {
                    close: true,
                    exitReason,
                    allowCredit
                }
            );

            // =============================================
            // STEP 6: CANCEL UNFINISHED ASSESSMENT DRAFTS
            // =============================================

            if (isScormSimplifiedSession(session)) {

                await client.query(
                    `
                    UPDATE public.scorm_assessment_attempts
                    SET
                        status = 'cancelled',
                        submitted_at = clock_timestamp(),
                        checked_answers = '{}'::jsonb

                    WHERE learning_session_id = $1
                    AND status = 'in_progress'
                    `,
                    [sessionId]
                );
            }

            // =============================================
            // STEP 7: RETRIEVE UPDATED TRAINING ATTEMPT
            // =============================================

            const attemptResult = await client.query(
                `
                SELECT *
                FROM public.scorm_attempts
                WHERE attempt_id = $1
                `,
                [attempt.attempt_id]
            );

            // =============================================
            // STEP 8: RETURN SESSION DETAILS
            // =============================================

            return {
                message: "Learning session ended successfully",

                data: {
                    session: updated,
                    attempt: attemptResult.rows[0],
                    already_closed: false
                }
            };
        });
    }
);


// =====================================================
// END OF LEARNER RUNTIME AND PROGRESS TRACKING
// =====================================================


// =====================================================
// SECTION 12 — SCORM ANALYTICS
// CONTROLLER FUNCTIONS
// =====================================================


// =====================================================
// 49. GET SCORM TRAINING PERFORMANCE
//
// GET /analytics/training-performance
//
// Provides:
// - Overall training statistics
// - Assignment statistics
// - Completion rates
// - Training pass rates
// - Assessment performance
// - Average scores
// - Learning duration
// - Course, company or ship-wise breakdown
//
// Supports filtering and pagination.
// =====================================================

export const getScormTrainingPerformance = async (req, res) => {

    try {

        // =============================================
        // STEP 1: VERIFY MANAGER PERMISSIONS
        //
        // Superadmin: All data.
        // Admin: Own company.
        // Subadmin: Own ship.
        // =============================================

        const actor =
            await getScormAssignmentActor(
                req,
                true
            );

        // =============================================
        // STEP 2: VALIDATE ANALYTICS FILTERS
        // =============================================

        const filters =
            getScormAnalyticsFilters(

                actor,

                req.query,

                true
            );

        // =============================================
        // STEP 3: DETERMINE GROUPING
        //
        // Default: course-wise performance.
        // =============================================

        const group =
            getScormAnalyticsGroupConfig(
                filters.groupBy
            );

        // =============================================
        // STEP 4: BUILD COMMON ANALYTICS QUERY
        // =============================================

        const analyticsCTE =
            buildScormAnalyticsCTE(
                filters
            );

        const limitParam =
            `$${filters.params.length + 1}`;

        const offsetParam =
            `$${filters.params.length + 2}`;

        // Stable ordering, including ship groups
        // where ship_id can be NULL.

        const groupOrder =

            filters.groupBy === "ship"

                ? "group_name, group_id, company_id"

                : "group_name, group_id";

        const jsonOrder =

            filters.groupBy === "ship"

                ? "p.group_name, p.group_id, p.company_id"

                : "p.group_name, p.group_id";

        // =============================================
        // STEP 5: EXECUTE ANALYTICS QUERY
        //
        // Summary and breakdown are calculated from
        // the same filtered assignment dataset.
        //
        // Pagination applies only to breakdown.
        // Overall summary represents all matching rows.
        // =============================================

        const result = await db.query(
            `
            ${analyticsCTE},

            -- =========================================
            -- OVERALL ANALYTICS
            -- =========================================

            overall_summary AS (

                SELECT

                    ${SCORM_ANALYTICS_AGGREGATE_SQL}

                FROM analytics_rows
            ),

            -- =========================================
            -- GROUPED ANALYTICS
            -- =========================================

            grouped_summary AS (

                SELECT

                    ${group.select},

                    ${SCORM_ANALYTICS_AGGREGATE_SQL}

                FROM analytics_rows

                GROUP BY

                    ${group.groupBy}
            ),

            -- =========================================
            -- PAGINATED GROUPED ANALYTICS
            -- =========================================

            paginated_summary AS (

                SELECT *

                FROM grouped_summary

                ORDER BY

                    ${groupOrder}

                LIMIT ${limitParam}

                OFFSET ${offsetParam}
            )

            -- =========================================
            -- FINAL ANALYTICS RESPONSE
            -- =========================================

            SELECT

                to_jsonb(os) AS summary,

                (

                    SELECT COUNT(*)

                    FROM grouped_summary

                ) AS total_groups,

                COALESCE(

                    (

                        SELECT jsonb_agg(

                            to_jsonb(p)

                            ORDER BY ${jsonOrder}
                        )

                        FROM paginated_summary p
                    ),

                    '[]'::jsonb

                ) AS breakdown

            FROM overall_summary os
            `,
            [
                ...filters.params,

                filters.limit,

                filters.offset
            ]
        );

        // =============================================
        // STEP 6: PREPARE RESPONSE
        // =============================================

        const analytics = result.rows[0];

        const totalGroups = Number(
            analytics.total_groups
        );

        // Prevent shared caching of tenant analytics.

        res.set(
            "Cache-Control",
            "private, no-store"
        );

        // =============================================
        // STEP 7: RETURN TRAINING ANALYTICS
        // =============================================

        return res.status(200).json({

            success: true,

            message:
                "SCORM training performance retrieved successfully",

            data: {

                summary:
                    analytics.summary,

                group_by:
                    filters.groupBy,

                breakdown:
                    analytics.breakdown,

                date_basis:
                    filters.dateBasis,

                start_date:
                    filters.startDate,

                end_date:
                    filters.endDate,

                timezone:
                    "UTC",

                pagination: {

                    count:
                        analytics.breakdown.length,

                    total:
                        totalGroups,

                    page:
                        filters.page,

                    limit:
                        filters.limit,

                    total_pages:
                        Math.ceil(

                            totalGroups /
                            filters.limit
                        )
                }
            }
        });

    } catch (error) {

        return handleError(

            res,

            error,

            "retrieve SCORM training performance"
        );
    }
};


// =====================================================
// 50. GET SCORM INDIVIDUAL LEARNER RESULTS
//
// GET /analytics/learner-results
//
// Provides:
// - Learner identity
// - Company and ship
// - Assigned training
// - Assignment status
// - Training completion status
// - Success status
// - Assessment performance
// - Training score
// - Learning duration
// - Start and completion timestamps
//
// One record per assignment.
// Uses latest training attempt.
// =====================================================

export const getScormLearnerResults = async (req, res) => {

    try {

        // =============================================
        // STEP 1: VERIFY MANAGER PERMISSIONS
        // =============================================

        const actor =
            await getScormAssignmentActor(

                req,

                true
            );

        // =============================================
        // STEP 2: VALIDATE FILTERS AND PAGINATION
        // =============================================

        const filters =
            getScormAnalyticsFilters(

                actor,

                req.query,

                false
            );

        // =============================================
        // STEP 3: BUILD COMMON ANALYTICS QUERY
        // =============================================

        const analyticsCTE =
            buildScormAnalyticsCTE(
                filters
            );

        const limitParam =
            `$${filters.params.length + 1}`;

        const offsetParam =
            `$${filters.params.length + 2}`;

        // =============================================
        // STEP 4: RETRIEVE INDIVIDUAL LEARNER RESULTS
        // =============================================

        const result = await db.query(
            `
            ${analyticsCTE},

            -- =========================================
            -- PAGINATED LEARNER RESULTS
            -- =========================================

            paginated_results AS (

                SELECT

                    -- LEARNER INFORMATION

                    user_id,

                    learner_name,

                    -- COMPANY INFORMATION

                    company_id,

                    company_name,

                    -- SHIP INFORMATION

                    ship_id,

                    ship_name,

                    -- TRAINING INFORMATION

                    course_id,

                    course_title,

                    category,

                    estimated_duration_minutes,

                    course_deleted,

                    -- ASSIGNMENT INFORMATION

                    assignment_id,

                    assignment_type,

                    batch_id,

                    assigned_by,

                    assigned_by_name,

                    assignment_status,

                    effective_status,

                    assigned_at,

                    due_date,

                    assignment_completed_at,

                    -- TRAINING ATTEMPT INFORMATION

                    attempt_id,

                    attempt_number,

                    has_started,

                    completion_status,

                    success_status,

                    progress_percentage,

                    score_percentage,

                    -- ASSESSMENT PERFORMANCE

                    assessment_attempts,

                    assessment_passed_attempts,

                    assessment_failed_attempts,

                    assessment_in_progress_attempts,

                    assessment_cancelled_attempts,

                    ROUND(

                        100.0 *

                        assessment_passed_attempts

                        /

                        NULLIF(

                            assessment_passed_attempts +

                            assessment_failed_attempts,

                            0
                        ),

                        2

                    ) AS assessment_pass_rate,

                    -- LEARNING DURATION

                    total_time_seconds,

                    ROUND(

                        total_time_seconds::NUMERIC / 60,

                        2

                    ) AS total_learning_minutes,

                    ROUND(

                        total_time_seconds::NUMERIC / 3600,

                        2

                    ) AS total_learning_hours,

                    -- TRAINING TIMESTAMPS

                    started_at,

                    last_accessed_at,

                    attempt_completed_at,

                    -- SAVED BOOKMARK

                    last_lesson_id,

                    last_block_id

                FROM analytics_rows

                ORDER BY

                    assigned_at DESC,

                    assignment_id

                LIMIT ${limitParam}

                OFFSET ${offsetParam}
            )

            -- =========================================
            -- FINAL LEARNER RESULTS
            -- =========================================

            SELECT

                (

                    SELECT COUNT(*)

                    FROM analytics_rows

                ) AS total,

                COALESCE(

                    (

                        SELECT jsonb_agg(

                            to_jsonb(p)

                            ORDER BY

                                p.assigned_at DESC,

                                p.assignment_id
                        )

                        FROM paginated_results p
                    ),

                    '[]'::jsonb

                ) AS data
            `,
            [
                ...filters.params,

                filters.limit,

                filters.offset
            ]
        );

        // =============================================
        // STEP 5: PREPARE RESPONSE DATA
        // =============================================

        const records =
            result.rows[0].data;

        const total = Number(
            result.rows[0].total
        );

        res.set(
            "Cache-Control",
            "private, no-store"
        );

        // =============================================
        // STEP 6: RETURN PAGINATED LEARNER RESULTS
        // =============================================

        return res.status(200).json({

            success: true,

            message:
                "SCORM learner results retrieved successfully",

            count:
                records.length,

            total,

            page:
                filters.page,

            limit:
                filters.limit,

            total_pages:
                Math.ceil(

                    total /
                    filters.limit
                ),

            date_basis:
                filters.dateBasis,

            start_date:
                filters.startDate,

            end_date:
                filters.endDate,

            timezone:
                "UTC",

            data:
                records
        });

    } catch (error) {

        return handleError(

            res,

            error,

            "retrieve SCORM learner results"
        );
    }
};


// =====================================================
// END OF SCORM ANALYTICS CONTROLLER FUNCTIONS
// =====================================================