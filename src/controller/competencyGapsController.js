import { db } from "../db.js";

import {
    fmiScope,
    fmiError,
    fmiSendError,
    fmiCombinedCte
} from "./analyticsController.js";

// ============================================================
// ACCESS SCOPE
// ============================================================

function getGapsScope(req) {

    const roleId = Number(req.user?.role_id);

    if (![1, 2].includes(roleId)) {
        throw fmiError(403, "Access denied");
    }

    return fmiScope({

        user: req.user,

        query: {
            companyId:
                req.query?.company_id ||
                req.query?.companyId ||
                null,

            shipId:
                req.query?.ship_id ||
                req.query?.shipId ||
                null,

            excludeTest: "true"
        }

    });

}

// ============================================================
// VALIDATION HELPERS
// ============================================================

function positiveId(value, field, max = 9223372036854775807n) {

    const str = String(value ?? "");

    if (!/^[1-9]\d*$/.test(str) || BigInt(str) > max) {
        throw fmiError(400, `Invalid ${field}`);
    }

    return str;

}

function userIdValue(value, field = "user_id") {

    return Number(
        positiveId(value, field, 2147483647n)
    );

}

function uuidValue(value, field) {

    const str = String(value ?? "");

    const pattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (!pattern.test(str)) {
        throw fmiError(400, `Invalid ${field}`);
    }

    return str;

}

function dateValue(value, field) {

    if (
        typeof value !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(value)
    ) {
        throw fmiError(400, `Invalid ${field}`);
    }

    const date = new Date(`${value}T00:00:00Z`);

    if (
        Number.isNaN(date.getTime()) ||
        date.toISOString().slice(0, 10) !== value
    ) {
        throw fmiError(400, `Invalid ${field}`);
    }

    return value;

}

function noteValue(value) {

    if (value == null) return null;

    if (typeof value !== "string") {
        throw fmiError(400, "Invalid note");
    }

    const note = value.trim();

    if (note.length > 5000) {
        throw fmiError(400, "Note is too long");
    }

    return note || null;

}

function getPagination(query) {

    const page = Number(query.page ?? 1);
    const limit = Number(query.limit ?? 50);

    if (
        !Number.isSafeInteger(page) ||
        page < 1 ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 200
    ) {
        throw fmiError(400, "Invalid pagination");
    }

    const offset = (page - 1) * limit;

    if (!Number.isSafeInteger(offset) || offset > 2147483647) {
        throw fmiError(400, "Invalid pagination offset");
    }

    return { page, limit, offset };

}

// ============================================================
// ERROR HANDLER
// ============================================================

function sendGapsError(res, error, functionName) {

    if (error.code === "23505") {
        return res.status(409).json({
            success: false,
            message: "An active development plan already exists for this gap"
        });
    }

    return fmiSendError(res, error, functionName);

}

// ============================================================
// SHARED GAPS CTE
// ============================================================

