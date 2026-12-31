import { db } from "../db.js";
import { departmentOf } from "../utils/rankGroups.js";

export const SEAMILES_TIERS = [
    {
        tier_id: 1,
        name: "The Explorer",
        min_seamiles: 0,
    },
    {
        tier_id: 2,
        name: "The Navigator of Knowledge",
        min_seamiles: 500,
    },
    {
        tier_id: 3,
        name: "The Specialist",
        min_seamiles: 1500,
    },
    {
        tier_id: 4,
        name: "The Expert",
        min_seamiles: 3000,
    },
    {
        tier_id: 5,
        name: "The Master Commander",
        min_seamiles: 5000,
    },
];
// ======================================================
// SEAMILES RULE DETAILS
// ======================================================

const SEAMILES_RULE_DETAILS = {
    TRAINING_COMPLETED: {
        pillar: "Learn",
        activity: "Complete a training course",
        rule: "Once per user per course",
        order: 1,
    },

    ASSESSMENT_PASSED: {
        pillar: "Competency",
        activity: "Pass a linked assessment",
        rule: "Linked training must be completed",
        order: 2,
    },

    CERTIFICATE_ISSUED: {
        pillar: "Assurance",
        activity: "Receive a certificate",
        rule: "Once per issued certificate ID",
        order: 3,
    },

    AI_USED: {
        pillar: "Intelligence",
        activity: "AI chatbot usage",
        rule: "Deducted per recorded chatbot query",
        order: 4,
    },
};

// ======================================================
// HTTP ERROR HELPER
// ======================================================

const createHttpError = (status, message) => {
    const error = new Error(message);

    error.status = status;

    return error;
};
// ======================================================
// SEAMILES INFORMATION VALIDATIONS
// ======================================================

const SEAMILES_INFORMATION_SECTIONS = [
    "REWARDS",
    "LIMITS",
];


// ======================================================
// VALIDATE INFORMATION ID
// ======================================================

const validateSeaMilesInformationId = (value) => {

    const id = String(value ?? "").trim();

    if (
        !/^[1-9]\d{0,18}$/.test(id) ||
        BigInt(id) > 9223372036854775807n
    ) {
        throw createHttpError(
            400,
            "Invalid information ID"
        );
    }

    return id;
};


// ======================================================
// VALIDATE SECTION
// ======================================================

const validateSeaMilesInformationSection = (
    value
) => {

    const section = String(
        value ?? ""
    ).trim().toUpperCase();

    if (
        !SEAMILES_INFORMATION_SECTIONS.includes(section)
    ) {
        throw createHttpError(
            400,
            "Section must be REWARDS or LIMITS"
        );
    }

    return section;
};


// ======================================================
// VALIDATE TITLE
// ======================================================

const validateSeaMilesInformationTitle = (
    value
) => {

    if (typeof value !== "string") {
        throw createHttpError(
            400,
            "Title is required"
        );
    }

    const title = value.trim();

    if (!title || title.length > 255) {
        throw createHttpError(
            400,
            "Title must contain between 1 and 255 characters"
        );
    }

    return title;
};


// ======================================================
// VALIDATE DESCRIPTION
// ======================================================

const validateSeaMilesInformationDescription = (
    value
) => {

    if (typeof value !== "string") {
        throw createHttpError(
            400,
            "Description is required"
        );
    }

    const description = value.trim();

    if (
        !description ||
        description.length > 5000
    ) {
        throw createHttpError(
            400,
            "Description must contain between 1 and 5000 characters"
        );
    }

    return description;
};


// ======================================================
// INFORMATION ERROR HANDLER
// ======================================================

const handleSeaMilesInformationError = (
    res,
    error,
    functionName
) => {

    console.error(
        `${functionName} error:`,
        error
    );

    return res.status(
        error.status || 500
    ).json({

        success: false,

        message: error.status
            ? error.message
            : "Failed to process SeaMiles information",
    });
};
// ======================================================
// RESOLVE COMPANY AND VALIDATE ACCESS
// ======================================================

const resolveSeaMilesCompany = async (
    req,
    requireEditAccess = false
) => {
    const userId = req.user?.user_id;

    if (!userId) {
        throw createHttpError(
            401,
            "User not authenticated"
        );
    }

    // ==================================================
    // FETCH CURRENT USER
    // ==================================================

    const result = await db.query(
        `
        SELECT
            user_id,
            role_id,
            company_id
        FROM public.users
        WHERE user_id = $1
        LIMIT 1
        `,
        [userId]
    );

    if (!result.rowCount) {
        throw createHttpError(
            401,
            "User not found"
        );
    }

    const user = result.rows[0];

    const roleId = Number(user.role_id);

    if (![1, 2, 3, 4].includes(roleId)) {
        throw createHttpError(
            403,
            "Access denied"
        );
    }

    const isSuperAdmin = roleId === 1;

    const isAdmin = roleId === 2;

    // ==================================================
    // VALIDATE EDIT ACCESS
    // ==================================================

    if (
        requireEditAccess &&
        !isSuperAdmin &&
        !isAdmin
    ) {
        throw createHttpError(
            403,
            "You are not allowed to modify SeaMiles rules"
        );
    }

    // ==================================================
    // VALIDATE REQUESTED COMPANY
    // ==================================================

    const rawCompanyId = req.query.companyId;

    if (
        rawCompanyId != null &&
        typeof rawCompanyId !== "string"
    ) {
        throw createHttpError(
            400,
            "Invalid companyId"
        );
    }

    const requestedCompanyId =
        rawCompanyId?.trim().toLowerCase() || null;

    const uuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (
        requestedCompanyId &&
        !uuidPattern.test(requestedCompanyId)
    ) {
        throw createHttpError(
            400,
            "Invalid companyId"
        );
    }

    let companyId = null;

    // ==================================================
    // SUPERADMIN
    // ==================================================

    if (isSuperAdmin) {

        // NULL means global default rules.
        // UUID means company-specific rules.

        companyId = requestedCompanyId;

    } else {

        // ==============================================
        // ADMIN / SUBADMIN / CREW
        // ==============================================

        companyId = user.company_id
            ? String(user.company_id).toLowerCase()
            : null;

        // Prevent access to another company.

        if (
            requestedCompanyId &&
            requestedCompanyId !== companyId
        ) {
            throw createHttpError(
                403,
                "You cannot access another company's SeaMiles rules"
            );
        }

        // Company administrators cannot modify global rules.

        if (isAdmin && !companyId) {
            throw createHttpError(
                403,
                "No company assigned to this administrator"
            );
        }
    }

    // ==================================================
    // VALIDATE COMPANY EXISTS
    // ==================================================

    if (companyId) {
        const companyResult = await db.query(
            `
            SELECT company_id
            FROM public.company
            WHERE company_id = $1
            LIMIT 1
            `,
            [companyId]
        );

        if (!companyResult.rowCount) {
            throw createHttpError(
                404,
                "Company not found"
            );
        }
    }

    // ==================================================
    // FINAL PERMISSIONS
    // ==================================================

    const canEdit =
        isSuperAdmin ||
        (isAdmin && Boolean(companyId));

    return {
        userId,
        roleId,
        companyId,
        canEdit,
    };
};

