import { db } from "../db.js";

import {
    fmiScope,
    fmiError
} from "./analyticsController.js";


// ============================================================
// CONSTANTS
// ============================================================

const COMPETENCIES = [
    "navigation",
    "deck",
    "engine",
    "galley",
    "shore",
    "safety",
    "environment",
    "human",
    "cyber_security",
    "general_induction",
    "catering_galley",
    "cargo"
];

const VERIFICATION_METHODS = [
    "observed_on_job",
    "assessment_review",
    "training_review",
    "practical_demonstration",
    "simulator_session",
    "professional_discussion"
];

const REVIEW_INTERVALS = [3, 6, 12, 24];

const COMPETENCY_LEVELS = [1, 2, 3, 4];

const REVIEW_STATUSES = [
    "valid",
    "review_due",
    "overdue"
];


// ============================================================
// ACCESS SCOPE
// ============================================================

function getSignoffScope(req) {

    const roleId = Number(req.user?.role_id);

    if (![1, 2].includes(roleId)) {
        throw fmiError(
            403,
            "You are not authorized to access sign-offs"
        );
    }

    const scope = fmiScope({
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

            excludeTest: String(
                req.query?.excludeTest ?? "true"
            )
        }
    });

    // Only the filters required by the sign-off module
    return {
        params: [
            scope.params[0], // company_id
            scope.params[1], // ship_id
            scope.params[7]  // exclude_test
        ]
    };
}


// ============================================================
// ERROR HANDLER
// ============================================================

function sendSignoffError(res, error, functionName) {

    console.error(`${functionName}:`, error);

    if (
        error.status >= 400 &&
        error.status < 500
    ) {
        return res.status(error.status).json({
            success: false,
            message: error.message
        });
    }

    if (error.code === "23505") {
        return res.status(409).json({
            success: false,
            message:
                "A sign-off already exists for this development plan"
        });
    }

    if (
        ["23503", "23514", "22P02", "22003"]
            .includes(error.code)
    ) {
        return res.status(400).json({
            success: false,
            message: "Invalid sign-off information"
        });
    }

    return res.status(500).json({
        success: false,
        message: "Failed to process competency sign-off"
    });
}


// ============================================================
// ID VALIDATION
// ============================================================

function validateId(
    value,
    field,
    max = 9223372036854775807n
) {

    if (
        typeof value === "number" &&
        !Number.isSafeInteger(value)
    ) {
        throw fmiError(400, `Invalid ${field}`);
    }

    const normalized = String(value ?? "").trim();

    if (
        !/^[1-9]\d*$/.test(normalized) ||
        normalized.length > 19
    ) {
        throw fmiError(400, `Invalid ${field}`);
    }

    if (BigInt(normalized) > max) {
        throw fmiError(400, `Invalid ${field}`);
    }

    return normalized;
}

function validateUserId(value, field = "user_id") {

    return Number(
        validateId(value, field, 2147483647n)
    );
}


// ============================================================
// DATE VALIDATION
// ============================================================

function validateDate(value) {

    if (
        typeof value !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(value)
    ) {
        throw fmiError(
            400,
            "signoff_date must be YYYY-MM-DD"
        );
    }

    const date = new Date(`${value}T00:00:00Z`);

    if (
        Number.isNaN(date.getTime()) ||
        date.toISOString().slice(0, 10) !== value
    ) {
        throw fmiError(400, "Invalid sign-off date");
    }

    return value;
}


// ============================================================
// REQUEST BODY VALIDATION
// ============================================================

function validateSignoffBody(body = {}) {

    const competency = String(
        body.competency ?? ""
    ).trim().toLowerCase();

    const competencyLevel = Number(
        body.competency_level
    );

    const assessorName =
        typeof body.assessor_name === "string"
            ? body.assessor_name.trim()
            : "";

    const verificationMethod = String(
        body.verification_method ?? ""
    ).trim().toLowerCase();

    const reviewInterval = Number(
        body.review_interval_months ?? 12
    );

    if (!COMPETENCIES.includes(competency)) {
        throw fmiError(400, "Invalid competency");
    }

    if (!COMPETENCY_LEVELS.includes(competencyLevel)) {
        throw fmiError(
            400,
            "Competency level must be between 1 and 4"
        );
    }

    if (!assessorName || assessorName.length > 255) {
        throw fmiError(
            400,
            "A valid assessor name is required"
        );
    }

    if (!VERIFICATION_METHODS.includes(verificationMethod)) {
        throw fmiError(
            400,
            "Invalid verification method"
        );
    }

    if (!REVIEW_INTERVALS.includes(reviewInterval)) {
        throw fmiError(
            400,
            "Review interval must be 3, 6, 12 or 24 months"
        );
    }

    const signoffDate = validateDate(
        body.signoff_date
    );

    return {
        competency,
        competencyLevel,
        assessorName,
        verificationMethod,
        reviewInterval,
        signoffDate
    };
}


