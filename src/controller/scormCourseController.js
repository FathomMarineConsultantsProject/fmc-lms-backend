import { db } from "../db.js";
import { randomUUID } from "node:crypto";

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

function validateText(value, field, maxLength, nullable = false) {
    if (value === null && nullable) {
        return null;
    }

    if (typeof value !== "string") {
        throw apiError(400, `${field} must be a string`);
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
    if (!body || typeof body !== "object" || Array.isArray(body)) {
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
        ? validateUUID(req.user.company_id, "company ID")
        : null;

    if (roleId === ADMIN && !companyId) {
        throw apiError(403, "User has no assigned company");
    }

    return { userId, roleId, companyId };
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
        return body.company_id == null
            ? null
            : validateUUID(body.company_id, "company_id");
    }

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
            console.error("SCORM rollback failed:", rollbackError);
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
    if (!companyId) {
        return;
    }

    const result = await client.query(
        `SELECT company_id
         FROM public.company
         WHERE company_id = $1
           AND is_active = TRUE`,
        [companyId]
    );

    if (!result.rows.length) {
        throw apiError(400, "Company not found or inactive");
    }
}

// =====================================================
// VALIDATE MEDIA OWNERSHIP
// =====================================================

async function validateAssets(client, assetIds, companyId) {
    const ids = [...new Set(assetIds.filter(Boolean))];

    if (!ids.length) {
        return;
    }

    const result = await client.query(
        `SELECT asset_id
         FROM public.scorm_assets
         WHERE asset_id = ANY($1::uuid[])
           AND status = 'ready'
           AND (
               company_id IS NULL
               OR company_id = $2::uuid
           )
         FOR SHARE`,
        [ids, companyId]
    );

    if (result.rows.length !== ids.length) {
        throw apiError(
            400,
            "One or more assets are unavailable or unauthorized"
        );
    }
}

async function validateCoverAsset(client, assetId, companyId) {
    if (!assetId) {
        return;
    }

    await validateAssets(client, [assetId], companyId);

    const result = await client.query(
        `SELECT asset_id
         FROM public.scorm_assets
         WHERE asset_id = $1
           AND asset_type = 'image'`,
        [assetId]
    );

    if (!result.rows.length) {
        throw apiError(400, "Cover asset must be an image");
    }
}

// =====================================================
// VALIDATE COURSE METADATA
// =====================================================

function getCourseMetadata(body, isCreate = false) {
    const data = {};

    if (isCreate || has(body, "title")) {
        data.title = validateText(body.title, "title", 255);
    }

    if (has(body, "description")) {
        data.description = validateText(
            body.description,
            "description",
            50000,
            true
        );
    }

    if (has(body, "category")) {
        data.category = validateText(
            body.category,
            "category",
            150,
            true
        );
    }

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

    if (has(body, "language")) {
        data.language = validateText(
            body.language,
            "language",
            20
        );
    }

    if (has(body, "estimated_duration_minutes")) {
        const duration = body.estimated_duration_minutes;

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

    if (has(body, "cover_asset_id")) {
        data.cover_asset_id = body.cover_asset_id === null
            ? null
            : validateUUID(body.cover_asset_id, "cover_asset_id");
    }

    return data;
}

// =====================================================
// GET AND LOCK AUTHORIZED COURSE
// =====================================================

async function lockCourse(client, actor, courseId) {
    const params = [courseId];
    const scope = addCourseScope(actor, params);

    const result = await client.query(
        `SELECT c.*
         FROM public.scorm_courses c
         WHERE c.course_id = $1
           AND ${scope}
         FOR UPDATE OF c`,
        params
    );

    if (!result.rows.length) {
        throw apiError(404, "SCORM training not found");
    }

    return result.rows[0];
}

// =====================================================
// REMAP JSON REFERENCES DURING DUPLICATION
// =====================================================

function remapReferences(value, idMap) {
    if (typeof value === "string") {
        return idMap.get(value.toLowerCase()) ?? value;
    }

    if (Array.isArray(value)) {
        return value.map(
            item => remapReferences(item, idMap)
        );
    }

    if (value !== null && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [
                idMap.get(key.toLowerCase()) ?? key,
                remapReferences(item, idMap)
            ])
        );
    }

    return value;
}

// =====================================================
// COMMON COURSE SUMMARY QUERY
// =====================================================