const GAPS_CTE = `

    ${fmiCombinedCte},

    -- ========================================================
    -- PENDING ASSIGNED COURSES
    -- ========================================================

    pending_courses AS (

        SELECT
            ce.id AS enrollment_id,
            ce.user_id,
            ce.course_id,

            c.title AS course_title,

            COALESCE(
                NULLIF(TRIM(c.department), ''),
                'Other courses'
            ) AS department,

            ce.status,
            ce.completion_status,
            ce.enrolled_at

        FROM public.course_enrollments ce

        JOIN fmi_crew u
            ON u.user_id = ce.user_id

        JOIN public.courses c
            ON c.id = ce.course_id

        WHERE ce.assigned = TRUE

          AND ce.status IS DISTINCT FROM 'cancelled'

          AND ce.completion_status
              IS DISTINCT FROM 'completed'

          AND c.deleted_at IS NULL

          AND (
                c.company_id IS NULL
                OR c.company_id = u.company_id
          )

    ),

    -- ========================================================
    -- LATEST EVALUATED ASSESSMENT PER USER
    -- ========================================================

    latest_evaluated_attempts AS (

        SELECT DISTINCT ON (
            aa.user_id,
            aa.assessment_id
        )

            aa.user_id,
            aa.assessment_id,
            aa.attempt_id,
            aa.attempt_number,
            aa.is_passed,
            aa.percentage,
            aa.submitted_at,
            aa.created_at,

            COALESCE(
                aa.reviewed_at,
                aa.submitted_at,
                aa.created_at
            ) AS result_at,

            a.title AS assessment_title

        FROM public.assessment_attempts aa

        JOIN fmi_crew u
            ON u.user_id = aa.user_id

        JOIN public.assessments a
            ON a.assessment_id = aa.assessment_id

        WHERE aa.status = 'evaluated'

          AND aa.is_passed IS NOT NULL

          AND a.is_deleted = FALSE

          AND (
                a.company_id IS NULL
                OR a.company_id = u.company_id
          )

        ORDER BY

            aa.user_id,
            aa.assessment_id,

            aa.attempt_number DESC NULLS LAST,

            aa.submitted_at DESC NULLS LAST,

            aa.created_at DESC NULLS LAST,

            aa.attempt_id DESC

    ),

    -- ========================================================
    -- UNRESOLVED FAILED ASSESSMENTS
    -- ========================================================

    failed_assessments AS (

        SELECT *

        FROM latest_evaluated_attempts

        WHERE is_passed = FALSE

    ),

    -- ========================================================
    -- SCOPED DEVELOPMENT PLANS
    -- ========================================================

    scoped_plans AS (

        SELECT dp.*

        FROM public.competency_development_plans dp

        JOIN fmi_crew u
            ON u.user_id = dp.user_id

           AND u.company_id = dp.company_id

    ),

    -- ========================================================
    -- ACTIVE DEVELOPMENT PLANS
    -- ========================================================

    active_plans AS (

        SELECT *

        FROM scoped_plans

        WHERE status IN (
            'open',
            'in_progress',
            'awaiting_verification'
        )

    ),

    -- ========================================================
    -- COURSE GAPS PER USER
    -- ========================================================

    course_gaps_by_user AS (

        SELECT

            user_id,

            COUNT(*)::int AS pending_course_count,

            JSONB_AGG(

                JSONB_BUILD_OBJECT(

                    'enrollment_id', enrollment_id,
                    'course_id', course_id,
                    'course_title', course_title,
                    'department', department,
                    'completion_status', completion_status

                )

                ORDER BY course_title

            ) AS pending_courses

        FROM pending_courses

        GROUP BY user_id

    ),

    -- ========================================================
    -- DEPARTMENT GAP COUNTS PER USER
    -- ========================================================

    department_counts AS (

        SELECT

            user_id,
            department,
            COUNT(*)::int AS pending_count

        FROM pending_courses

        GROUP BY user_id, department

    ),

    department_gaps_by_user AS (

        SELECT

            user_id,

            JSONB_AGG(

                JSONB_BUILD_OBJECT(
                    'department', department,
                    'count', pending_count
                )

                ORDER BY department

            ) AS pending_courses_by_department

        FROM department_counts

        GROUP BY user_id

    ),

    -- ========================================================
    -- ASSESSMENT GAPS PER USER
    -- ========================================================

    assessment_gaps_by_user AS (

        SELECT

            user_id,

            COUNT(*)::int AS failed_assessment_count,

            JSONB_AGG(

                JSONB_BUILD_OBJECT(

                    'assessment_id', assessment_id,
                    'assessment_title', assessment_title,
                    'attempt_id', attempt_id,
                    'attempt_number', attempt_number,
                    'percentage', percentage,
                    'result_at', result_at

                )

                ORDER BY assessment_title

            ) AS failed_assessments

        FROM failed_assessments

        GROUP BY user_id

    ),

    -- ========================================================
    -- ACTIVE PLANS PER USER
    -- ========================================================

    plans_by_user AS (

        SELECT

            user_id,

            COUNT(*)::int AS active_plan_count,

            JSONB_AGG(

                JSONB_BUILD_OBJECT(

                    'plan_id', plan_id,
                    'gap_type', gap_type,
                    'gap_course_id', gap_course_id,
                    'gap_assessment_id', gap_assessment_id,
                    'action_type', action_type,
                    'status', status,
                    'due_date', due_date

                )

                ORDER BY created_at DESC

            ) AS active_development_plans

        FROM active_plans

        GROUP BY user_id

    ),

    -- ========================================================
    -- FINAL SEAFARER GAP REGISTER
    -- ========================================================

    gap_users AS (

        SELECT

            p.user_id,
            p.seafarer_id,
            p.full_name,
            p.rank,
            p.company_id,
            p.company_name,
            p.ship_id,
            p.ship_name,

            p.readiness_score AS compliance_score,

            p.readiness_status AS clearance_status,

            COALESCE(
                cg.pending_course_count,
                0
            ) AS pending_course_count,

            COALESCE(
                cg.pending_courses,
                '[]'::jsonb
            ) AS pending_courses,

            COALESCE(
                dg.pending_courses_by_department,
                '[]'::jsonb
            ) AS pending_courses_by_department,

            COALESCE(
                ag.failed_assessment_count,
                0
            ) AS failed_assessment_count,

            COALESCE(
                ag.failed_assessments,
                '[]'::jsonb
            ) AS failed_assessments,

            COALESCE(
                dp.active_plan_count,
                0
            ) AS active_plan_count,

            COALESCE(
                dp.active_development_plans,
                '[]'::jsonb
            ) AS active_development_plans

        FROM fmi_per_crew p

        LEFT JOIN course_gaps_by_user cg
            ON cg.user_id = p.user_id

        LEFT JOIN department_gaps_by_user dg
            ON dg.user_id = p.user_id

        LEFT JOIN assessment_gaps_by_user ag
            ON ag.user_id = p.user_id

        LEFT JOIN plans_by_user dp
            ON dp.user_id = p.user_id

        WHERE

            COALESCE(cg.pending_course_count, 0) > 0

            OR

            COALESCE(ag.failed_assessment_count, 0) > 0

    )

`;

// ============================================================
// DEVELOPMENT PLAN DETAILS CTE
// ============================================================