// ============================================================
// PAGINATION
// ============================================================

function getPagination(query = {}) {

    const page = Number(query.page ?? 1);
    const limit = Number(query.limit ?? 25);

    if (
        !Number.isSafeInteger(page) ||
        page < 1 ||
        page > 100000
    ) {
        throw fmiError(400, "Invalid page");
    }

    if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100
    ) {
        throw fmiError(
            400,
            "Limit must be between 1 and 100"
        );
    }

    return {
        page,
        limit,
        offset: (page - 1) * limit
    };
}


// ============================================================
// SEARCH VALIDATION
// ============================================================

function getSearch(value) {

    const search = String(value ?? "").trim();

    if (search.length > 150) {
        throw fmiError(400, "Search is too long");
    }

    return search || null;
}


// ============================================================
// SCOPED SEAFARER SOURCE
// ============================================================

const SCOPED_CREW_FROM = `

    FROM public.users u

    JOIN public.company co
        ON co.company_id = u.company_id

    LEFT JOIN public.ships s
        ON s.ship_id = u.ship_id
        AND s.company_id = u.company_id

    WHERE u.role_id = 4

        AND (
            $1::uuid IS NULL
            OR u.company_id = $1::uuid
        )

        AND (
            $2::integer IS NULL
            OR s.ship_id = $2::integer
        )

        AND (
            NOT $3::boolean
            OR COALESCE(u.is_test_user, false) = false
        )

        AND (
            NOT $3::boolean
            OR u.ship_id IS NULL
            OR (
                s.ship_id IS NOT NULL
                AND s.is_test_ship = false
            )
        )
`;


// ============================================================
// COMMON CREW CTE
// ============================================================

const CREW_CTE = `

    WITH scoped_crew AS (

        SELECT
            u.user_id,
            u.seafarer_id,
            u.full_name,
            u.rank,
            u.company_id,
            u.ship_id,
            co.company_name,
            s.ship_name

        ${SCOPED_CREW_FROM}

    )

`;


// ============================================================
// COMMON SIGN-OFF CTE
// ============================================================

const SIGNOFF_CTE = `

    ${CREW_CTE},

    scoped_signoffs AS (

        SELECT
            cs.*,

            u.full_name,
            u.seafarer_id,
            u.rank,
            u.company_name,

            u.ship_id AS current_ship_id,
            u.ship_name,

            recorded_ship.ship_name
                AS recorded_ship_name,

            creator.full_name
                AS created_by_name,

            CASE

                WHEN cs.next_review_date < CURRENT_DATE
                    THEN 'overdue'

                WHEN cs.next_review_date <= CURRENT_DATE + 60
                    THEN 'review_due'

                ELSE 'valid'

            END AS review_status

        FROM public.competency_signoffs cs

        JOIN scoped_crew u
            ON u.user_id = cs.user_id
            AND u.company_id = cs.company_id

        LEFT JOIN public.ships recorded_ship
            ON recorded_ship.ship_id = cs.ship_id

        LEFT JOIN public.users creator
            ON creator.user_id = cs.created_by

    ),

    latest_signoffs AS (

        SELECT DISTINCT ON (
            user_id,
            competency
        )

            *

        FROM scoped_signoffs

        ORDER BY
            user_id,
            competency,
            signoff_date DESC,
            signoff_id DESC

    )

`;


// ============================================================
// GET SCOPED SEAFARER
// ============================================================

async function getScopedSeafarer(
    client,
    scope,
    userId
) {

    const result = await client.query(

        `
        SELECT
            u.user_id,
            u.full_name,
            u.rank,
            u.company_id,
            u.ship_id

        ${SCOPED_CREW_FROM}

            AND u.user_id = $4::integer

        FOR UPDATE OF u
        `,

        [...scope.params, userId]

    );

    if (!result.rows.length) {
        throw fmiError(
            404,
            "Seafarer not found or outside your access scope"
        );
    }

    return result.rows[0];
}