const COURSE_SUMMARY_SQL = `
    SELECT
        c.*,

        co.company_name,
        u.full_name AS created_by_name,

        pv.version_number AS published_version_number,

        d.version_id AS draft_version_id,
        d.version_number AS draft_version_number,
        d.status AS draft_status,
        d.revision AS draft_revision,

        COALESCE(
            d.version_id,
            c.current_version_id
        ) AS display_version_id,

        COALESCE(
            d.version_number,
            pv.version_number
        ) AS display_version_number,

        (
            SELECT COUNT(*)::integer
            FROM public.scorm_lessons l
            WHERE l.version_id = COALESCE(
                d.version_id,
                c.current_version_id
            )
            AND l.lesson_type = 'learning'
        ) AS total_lessons,

        (
            SELECT COUNT(*)::integer
            FROM public.scorm_blocks b
            JOIN public.scorm_lessons l
                ON l.lesson_id = b.lesson_id
            WHERE l.version_id = COALESCE(
                d.version_id,
                c.current_version_id
            )
        ) AS total_blocks,

        (
            SELECT COUNT(*)::integer
            FROM public.scorm_questions q
            JOIN public.scorm_lessons l
                ON l.lesson_id = q.lesson_id
            WHERE l.version_id = COALESCE(
                d.version_id,
                c.current_version_id
            )
        ) AS total_questions,

        (
            SELECT COUNT(*)::integer
            FROM public.scorm_packages p
            JOIN public.scorm_versions v
                ON v.version_id = p.version_id
            WHERE v.course_id = c.course_id
              AND p.validation_status = 'valid'
        ) AS total_packages

    FROM public.scorm_courses c

    LEFT JOIN public.company co
        ON co.company_id = c.company_id

    LEFT JOIN public.users u
        ON u.user_id = c.created_by

    LEFT JOIN public.scorm_versions pv
        ON pv.version_id = c.current_version_id

    LEFT JOIN LATERAL (
        SELECT
            version_id,
            version_number,
            revision,
            status
        FROM public.scorm_versions
        WHERE course_id = c.course_id
          AND status IN ('draft', 'in_review')
        ORDER BY version_number DESC
        LIMIT 1
    ) d ON TRUE
`;
// =====================================================
// 1. CREATE SCORM COURSE
// =====================================================

export const createScormCourse = async (req, res) => {
    try {
        const actor = getActor(req);
        const body = validateBody(req.body);

        const companyId = resolveCompany(actor, body);
        const data = getCourseMetadata(body, true);

        const result = await withTransaction(async client => {
            await validateCompany(client, companyId);

            await validateCoverAsset(
                client,
                data.cover_asset_id,
                companyId
            );

            // STEP 1: Create course master record

            const courseResult = await client.query(
                `INSERT INTO public.scorm_courses (
                    company_id,
                    title,
                    description,
                    category,
                    learning_objectives,
                    target_audience,
                    language,
                    estimated_duration_minutes,
                    cover_asset_id,
                    status,
                    created_by,
                    updated_by
                )
                VALUES (
                    $1, $2, $3, $4,
                    $5::jsonb, $6::jsonb,
                    $7, $8, $9, 'draft',
                    $10, $10
                )
                RETURNING *`,
                [
                    companyId,
                    data.title,
                    data.description ?? null,
                    data.category ?? null,
                    json(data.learning_objectives ?? []),
                    json(data.target_audience ?? []),
                    data.language ?? "en",
                    data.estimated_duration_minutes ?? null,
                    data.cover_asset_id ?? null,
                    actor.userId
                ]
            );

            const course = courseResult.rows[0];

            // STEP 2: Create initial draft version

            const versionResult = await client.query(
                `INSERT INTO public.scorm_versions (
                    course_id,
                    version_number,
                    revision,
                    schema_version,
                    status,
                    theme_config,
                    navigation_config,
                    completion_config,
                    created_by,
                    updated_by
                )
                VALUES (
                    $1, 1, 1, 1, 'draft',
                    '{}'::jsonb,
                    '{}'::jsonb,
                    '{}'::jsonb,
                    $2, $2
                )
                RETURNING *`,
                [course.course_id, actor.userId]
            );

            return {
                course,
                draft_version: versionResult.rows[0]
            };
        });

        return res.status(201).json({
            success: true,
            message: "SCORM training created successfully",
            data: result
        });

    } catch (error) {
        return handleError(res, error, "create SCORM training");
    }
};