const DEVELOPMENT_PLANS_CTE = `

    ${GAPS_CTE},

    plan_details AS (

        SELECT
            dp.*,
            u.full_name,
            u.seafarer_id,
            u.rank,
            u.company_name,
            u.ship_name,

            COALESCE(
                NULLIF(TRIM(dp.responsible_role), ''),
                responsible.full_name
            ) AS responsible_name,

            responsible.full_name
                AS responsible_user_name,

            creator.full_name
                AS created_by_name,

            gc.title
                AS gap_course_title,

            ga.title
                AS gap_assessment_title,

            action_course.title
                AS assigned_course_title,

            action_assessment.title
                AS retake_assessment_title,

            ce.completion_status,

            ce.completed_at
                AS training_completed_at,

            action_attempt.percentage
                AS assessment_percentage,

            action_attempt.is_passed
                AS assessment_passed,

            action_attempt.result_at
                AS assessment_result_at,

            -- ================================================
            -- CORRECTIVE ACTION COMPLETION
            -- ================================================

            CASE

                WHEN dp.action_type = 'assign_course'

                    THEN COALESCE(

                        ce.completion_status = 'completed'

                        AND ce.status
                            IS DISTINCT FROM 'cancelled',

                        FALSE

                    )

                WHEN dp.action_type = 'retake_assessment'

                    THEN COALESCE(

                        action_attempt.is_passed = TRUE

                        AND action_attempt.result_at
                            >= dp.created_at,

                        FALSE

                    )

                ELSE FALSE

            END AS action_completed,

            -- ================================================
            -- CHECK WHETHER ORIGINAL GAP STILL EXISTS
            -- ================================================

            CASE

                WHEN dp.gap_type = 'training'

                    THEN EXISTS (

                        SELECT 1

                        FROM pending_courses pc

                        WHERE pc.user_id = dp.user_id

                          AND pc.course_id = dp.gap_course_id

                    )

                WHEN dp.gap_type = 'assessment'

                    THEN EXISTS (

                        SELECT 1

                        FROM failed_assessments fa

                        WHERE fa.user_id = dp.user_id

                          AND fa.assessment_id =
                              dp.gap_assessment_id

                    )

                ELSE FALSE

            END AS original_gap_open

        FROM scoped_plans dp

        JOIN fmi_crew u

            ON u.user_id = dp.user_id

        LEFT JOIN public.users responsible

            ON responsible.user_id =
               dp.responsible_user_id

        LEFT JOIN public.users creator

            ON creator.user_id = dp.created_by

        LEFT JOIN public.courses gc

            ON gc.id = dp.gap_course_id

        LEFT JOIN public.assessments ga

            ON ga.assessment_id = dp.gap_assessment_id

        LEFT JOIN public.course_enrollments ce

            ON ce.id = dp.enrollment_id

           AND ce.user_id = dp.user_id

        LEFT JOIN public.courses action_course

            ON action_course.id = ce.course_id

        LEFT JOIN public.assessments action_assessment

            ON action_assessment.assessment_id =
               dp.assessment_id

        LEFT JOIN latest_evaluated_attempts action_attempt

            ON action_attempt.user_id = dp.user_id

           AND action_attempt.assessment_id =
               dp.assessment_id

    ),

    -- ========================================================
    -- DERIVED PLAN STATUS
    -- ========================================================

    final_plans AS (

        SELECT

            p.*,

            CASE

                WHEN p.status IN (
                    'completed',
                    'cancelled'
                )

                    THEN p.status

                WHEN p.action_completed

                    THEN 'awaiting_verification'

                WHEN p.status = 'awaiting_verification'

                    THEN 'in_progress'

                ELSE p.status

            END AS effective_status,

            (

                p.status IN (

                    'open',
                    'in_progress',
                    'awaiting_verification'

                )

                AND p.due_date < CURRENT_DATE

            ) AS is_overdue

        FROM plan_details p

    )

`;
// ============================================================
// GET GAPS OVERVIEW
// ============================================================