// ============================================================
// INSERT SIGN-OFF HELPER
// ============================================================

async function insertSignoff(
    client,
    seafarer,
    createdBy,
    signoff,
    planId = null
) {

    const dateResult = await client.query(

        `
        SELECT (
            $1::date <= CURRENT_DATE
        ) AS valid_date
        `,

        [signoff.signoffDate]

    );

    if (!dateResult.rows[0].valid_date) {
        throw fmiError(
            400,
            "Sign-off date cannot be in the future"
        );
    }

    const result = await client.query(

        `
        INSERT INTO public.competency_signoffs (

            user_id,
            company_id,
            ship_id,
            competency,
            competency_level,
            assessor_name,
            verification_method,
            signoff_date,
            review_interval_months,
            plan_id,
            created_by

        )

        VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10, $11
        )

        RETURNING *
        `,

        [
            seafarer.user_id,
            seafarer.company_id,
            seafarer.ship_id,
            signoff.competency,
            signoff.competencyLevel,
            signoff.assessorName,
            signoff.verificationMethod,
            signoff.signoffDate,
            signoff.reviewInterval,
            planId,
            createdBy
        ]

    );

    return result.rows[0];
}

// ============================================================
// GET SIGN-OFF OVERVIEW
// ============================================================

export async function getSignoffOverview(req, res) {

    try {

        const scope = getSignoffScope(req);

        const query = `

            ${SIGNOFF_CTE}

            SELECT

                (
                    SELECT COUNT(*)
                    FROM scoped_crew
                )::integer AS total_crew,

                (
                    SELECT COUNT(*)
                    FROM scoped_signoffs
                )::integer AS signoffs_recorded,

                (
                    SELECT COUNT(DISTINCT user_id)
                    FROM latest_signoffs
                )::integer AS people_signed_off,

                (
                    SELECT COUNT(*)
                    FROM latest_signoffs
                    WHERE competency_level IN (3, 4)
                )::integer AS proficient_or_expert,

                (
                    SELECT COUNT(*)
                    FROM latest_signoffs
                    WHERE review_status IN (
                        'review_due',
                        'overdue'
                    )
                )::integer AS to_check_again,

                (
                    SELECT COUNT(*)
                    FROM latest_signoffs
                    WHERE review_status = 'overdue'
                )::integer AS overdue,

                (
                    SELECT COUNT(*)
                    FROM latest_signoffs
                    WHERE review_status = 'valid'
                )::integer AS valid_signoffs

        `;

        const result = await db.query(
            query,
            scope.params
        );

        return res.status(200).json({
            success: true,
            data: result.rows[0]
        });

    } catch (error) {

        return sendSignoffError(
            res,
            error,
            "getSignoffOverview"
        );
    }
}

// ============================================================
// SEARCH SEAFARERS
// ============================================================

export async function getSignoffSeafarers(req, res) {

    try {

        const scope = getSignoffScope(req);

        const search = getSearch(req.query.search);

        const {
            page,
            limit,
            offset
        } = getPagination(req.query);

        const query = `

            ${CREW_CTE}

            SELECT
                user_id,
                seafarer_id,
                full_name,
                rank,
                company_id,
                company_name,
                ship_id,
                ship_name

            FROM scoped_crew

            WHERE (

                $4::text IS NULL

                OR full_name ILIKE '%' || $4 || '%'

                OR ship_name ILIKE '%' || $4 || '%'

                OR seafarer_id::text ILIKE '%' || $4 || '%'

            )

            ORDER BY full_name, user_id

            LIMIT $5
            OFFSET $6

        `;

        const result = await db.query(

            query,

            [
                ...scope.params,
                search,
                limit + 1,
                offset
            ]

        );

        const hasMore = result.rows.length > limit;

        return res.status(200).json({
            success: true,

            data: result.rows.slice(0, limit),

            pagination: {
                page,
                limit,
                has_more: hasMore
            }
        });

    } catch (error) {

        return sendSignoffError(
            res,
            error,
            "getSignoffSeafarers"
        );
    }
}

// ============================================================
// GET ALL SIGN-OFFS
// ============================================================