// ======================================================
// GET COMPANY-WISE SEAMILES RULES
// ======================================================

export const getSeaMilesRules = async (req, res) => {
    try {
        const {
            companyId,
            canEdit,
        } = await resolveSeaMilesCompany(req);

        // Fetch effective earning rules.

        const result = await db.query(
            `
            SELECT
                d.event_type,

                COALESCE(
                    c.seamiles,
                    d.seamiles
                ) AS seamiles,

                d.seamiles AS default_seamiles,

                CASE
                    WHEN c.rule_id IS NOT NULL
                    THEN 'COMPANY'
                    ELSE 'DEFAULT'
                END AS source,

                COALESCE(
                    c.updated_at,
                    d.updated_at
                ) AS updated_at,

                COALESCE(
                    c.updated_by,
                    d.updated_by
                ) AS updated_by

            FROM public.seamiles_rules d

            LEFT JOIN public.seamiles_rules c
                ON c.event_type = d.event_type
                AND c.company_id = $1::uuid

            WHERE d.company_id IS NULL
            `,
            [companyId]
        );

        // Format response.

        const rules = result.rows
            .map((row) => ({
                event_type: row.event_type,

                pillar:
                    SEAMILES_RULE_DETAILS[
                        row.event_type
                    ].pillar,

                activity:
                    SEAMILES_RULE_DETAILS[
                        row.event_type
                    ].activity,

                rule:
                    SEAMILES_RULE_DETAILS[
                        row.event_type
                    ].rule,

                seamiles: Number(
                    row.seamiles
                ),

                default_seamiles: Number(
                    row.default_seamiles
                ),

                source: row.source,

                updated_at: row.updated_at,

                ...(canEdit
                    ? { updated_by: row.updated_by }
                    : {}),
            }))
            .sort(
                (a, b) =>
                    SEAMILES_RULE_DETAILS[
                        a.event_type
                    ].order -

                    SEAMILES_RULE_DETAILS[
                        b.event_type
                    ].order
            );

        return res.status(200).json({
            success: true,

            company_id: companyId,

            can_edit: canEdit,

            data: rules,
        });

    } catch (error) {
        console.error(
            "getSeaMilesRules error:",
            error
        );

        return res.status(
            error.status || 500
        ).json({
            success: false,

            message: error.status
                ? error.message
                : "Failed to fetch SeaMiles rules",
        });
    }
};
// ======================================================
// GET USER COMPANY AND SHIP
// ======================================================

const getSeaMilesUserScope = async (client, userId) => {
    const result = await client.query(
        `
        SELECT
            company_id,
            ship_id
        FROM public.users
        WHERE user_id = $1
        LIMIT 1
        `,
        [userId]
    );

    return result.rows[0] ?? null;
};

// ======================================================
// GET COMPANY-SPECIFIC SEAMILES AMOUNT
// Falls back to default if company rule is unavailable.
// ======================================================

const getSeaMilesAmount = async (
    client,
    companyId,
    eventType
) => {
    const result = await client.query(
        `
        SELECT
            seamiles
        FROM public.seamiles_rules
        WHERE event_type = $1
          AND (
              company_id = $2::uuid
              OR company_id IS NULL
          )
        ORDER BY
            (company_id IS NOT NULL) DESC
        LIMIT 1
        `,
        [
            eventType,
            companyId ?? null,
        ]
    );

    if (!result.rowCount) {
        throw new Error(
            `SeaMiles rule not configured for ${eventType}`
        );
    }

    return result.rows[0].seamiles;
};
// ======================================================
// SEAMILES CONTROLLER
// ======================================================

// +0.5 SeaMiles when training/course is completed
// ======================================================
// AWARD SEAMILES WHEN TRAINING IS COMPLETED
// ======================================================

export const awardTrainingSeaMiles = async (
    client,
    userId,
    courseId
) => {
    // Verify that the training has been completed.

    const result = await client.query(
        `
        SELECT 1
        FROM public.courses c

        INNER JOIN public.course_completion_history cch
            ON cch.course_id = c.id

        WHERE cch.user_id = $1
          AND cch.course_id = $2
          AND c.deleted_at IS NULL

        LIMIT 1
        `,
        [
            userId,
            courseId,
        ]
    );

    if (!result.rowCount) {
        return;
    }

    // Get recipient's company and ship.

    const user = await getSeaMilesUserScope(
        client,
        userId
    );

    if (!user) {
        return;
    }

    const {
        company_id,
        ship_id,
    } = user;

    // Get configured training SeaMiles.

    const seamiles = await getSeaMilesAmount(
        client,
        company_id,
        "TRAINING_COMPLETED"
    );

    // Award SeaMiles.

    await client.query(
        `
        INSERT INTO public.seamiles_ledger (
            user_id,
            company_id,
            ship_id,
            event_type,
            seamiles,
            reference_id,
            reference_type
        )

        VALUES (
            $1,
            $2,
            $3,
            'TRAINING_COMPLETED',
            $4,
            $5,
            'COURSE'
        )

        ON CONFLICT DO NOTHING
        `,
        [
            userId,
            company_id,
            ship_id,
            seamiles,
            String(courseId),
        ]
    );
};


// +0.5 SeaMiles when linked assessment is passed
// ======================================================
// AWARD SEAMILES WHEN LINKED ASSESSMENT IS PASSED
// ======================================================