export async function getGapsOverview(req, res) {

    try {

        const scope = getGapsScope(req);

        const query = `

            ${GAPS_CTE},

            -- ================================================
            -- DEPARTMENT CHART
            -- ================================================

            department_chart AS (

                SELECT

                    department,

                    COUNT(DISTINCT user_id)::int
                        AS people,

                    COUNT(*)::int
                        AS pending_courses

                FROM pending_courses

                GROUP BY department

            ),

            -- ================================================
            -- FAILED ASSESSMENT CHART
            -- ================================================

            assessment_chart AS (

                SELECT

                    assessment_id,
                    assessment_title,

                    COUNT(DISTINCT user_id)::int
                        AS people

                FROM failed_assessments

                GROUP BY
                    assessment_id,
                    assessment_title

            )

            SELECT

                JSONB_BUILD_OBJECT(

                    'total_crew',

                    (
                        SELECT COUNT(*)::int
                        FROM fmi_crew
                    ),

                    'people_with_gaps',

                    (
                        SELECT COUNT(*)::int
                        FROM gap_users
                    ),

                    'courses_to_finish',

                    (
                        SELECT COUNT(*)::int
                        FROM pending_courses
                    ),

                    'people_with_failed_assessments',

                    (
                        SELECT COUNT(DISTINCT user_id)::int
                        FROM failed_assessments
                    ),

                    'development_plans_open',

                    (
                        SELECT COUNT(*)::int
                        FROM active_plans
                    ),

                    'overdue_plans',

                    (
                        SELECT COUNT(*)::int

                        FROM active_plans

                        WHERE due_date < CURRENT_DATE
                    ),

                    'people_without_plans',

                    (
                        SELECT COUNT(*)::int

                        FROM gap_users

                        WHERE active_plan_count = 0
                    )

                ) AS summary,

                COALESCE(

                    (
                        SELECT JSONB_AGG(

                            TO_JSONB(d)

                            ORDER BY people DESC, department

                        )

                        FROM department_chart d
                    ),

                    '[]'::jsonb

                ) AS pending_courses_by_department,

                COALESCE(

                    (
                        SELECT JSONB_AGG(

                            TO_JSONB(a)

                            ORDER BY
                                people DESC,
                                assessment_title

                        )

                        FROM assessment_chart a
                    ),

                    '[]'::jsonb

                ) AS unresolved_assessments

        `;

        const result = await db.query(
            query,
            scope.params
        );

        return res.status(200).json({

            success: true,

            filters: scope.filters,

            data: result.rows[0]

        });

    } catch (error) {

        return sendGapsError(
            res,
            error,
            "getGapsOverview"
        );

    }

}


// ============================================================
// GET SEAFARERS WITH GAPS
// ============================================================

export async function getSeafarersWithGaps(req, res) {

    try {

        const scope = getGapsScope(req);

        const { page, limit, offset } =
            getPagination(req.query);

        const search =
            String(req.query.search || "").trim() || null;

        const rank =
            String(req.query.rank || "").trim() || null;

        const filter =
            String(req.query.filter || "everyone");

        const allowedFilters = [

            "everyone",

            "failed_assessment",

            "no_plan"

        ];

        if (!allowedFilters.includes(filter)) {

            throw fmiError(
                400,
                "Invalid gap filter"
            );

        }

        const query = `

            ${GAPS_CTE},

            filtered_users AS (

                SELECT *

                FROM gap_users

                WHERE (

                    $9::text IS NULL

                    OR full_name ILIKE '%' || $9 || '%'

                    OR rank ILIKE '%' || $9 || '%'

                    OR ship_name ILIKE '%' || $9 || '%'

                    OR seafarer_id::text ILIKE '%' || $9 || '%'

                )

                AND (

                    $10::text IS NULL

                    OR LOWER(TRIM(rank)) =
                       LOWER(TRIM($10))

                )

                AND (

                    $11::text = 'everyone'

                    OR (

                        $11 = 'failed_assessment'

                        AND failed_assessment_count > 0

                    )

                    OR (

                        $11 = 'no_plan'

                        AND active_plan_count = 0

                    )

                )

            ),

            paginated_users AS (

                SELECT *

                FROM filtered_users

                ORDER BY

                    failed_assessment_count DESC,

                    pending_course_count DESC,

                    full_name,

                    user_id

                LIMIT $12::int

                OFFSET $13::int

            )

            SELECT

                (
                    SELECT COUNT(*)::int
                    FROM filtered_users
                ) AS total,

                COALESCE(

                    (
                        SELECT JSONB_AGG(

                            TO_JSONB(p)

                            ORDER BY

                                failed_assessment_count DESC,

                                pending_course_count DESC,

                                full_name,

                                user_id

                        )

                        FROM paginated_users p
                    ),

                    '[]'::jsonb

                ) AS users

        `;

        const params = [

            ...scope.params,

            search,

            rank,

            filter,

            limit,

            offset

        ];

        const result = await db.query(query, params);

        const row = result.rows[0];

        return res.status(200).json({

            success: true,

            filters: scope.filters,

            pagination: {

                page,

                limit,

                total: row.total,

                total_pages: Math.ceil(
                    row.total / limit
                )

            },

            data: row.users

        });

    } catch (error) {

        return sendGapsError(
            res,
            error,
            "getSeafarersWithGaps"
        );

    }

}

// ============================================================
// GET INDIVIDUAL SEAFARER GAPS
// ============================================================

export async function getSeafarerGapDetails(req, res) {

    try {

        const scope = getGapsScope(req);

        const userId = userIdValue(
            req.params.userId
        );

        const query = `

            ${GAPS_CTE}

            SELECT *

            FROM gap_users

            WHERE user_id = $9::int

        `;

        const result = await db.query(

            query,

            [...scope.params, userId]

        );

        if (!result.rows.length) {

            return res.status(404).json({

                success: false,

                message:
                    "Seafarer not found or no outstanding gaps"

            });

        }

        return res.status(200).json({

            success: true,

            data: result.rows[0]

        });

    } catch (error) {

        return sendGapsError(
            res,
            error,
            "getSeafarerGapDetails"
        );

    }

}


// ============================================================
// CREATE DEVELOPMENT PLAN
// ============================================================

// ============================================================
// CREATE DEVELOPMENT PLAN
// POST /api/matrix/development-plans
// ============================================================