export async function getSignoffs(req, res) {

    try {

        const scope = getSignoffScope(req);

        const {
            page,
            limit,
            offset
        } = getPagination(req.query);

        const search = getSearch(req.query.search);

        const competency =
            req.query.competency || null;

        const reviewStatus =
            req.query.review_status || null;

        const competencyLevel =
            req.query.competency_level != null &&
            req.query.competency_level !== ""
                ? Number(req.query.competency_level)
                : null;

        const userId =
            req.query.user_id
                ? validateUserId(req.query.user_id)
                : null;

        const latestOnlyValue = String(
            req.query.latest_only ?? "true"
        );

        if (
            !["true", "false"].includes(latestOnlyValue)
        ) {
            throw fmiError(
                400,
                "latest_only must be true or false"
            );
        }

        if (
            competency &&
            !COMPETENCIES.includes(competency)
        ) {
            throw fmiError(400, "Invalid competency");
        }

        if (
            reviewStatus &&
            !REVIEW_STATUSES.includes(reviewStatus)
        ) {
            throw fmiError(400, "Invalid review status");
        }

        if (
            competencyLevel !== null &&
            !COMPETENCY_LEVELS.includes(competencyLevel)
        ) {
            throw fmiError(400, "Invalid competency level");
        }

        const source =
            latestOnlyValue === "true"
                ? "latest_signoffs"
                : "scoped_signoffs";

        const whereClause = `

            WHERE (

                $4::text IS NULL

                OR full_name ILIKE '%' || $4 || '%'

                OR ship_name ILIKE '%' || $4 || '%'

                OR assessor_name ILIKE '%' || $4 || '%'

            )

            AND (
                $5::text IS NULL
                OR competency = $5
            )

            AND (
                $6::text IS NULL
                OR review_status = $6
            )

            AND (
                $7::smallint IS NULL
                OR competency_level = $7
            )

            AND (
                $8::integer IS NULL
                OR user_id = $8
            )

        `;

        const params = [

            ...scope.params,

            search,
            competency,
            reviewStatus,
            competencyLevel,
            userId

        ];

        const dataQuery = `

            ${SIGNOFF_CTE}

            SELECT *

            FROM ${source}

            ${whereClause}

            ORDER BY
                signoff_date DESC,
                signoff_id DESC

            LIMIT $9
            OFFSET $10

        `;

        const countQuery = `

            ${SIGNOFF_CTE}

            SELECT COUNT(*)::integer AS total

            FROM ${source}

            ${whereClause}

        `;

        const [dataResult, countResult] =
            await Promise.all([

                db.query(
                    dataQuery,
                    [...params, limit, offset]
                ),

                db.query(
                    countQuery,
                    params
                )

            ]);

        const total = countResult.rows[0].total;

        return res.status(200).json({

            success: true,

            data: dataResult.rows,

            pagination: {

                page,
                limit,
                total,

                total_pages:
                    Math.ceil(total / limit)

            }

        });

    } catch (error) {

        return sendSignoffError(
            res,
            error,
            "getSignoffs"
        );
    }
}

// ============================================================
// GET SIGN-OFF BY ID
// ============================================================

export async function getSignoffById(req, res) {

    try {

        const scope = getSignoffScope(req);

        const signoffId = validateId(
            req.params.id,
            "signoff_id"
        );

        const query = `

            ${SIGNOFF_CTE}

            SELECT *

            FROM scoped_signoffs

            WHERE signoff_id = $4::bigint

        `;

        const result = await db.query(

            query,

            [
                ...scope.params,
                signoffId
            ]

        );

        if (!result.rows.length) {

            return res.status(404).json({
                success: false,
                message: "Sign-off not found"
            });
        }

        return res.status(200).json({
            success: true,
            data: result.rows[0]
        });

    } catch (error) {

        return sendSignoffError(
            res,
            error,
            "getSignoffById"
        );
    }
}

// ============================================================
// CREATE MANUAL SIGN-OFF
// ============================================================