export const awardAssessmentSeaMiles = async (
    client,
    userId,
    assessmentId
) => {
    // Get assessment and linked training.

    const assessmentResult = await client.query(
        `
        SELECT
            a.assessment_id,
            a.training_id
        FROM public.assessments a

        WHERE a.assessment_id = $1
          AND COALESCE(a.is_deleted, false) = false

        LIMIT 1
        `,
        [assessmentId]
    );

    if (!assessmentResult.rowCount) {
        return;
    }

    const assessment = assessmentResult.rows[0];

    // Standalone assessment earns no SeaMiles.

    if (!assessment.training_id) {
        return;
    }

    // Linked training must be completed.

    const completionResult = await client.query(
        `
        SELECT 1
        FROM public.course_completion_history

        WHERE user_id = $1
          AND course_id = $2

        LIMIT 1
        `,
        [
            userId,
            assessment.training_id,
        ]
    );

    if (!completionResult.rowCount) {
        return;
    }

    // Get recipient's company and ship.

    const user = await getSeaMilesUserScope(
        client,
        userId
    );

    if (!user) {
        return;
    }

    const {
        company_id,
        ship_id,
    } = user;

    // Get configured assessment SeaMiles.

    const seamiles = await getSeaMilesAmount(
        client,
        company_id,
        "ASSESSMENT_PASSED"
    );

    // Award SeaMiles.

    await client.query(
        `
        INSERT INTO public.seamiles_ledger (
            user_id,
            company_id,
            ship_id,
            event_type,
            seamiles,
            reference_id,
            reference_type
        )

        VALUES (
            $1,
            $2,
            $3,
            'ASSESSMENT_PASSED',
            $4,
            $5,
            'ASSESSMENT'
        )

        ON CONFLICT DO NOTHING
        `,
        [
            userId,
            company_id,
            ship_id,
            seamiles,
            String(assessmentId),
        ]
    );
};


// +1 SeaMile when certificate is generated
// ======================================================
// AWARD SEAMILES WHEN CERTIFICATE IS ISSUED
// ======================================================

export const awardCertificateSeaMiles = async (
    client,
    userId,
    certificateId
) => {
    // Get certificate information.

    const certificateResult = await client.query(
        `
        SELECT
            certificate_id,
            course_id,
            assessment_id,
            issue_date
        FROM public.certificates

        WHERE certificate_id = $1
          AND user_id = $2

        LIMIT 1
        `,
        [
            certificateId,
            userId,
        ]
    );

    if (!certificateResult.rowCount) {
        return;
    }

    const certificate = certificateResult.rows[0];

    // Certificate must actually be issued.

    if (!certificate.issue_date) {
        return;
    }

    // Get recipient's company and ship.

    const user = await getSeaMilesUserScope(
        client,
        userId
    );

    if (!user) {
        return;
    }

    const {
        company_id,
        ship_id,
    } = user;

    // Get configured certificate SeaMiles.

    const seamiles = await getSeaMilesAmount(
        client,
        company_id,
        "CERTIFICATE_ISSUED"
    );

    // Award SeaMiles.

    await client.query(
        `
        INSERT INTO public.seamiles_ledger (
            user_id,
            company_id,
            ship_id,
            event_type,
            seamiles,
            reference_id,
            reference_type,
            metadata
        )

        VALUES (
            $1,
            $2,
            $3,
            'CERTIFICATE_ISSUED',
            $4,
            $5,
            'CERTIFICATE',
            $6
        )

        ON CONFLICT DO NOTHING
        `,
        [
            userId,
            company_id,
            ship_id,
            seamiles,
            String(certificateId),

            JSON.stringify({
                course_id: certificate.course_id,
                assessment_id: certificate.assessment_id,
            }),
        ]
    );
};

// ======================================================
// DEDUCT SEAMILES FOR AI CHATBOT USAGE
// ======================================================

export const awardAIUsageSeaMiles = async (
    client,
    userId
) => {
    // Get recipient's company and ship.

    const user = await getSeaMilesUserScope(
        client,
        userId
    );

    if (!user) {
        return;
    }

    const {
        company_id,
        ship_id,
    } = user;

    // Get configured AI usage deduction.

    const seamiles = await getSeaMilesAmount(
        client,
        company_id,
        "AI_USED"
    );

    // Deduct SeaMiles for recorded AI usage.

    await client.query(
        `
        INSERT INTO public.seamiles_ledger (
            user_id,
            company_id,
            ship_id,
            event_type,
            seamiles,
            reference_type,
            metadata
        )

        VALUES (
            $1,
            $2,
            $3,
            'AI_USED',
            $4,
            'AI_USAGE',
            $5
        )
        `,
        [
            userId,
            company_id,
            ship_id,
            seamiles,

            JSON.stringify({
                action: "chatbot_query",
            }),
        ]
    );
};

// =====================================================
// GET CURRENT USER SEAMILES
// =====================================================

export const getMySeaMiles = async (req, res) => {
    try {
        const userId = req.user?.user_id;

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "User not authenticated",
            });
        }

        const result = await db.query(
            `
            SELECT
                COALESCE(SUM(seamiles), 0) AS total_seamiles
            FROM seamiles_ledger
            WHERE user_id = $1
            `,
            [userId]
        );

        const totalSeaMiles = Number(
            result.rows[0]?.total_seamiles || 0
        );

        return res.status(200).json({
            success: true,
            user_id: userId,
            total_seamiles: totalSeaMiles,
        });

    } catch (error) {
        console.error(
            "getMySeaMiles error:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to fetch SeaMiles",
            error: error.message,
        });
    }
};
// ======================================================
// GET SEAMILES RESULTS SO FAR
// ======================================================

// ======================================================
// GET SEAMILES RESULTS SO FAR
//
// ROLE 1: ALL USERS
// ROLE 2: OWN COMPANY CREW
// ROLE 3: OWN ACTIVITIES
// ROLE 4: OWN ACTIVITIES
// ======================================================