// ============================================================
// CREATE DEVELOPMENT PLAN
// POST /api/matrix/development-plans
// ============================================================

export async function createDevelopmentPlan(req, res) {

    let client = null;
    let transactionStarted = false;

    try {

        // ====================================================
        // 1. ACCESS AND INPUT VALIDATION
        // ====================================================

        const scope = getGapsScope(req);
        const body = req.body || {};

        const userId = userIdValue(body.user_id);

        // ====================================================
        // RESPONSIBLE USER - OPTIONAL
        // ====================================================

        const responsibleUserId =
            body.responsible_user_id == null ||
            body.responsible_user_id === ""
                ? null
                : userIdValue(
                    body.responsible_user_id,
                    "responsible_user_id"
                );

        // ====================================================
        // RESPONSIBLE ROLE - ACCEPT ANY TEXT
        // ====================================================

        if (
            body.responsible_role != null &&
            typeof body.responsible_role !== "string"
        ) {

            throw fmiError(
                400,
                "Responsible role must be text"
            );

        }

        const responsibleRole =
            body.responsible_role?.trim() || null;

        // At least one responsible field must be provided

        if (
            responsibleUserId === null &&
            responsibleRole === null
        ) {

            throw fmiError(
                400,
                "A responsible user or responsible designation is required"
            );

        }

        const createdBy = userIdValue(
            req.user?.user_id ?? req.user?.id,
            "created_by"
        );

        const gapType = body.gap_type;

        const actionType = body.action_type;

        const dueDate = dateValue(
            body.due_date,
            "due_date"
        );

        const note = noteValue(body.note);

        if (!["training", "assessment"].includes(gapType)) {

            throw fmiError(
                400,
                "Invalid gap type"
            );

        }

        if (
            ![
                "assign_course",
                "retake_assessment"
            ].includes(actionType)
        ) {

            throw fmiError(
                400,
                "Invalid action type"
            );

        }

        // ====================================================
        // 2. ORIGINAL GAP REFERENCES
        // ====================================================

        const gapCourseId =
            gapType === "training"
                ? positiveId(
                    body.gap_course_id,
                    "gap_course_id"
                )
                : null;

        const gapAssessmentId =
            gapType === "assessment"
                ? uuidValue(
                    body.gap_assessment_id,
                    "gap_assessment_id"
                )
                : null;

        // ====================================================
        // 3. CORRECTIVE ACTION REFERENCES
        // ====================================================

        const courseId =
            actionType === "assign_course"
                ? positiveId(
                    body.course_id ?? gapCourseId,
                    "course_id"
                )
                : null;

        const assessmentId =
            actionType === "retake_assessment"
                ? uuidValue(
                    body.assessment_id ?? gapAssessmentId,
                    "assessment_id"
                )
                : null;

        if (
            actionType === "retake_assessment" &&
            (
                gapType !== "assessment" ||
                assessmentId.toLowerCase() !==
                    gapAssessmentId?.toLowerCase()
            )
        ) {

            throw fmiError(
                400,
                "Retake assessment must match the original failed assessment"
            );

        }

        // ====================================================
        // 4. START TRANSACTION
        // ====================================================

        client = await db.connect();

        await client.query("BEGIN");

        transactionStarted = true;

        // ====================================================
        // 5. VALIDATE SEAFARER, GAP AND RESPONSIBLE USER
        //
        // Responsible user validation is conditional.
        // If only responsible_role is supplied,
        // an individual user lookup is not required.
        // ====================================================

        const validationResult = await client.query(

            `
            ${GAPS_CTE}

            SELECT

                u.user_id,
                u.full_name,
                u.company_id,
                u.ship_id,
                u.rank

            FROM fmi_crew u

            WHERE u.user_id = $9::int

              AND (
                    $13::int IS NULL

                    OR EXISTS (

                        SELECT 1

                        FROM public.users responsible

                        WHERE responsible.user_id = $13::int

                          AND responsible.company_id = u.company_id

                          AND (
                                responsible.role_id = 2

                                OR (
                                    responsible.role_id IN (3, 4)

                                    AND responsible.ship_id = u.ship_id
                                )
                          )

                    )
              )

              AND $14::date >= CURRENT_DATE

              AND (
                    (
                        $10::text = 'training'

                        AND EXISTS (

                            SELECT 1

                            FROM pending_courses pc

                            WHERE pc.user_id = u.user_id

                              AND pc.course_id = $11::bigint
                        )
                    )

                    OR

                    (
                        $10::text = 'assessment'

                        AND EXISTS (

                            SELECT 1

                            FROM failed_assessments fa

                            WHERE fa.user_id = u.user_id

                              AND fa.assessment_id = $12::uuid
                        )
                    )
              )

            `,

            [
                ...scope.params,

                userId,                // $9

                gapType,               // $10

                gapCourseId,           // $11

                gapAssessmentId,       // $12

                responsibleUserId,     // $13

                dueDate                // $14

            ]

        );

        if (!validationResult.rows.length) {

            throw fmiError(
                400,
                "Invalid seafarer, competency gap, responsible user, due date or access scope"
            );

        }

        const seafarer =
            validationResult.rows[0];

        let enrollmentId = null;

        let assignmentId = null;

        let assignmentStatus = null;

        // ====================================================
        // 6. ACTION: ASSIGN THE COURSE
        // ====================================================

        if (actionType === "assign_course") {

            // -----------------------------------------------
            // Validate selected course
            // -----------------------------------------------

            const courseResult = await client.query(

                `
                SELECT

                    id,
                    title,
                    company_id,
                    ship_id

                FROM public.courses

                WHERE id = $1::bigint

                  AND deleted_at IS NULL

                  AND (
                        company_id IS NULL

                        OR company_id = $2::uuid
                  )

                  AND (
                        ship_id IS NULL

                        OR ship_id = $3::int
                  )
                `,

                [
                    courseId,

                    seafarer.company_id,

                    seafarer.ship_id
                ]

            );

            if (!courseResult.rows.length) {

                throw fmiError(
                    404,
                    "Course not found or outside seafarer's scope"
                );

            }

            // -----------------------------------------------
            // Insert enrollment if it does not exist
            // -----------------------------------------------

            const insertEnrollment = await client.query(

                `
                INSERT INTO public.course_enrollments (

                    course_id,

                    user_id,

                    enrolled_by,

                    assigned,

                    status,

                    completion_status,

                    enrolled_at,

                    updated_at
                )

                VALUES (

                    $1,

                    $2,

                    $3,

                    TRUE,

                    'enrolled',

                    'in_progress',

                    NOW(),

                    NOW()
                )

                ON CONFLICT (course_id, user_id)

                DO NOTHING

                RETURNING id
                `,

                [
                    courseId,

                    userId,

                    createdBy
                ]

            );

            // -----------------------------------------------
            // Retrieve and lock enrollment
            // -----------------------------------------------

            const enrollmentResult = await client.query(

                `
                SELECT

                    id,

                    course_id,

                    user_id,

                    assigned,

                    status,

                    completion_status

                FROM public.course_enrollments

                WHERE course_id = $1

                  AND user_id = $2

                FOR UPDATE
                `,

                [
                    courseId,

                    userId
                ]

            );

            if (!enrollmentResult.rows.length) {

                throw fmiError(
                    409,
                    "Unable to retrieve course enrollment"
                );

            }

            const enrollment =
                enrollmentResult.rows[0];

            // -----------------------------------------------
            // Do not reset completed training
            // -----------------------------------------------

            if (
                enrollment.completion_status === "completed" ||
                enrollment.status === "completed"
            ) {

                throw fmiError(
                    409,
                    "The selected course has already been completed"
                );

            }

            // -----------------------------------------------
            // Do not reactivate cancelled enrollments
            // -----------------------------------------------

            if (enrollment.status === "cancelled") {

                throw fmiError(
                    409,
                    "The selected course enrollment is cancelled"
                );

            }

            // -----------------------------------------------
            // Upgrade self-enrollment to assigned enrollment
            // -----------------------------------------------

            if (enrollment.assigned === false) {

                await client.query(

                    `
                    UPDATE public.course_enrollments

                    SET

                        assigned = TRUE,

                        updated_at = NOW()

                    WHERE id = $1
                    `,

                    [enrollment.id]

                );

                assignmentStatus =
                    "upgraded_to_assigned";

            } else if (insertEnrollment.rowCount > 0) {

                assignmentStatus =
                    "new_assignment";

            } else {

                assignmentStatus =
                    "existing_assignment";

            }

            enrollmentId = enrollment.id;

        }

        // ====================================================
        // 7. ACTION: RETAKE THE ASSESSMENT
        // ====================================================

        if (actionType === "retake_assessment") {

            // -----------------------------------------------
            // Validate assessment access
            // -----------------------------------------------

            const assessmentResult = await client.query(

                `
                SELECT

                    assessment_id,

                    title,

                    is_published,

                    allow_multiple_attempts,

                    max_attempts

                FROM public.assessments

                WHERE assessment_id = $1::uuid

                  AND is_deleted = FALSE

                  AND (
                        company_id IS NULL

                        OR company_id = $2::uuid
                  )

                  AND (
                        ship_id IS NULL

                        OR ship_id = $3::int
                  )
                `,

                [
                    assessmentId,

                    seafarer.company_id,

                    seafarer.ship_id
                ]

            );

            if (!assessmentResult.rows.length) {

                throw fmiError(
                    404,
                    "Assessment not found or access denied"
                );

            }

            const assessment =
                assessmentResult.rows[0];

            if (!assessment.is_published) {

                throw fmiError(
                    400,
                    "Assessment is not published"
                );

            }

            // -----------------------------------------------
            // Check existing assessment attempt limits
            // -----------------------------------------------

            const attemptResult = await client.query(

                `
                SELECT

                    COUNT(*)::int AS total_attempts

                FROM public.assessment_attempts

                WHERE assessment_id = $1

                  AND user_id = $2
                `,

                [
                    assessmentId,

                    userId
                ]

            );

            const attemptCount = Number(
                attemptResult.rows[0].total_attempts
            );

            if (
                !assessment.allow_multiple_attempts &&
                attemptCount > 0
            ) {

                throw fmiError(
                    409,
                    "Multiple attempts are not allowed for this assessment"
                );

            }

            if (
                assessment.allow_multiple_attempts &&
                assessment.max_attempts !== null &&
                attemptCount >= Number(assessment.max_attempts)
            ) {

                throw fmiError(
                    409,
                    "Maximum assessment attempts reached"
                );

            }

            // -----------------------------------------------
            // Assign the assessment if not already assigned
            // -----------------------------------------------

            const insertAssignment = await client.query(

                `
                INSERT INTO public.assessment_assignments (

                    assessment_id,

                    user_id,

                    assigned_by,

                    company_id,

                    ship_id,

                    due_date
                )

                VALUES (

                    $1,

                    $2,

                    $3,

                    $4,

                    $5,

                    (
                        $6::date + TIME '23:59:59'
                    ) AT TIME ZONE 'UTC'

                )

                ON CONFLICT (assessment_id, user_id)

                DO NOTHING

                RETURNING assignment_id
                `,

                [
                    assessmentId,

                    userId,

                    createdBy,

                    seafarer.company_id,

                    seafarer.ship_id,

                    dueDate
                ]

            );

            // -----------------------------------------------
            // Retrieve existing or new assessment assignment
            // -----------------------------------------------

            const assignmentResult = await client.query(

                `
                SELECT

                    assignment_id,

                    assessment_id,

                    user_id,

                    company_id,

                    due_date

                FROM public.assessment_assignments

                WHERE assessment_id = $1

                  AND user_id = $2

                  AND company_id = $3

                FOR UPDATE
                `,

                [
                    assessmentId,

                    userId,

                    seafarer.company_id
                ]

            );

            if (!assignmentResult.rows.length) {

                throw fmiError(
                    409,
                    "Valid assessment assignment could not be retrieved"
                );

            }

            assignmentId =
                assignmentResult.rows[0].assignment_id;

            assignmentStatus =
                insertAssignment.rowCount > 0
                    ? "new_assignment"
                    : "existing_assignment";

            // Existing assessment due dates and attempts
            // remain unchanged.

        }

        // ====================================================
        // 8. CREATE DEVELOPMENT PLAN
        // ====================================================

        const planResult = await client.query(

            `
            INSERT INTO public.competency_development_plans (

                user_id,

                company_id,

                ship_id,

                gap_type,

                gap_course_id,

                gap_assessment_id,

                action_type,

                enrollment_id,

                assessment_id,

                responsible_user_id,

                responsible_role,

                due_date,

                note,

                status,

                created_by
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

                $11,

                $12,

                $13,

                'open',

                $14
            )

            RETURNING *
            `,

            [
                userId,                   // $1

                seafarer.company_id,       // $2

                seafarer.ship_id,          // $3

                gapType,                  // $4

                gapCourseId,              // $5

                gapAssessmentId,          // $6

                actionType,               // $7

                enrollmentId,             // $8

                assessmentId,             // $9

                responsibleUserId,        // $10

                responsibleRole,          // $11

                dueDate,                  // $12

                note,                     // $13

                createdBy                 // $14

            ]

        );

        // ====================================================
        // 9. COMMIT TRANSACTION
        // ====================================================

        await client.query("COMMIT");

        transactionStarted = false;

        // ====================================================
        // 10. FINAL RESPONSE
        // ====================================================

        return res.status(201).json({

            success: true,

            message:
                "Development plan created successfully",

            data: {

                ...planResult.rows[0],

                assignment: {

                    action_type: actionType,

                    assignment_status: assignmentStatus,

                    enrollment_id: enrollmentId,

                    assessment_assignment_id: assignmentId

                }

            }

        });

    } catch (error) {

        // ====================================================
        // ROLLBACK IF ANY OPERATION FAILS
        // ====================================================

        if (client && transactionStarted) {

            try {

                await client.query("ROLLBACK");

            } catch (rollbackError) {

                console.error(
                    "Development plan rollback error:",
                    rollbackError
                );

            }

        }

        return sendGapsError(
            res,
            error,
            "createDevelopmentPlan"
        );

    } finally {

        if (client) {

            client.release();

        }

    }

}