// =====================================================
// 2. GET ALL SCORM COURSES
// =====================================================

export const getScormCourses = async (req, res) => {
    try {
        const actor = getActor(req);

        const {
            search,
            status,
            category,
            company_id
        } = req.query;

        const page = Number(req.query.page ?? 1);
        const limit = Number(req.query.limit ?? 20);

        if (
            !Number.isSafeInteger(page) ||
            page < 1 ||
            !Number.isInteger(limit) ||
            limit < 1 ||
            limit > 100 ||
            !Number.isSafeInteger((page - 1) * limit)
        ) {
            throw apiError(400, "Invalid pagination parameters");
        }

        const params = [];
        const conditions = [
            addCourseScope(actor, params)
        ];

        // STATUS FILTER

        if (status) {
            if (
                !["draft", "published", "archived", "all"]
                    .includes(status)
            ) {
                throw apiError(400, "Invalid training status");
            }

            if (status !== "all") {
                params.push(status);

                conditions.push(
                    `c.status = $${params.length}`
                );
            }
        } else {
            conditions.push("c.status <> 'archived'");
        }

        // SEARCH FILTER

        if (search) {
            const keyword = validateText(
                search,
                "search",
                255
            );

            params.push(`%${keyword}%`);

            conditions.push(`
                (
                    c.title ILIKE $${params.length}
                    OR c.description ILIKE $${params.length}
                    OR c.category ILIKE $${params.length}
                )
            `);
        }

        // CATEGORY FILTER

        if (category) {
            params.push(
                validateText(category, "category", 150)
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
                validateUUID(company_id, "company_id")
            );

            conditions.push(
                `c.company_id = $${params.length}`
            );
        }

        const whereClause =
            `WHERE ${conditions.join(" AND ")}`;

        // TOTAL RECORDS

        const countResult = await db.query(
            `SELECT COUNT(*)::integer AS total
             FROM public.scorm_courses c
             ${whereClause}`,
            params
        );

        const total = countResult.rows[0].total;

        // PAGINATED TRAINING RECORDS

        const queryParams = [
            ...params,
            limit,
            (page - 1) * limit
        ];

        const result = await db.query(
            `${COURSE_SUMMARY_SQL}
             ${whereClause}
             ORDER BY c.updated_at DESC, c.course_id
             LIMIT $${params.length + 1}
             OFFSET $${params.length + 2}`,
            queryParams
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
        return handleError(res, error, "retrieve SCORM training");
    }
};

// =====================================================
// 3. GET SCORM COURSE BY ID
// =====================================================

export const getScormCourseById = async (req, res) => {
    try {
        const actor = getActor(req);

        const courseId = validateUUID(
            req.params.courseId,
            "course ID"
        );

        const params = [courseId];
        const scope = addCourseScope(actor, params);

        const result = await db.query(
            `${COURSE_SUMMARY_SQL}
             WHERE c.course_id = $1
               AND ${scope}`,
            params
        );

        if (!result.rows.length) {
            throw apiError(404, "SCORM training not found");
        }

        return res.status(200).json({
            success: true,
            message: "SCORM training retrieved successfully",
            data: result.rows[0]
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
// =====================================================

export const updateScormCourse = async (req, res) => {
    try {
        const actor = getActor(req);
        const body = validateBody(req.body);

        const courseId = validateUUID(
            req.params.courseId,
            "course ID"
        );

        const data = getCourseMetadata(body);

        const allowedFields = [
            "title",
            "description",
            "category",
            "learning_objectives",
            "target_audience",
            "language",
            "estimated_duration_minutes",
            "cover_asset_id",
            "expected_revision"
        ];

        // Prevent changes to protected fields

        const invalidFields = Object.keys(body)
            .filter(key => !allowedFields.includes(key));

        if (invalidFields.length) {
            throw apiError(
                400,
                `Unsupported fields: ${invalidFields.join(", ")}`
            );
        }

        if (!Object.keys(data).length) {
            throw apiError(400, "No editable fields provided");
        }

        const expectedRevision = body.expected_revision;

        if (
            !Number.isInteger(expectedRevision) ||
            expectedRevision <= 0
        ) {
            throw apiError(
                400,
                "A valid expected_revision is required"
            );
        }

        const result = await withTransaction(async client => {

            // STEP 1: Lock authorized course

            const course = await lockCourse(
                client,
                actor,
                courseId
            );

            if (course.status === "archived") {
                throw apiError(
                    409,
                    "Archived training cannot be edited"
                );
            }

            // STEP 2: Retrieve editable draft

            const draftResult = await client.query(
                `SELECT version_id, revision
                 FROM public.scorm_versions
                 WHERE course_id = $1
                   AND status = 'draft'
                 FOR UPDATE`,
                [courseId]
            );

            if (!draftResult.rows.length) {
                throw apiError(
                    409,
                    "Create a new draft version before editing"
                );
            }

            const draft = draftResult.rows[0];

            // STEP 3: Validate revision

            if (draft.revision !== expectedRevision) {
                throw apiError(
                    409,
                    "Training has changed. Reload before saving"
                );
            }

            // STEP 4: Validate new cover asset

            if (has(data, "cover_asset_id")) {
                await validateCoverAsset(
                    client,
                    data.cover_asset_id,
                    course.company_id
                );
            }

            // STEP 5: Prepare dynamic update query

            const params = [];
            const updateFields = [];

            for (const [key, value] of Object.entries(data)) {
                const isJson = [
                    "learning_objectives",
                    "target_audience"
                ].includes(key);

                params.push(isJson ? json(value) : value);

                updateFields.push(
                    `${key} = $${params.length}` +
                    (isJson ? "::jsonb" : "")
                );
            }

            params.push(actor.userId);

            updateFields.push(
                `updated_by = $${params.length}`,
                "updated_at = NOW()"
            );

            params.push(courseId);

            // STEP 6: Update course metadata

            const updatedCourse = await client.query(
                `UPDATE public.scorm_courses
                 SET ${updateFields.join(", ")}
                 WHERE course_id = $${params.length}
                 RETURNING *`,
                params
            );

            // STEP 7: Increment draft revision

            const updatedVersion = await client.query(
                `UPDATE public.scorm_versions
                 SET revision = revision + 1,
                     updated_by = $1,
                     updated_at = NOW()
                 WHERE version_id = $2
                 RETURNING version_id, revision`,
                [actor.userId, draft.version_id]
            );

            return {
                course: updatedCourse.rows[0],
                draft_version: updatedVersion.rows[0]
            };
        });

        return res.status(200).json({
            success: true,
            message: "SCORM training updated successfully",
            data: result
        });

    } catch (error) {
        return handleError(res, error, "update SCORM training");
    }
};

// =====================================================
// 5. DUPLICATE SCORM COURSE
// =====================================================

export const duplicateScormCourse = async (req, res) => {
    try {
        const actor = getActor(req);
        const body = validateBody(req.body ?? {});

        const courseId = validateUUID(
            req.params.courseId,
            "course ID"
        );

        const sourceVersionId = body.source_version_id
            ? validateUUID(
                body.source_version_id,
                "source_version_id"
            )
            : null;

        const invalidFields = Object.keys(body).filter(
            key => !["title", "source_version_id"].includes(key)
        );

        if (invalidFields.length) {
            throw apiError(
                400,
                `Unsupported fields: ${invalidFields.join(", ")}`
            );
        }

        const result = await withTransaction(async client => {

            // STEP 1: Retrieve and lock source course

            const sourceCourse = await lockCourse(
                client,
                actor,
                courseId
            );

            await validateCompany(
                client,
                sourceCourse.company_id
            );

            // STEP 2: Retrieve source version
            // Priority: Draft > In review > Published

            let versionResult;

            if (sourceVersionId) {
                versionResult = await client.query(
                    `SELECT *
                     FROM public.scorm_versions
                     WHERE course_id = $1
                       AND version_id = $2
                       AND status IN (
                           'draft', 'in_review', 'published'
                       )
                     FOR UPDATE`,
                    [courseId, sourceVersionId]
                );
            } else {
                versionResult = await client.query(
                    `SELECT *
                     FROM public.scorm_versions
                     WHERE course_id = $1
                       AND (
                           status IN ('draft', 'in_review')
                           OR (
                               status = 'published'
                               AND version_id = $2
                           )
                       )
                     ORDER BY
                         CASE status
                             WHEN 'draft' THEN 1
                             WHEN 'in_review' THEN 2
                             ELSE 3
                         END,
                         version_number DESC
                     LIMIT 1
                     FOR UPDATE`,
                    [courseId, sourceCourse.current_version_id]
                );
            }

            if (!versionResult.rows.length) {
                throw apiError(404, "Source version not found");
            }

            const sourceVersion = versionResult.rows[0];

            // STEP 3: Retrieve source lessons

            const lessonsResult = await client.query(
                `SELECT *
                 FROM public.scorm_lessons
                 WHERE version_id = $1
                 ORDER BY sort_order`,
                [sourceVersion.version_id]
            );

            // STEP 4: Retrieve source blocks

            const blocksResult = await client.query(
                `SELECT b.*
                 FROM public.scorm_blocks b
                 JOIN public.scorm_lessons l
                     ON l.lesson_id = b.lesson_id
                 WHERE l.version_id = $1
                 ORDER BY l.sort_order, b.sort_order`,
                [sourceVersion.version_id]
            );

            // STEP 5: Retrieve source questions

            const questionsResult = await client.query(
                `SELECT q.*
                 FROM public.scorm_questions q
                 JOIN public.scorm_lessons l
                     ON l.lesson_id = q.lesson_id
                 WHERE l.version_id = $1
                 ORDER BY l.sort_order, q.sort_order`,
                [sourceVersion.version_id]
            );

            // STEP 6: Retrieve media relationships

            const assetsResult = await client.query(
                `SELECT ba.*
                 FROM public.scorm_block_assets ba
                 JOIN public.scorm_blocks b
                     ON b.block_id = ba.block_id
                 JOIN public.scorm_lessons l
                     ON l.lesson_id = b.lesson_id
                 WHERE l.version_id = $1`,
                [sourceVersion.version_id]
            );

            const lessons = lessonsResult.rows;
            const blocks = blocksResult.rows;
            const questions = questionsResult.rows;
            const blockAssets = assetsResult.rows;

            // STEP 7: Validate referenced media

            await validateCoverAsset(
                client,
                sourceCourse.cover_asset_id,
                sourceCourse.company_id
            );

            await validateAssets(
                client,
                blockAssets.map(asset => asset.asset_id),
                sourceCourse.company_id
            );

            // STEP 8: Generate new identifiers

            const newCourseId = randomUUID();
            const newVersionId = randomUUID();

            const idMap = new Map();

            idMap.set(
                sourceCourse.course_id,
                newCourseId
            );

            idMap.set(
                sourceVersion.version_id,
                newVersionId
            );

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

            // STEP 9: Determine duplicated title

            const newTitle = has(body, "title")
                ? validateText(body.title, "title", 255)
                : `${sourceCourse.title.slice(0, 248)} (Copy)`;

            // STEP 10: Create new course

            const newCourseResult = await client.query(
                `INSERT INTO public.scorm_courses (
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
                    status,
                    created_by,
                    updated_by
                )
                VALUES (
                    $1, $2, $3, $4, $5,
                    $6::jsonb, $7::jsonb,
                    $8, $9, $10, 'draft',
                    $11, $11
                )
                RETURNING *`,
                [
                    newCourseId,
                    sourceCourse.company_id,
                    newTitle,
                    sourceCourse.description,
                    sourceCourse.category,
                    json(sourceCourse.learning_objectives),
                    json(sourceCourse.target_audience),
                    sourceCourse.language,
                    sourceCourse.estimated_duration_minutes,
                    sourceCourse.cover_asset_id,
                    actor.userId
                ]
            );

            // STEP 11: Create new draft version

            const newVersionResult = await client.query(
                `INSERT INTO public.scorm_versions (
                    version_id,
                    course_id,
                    version_number,
                    revision,
                    schema_version,
                    status,
                    theme_config,
                    navigation_config,
                    completion_config,
                    created_by,
                    updated_by
                )
                VALUES (
                    $1, $2, 1, 1, $3, 'draft',
                    $4::jsonb, $5::jsonb, $6::jsonb,
                    $7, $7
                )
                RETURNING *`,
                [
                    newVersionId,
                    newCourseId,
                    sourceVersion.schema_version,
                    json(remapReferences(
                        sourceVersion.theme_config,
                        idMap
                    )),
                    json(remapReferences(
                        sourceVersion.navigation_config,
                        idMap
                    )),
                    json(remapReferences(
                        sourceVersion.completion_config,
                        idMap
                    )),
                    actor.userId
                ]
            );

            // STEP 12: Copy all lessons

            for (const lesson of lessons) {
                await client.query(
                    `INSERT INTO public.scorm_lessons (
                        lesson_id,
                        version_id,
                        title,
                        description,
                        lesson_type,
                        sort_order,
                        settings,
                        estimated_duration_minutes,
                        is_mandatory
                    )
                    VALUES (
                        $1, $2, $3, $4, $5,
                        $6, $7::jsonb, $8, $9
                    )`,
                    [
                        idMap.get(lesson.lesson_id),
                        newVersionId,
                        lesson.title,
                        lesson.description,
                        lesson.lesson_type,
                        lesson.sort_order,
                        json(remapReferences(
                            lesson.settings,
                            idMap
                        )),
                        lesson.estimated_duration_minutes,
                        lesson.is_mandatory
                    ]
                );
            }

            // STEP 13: Copy all content blocks

            for (const block of blocks) {
                await client.query(
                    `INSERT INTO public.scorm_blocks (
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
                        $1, $2, $3, $4, $5, $6,
                        $7::jsonb, $8::jsonb, $9::jsonb,
                        $10
                    )`,
                    [
                        idMap.get(block.block_id),
                        idMap.get(block.lesson_id),
                        block.block_type,
                        block.block_variant,
                        block.schema_version,
                        block.sort_order,
                        json(remapReferences(
                            block.content,
                            idMap
                        )),
                        json(remapReferences(
                            block.settings,
                            idMap
                        )),
                        json(remapReferences(
                            block.styles,
                            idMap
                        )),
                        block.is_mandatory
                    ]
                );
            }

            // STEP 14: Copy assessment questions

            for (const question of questions) {
                await client.query(
                    `INSERT INTO public.scorm_questions (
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
                        $1, $2, $3, $4,
                        $5::jsonb, $6::jsonb,
                        $7, $8, $9, $10,
                        $11::jsonb
                    )`,
                    [
                        idMap.get(question.question_id),
                        idMap.get(question.lesson_id),
                        question.question_type,
                        question.question_text,
                        json(remapReferences(
                            question.options,
                            idMap
                        )),
                        json(remapReferences(
                            question.correct_answer,
                            idMap
                        )),
                        question.correct_feedback,
                        question.incorrect_feedback,
                        question.marks,
                        question.sort_order,
                        json(remapReferences(
                            question.settings,
                            idMap
                        ))
                    ]
                );
            }

            // STEP 15: Copy media relationships

            for (const asset of blockAssets) {
                await client.query(
                    `INSERT INTO public.scorm_block_assets (
                        block_asset_id,
                        block_id,
                        asset_id,
                        usage_role,
                        sort_order
                    )
                    VALUES ($1, $2, $3, $4, $5)`,
                    [
                        idMap.get(asset.block_asset_id),
                        idMap.get(asset.block_id),
                        asset.asset_id,
                        asset.usage_role,
                        asset.sort_order
                    ]
                );
            }

            return {
                course: newCourseResult.rows[0],
                draft_version: newVersionResult.rows[0],

                source_course_id: courseId,
                source_version_id: sourceVersion.version_id,

                duplicated_content: {
                    lessons: lessons.length,
                    blocks: blocks.length,
                    questions: questions.length,
                    asset_relationships: blockAssets.length
                }
            };
        });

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
// 6. ARCHIVE SCORM COURSE
// =====================================================

export const archiveScormCourse = async (req, res) => {
    try {
        const actor = getActor(req);

        const courseId = validateUUID(
            req.params.courseId,
            "course ID"
        );

        const result = await withTransaction(async client => {

            // STEP 1: Retrieve authorized course

            const course = await lockCourse(
                client,
                actor,
                courseId
            );

            // STEP 2: Handle repeated archive requests

            if (course.status === "archived") {
                return {
                    course,
                    alreadyArchived: true
                };
            }

            // STEP 3: Archive master training record

            const archiveResult = await client.query(
                `UPDATE public.scorm_courses
                 SET status = 'archived',
                     archived_at = NOW(),
                     updated_at = NOW(),
                     updated_by = $1
                 WHERE course_id = $2
                 RETURNING *`,
                [actor.userId, courseId]
            );

            return {
                course: archiveResult.rows[0],
                alreadyArchived: false
            };
        });

        return res.status(200).json({
            success: true,
            message: result.alreadyArchived
                ? "SCORM training is already archived"
                : "SCORM training archived successfully",
            data: result.course
        });

    } catch (error) {
        return handleError(res, error, "archive SCORM training");
    }
};