export const getSeaMilesResults = async (
    req,
    res
) => {

    try {

        // ==================================================
        // RESOLVE CURRENT USER AND COMPANY
        // ==================================================

        const scope = await resolveSeaMilesCompany(
            req
        );

        const userId = scope.userId;

        const roleId = Number(scope.roleId);

        const isSuperAdmin = roleId === 1;

        const isAdmin = roleId === 2;

        const isPersonal =
            roleId === 3 ||
            roleId === 4;

        if (
            ![1, 2, 3, 4].includes(roleId)
        ) {
            throw createHttpError(
                403,
                "Access denied"
            );
        }


        // ==================================================
        // RESOLVE COMPANY FILTER
        // ==================================================

        const companyId = isPersonal
            ? null
            : scope.companyId ?? null;

        if (isAdmin && !companyId) {
            throw createHttpError(
                403,
                "No company assigned to this administrator"
            );
        }


        // ==================================================
        // RESOLVE SHIP FILTER
        //
        // SUPERADMIN AND ADMIN ONLY
        // ==================================================

        let shipId = null;

        if (isSuperAdmin || isAdmin) {

            const rawShipId =
                req.query.shipId;

            if (
                rawShipId != null &&
                rawShipId !== ""
            ) {

                if (
                    typeof rawShipId !== "string" ||
                    !/^[1-9]\d*$/.test(rawShipId)
                ) {
                    throw createHttpError(
                        400,
                        "Invalid shipId"
                    );
                }

                shipId = Number(rawShipId);

                if (
                    !Number.isSafeInteger(shipId) ||
                    shipId > 2147483647
                ) {
                    throw createHttpError(
                        400,
                        "Invalid shipId"
                    );
                }
            }
        }


        // ==================================================
        // SUPPORTED EVENT TYPES
        // ==================================================

        const eventTypes = [
            "TRAINING_COMPLETED",
            "ASSESSMENT_PASSED",
            "CERTIFICATE_ISSUED",
            "AI_USED",
        ];


        // ==================================================
        // ROLE-WISE QUERY CONDITIONS
        // ==================================================

        const conditions = [
            "sl.event_type = ANY($1::text[])",
        ];

        const params = [
            eventTypes,
        ];


        // ==================================================
        // SUPERADMIN
        //
        // ALL USERS
        // ALL ROLES
        // OPTIONAL COMPANY AND SHIP FILTER
        // ==================================================

        if (isSuperAdmin) {

            if (companyId) {

                params.push(companyId);

                conditions.push(
                    `sl.company_id = $${params.length}::uuid`
                );
            }

            if (shipId !== null) {

                params.push(shipId);

                conditions.push(
                    `sl.ship_id = $${params.length}::int`
                );
            }
        }


        // ==================================================
        // ADMIN
        //
        // OWN COMPANY CREW ONLY
        // OPTIONAL SHIP FILTER
        // ==================================================

        else if (isAdmin) {

            conditions.push(
                "u.role_id = 4"
            );

            params.push(companyId);

            conditions.push(
                `u.company_id = $${params.length}::uuid`
            );

            conditions.push(
                `sl.company_id = $${params.length}::uuid`
            );

            if (shipId !== null) {

                params.push(shipId);

                conditions.push(
                    `sl.ship_id = $${params.length}::int`
                );
            }
        }


        // ==================================================
        // SUBADMIN AND CREW
        //
        // ONLY THEIR OWN ACTIVITIES
        // NO COMPANY OR SHIP RESTRICTIONS
        // ==================================================

        else if (isPersonal) {

            params.push(userId);

            conditions.push(
                `sl.user_id = $${params.length}::bigint`
            );
        }


        // ==================================================
        // FETCH REAL SEAMILES RESULTS
        // ==================================================

        const result = await db.query(
            `
            WITH recorded_results AS (

                SELECT

                    sl.event_type,

                    COUNT(*) AS results_so_far,

                    COUNT(
                        DISTINCT sl.user_id
                    ) AS unique_users,

                    COALESCE(
                        SUM(sl.seamiles),
                        0
                    ) AS total_seamiles

                FROM public.seamiles_ledger sl

                INNER JOIN public.users u
                    ON u.user_id = sl.user_id

                WHERE ${conditions.join(" AND ")}

                GROUP BY
                    sl.event_type
            )

            SELECT

                events.event_type,

                COALESCE(
                    rr.results_so_far,
                    0
                ) AS results_so_far,

                COALESCE(
                    rr.unique_users,
                    0
                ) AS unique_users,

                COALESCE(
                    rr.total_seamiles,
                    0
                ) AS total_seamiles

            FROM UNNEST(
                $1::text[]
            ) WITH ORDINALITY AS events (
                event_type,
                sort_order
            )

            LEFT JOIN recorded_results rr
                ON rr.event_type = events.event_type

            ORDER BY
                events.sort_order
            `,
            params
        );


        // ==================================================
        // NORMALIZE RESULTS
        // ==================================================

        const data = result.rows.map((row) => ({

            event_type: row.event_type,

            results_so_far: Number(
                row.results_so_far
            ),

            unique_users: Number(
                row.unique_users
            ),

            total_seamiles: Number(
                row.total_seamiles
            ),
        }));


        // ==================================================
        // RESPONSE
        // ==================================================

        return res.status(200).json({

            success: true,

            data,

            scope: isSuperAdmin
                ? "ALL_USERS"
                : isAdmin
                    ? "COMPANY_CREW"
                    : "PERSONAL",

            filters: {

                companyId,

                shipId,

                userId: isPersonal
                    ? userId
                    : null,
            },
        });

    } catch (error) {

        console.error(
            "getSeaMilesResults error:",
            error
        );

        return res.status(
            error.status || 500
        ).json({

            success: false,

            message: error.status
                ? error.message
                : "Failed to fetch SeaMiles results",
        });
    }
};
// =====================================================
// GET CURRENT USER SEAMILES WALLET
// =====================================================