// ============================================================
// GET DEVELOPMENT PLANS
// ============================================================

export async function getDevelopmentPlans(req, res) {

    try {

        const scope = getGapsScope(req);

        const { page, limit, offset } =
            getPagination(req.query);

        const status = req.query.status || null;

        const allowedStatuses = [

            "open",
            "in_progress",
            "awaiting_verification",
            "completed",
            "cancelled",
            "overdue"

        ];

        if (
            status &&
            !allowedStatuses.includes(status)
        ) {

            throw fmiError(
                400,
                "Invalid plan status"
            );

        }

        const userId = req.query.user_id

            ? userIdValue(req.query.user_id)

            : null;

        const query = `

            ${DEVELOPMENT_PLANS_CTE},

            filtered_plans AS (

                SELECT *

                FROM final_plans

                WHERE (

                    $9::text IS NULL

                    OR effective_status = $9

                    OR (

                        $9 = 'overdue'

                        AND is_overdue = TRUE

                    )

                )

                AND (

                    $10::int IS NULL

                    OR user_id = $10

                )

            ),

            paginated_plans AS (

                SELECT *

                FROM filtered_plans

                ORDER BY

                    created_at DESC,

                    plan_id DESC

                LIMIT $11::int

                OFFSET $12::int

            )

            SELECT

                (
                    SELECT COUNT(*)::int
                    FROM filtered_plans
                ) AS total,

                COALESCE(

                    (
                        SELECT JSONB_AGG(

                            TO_JSONB(p)

                            ORDER BY
                                created_at DESC,
                                plan_id DESC

                        )

                        FROM paginated_plans p

                    ),

                    '[]'::jsonb

                ) AS plans

        `;

        const result = await db.query(

            query,

            [

                ...scope.params,

                status,

                userId,

                limit,

                offset

            ]

        );

        const row = result.rows[0];

        return res.status(200).json({

            success: true,

            pagination: {

                page,

                limit,

                total: row.total,

                total_pages: Math.ceil(
                    row.total / limit
                )

            },

            data: row.plans

        });

    } catch (error) {

        return sendGapsError(
            res,
            error,
            "getDevelopmentPlans"
        );

    }

}