export async function createSignoff(req, res) {

    let client;
    let transactionStarted = false;

    try {

        const scope = getSignoffScope(req);

        const body = req.body ?? {};

        const createdBy = validateUserId(
            req.user?.user_id,
            "created_by"
        );

        const userId = validateUserId(
            body.user_id
        );

        const signoff = validateSignoffBody(body);

        if (body.plan_id != null) {

            throw fmiError(
                400,
                "Use the development plan sign-off endpoint"
            );
        }

        client = await db.connect();

        await client.query("BEGIN");

        transactionStarted = true;

        // Validate seafarer and company/vessel access
        const seafarer = await getScopedSeafarer(
            client,
            scope,
            userId
        );

        // Create sign-off
        const result = await insertSignoff(

            client,
            seafarer,
            createdBy,
            signoff

        );

        await client.query("COMMIT");

        transactionStarted = false;

        return res.status(201).json({

            success: true,

            message:
                "Competency sign-off recorded successfully",

            data: result

        });

    } catch (error) {

        if (client && transactionStarted) {

            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error(
                    "Sign-off rollback failed:",
                    rollbackError
                );
            }
        }

        return sendSignoffError(
            res,
            error,
            "createSignoff"
        );

    } finally {

        if (client) {
            client.release();
        }
    }
}

// ============================================================
// SIGN OFF DEVELOPMENT PLAN
// ============================================================