export const getMySeaMilesWallet = async (req, res) => {
    try {
        const userId = req.user?.user_id;

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "User not authenticated",
            });
        }

        // =================================================
        // 1. GET WALLET, USER PROFILE AND LEARNING STREAK
        // =================================================

        const result = await db.query(
            `
            WITH user_profile AS (
                SELECT
                    user_id,
                    rank,
                    company_id,
                    ship_id
                FROM public.users
                WHERE user_id = $1
            ),

            date_bounds AS (
                SELECT
                    (NOW() AT TIME ZONE 'Asia/Kolkata')::date
                        AS today,

                    DATE_TRUNC(
                        'day', NOW(), 'Asia/Kolkata'
                    ) AS day_start,

                    DATE_TRUNC(
                        'week', NOW(), 'Asia/Kolkata'
                    ) AS week_start,

                    DATE_TRUNC(
                        'month', NOW(), 'Asia/Kolkata'
                    ) AS month_start
            ),

            wallet AS (
                SELECT
                    COALESCE(
                        SUM(sl.seamiles),
                        0
                    ) AS total_seamiles,

                    COALESCE(
                        SUM(sl.seamiles) FILTER (
                            WHERE sl.seamiles > 0
                        ),
                        0
                    ) AS lifetime_earned,

                    COALESCE(
                        ABS(
                            SUM(sl.seamiles) FILTER (
                                WHERE sl.seamiles < 0
                            )
                        ),
                        0
                    ) AS lifetime_spent,

                    COALESCE(
                        SUM(sl.seamiles) FILTER (
                            WHERE sl.seamiles > 0
                            AND sl.created_at >= d.day_start
                            AND sl.created_at <= NOW()
                        ),
                        0
                    ) AS earned_today,

                    COALESCE(
                        SUM(sl.seamiles) FILTER (
                            WHERE sl.seamiles > 0
                            AND sl.created_at >= d.week_start
                            AND sl.created_at <= NOW()
                        ),
                        0
                    ) AS earned_this_week,

                    COALESCE(
                        SUM(sl.seamiles) FILTER (
                            WHERE sl.seamiles > 0
                            AND sl.created_at >= d.month_start
                            AND sl.created_at <= NOW()
                        ),
                        0
                    ) AS earned_this_month,

                    COUNT(*) AS total_transactions,

                    MAX(sl.created_at) AS last_transaction_at

                FROM public.seamiles_ledger sl

                CROSS JOIN date_bounds d

                WHERE sl.user_id = $1
            ),

            learning_dates AS (

                -- Training completion activity

                SELECT DISTINCT
                    (
                        h.completed_at::timestamptz
                        AT TIME ZONE 'Asia/Kolkata'
                    )::date AS learning_date

                FROM public.course_completion_history h

                WHERE h.user_id = $1
                    AND h.completed_at IS NOT NULL
                    AND h.completed_at::timestamptz <= NOW()

                UNION

                -- Assessment submission activity

                SELECT DISTINCT
                    (
                        aa.submitted_at::timestamptz
                        AT TIME ZONE 'Asia/Kolkata'
                    )::date AS learning_date

                FROM public.assessment_attempts aa

                WHERE aa.user_id = $1
                    AND aa.submitted_at IS NOT NULL
                    AND aa.submitted_at::timestamptz <= NOW()
            ),

            ordered_learning_dates AS (
                SELECT
                    learning_date,

                    ROW_NUMBER() OVER (
                        ORDER BY learning_date DESC
                    ) AS rn,

                    MAX(learning_date) OVER ()
                        AS latest_learning_date

                FROM learning_dates
            ),

            learning_streak AS (
                SELECT
                    COUNT(*)::int AS streak

                FROM ordered_learning_dates ld

                CROSS JOIN date_bounds d

                WHERE ld.latest_learning_date IN (
                    d.today,
                    d.today - 1
                )

                AND ld.learning_date =
                    ld.latest_learning_date -
                    (ld.rn - 1)::int
            )

            SELECT
                u.user_id,
                u.rank,
                u.company_id,
                u.ship_id,

                w.total_seamiles,
                w.lifetime_earned,
                w.lifetime_spent,

                w.earned_today,
                w.earned_this_week,
                w.earned_this_month,

                w.total_transactions,
                w.last_transaction_at,

                ls.streak AS learning_streak

            FROM user_profile u

            CROSS JOIN wallet w

            CROSS JOIN learning_streak ls
            `,
            [userId]
        );

        if (!result.rowCount) {
            return res.status(404).json({
                success: false,
                message: "User not found",
            });
        }

        const wallet = result.rows[0];

        // =================================================
        // 2. CALCULATE CURRENT AND NEXT TIER
        // =================================================

        const lifetimeEarned = Number(
            wallet.lifetime_earned || 0
        );

        let currentTierIndex = 0;

        for (let i = 0; i < SEAMILES_TIERS.length; i++) {
            if (
                lifetimeEarned >=
                SEAMILES_TIERS[i].min_seamiles
            ) {
                currentTierIndex = i;
            }
        }

        const currentTier =
            SEAMILES_TIERS[currentTierIndex];

        const nextTier =
            SEAMILES_TIERS[currentTierIndex + 1] || null;

        const seamilesToNextTier = nextTier
            ? Math.max(
                0,
                nextTier.min_seamiles - lifetimeEarned
            )
            : 0;

        const progressPercentage = nextTier
            ? Math.max(
                0,
                Math.min(
                    100,
                    (
                        (
                            lifetimeEarned -
                            currentTier.min_seamiles
                        ) /
                        (
                            nextTier.min_seamiles -
                            currentTier.min_seamiles
                        )
                    ) * 100
                )
            )
            : 100;

        // =================================================
        // 3. IDENTIFY DEPARTMENT FROM RANK
        // =================================================

        const department = wallet.rank
            ? departmentOf(wallet.rank)
            : null;

        // =================================================
        // 4. GET NEXT BEST ACTION
        // =================================================

        const actionResult = await db.query(
            `
            WITH candidate_actions AS (

                -- ========================================
                -- PENDING ASSESSMENTS
                -- ========================================

                SELECT
                    a.assessment_id::text
                        AS reference_id,

                    a.title AS title,

                    'ASSESSMENT'::text AS type,

                    asg.due_date::timestamptz
                        AS due_date,

                    asg.created_at::timestamptz
                        AS assigned_at,

                    CASE
                        WHEN asg.due_date IS NOT NULL
                            AND asg.due_date < NOW()
                            THEN 1
                        ELSE 2
                    END AS priority

                FROM public.assessment_assignments asg

                JOIN public.assessments a
                    ON a.assessment_id = asg.assessment_id

                JOIN public.users u
                    ON u.user_id = asg.user_id

                LEFT JOIN LATERAL (
                    SELECT
                        aa.status

                    FROM public.assessment_attempts aa

                    WHERE aa.assessment_id =
                        asg.assessment_id

                    AND aa.user_id = asg.user_id

                    ORDER BY
                        aa.created_at DESC,
                        aa.attempt_id DESC

                    LIMIT 1
                ) latest ON TRUE

                WHERE asg.user_id = $1

                    AND COALESCE(a.is_deleted, false) = false

                    AND (
                        a.company_id IS NULL
                        OR a.company_id = u.company_id
                    )

                    AND (
                        asg.company_id IS NULL
                        OR asg.company_id = u.company_id
                    )

                    -- Do not recommend an already-passed
                    -- assessment.

                    AND NOT EXISTS (
                        SELECT 1

                        FROM public.assessment_attempts aa

                        WHERE aa.user_id = asg.user_id

                        AND aa.assessment_id =
                            asg.assessment_id

                        AND aa.status = 'evaluated'

                        AND aa.is_passed IS TRUE
                    )

                    -- Do not recommend assessments
                    -- awaiting evaluation.

                    AND latest.status IS DISTINCT FROM
                        'submitted'

                UNION ALL

                -- ========================================
                -- PENDING ASSIGNED TRAINING
                -- ========================================

                SELECT
                    c.id::text AS reference_id,

                    c.title AS title,

                    'TRAINING'::text AS type,

                    NULL::timestamptz AS due_date,

                    ce.enrolled_at::timestamptz
                        AS assigned_at,

                    3 AS priority

                FROM public.course_enrollments ce

                JOIN public.courses c
                    ON c.id = ce.course_id

                JOIN public.users u
                    ON u.user_id = ce.user_id

                WHERE ce.user_id = $1

                    AND ce.assigned IS TRUE

                    AND ce.status IS DISTINCT FROM
                        'cancelled'

                    AND ce.completion_status
                        IS DISTINCT FROM 'completed'

                    AND c.deleted_at IS NULL

                    AND (
                        c.company_id IS NULL
                        OR c.company_id = u.company_id
                    )
            )

            SELECT
                reference_id,
                title,
                type,
                due_date

            FROM candidate_actions

            ORDER BY
                priority ASC,
                due_date ASC NULLS LAST,
                assigned_at ASC NULLS LAST,
                type ASC,
                reference_id ASC

            LIMIT 1
            `,
            [userId]
        );

        const nextBestAction =
            actionResult.rows[0] || null;

        // =================================================
        // 5. RESPONSE
        // =================================================

        return res.status(200).json({
            success: true,

            data: {
                user_id: userId,

                total_seamiles: Number(
                    wallet.total_seamiles
                ),

                lifetime_earned: lifetimeEarned,

                lifetime_spent: Number(
                    wallet.lifetime_spent
                ),

                earned_today: Number(
                    wallet.earned_today
                ),

                earned_this_week: Number(
                    wallet.earned_this_week
                ),

                earned_this_month: Number(
                    wallet.earned_this_month
                ),

                total_transactions: Number(
                    wallet.total_transactions
                ),

                last_transaction_at:
                    wallet.last_transaction_at,

                learning_streak: Number(
                    wallet.learning_streak || 0
                ),

                department,

                current_tier: currentTier,

                next_tier: nextTier,

                seamiles_to_next_tier: Number(
                    seamilesToNextTier.toFixed(2)
                ),

                progress_percentage: Number(
                    progressPercentage.toFixed(2)
                ),

                next_best_action: nextBestAction,

                tiers: SEAMILES_TIERS,
            },
        });

    } catch (error) {
        console.error(
            "getMySeaMilesWallet error:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to fetch SeaMiles wallet",
        });
    }
};