// ============================================================
// GET DEVELOPMENT PLAN BY ID
// ============================================================

export async function getDevelopmentPlanById(req, res) {

    try {

        const scope = getGapsScope(req);

        const planId = positiveId(
            req.params.id,
            "plan_id"
        );

        const query = `

            ${DEVELOPMENT_PLANS_CTE}

            SELECT *

            FROM final_plans

            WHERE plan_id = $9::bigint

        `;

        const result = await db.query(

            query,

            [...scope.params, planId]

        );

        if (!result.rows.length) {

            return res.status(404).json({

                success: false,

                message: "Development plan not found"

            });

        }

        return res.status(200).json({

            success: true,

            data: result.rows[0]

        });

    } catch (error) {

        return sendGapsError(
            res,
            error,
            "getDevelopmentPlanById"
        );

    }

}

// ============================================================
// UPDATE DEVELOPMENT PLAN
// ============================================================

export async function updateDevelopmentPlan(req, res) {

    try {

        const scope = getGapsScope(req);

        const planId = positiveId(
            req.params.id,
            "plan_id"
        );

        const body = req.body || {};

        const hasStatus =
            Object.prototype.hasOwnProperty.call(
                body,
                "status"
            );

        const hasDueDate =
            Object.prototype.hasOwnProperty.call(
                body,
                "due_date"
            );

        const hasNote =
            Object.prototype.hasOwnProperty.call(
                body,
                "note"
            );

        if (!hasStatus && !hasDueDate && !hasNote) {

            throw fmiError(
                400,
                "No fields supplied for update"
            );

        }

        const status = hasStatus
            ? body.status
            : null;

        const allowedStatuses = [

            "open",
            "in_progress",
            "awaiting_verification",
            "completed",
            "cancelled"

        ];

        if (
            hasStatus &&
            !allowedStatuses.includes(status)
        ) {

            throw fmiError(
                400,
                "Invalid plan status"
            );

        }

        const dueDate = hasDueDate

            ? dateValue(
                body.due_date,
                "due_date"
            )

            : null;

        const note = hasNote

            ? noteValue(body.note)

            : null;

        // ====================================================
        // UPDATE VALIDATION
        // ====================================================

        const query = `

            ${DEVELOPMENT_PLANS_CTE}

            UPDATE public.competency_development_plans dp

            SET

                status = COALESCE(
                    $10::text,
                    dp.status
                ),

                due_date = COALESCE(
                    $11::date,
                    dp.due_date
                ),

                note = CASE

                    WHEN $12::boolean

                        THEN $13::text

                    ELSE dp.note

                END,

                completed_at = CASE

                    WHEN $10::text = 'completed'

                        THEN NOW()

                    ELSE NULL

                END,

                updated_at = NOW()

            FROM final_plans p

            WHERE dp.plan_id = p.plan_id

              AND dp.plan_id = $9::bigint

              -- Do not modify closed plans

              AND dp.status IN (

                    'open',

                    'in_progress',

                    'awaiting_verification'

              )

              -- New deadline cannot be in the past

              AND (

                    $11::date IS NULL

                    OR $11::date >= CURRENT_DATE

              )

              -- Completion requires completed corrective action

              AND (

                    $10::text IS NULL

                    OR $10 NOT IN (

                        'completed',

                        'awaiting_verification'

                    )

                    OR p.action_completed = TRUE

              )

            RETURNING dp.*

        `;

        const result = await db.query(

            query,

            [

                ...scope.params,

                planId,

                status,

                dueDate,

                hasNote,

                note

            ]

        );

        if (!result.rows.length) {

            return res.status(409).json({

                success: false,

                message:
                    "Plan cannot be updated. It may be outside your scope, already closed, or the corrective action is incomplete."

            });

        }

        return res.status(200).json({

            success: true,

            message:
                "Development plan updated successfully",

            data: result.rows[0]

        });

    } catch (error) {

        return sendGapsError(
            res,
            error,
            "updateDevelopmentPlan"
        );

    }

}