export async function signoffDevelopmentPlan(req, res) {

    let client;
    let transactionStarted = false;

    try {

        const scope = getSignoffScope(req);

        const planId = validateId(
            req.params.id,
            "plan_id"
        );

        const createdBy = validateUserId(
            req.user?.user_id,
            "created_by"
        );

        const signoff = validateSignoffBody(
            req.body ?? {}
        );

        client = await db.connect();

        await client.query("BEGIN");

        transactionStarted = true;

        // ====================================================
        // GET DEVELOPMENT PLAN
        // ====================================================

        const planResult = await client.query(

            `
            ${CREW_CTE}

            SELECT
                p.*,

                CASE

                    WHEN p.gap_type = 'training'
                        THEN c.department

                    WHEN p.gap_type = 'assessment'
                        THEN a.category

                    ELSE NULL

                END AS gap_category,

                (
                    $5::date >= p.created_at::date
                ) AS valid_plan_date

            FROM public.competency_development_plans p

            JOIN scoped_crew u
                ON u.user_id = p.user_id
                AND u.company_id = p.company_id

            LEFT JOIN public.courses c
                ON c.id = p.gap_course_id

            LEFT JOIN public.assessments a
                ON a.assessment_id = p.gap_assessment_id

            WHERE p.plan_id = $4::bigint

            FOR UPDATE OF p
            `,

            [
                ...scope.params,
                planId,
                signoff.signoffDate
            ]

        );

        if (!planResult.rows.length) {

            throw fmiError(
                404,
                "Development plan not found or access denied"
            );
        }

        const plan = planResult.rows[0];

        // ====================================================
        // VALIDATE PLAN STATUS
        // ====================================================

        if (plan.status === "completed") {

            throw fmiError(
                409,
                "Development plan is already completed"
            );
        }

        if (plan.status === "cancelled") {

            throw fmiError(
                400,
                "Cancelled plans cannot be signed off"
            );
        }

        if (
            ![
                "open",
                "in_progress",
                "awaiting_verification"
            ].includes(plan.status)
        ) {

            throw fmiError(
                400,
                "Development plan cannot be signed off"
            );
        }

        if (!plan.valid_plan_date) {

            throw fmiError(
                400,
                "Sign-off date cannot be before plan creation"
            );
        }

        // Validate category when it has a recognized mapping
        const normalizedCategory = String(
            plan.gap_category ?? ""
        )
            .trim()
            .toLowerCase()
            .replace(/&/g, " ")
            .replace(/[\s-]+/g, "_");

        const categoryAliases = {
            human_resources: "human",
            human_res: "human",
            gen_induction: "general_induction"
        };

        const gapCompetency =
            categoryAliases[normalizedCategory] ||
            normalizedCategory;

        if (
            COMPETENCIES.includes(gapCompetency) &&
            signoff.competency !== gapCompetency
        ) {

            throw fmiError(
                400,
                "Competency must match the development plan category"
            );
        }

        // ====================================================
        // VALIDATE SEAFARER
        // ====================================================

        const seafarer = await getScopedSeafarer(

            client,
            scope,
            plan.user_id

        );

        if (
            seafarer.company_id !== plan.company_id
        ) {

            throw fmiError(
                409,
                "Seafarer company has changed"
            );
        }

        // ====================================================
        // CHECK COURSE COMPLETION
        // ====================================================

        if (plan.action_type === "assign_course") {

            if (!plan.enrollment_id) {

                throw fmiError(
                    400,
                    "Development plan has no course enrollment"
                );
            }

            const courseResult = await client.query(

                `
                SELECT

                    id,
                    status,
                    completion_status,
                    completed_at,

                    (
                        completed_at IS NULL

                        OR completed_at::date <= $4::date

                    ) AS valid_signoff_date

                FROM public.course_enrollments

                WHERE id = $1::bigint

                    AND user_id = $2::integer

                    AND assigned = true

                    AND status <> 'cancelled'

                    AND (
                        status = 'completed'
                        OR completion_status = 'completed'
                    )

                    AND (
                        completed_at IS NULL
                        OR completed_at >= $3::timestamptz
                    )
                `,

                [
                    plan.enrollment_id,
                    plan.user_id,
                    plan.created_at,
                    signoff.signoffDate
                ]

            );

            if (!courseResult.rows.length) {

                throw fmiError(
                    400,
                    "Assigned course has not been completed"
                );
            }

            if (!courseResult.rows[0].valid_signoff_date) {

                throw fmiError(
                    400,
                    "Sign-off date cannot be before course completion"
                );
            }

        }

        // ====================================================
        // CHECK ASSESSMENT COMPLETION
        // ====================================================

        else if (
            plan.action_type === "retake_assessment"
        ) {

            if (!plan.assessment_id) {

                throw fmiError(
                    400,
                    "Development plan has no assessment"
                );
            }

            const assessmentResult = await client.query(

                `
                SELECT

                    aa.attempt_id,
                    aa.is_passed,
                    aa.status,
                    aa.percentage,
                    aa.attempt_number,

                    COALESCE(
                        aa.reviewed_at,
                        aa.submitted_at,
                        aa.created_at
                    ) AS result_at,

                    (
                        COALESCE(
                            aa.reviewed_at,
                            aa.submitted_at,
                            aa.created_at
                        )::date <= $4::date
                    ) AS valid_signoff_date

                FROM public.assessment_attempts aa

                WHERE aa.user_id = $1::integer

                    AND aa.assessment_id = $2::uuid

                    AND aa.status = 'evaluated'

                    AND aa.is_passed IS NOT NULL

                    AND COALESCE(
                        aa.started_at,
                        aa.created_at
                    ) >= $3::timestamptz

                ORDER BY

                    aa.attempt_number DESC NULLS LAST,

                    COALESCE(
                        aa.reviewed_at,
                        aa.submitted_at,
                        aa.created_at
                    ) DESC,

                    aa.attempt_id DESC

                LIMIT 1
                `,

                [
                    plan.user_id,
                    plan.assessment_id,
                    plan.created_at,
                    signoff.signoffDate
                ]

            );

            const latestAttempt =
                assessmentResult.rows[0];

            if (
                !latestAttempt ||
                latestAttempt.is_passed !== true
            ) {

                throw fmiError(
                    400,
                    "Assessment retake has not been passed"
                );
            }

            if (!latestAttempt.valid_signoff_date) {

                throw fmiError(
                    400,
                    "Sign-off date cannot be before assessment completion"
                );
            }

        }

        else {

            throw fmiError(
                400,
                "Unsupported development plan action"
            );
        }

        // ====================================================
        // CREATE SIGN-OFF
        // ====================================================

        const signoffResult = await insertSignoff(

            client,
            seafarer,
            createdBy,
            signoff,
            planId

        );

        // ====================================================
        // COMPLETE DEVELOPMENT PLAN
        // ====================================================

        const updatedPlanResult = await client.query(

            `
            UPDATE public.competency_development_plans

            SET

                status = 'completed',

                completed_at = NOW(),

                updated_at = NOW()

            WHERE plan_id = $1::bigint

            RETURNING *
            `,

            [planId]

        );

        await client.query("COMMIT");

        transactionStarted = false;

        return res.status(201).json({

            success: true,

            message:
                "Development plan signed off successfully",

            data: {

                signoff: signoffResult,

                development_plan:
                    updatedPlanResult.rows[0]

            }

        });

    } catch (error) {

        if (client && transactionStarted) {

            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error(
                    "Development plan sign-off rollback failed:",
                    rollbackError
                );
            }
        }

        return sendSignoffError(
            res,
            error,
            "signoffDevelopmentPlan"
        );

    } finally {

        if (client) {
            client.release();
        }
    }
}