// ======================================================
// UPDATE COMPANY-WISE SEAMILES RULE
// SUPER ADMIN AND ADMIN ONLY
// ======================================================

// ======================================================
// UPDATE GLOBAL OR COMPANY-SPECIFIC SEAMILES RULE
// SUPERADMIN AND ADMIN ONLY
// ======================================================

export const updateSeaMilesRule = async (req, res) => {
    try {
        const {
            userId,
            roleId,
            companyId,
        } = await resolveSeaMilesCompany(
            req,
            true
        );

        // ==================================================
        // GLOBAL RULE ACCESS
        // ==================================================

        const isGlobalRule = companyId === null;

        if (isGlobalRule && roleId !== 1) {
            return res.status(403).json({
                success: false,
                message:
                    "Only Superadmin can update global SeaMiles rules",
            });
        }

        // ==================================================
        // VALIDATE EVENT TYPE
        // ==================================================

        const eventType = String(
            req.params.eventType ?? ""
        )
            .trim()
            .toUpperCase();

        if (
            !Object.prototype.hasOwnProperty.call(
                SEAMILES_RULE_DETAILS,
                eventType
            )
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid SeaMiles event type",
            });
        }

        // ==================================================
        // VALIDATE SEAMILES AMOUNT
        // ==================================================

        const rawValue = req.body?.seamiles;

        if (
            typeof rawValue !== "number" &&
            typeof rawValue !== "string"
        ) {
            return res.status(400).json({
                success: false,
                message: "SeaMiles must be a valid number",
            });
        }

        const value = String(rawValue).trim();

        if (
            !/^-?\d{1,8}(\.\d{1,2})?$/.test(value)
        ) {
            return res.status(400).json({
                success: false,
                message:
                    "SeaMiles must have a maximum of two decimal places",
            });
        }

        const seamiles = Number(value);

        if (
            !Number.isFinite(seamiles) ||
            Math.abs(seamiles) > 99999999.99
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid SeaMiles amount",
            });
        }

        // ==================================================
        // VALIDATE AI DEDUCTION
        // ==================================================

        if (
            eventType === "AI_USED" &&
            seamiles >= 0
        ) {
            return res.status(400).json({
                success: false,
                message:
                    "AI usage must have a negative SeaMiles value",
            });
        }

        // ==================================================
        // VALIDATE POSITIVE EARNING ACTIVITIES
        // ==================================================

        if (
            eventType !== "AI_USED" &&
            seamiles <= 0
        ) {
            return res.status(400).json({
                success: false,
                message:
                    "Earning activities must have a positive SeaMiles value",
            });
        }

        let result;

        // ==================================================
        // UPDATE GLOBAL DEFAULT RULE
        // SUPERADMIN ONLY
        // ==================================================

        if (isGlobalRule) {

            result = await db.query(
                `
                UPDATE public.seamiles_rules

                SET
                    seamiles = $2,
                    updated_by = $3,
                    updated_at = NOW()

                WHERE company_id IS NULL
                  AND event_type = $1

                RETURNING
                    rule_id,
                    company_id,
                    event_type,
                    seamiles,
                    updated_by,
                    updated_at
                `,
                [
                    eventType,
                    value,
                    userId,
                ]
            );

            // The four global rules should already exist.

            if (!result.rowCount) {
                return res.status(404).json({
                    success: false,
                    message:
                        "Global SeaMiles rule is not configured",
                });
            }

        } else {

            // ==============================================
            // INSERT OR UPDATE COMPANY-SPECIFIC RULE
            // SUPERADMIN OR COMPANY ADMIN
            // ==============================================

            result = await db.query(
                `
                INSERT INTO public.seamiles_rules (
                    company_id,
                    event_type,
                    seamiles,
                    updated_by,
                    updated_at
                )

                VALUES (
                    $1,
                    $2,
                    $3,
                    $4,
                    NOW()
                )

                ON CONFLICT (
                    company_id,
                    event_type
                )

                WHERE company_id IS NOT NULL

                DO UPDATE SET
                    seamiles = EXCLUDED.seamiles,
                    updated_by = EXCLUDED.updated_by,
                    updated_at = NOW()

                RETURNING
                    rule_id,
                    company_id,
                    event_type,
                    seamiles,
                    updated_by,
                    updated_at
                `,
                [
                    companyId,
                    eventType,
                    value,
                    userId,
                ]
            );
        }

        const rule = result.rows[0];

        const ruleDetails =
            SEAMILES_RULE_DETAILS[eventType];

        // ==================================================
        // RETURN RESPONSE
        // ==================================================

        return res.status(200).json({
            success: true,

            message: isGlobalRule
                ? "Global SeaMiles rule updated successfully"
                : "Company SeaMiles rule updated successfully",

            data: {
                ...rule,

                seamiles: Number(rule.seamiles),

                pillar: ruleDetails.pillar,

                activity: ruleDetails.activity,

                rule: ruleDetails.rule,

                source: isGlobalRule
                    ? "DEFAULT"
                    : "COMPANY",
            },
        });

    } catch (error) {

        console.error(
            "updateSeaMilesRule error:",
            error
        );

        return res.status(
            error.status || 500
        ).json({
            success: false,

            message: error.status
                ? error.message
                : "Failed to update SeaMiles rule",
        });
    }
};


