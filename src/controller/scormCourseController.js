import { db } from "../db.js";
import { randomUUID } from "node:crypto";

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
    // Superadmin can create global or company training.

    if (actor.roleId === SUPERADMIN) {
        return body.company_id == null
            ? null
            : validateUUID(
                body.company_id,
                "company_id"
            );
    }

    // Company admin can only create training
    // for their own company.

    if (has(body, "company_id")) {
        const requestedCompany = validateUUID(
            body.company_id,
            "company_id"
        );

        if (requestedCompany !== actor.companyId) {
            throw apiError(
                403,
                "Cannot create training for another company"
            );
        }
    }

    return actor.companyId;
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

    // CATEGORY

    if (has(body, "category")) {
        data.category = validateText(
            body.category,
            "category",
            150,
            true
        );
    }

    // LEARNING OBJECTIVES AND TARGET AUDIENCE

    for (const field of [
        "learning_objectives",
        "target_audience"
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

            data[field] = body[field];
        }
    }

    // LANGUAGE

    if (has(body, "language")) {
        data.language = validateText(
            body.language,
            "language",
            20
        );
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
            $8,
            $9,
            $10,
            $11::jsonb,
            $12::jsonb,
            $13::jsonb,
            $14,
            $15,
            $15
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