// ======================================================
// GET SEAMILES INFORMATION
// ======================================================

export const getSeaMilesInformation = async (
    req,
    res
) => {

    try {

        const scope = await resolveSeaMilesCompany(
            req
        );

        const companyId = scope.companyId ?? null;

        const result = await db.query(
            `
            WITH effective_information AS (

                -- General information with optional
                -- company-specific overrides

                SELECT
                    g.id,

                    g.section,

                    COALESCE(
                        o.title,
                        g.title
                    ) AS title,

                    COALESCE(
                        o.description,
                        g.description
                    ) AS description,

                    COALESCE(
                        o.company_id,
                        g.company_id
                    ) AS company_id,

                    CASE
                        WHEN o.id IS NOT NULL
                        THEN g.id
                        ELSE NULL
                    END AS global_information_id,

                    CASE
                        WHEN o.id IS NOT NULL
                        THEN 'COMPANY_OVERRIDE'
                        ELSE 'GLOBAL'
                    END AS source,

                    COALESCE(
                        o.updated_at,
                        g.updated_at
                    ) AS updated_at

                FROM public.seamiles_information g

                LEFT JOIN public.seamiles_information o
                    ON o.global_information_id = g.id
                    AND o.company_id = $1::uuid

                WHERE g.company_id IS NULL

                    AND g.global_information_id IS NULL

                    AND g.deleted_at IS NULL

                    AND (
                        o.id IS NULL
                        OR o.deleted_at IS NULL
                    )

                UNION ALL

                -- Independent company-specific records

                SELECT
                    i.id,
                    i.section,
                    i.title,
                    i.description,
                    i.company_id,
                    i.global_information_id,

                    'COMPANY' AS source,

                    i.updated_at

                FROM public.seamiles_information i

                WHERE i.company_id = $1::uuid

                    AND i.global_information_id IS NULL

                    AND i.deleted_at IS NULL
            )

            SELECT *
            FROM effective_information
            ORDER BY id ASC
            `,
            [companyId]
        );

        const rewards = result.rows.filter(
            (row) => row.section === "REWARDS"
        );

        const limits = result.rows.filter(
            (row) => row.section === "LIMITS"
        );

        return res.status(200).json({
            success: true,

            company_id: companyId,

            can_edit: scope.canEdit,

            data: {
                rewards,
                limits,
            },
        });

    } catch (error) {

        return handleSeaMilesInformationError(
            res,
            error,
            "getSeaMilesInformation"
        );
    }
};


// ======================================================
// CREATE SEAMILES INFORMATION
// ======================================================

export const createSeaMilesInformation = async (
    req,
    res
) => {

    try {

        const scope = await resolveSeaMilesCompany(
            req,
            true
        );

        const companyId = scope.companyId ?? null;

        const section =
            validateSeaMilesInformationSection(
                req.body?.section
            );

        const title =
            validateSeaMilesInformationTitle(
                req.body?.title
            );

        const description =
            validateSeaMilesInformationDescription(
                req.body?.description
            );

        const result = await db.query(
            `
            INSERT INTO public.seamiles_information (
                company_id,
                global_information_id,
                section,
                title,
                description,
                created_by,
                updated_by
            )

            VALUES (
                $1,
                NULL,
                $2,
                $3,
                $4,
                $5,
                $5
            )

            RETURNING
                id,
                company_id,
                global_information_id,
                section,
                title,
                description,
                created_at,
                updated_at
            `,
            [
                companyId,
                section,
                title,
                description,
                scope.userId,
            ]
        );

        return res.status(201).json({
            success: true,

            message:
                "SeaMiles information added successfully",

            data: {
                ...result.rows[0],

                source: companyId
                    ? "COMPANY"
                    : "GLOBAL",
            },
        });

    } catch (error) {

        return handleSeaMilesInformationError(
            res,
            error,
            "createSeaMilesInformation"
        );
    }
};


// ======================================================
// UPDATE SEAMILES INFORMATION
// ======================================================

export const updateSeaMilesInformation = async (
    req,
    res
) => {

    try {

        const scope = await resolveSeaMilesCompany(
            req,
            true
        );

        const companyId = scope.companyId ?? null;

        const id = validateSeaMilesInformationId(
            req.params.id
        );

        const {
            title,
            description,
        } = req.body ?? {};

        if (
            title === undefined &&
            description === undefined
        ) {
            return res.status(400).json({
                success: false,
                message:
                    "Provide a title or description to update",
            });
        }

        const updatedTitle =
            title !== undefined
                ? validateSeaMilesInformationTitle(
                    title
                )
                : null;

        const updatedDescription =
            description !== undefined
                ? validateSeaMilesInformationDescription(
                    description
                )
                : null;


        // ==================================================
        // UPDATE A RECORD OWNED BY THE SELECTED SCOPE
        // ==================================================

        const directResult = await db.query(
            `
            UPDATE public.seamiles_information

            SET
                title = COALESCE(
                    $1,
                    title
                ),

                description = COALESCE(
                    $2,
                    description
                ),

                updated_by = $3,

                updated_at = NOW()

            WHERE id = $4

                AND company_id IS NOT DISTINCT FROM $5::uuid

                AND global_information_id IS NULL

                AND deleted_at IS NULL

            RETURNING
                id,
                company_id,
                global_information_id,
                section,
                title,
                description,
                updated_at
            `,
            [
                updatedTitle,
                updatedDescription,
                scope.userId,
                id,
                companyId,
            ]
        );

        if (directResult.rowCount) {

            return res.status(200).json({
                success: true,

                message:
                    "SeaMiles information updated successfully",

                data: {
                    ...directResult.rows[0],

                    source: companyId
                        ? "COMPANY"
                        : "GLOBAL",
                },
            });
        }


        // ==================================================
        // CREATE OR UPDATE COMPANY OVERRIDE
        // ==================================================

        if (companyId) {

            const overrideResult = await db.query(
                `
                INSERT INTO public.seamiles_information AS target (
                    company_id,
                    global_information_id,
                    section,
                    title,
                    description,
                    created_by,
                    updated_by
                )

                SELECT
                    $1::uuid,

                    g.id,

                    g.section,

                    COALESCE(
                        $2::text,
                        g.title
                    ),

                    COALESCE(
                        $3::text,
                        g.description
                    ),

                    $4,

                    $4

                FROM public.seamiles_information g

                WHERE g.id = $5

                    AND g.company_id IS NULL

                    AND g.global_information_id IS NULL

                    AND g.deleted_at IS NULL

                ON CONFLICT (
                    company_id,
                    global_information_id
                )

                WHERE global_information_id IS NOT NULL

                DO UPDATE SET

                    title = COALESCE(
                        $2::text,
                        target.title
                    ),

                    description = COALESCE(
                        $3::text,
                        target.description
                    ),

                    updated_by = $4,

                    updated_at = NOW()

                WHERE target.deleted_at IS NULL

                RETURNING

                    global_information_id AS id,

                    company_id,

                    global_information_id,

                    section,

                    title,

                    description,

                    updated_at
                `,
                [
                    companyId,
                    updatedTitle,
                    updatedDescription,
                    scope.userId,
                    id,
                ]
            );

            if (overrideResult.rowCount) {

                return res.status(200).json({
                    success: true,

                    message:
                        "Company-specific SeaMiles information updated successfully",

                    data: {
                        ...overrideResult.rows[0],

                        source: "COMPANY_OVERRIDE",
                    },
                });
            }
        }


        // ==================================================
        // RECORD NOT FOUND
        // ==================================================

        return res.status(404).json({
            success: false,

            message:
                "SeaMiles information not found in the selected scope",
        });

    } catch (error) {

        return handleSeaMilesInformationError(
            res,
            error,
            "updateSeaMilesInformation"
        );
    }
};


// ======================================================
// DELETE SEAMILES INFORMATION
// ======================================================

export const deleteSeaMilesInformation = async (
    req,
    res
) => {

    try {

        const scope = await resolveSeaMilesCompany(
            req,
            true
        );

        const companyId = scope.companyId ?? null;

        const id = validateSeaMilesInformationId(
            req.params.id
        );


        // ==================================================
        // DELETE A RECORD OWNED BY THE SELECTED SCOPE
        // ==================================================

        const directResult = await db.query(
            `
            UPDATE public.seamiles_information

            SET
                deleted_at = NOW(),

                updated_at = NOW(),

                updated_by = $1

            WHERE id = $2

                AND company_id IS NOT DISTINCT FROM $3::uuid

                AND global_information_id IS NULL

                AND deleted_at IS NULL

            RETURNING id
            `,
            [
                scope.userId,
                id,
                companyId,
            ]
        );

        if (directResult.rowCount) {

            return res.status(200).json({
                success: true,

                message:
                    "SeaMiles information deleted successfully",

                data: {
                    id: directResult.rows[0].id,
                },
            });
        }


        // ==================================================
        // HIDE GENERAL INFORMATION FOR SELECTED COMPANY
        // ==================================================

        if (companyId) {

            const overrideResult = await db.query(
                `
                INSERT INTO public.seamiles_information AS target (
                    company_id,
                    global_information_id,
                    section,
                    title,
                    description,
                    created_by,
                    updated_by,
                    deleted_at
                )

                SELECT
                    $1::uuid,

                    g.id,

                    g.section,

                    g.title,

                    g.description,

                    $2,

                    $2,

                    NOW()

                FROM public.seamiles_information g

                WHERE g.id = $3

                    AND g.company_id IS NULL

                    AND g.global_information_id IS NULL

                    AND g.deleted_at IS NULL

                ON CONFLICT (
                    company_id,
                    global_information_id
                )

                WHERE global_information_id IS NOT NULL

                DO UPDATE SET

                    deleted_at = NOW(),

                    updated_at = NOW(),

                    updated_by = $2

                WHERE target.deleted_at IS NULL

                RETURNING
                    global_information_id AS id
                `,
                [
                    companyId,
                    scope.userId,
                    id,
                ]
            );

            if (overrideResult.rowCount) {

                return res.status(200).json({
                    success: true,

                    message:
                        "SeaMiles information removed for the selected company",

                    data: {
                        id: overrideResult.rows[0].id,
                    },
                });
            }
        }


        // ==================================================
        // RECORD NOT FOUND
        // ==================================================

        return res.status(404).json({
            success: false,

            message:
                "SeaMiles information not found in the selected scope",
        });

    } catch (error) {

        return handleSeaMilesInformationError(
            res,
            error,
            "deleteSeaMilesInformation"
        );
    }
};