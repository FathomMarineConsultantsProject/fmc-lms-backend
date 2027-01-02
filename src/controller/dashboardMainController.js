import { db } from "../db.js";

// ============================================================
// DASHBOARD ALERT RULE OPTIONS
// ============================================================

const DASHBOARD_ALERT_RULE_OPTIONS = {
    course_completion_days: [30, 60, 90],
    contract_lookahead_days: [14, 30, 60],
    ship_inactive_days: [30, 45, 60],
};

// ============================================================
// DASHBOARD SEVERITY WEIGHTS
// ============================================================

const DASHBOARD_ALERT_SEVERITY = {
    critical_incidents: 50,
    expired_subscriptions: 36,
    upcoming_officer_disembarkation: 40,
    ships_no_training_completion: 38,
    ships_training_inactive: 40,
    ready_seafarers_failed_assessment: 48,
    assessments_without_reviewer: 28,
    onboard_without_ship: 24,
};

// ============================================================
// READ DASHBOARD RULES
// ============================================================

async function loadDashboardAlertRules() {
    const { rows } = await db.query(`
        SELECT
            id,
            course_completion_days,
            contract_lookahead_days,
            ship_inactive_days,
            updated_by,
            created_at,
            updated_at

        FROM public.dashboard_alert_rules

        WHERE id = 1
    `);

    if (rows.length === 0) {
        throw new Error(
            "Dashboard alert rules have not been initialized."
        );
    }

    return rows[0];
}

// ============================================================
// SERIALIZE DASHBOARD SCOPE
// ============================================================

function serializeDashboardScope(scope) {
    return {
        role_id: scope.roleId,
        company_id: scope.companyId,
        all_companies: scope.roleId === 1,
    };
}

// ============================================================
// NUMERIC VALUE HELPER
// ============================================================

function dashboardNumericValue(value) {
    if (value === null || value === undefined) {
        return null;
    }

    const number = Number(value);

    return Number.isFinite(number) ? number : null;
}

// ============================================================
// CALCULATE URGENCY SCORE
//
// Urgency is calculated from actual time remaining or
// the age of the outstanding issue.
// ============================================================

function calculateDashboardUrgency(key, days) {

    // ========================================================
    // ONBOARD SEAFARERS WITHOUT A SHIP
    // ========================================================

    if (key === "onboard_without_ship") {
        return 12;
    }

    const value = dashboardNumericValue(days);

    if (value === null) {
        return null;
    }

    // ========================================================
    // UPCOMING OFFICER DISEMBARKATION
    // ========================================================

    if (key === "upcoming_officer_disembarkation") {
        if (value <= 7) return 30;
        if (value <= 14) return 25;
        if (value <= 30) return 20;

        return 15;
    }

    // ========================================================
    // CRITICAL INCIDENTS
    // ========================================================

    if (key === "critical_incidents") {
        if (value >= 30) return 30;
        if (value >= 7) return 26;

        return 22;
    }

    // ========================================================
    // MISSING ASSESSMENT REVIEWERS
    // ========================================================

    if (key === "assessments_without_reviewer") {
        if (value >= 90) return 30;
        if (value >= 60) return 24;
        if (value >= 30) return 18;
        if (value >= 7) return 10;

        return 3;
    }

    // ========================================================
    // OTHER OUTSTANDING OR OVERDUE OPERATIONAL ALERTS
    // ========================================================

    if (value >= 90) return 30;
    if (value >= 60) return 27;
    if (value >= 30) return 24;
    if (value >= 14) return 20;
    if (value >= 7) return 16;

    return 12;
}

// ============================================================
// CALCULATE REACH SCORE
//
// Reach is proportional to the affected population
// within the applicable dashboard scope.
// ============================================================

function calculateDashboardReach(
    affectedSeafarers,
    totalSeafarers
) {
    const affected =
        dashboardNumericValue(affectedSeafarers);

    const total =
        dashboardNumericValue(totalSeafarers);

    if (
        affected === null ||
        total === null ||
        total <= 0 ||
        affected < 0
    ) {
        return null;
    }

    return Math.min(
        20,
        Math.ceil((affected / total) * 20)
    );
}

// ============================================================
// BUILD PRIORITY SCORE
// ============================================================

function buildDashboardAlertPriority(
    key,
    urgencyDays,
    affectedSeafarers,
    totalSeafarers
) {
    const severity =
        DASHBOARD_ALERT_SEVERITY[key] ?? null;

    const urgency =
        calculateDashboardUrgency(
            key,
            urgencyDays
        );

    const reach =
        calculateDashboardReach(
            affectedSeafarers,
            totalSeafarers
        );

    const score =
        severity === null ||
        urgency === null ||
        reach === null
            ? null
            : severity + urgency + reach;

    return {
        severity,
        urgency,
        reach,
        score,

        urgency_days:
            dashboardNumericValue(urgencyDays),

        affected_seafarers:
            dashboardNumericValue(affectedSeafarers),

        total_seafarers:
            dashboardNumericValue(totalSeafarers),
    };
}
// ============================================================
// OPERATIONAL DASHBOARD - ACCESS SCOPE
// ============================================================

function getOperationalDashboardScope(req) {
    const roleId = Number(req.user?.role_id);

    if (![1, 2].includes(roleId)) {
        const error = new Error("Access denied.");
        error.statusCode = 403;
        throw error;
    }

    // Super Admin: all companies

    if (roleId === 1) {
        return {
            roleId,
            companyId: null,
        };
    }

    // Company Admin: own company only

    const companyId = String(
        req.user?.company_id ?? ""
    ).trim();

    const uuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (!companyId || !uuidPattern.test(companyId)) {
        const error = new Error(
            "No valid company assigned to this user."
        );

        error.statusCode = 403;

        throw error;
    }

    return {
        roleId,
        companyId,
    };
}

// ============================================================
// OPERATIONAL DASHBOARD - ERROR HANDLER
// ============================================================

function sendOperationalDashboardError(
    res,
    error,
    functionName
) {
    console.error(
        `[Dashboard] ${functionName}:`,
        error
    );

    const statusCode =
        error.statusCode === 403
            ? 403
            : error.statusCode === 400
                ? 400
                : 500;

    return res.status(statusCode).json({
        success: false,

        message:
            statusCode === 500
                ? "Failed to fetch dashboard information."
                : error.message,
    });
}

// ============================================================
// EXISTING COMPETENCY MATRIX DOMAINS
// ============================================================

const DASHBOARD_COMPETENCY_DOMAINS = [
    {
        key: "navigation",
        label: "Navigation",
    },
    {
        key: "deck",
        label: "Deck",
    },
    {
        key: "engine",
        label: "Engine",
    },
    {
        key: "galley",
        label: "Galley",
    },
    {
        key: "shore",
        label: "Shore",
    },
    {
        key: "safety",
        label: "Safety",
    },
    {
        key: "environment",
        label: "Environment",
    },
    {
        key: "human",
        label: "Human Resources",
    },
    {
        key: "cyber_security",
        label: "Cyber Security",
    },
    {
        key: "general_induction",
        label: "General Induction",
    },
    {
        key: "catering_galley",
        label: "Catering",
    },
    {
        key: "cargo",
        label: "Cargo",
    },
];

// ============================================================
// OPERATIONAL DASHBOARD - SHARED SQL
// ============================================================

const OPERATIONAL_DASHBOARD_CTE = `

    WITH

    -- ========================================================
    -- COMPANIES
    -- ========================================================

    scoped_companies AS (
        SELECT
            c.company_id,
            c.company_name,
            c.is_active

        FROM public.company c

        WHERE (
            $1::uuid IS NULL
            OR c.company_id = $1::uuid
        )
    ),

    -- ========================================================
    -- SHIPS
    -- ========================================================

    scoped_ships AS (
        SELECT
            s.ship_id,
            s.ship_name,
            s.company_id,
            c.company_name

        FROM public.ships s

        INNER JOIN scoped_companies c
            ON c.company_id = s.company_id
    ),

    -- ========================================================
    -- REGISTERED CREW AND MASTERS
    -- ========================================================

    scoped_crew AS (
        SELECT
            u.user_id,
            u.full_name,
            u.seafarer_id,
            u.rank,
            u.role_id,
            u.status,
            u.company_id,
            u.ship_id,
            u.embarkation_date,
            u.disembarkation_date,

            c.company_name,
            s.ship_name

        FROM public.users u

        INNER JOIN scoped_companies c
            ON c.company_id = u.company_id

        LEFT JOIN scoped_ships s
            ON s.ship_id = u.ship_id
            AND s.company_id = u.company_id

        WHERE (
            u.role_id = 4

            OR (
                u.role_id = 3

                AND UPPER(
                    TRIM(COALESCE(u.rank, ''))
                ) IN (
                    'MASTER',
                    'MSTR',
                    'CAPTAIN'
                )
            )
        )
    ),

    -- ========================================================
    -- REGULAR TRAINING COURSES
    -- ========================================================

    scoped_courses AS (
        SELECT
            c.id,
            c.title,
            c.department,
            c.status,
            c.company_id,
            c.ship_id,
            c.created_at,
            c.content_mode

        FROM public.courses c

        WHERE c.deleted_at IS NULL

            AND (
                $1::uuid IS NULL
                OR c.company_id = $1::uuid
                OR c.company_id IS NULL
            )

            AND (
                $1::uuid IS NULL

                OR c.ship_id IS NULL

                OR EXISTS (
                    SELECT 1
                    FROM scoped_ships s
                    WHERE s.ship_id = c.ship_id
                )
            )
    ),

    -- ========================================================
    -- REGULAR ASSIGNED TRAINING FACTS
    -- ========================================================

    training_facts AS (
        SELECT
            ce.id AS enrollment_id,
            ce.user_id,
            ce.course_id,
            ce.assigned,
            ce.status,
            ce.completion_status,
            ce.enrolled_at,
            ce.completed_at,

            u.company_id,
            u.ship_id,

            (
                ce.completion_status = 'completed'
            ) IS TRUE AS is_completed

        FROM public.course_enrollments ce

        INNER JOIN scoped_crew u
            ON u.user_id = ce.user_id

        INNER JOIN scoped_courses c
            ON c.id = ce.course_id

        WHERE ce.assigned IS TRUE

            AND ce.status IS DISTINCT FROM 'cancelled'

            AND (
                c.company_id IS NULL
                OR c.company_id = u.company_id
            )
    ),

    -- ========================================================
    -- NON-DELETED ASSESSMENTS
    -- ========================================================

    scoped_assessments AS (
        SELECT
            a.assessment_id,
            a.title,
            a.company_id

        FROM public.assessments a

        WHERE a.is_deleted IS NOT TRUE

            AND (
                $1::uuid IS NULL
                OR a.company_id = $1::uuid
                OR a.company_id IS NULL
            )
    ),

    -- ========================================================
    -- ASSESSMENT ATTEMPTS
    -- ========================================================

    assessment_facts AS (
        SELECT
            aa.attempt_id,
            aa.user_id,
            aa.assessment_id,
            aa.attempt_number,
            aa.status,
            aa.is_passed,
            aa.percentage,
            aa.started_at,
            aa.submitted_at,
            aa.reviewed_at,
            aa.reviewed_by,
            aa.created_at,

            u.company_id,
            u.ship_id

        FROM public.assessment_attempts aa

        INNER JOIN scoped_crew u
            ON u.user_id = aa.user_id

        INNER JOIN scoped_assessments a
            ON a.assessment_id = aa.assessment_id

        WHERE (
            a.company_id IS NULL
            OR a.company_id = u.company_id
        )
    ),

    -- ========================================================
    -- LATEST EVALUATED ATTEMPT PER USER AND ASSESSMENT
    -- ========================================================

    latest_evaluated_attempts AS (
        SELECT DISTINCT ON (
            user_id,
            assessment_id
        )
            *

        FROM assessment_facts

        WHERE status = 'evaluated'

            AND is_passed IS NOT NULL

        ORDER BY
            user_id,
            assessment_id,
            attempt_number DESC NULLS LAST,
            submitted_at DESC NULLS LAST,
            created_at DESC NULLS LAST,
            attempt_id DESC
    ),

    -- ========================================================
    -- COMPETENCY MATRIX READINESS
    -- ========================================================

    crew_readiness AS (
        SELECT
            u.*,

            m.readiness_score::float8
                AS readiness_score,

            EXISTS (
                SELECT 1

                FROM public.certificates cert

                WHERE cert.user_id = u.user_id

                    AND (
                        cert.company_id IS NULL
                        OR cert.company_id = u.company_id
                    )

                    AND (
                        cert.expiry_date < CURRENT_DATE

                        OR LOWER(
                            TRIM(
                                COALESCE(cert.status::text, '')
                            )
                        ) IN (
                            'expired',
                            'failed'
                        )
                    )
            ) AS has_hard_stop

        FROM scoped_crew u

        LEFT JOIN public.user_competency_matrix m
            ON m.user_id = u.user_id
    ),

    -- ========================================================
    -- READINESS CLASSIFICATION
    -- ========================================================

    classified_readiness AS (
        SELECT
            r.*,

            CASE

                WHEN r.has_hard_stop
                    THEN 'not_ready'

                WHEN COALESCE(r.readiness_score, 0) >= 80
                    THEN 'ready'

                WHEN COALESCE(r.readiness_score, 0) >= 50
                    THEN 'conditionally_ready'

                ELSE 'not_ready'

            END AS readiness_status

        FROM crew_readiness r
    ),

    -- ========================================================
    -- TRAINING SUMMARY BY SHIP
    -- ========================================================

    ship_training_summary AS (
        SELECT
            s.ship_id,
            s.ship_name,
            s.company_id,
            s.company_name,

            COUNT(t.enrollment_id)::int
                AS training_assigned,

            COUNT(t.enrollment_id) FILTER (
                WHERE t.is_completed = TRUE
            )::int AS training_completed,

            COUNT(DISTINCT t.user_id)::int
                AS assigned_learners,

            COALESCE(
                ROUND(
                    COUNT(t.enrollment_id) FILTER (
                        WHERE t.is_completed = TRUE
                    )::numeric

                    /

                    NULLIF(
                        COUNT(t.enrollment_id),
                        0
                    )

                    * 100,

                    2
                ),

                0
            )::float8 AS completion_percentage,

            MAX(
                GREATEST(
                    t.enrolled_at,
                    t.completed_at
                )
            ) AS last_training_activity_at

        FROM scoped_ships s

        LEFT JOIN training_facts t

            ON t.ship_id = s.ship_id

            AND t.company_id = s.company_id

        GROUP BY
            s.ship_id,
            s.ship_name,
            s.company_id,
            s.company_name
    )

`;
// Assumed table names and columns:
// ships(ship_id, ship_name)
// companies(company_id, company_name)

const USER_FROM = `
  FROM users u
  LEFT JOIN ships s
    ON s.ship_id = u.ship_id
  LEFT JOIN company c
    ON c.company_id = u.company_id
`;

const USER_COLUMNS = `
  SELECT
    u.user_id,
    u.full_name,
    u.seafarer_id,
    u.rank,
    u.username,
    u.email,
    u.ship_id,
    s.ship_name AS ship,
    u.company_id,
    c.company_name AS company,
    u.role_id,
    u.created_at AS added_on,
    u.updated_at AS last_updated
  ${USER_FROM}
`;
// ============================================================
// OPERATIONAL DASHBOARD - OPEN INCIDENTS
// ============================================================

const DASHBOARD_OPEN_INCIDENTS_CTE = `

    dashboard_open_incidents AS (
        SELECT
            ir.incident_id,
            ir.title,
            ir.severity,
            ir.status,
            ir.occurred_at,
            ir.created_at,
            ir.company_id,
            ir.ship_id,

            c.company_name,
            s.ship_name,

            (
                COALESCE(
                    ir.training_requested,
                    FALSE
                )

                OR EXISTS (
                    SELECT 1

                    FROM public.incident_training_requests itr

                    WHERE itr.incident_id = ir.incident_id
                )

            ) AS has_training_request

        FROM public.incident_reports ir

        LEFT JOIN public.company c
            ON c.company_id = ir.company_id

        LEFT JOIN public.ships s
            ON s.ship_id = ir.ship_id

        WHERE ir.is_deleted IS NOT TRUE

            AND (
                $1::uuid IS NULL
                OR ir.company_id = $1::uuid
            )

            AND ir.closed_at IS NULL

            AND LOWER(
                TRIM(
                    COALESCE(ir.status::text, '')
                )
            ) NOT IN (
                'closed',
                'resolved',
                'cancelled',
                'canceled'
            )
    )

`;
// GET /api/dashboard/users/recent
// Returns users grouped by registration date for the last 7 calendar days.

export const getRecentUsers = async (req, res) => {
    try {
        const query = `
      WITH days AS (
        SELECT generate_series(
          CURRENT_DATE - INTERVAL '6 days',
          CURRENT_DATE,
          INTERVAL '1 day'
        )::date AS added_date
      )
      SELECT
        TO_CHAR(d.added_date, 'YYYY-MM-DD') AS date,
        COUNT(u.user_id)::int AS count,

        COALESCE(
          JSON_AGG(
            JSON_BUILD_OBJECT(
              'user_id', u.user_id,
              'full_name', u.full_name,
              'seafarer_id', u.seafarer_id,
              'rank', u.rank,
              'username', u.username,
              'email', u.email,
              'ship_id', u.ship_id,
              'ship', s.ship_name,
              'company_id', u.company_id,
              'company', c.company_name,
              'role_id', u.role_id,
              'added_on', u.created_at,
              'last_updated', u.updated_at
            )
            ORDER BY u.created_at DESC
          ) FILTER (WHERE u.user_id IS NOT NULL),
          '[]'::json
        ) AS users

      FROM days d
      LEFT JOIN users u
        ON u.created_at >= d.added_date
        AND u.created_at < d.added_date + INTERVAL '1 day'
      LEFT JOIN ships s
        ON s.ship_id = u.ship_id
      LEFT JOIN company c
        ON c.company_id = u.company_id

      GROUP BY d.added_date
      ORDER BY d.added_date DESC;
    `;

        const result = await db.query(query);

        const totalNewUsers = result.rows.reduce(
            (total, day) => total + day.count,
            0
        );

        return res.status(200).json({
            success: true,
            totalNewUsers,
            days: result.rows,
        });
    } catch (error) {
        console.error("Error fetching day-wise users:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch day-wise users",
        });
    }
};

// GET /api/users?page=1&limit=20&search=rahul
export const getAllUsers = async (req, res) => {
    try {
        const page = Math.max(
            Number.parseInt(req.query.page, 10) || 1,
            1
        );

        const requestedLimit =
            Number.parseInt(req.query.limit, 10) || 20;

        const limit = Math.min(Math.max(requestedLimit, 1), 100);
        const offset = (page - 1) * limit;
        const search = String(req.query.search || "").trim();

        let whereClause = "";
        const values = [];

        if (search) {
            values.push(`%${search}%`);

            whereClause = `
        WHERE
          u.full_name ILIKE $1
          OR u.seafarer_id ILIKE $1
          OR u.rank ILIKE $1
          OR u.username ILIKE $1
          OR u.email ILIKE $1
          OR s.ship_name ILIKE $1
          OR c.company_name ILIKE $1
      `;
        }

        // Total matching users for pagination
        const countQuery = `
      SELECT COUNT(DISTINCT u.user_id) AS total
      ${USER_FROM}
      ${whereClause}
    `;

        const countResult = await db.query(countQuery, values);
        const total = Number(countResult.rows[0].total);

        // Fetch the current page
        const dataValues = [...values];
        dataValues.push(limit);
        dataValues.push(offset);

        const limitPosition = dataValues.length - 1;
        const offsetPosition = dataValues.length;

        const dataQuery = `
      ${USER_COLUMNS}
      ${whereClause}
      ORDER BY
        u.created_at DESC NULLS LAST,
        u.user_id DESC
      LIMIT $${limitPosition}
      OFFSET $${offsetPosition}
    `;

        const result = await db.query(dataQuery, dataValues);

        return res.status(200).json({
            success: true,
            data: result.rows,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
            },
        });
    } catch (error) {
        console.error("Error fetching users:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch users",
        });
    }
};


// GET /api/dashboard/users/recent/all
// Returns ALL users added in the last 7 days, without a limit.

export const getNewUsersLast7Days = async (req, res) => {
  try {
    const query = `
      ${USER_COLUMNS}
      WHERE u.created_at >= NOW() - INTERVAL '7 days'
      ORDER BY
        u.created_at DESC NULLS LAST,
        u.user_id DESC
    `;

    const result = await db.query(query);

    return res.status(200).json({
      success: true,
      count: result.rows.length,
      data: result.rows,
    });
  } catch (error) {
    console.error("Error fetching new users:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch users added in the last 7 days",
    });
  }
};


// GET /api/dashboard/users/recent-activity
// Returns users who have activity logs in the last 15 days.
// Superadmin: all companies
// Admin: own company only




export const getUsersWithRecentActivity = async (req, res) => {
  try {
    const roleId = Number(req.user?.role_id);
    const companyId = req.user?.company_id;

    // Only Superadmin (1) and Admin (2) are allowed.
    if (![1, 2].includes(roleId)) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to access this data.",
      });
    }

    // Admin must belong to a company.
    if (roleId === 2 && !companyId) {
      return res.status(400).json({
        success: false,
        message: "Company information is missing for this admin.",
      });
    }

    // Superadmin: all companies.
    // Admin: own company only.
    const companyFilter = roleId === 1 ? null : String(companyId);

    const query = `
      WITH activity_events AS (
        SELECT
          al.activity_id::text AS event_id,
          al.user_id::text AS user_id,
          'activity_log'::text AS source,
          al.activity_type,
          al.training_type,
          al.occurred_at AS event_timestamp,
          al.payload_json AS payload,
          NULL::numeric AS progress_percentage,
          NULL::boolean AS is_completed,
          NULL::timestamptz AS started_at,
          NULL::timestamptz AS completed_at,
          NULL::text AS sync_status,
          NULL::jsonb AS unity_data

        FROM activity_logs al

        WHERE al.occurred_at >= NOW() - INTERVAL '15 days'
          AND al.occurred_at <= NOW()
      ),

      unity_events AS (
        SELECT
          CONCAT(
            'unity_',
            ucs.sync_id::text,
            '_',
            r.result_index::text
          ) AS event_id,

          NULLIF(r.result->>'user_id', '') AS user_id,

          'unity'::text AS source,

          'unity_course_progress'::text AS activity_type,

          r.result->>'unity_course_code' AS training_type,

          NULLIF(
            r.result->'progress'->>'last_activity_at',
            ''
          )::timestamptz AS event_timestamp,

          NULL::jsonb AS payload,

          CASE
            WHEN r.result->'progress'->>'progress_percentage'
              ~ '^-?[0-9]+(\\.[0-9]+)?$'
            THEN (
              r.result->'progress'->>'progress_percentage'
            )::numeric
            ELSE NULL
          END AS progress_percentage,

          CASE
            WHEN LOWER(
              r.result->'progress'->>'is_completed'
            ) IN ('true', 'false')
            THEN (
              r.result->'progress'->>'is_completed'
            )::boolean
            ELSE NULL
          END AS is_completed,

          NULLIF(
            r.result->'progress'->>'started_at',
            ''
          )::timestamptz AS started_at,

          NULLIF(
            r.result->'progress'->>'completed_at',
            ''
          )::timestamptz AS completed_at,

          ucs.status AS sync_status,

          r.result AS unity_data

        FROM unity_course_sync_logs ucs

        CROSS JOIN LATERAL jsonb_array_elements(
          COALESCE(
            ucs.raw_response->'results',
            '[]'::jsonb
          )
        ) WITH ORDINALITY AS r(result, result_index)

        WHERE NULLIF(r.result->>'user_id', '') IS NOT NULL

          AND NULLIF(
            r.result->'progress'->>'last_activity_at',
            ''
          )::timestamptz >= NOW() - INTERVAL '15 days'

          AND NULLIF(
            r.result->'progress'->>'last_activity_at',
            ''
          )::timestamptz <= NOW()
      ),

      all_events AS (
        SELECT * FROM activity_events

        UNION ALL

        SELECT * FROM unity_events
      ),

      user_activities AS (
        SELECT
          u.user_id,
          u.full_name,
          u.seafarer_id,
          u.rank,
          u.username,
          u.email,
          u.ship_id,
          s.ship_name AS ship,
          u.company_id,
          c.company_name AS company,
          u.role_id,

          COUNT(e.event_id)::integer AS total_activities,

          MAX(e.event_timestamp) AS last_activity_at,

          JSONB_AGG(
            JSONB_BUILD_OBJECT(
              'event_id', e.event_id,
              'source', e.source,
              'activity_type', e.activity_type,
              'training_type', e.training_type,
              'event_timestamp', e.event_timestamp,
              'payload', e.payload,
              'progress_percentage', e.progress_percentage,
              'is_completed', e.is_completed,
              'started_at', e.started_at,
              'completed_at', e.completed_at,
              'sync_status', e.sync_status,
              'unity_data', e.unity_data
            )
            ORDER BY e.event_timestamp DESC
          ) AS activities

        FROM users u

        INNER JOIN all_events e
          ON e.user_id = u.user_id::text

        LEFT JOIN company c
          ON c.company_id::text = u.company_id::text

        LEFT JOIN ships s
          ON s.ship_id::text = u.ship_id::text

        WHERE (
          $1::text IS NULL
          OR u.company_id::text = $1::text
        )

        GROUP BY
          u.user_id,
          u.full_name,
          u.seafarer_id,
          u.rank,
          u.username,
          u.email,
          u.ship_id,
          s.ship_name,
          u.company_id,
          c.company_name,
          u.role_id
      )

      SELECT *
      FROM user_activities
      ORDER BY last_activity_at DESC;
    `;

    const result = await db.query(query, [companyFilter]);

    return res.status(200).json({
      success: true,
      message: "Users with recent activity fetched successfully.",
      total_users: result.rows.length,
      data: result.rows,
    });

  } catch (error) {
    console.error(
      "Error fetching users with recent activity:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Failed to fetch users with recent activity.",
      error: error.message,
    });
  }
};





// ============================================================
// GET LATEST TRAINING
// GET /api/dashboard/latest-training
// ============================================================

// ============================================================
// GET LATEST FIVE REGULAR TRAINING COURSES
// GET /api/dashboard/latest-training
// ============================================================

export const getLatestDashboardTraining = async (req, res) => {
    try {
        const roleId = Number(req.user?.role_id);

        if (![1, 2].includes(roleId)) {
            return res.status(403).json({
                success: false,
                message: "Access denied.",
            });
        }

        const companyId =
            roleId === 1
                ? null
                : req.user?.company_id;

        if (roleId === 2 && !companyId) {
            return res.status(403).json({
                success: false,
                message: "Company not assigned.",
            });
        }

        const query = `
            WITH scoped_courses AS (
                SELECT
                    c.id,
                    c.title,
                    c.department,
                    c.status,
                    c.company_id,
                    c.ship_id,
                    c.created_at

                FROM courses c

                WHERE c.deleted_at IS NULL

                    AND (
                        $1::uuid IS NULL

                        OR c.company_id = $1::uuid

                        OR c.company_id IS NULL
                    )

                    AND (
                        $1::uuid IS NULL

                        OR c.ship_id IS NULL

                        OR EXISTS (
                            SELECT 1
                            FROM ships s

                            WHERE s.ship_id = c.ship_id

                                AND s.company_id = $1::uuid
                        )
                    )
            ),

            latest_courses AS (
                SELECT *
                FROM scoped_courses

                ORDER BY
                    created_at DESC NULLS LAST,
                    id DESC

                LIMIT 5
            ),

            latest_courses_with_contents AS (
                SELECT
                    c.*,

                    (
                        SELECT COUNT(*)::int

                        FROM course_contents cc

                        WHERE cc.course_id = c.id

                    ) AS contents_count

                FROM latest_courses c
            )

            SELECT

                (
                    SELECT COUNT(*)::int

                    FROM scoped_courses

                ) AS total_courses,

                COALESCE(
                    (
                        SELECT jsonb_agg(
                            to_jsonb(c)

                            ORDER BY
                                c.created_at DESC NULLS LAST,
                                c.id DESC
                        )

                        FROM latest_courses_with_contents c
                    ),

                    '[]'::jsonb

                ) AS latest_courses
        `;

        const result = await db.query(query, [
            companyId,
        ]);

        const row = result.rows[0];

        return res.status(200).json({
            success: true,

            data: {
                scope: {
                    role_id: roleId,
                    company_id: companyId,
                    all_companies: roleId === 1,
                },

                total_courses: row.total_courses,

                latest_courses: row.latest_courses,
            },
        });

    } catch (error) {
        console.error(
            "Error in getLatestDashboardTraining:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to fetch latest training.",
        });
    }
};

// ============================================================
// GET FLEET IN NUMBERS
// GET /api/dashboard/fleet-in-numbers
// ============================================================

// ============================================================
// GET FLEET IN NUMBERS
// GET /api/dashboard/fleet-in-numbers
// ============================================================

export const getFleetInNumbers = async (req, res) => {
    try {
        const roleId = Number(req.user?.role_id);

        if (![1, 2].includes(roleId)) {
            return res.status(403).json({
                success: false,
                message: "Access denied.",
            });
        }

        const companyId =
            roleId === 1
                ? null
                : req.user?.company_id;

        if (roleId === 2 && !companyId) {
            return res.status(403).json({
                success: false,
                message: "Company not assigned.",
            });
        }

        // ====================================================
        // EXISTING COMPETENCY DOMAINS
        // ====================================================

        const domains = [
            { key: "navigation", label: "Navigation" },
            { key: "deck", label: "Deck" },
            { key: "engine", label: "Engine" },
            { key: "galley", label: "Galley" },
            { key: "shore", label: "Shore" },
            { key: "safety", label: "Safety" },
            { key: "environment", label: "Environment" },
            { key: "human", label: "Human Resources" },
            { key: "cyber_security", label: "Cyber Security" },

            {
                key: "general_induction",
                label: "General Induction",
            },

            {
                key: "catering_galley",
                label: "Catering",
            },

            { key: "cargo", label: "Cargo" },
        ];

        const competencyQueries = domains.map(
            (domain, index) => `
                SELECT
                    ${index + 1} AS display_order,

                    '${domain.key}' AS key,

                    '${domain.label}' AS domain,

                    COALESCE(
                        ROUND(
                            AVG(
                                m.${domain.key}_total_completed::numeric

                                /

                                NULLIF(
                                    m.${domain.key}_total_assigned,
                                    0
                                )
                            ) * 100,

                            1
                        ),

                        0
                    )::float8 AS score

                FROM user_competency_matrix m

                INNER JOIN scoped_crew u
                    ON u.user_id = m.user_id
            `
        ).join("\nUNION ALL\n");

        // ====================================================
        // FLEET ANALYTICS QUERY
        // ====================================================

        const query = `

            WITH scoped_ships AS (
                SELECT
                    s.ship_id,
                    s.ship_name,
                    s.company_id,
                    c.company_name

                FROM ships s

                LEFT JOIN company c
                    ON c.company_id = s.company_id

                WHERE (
                    $1::uuid IS NULL
                    OR s.company_id = $1::uuid
                )
            ),

            -- ================================================
            -- REGISTERED CREW AND MASTERS
            -- ================================================

            scoped_crew AS (
                SELECT
                    u.user_id,
                    u.company_id,
                    u.ship_id,
                    u.rank,
                    u.role_id

                FROM users u

                WHERE (
                    $1::uuid IS NULL
                    OR u.company_id = $1::uuid
                )

                AND (
                    u.role_id = 4

                    OR (
                        u.role_id = 3

                        AND UPPER(
                            TRIM(COALESCE(u.rank, ''))
                        ) IN ('MASTER', 'MSTR', 'CAPTAIN')
                    )
                )
            ),

            -- ================================================
            -- SCOPED REGULAR COURSES
            -- ================================================

            scoped_courses AS (
                SELECT
                    c.id,
                    c.company_id,
                    c.ship_id

                FROM courses c

                WHERE c.deleted_at IS NULL

                    AND (
                        $1::uuid IS NULL
                        OR c.company_id = $1::uuid
                        OR c.company_id IS NULL
                    )

                    AND (
                        $1::uuid IS NULL
                        OR c.ship_id IS NULL
                        OR EXISTS (
                            SELECT 1
                            FROM scoped_ships s
                            WHERE s.ship_id = c.ship_id
                        )
                    )
            ),

            -- ================================================
            -- REGULAR ASSIGNED TRAINING
            -- ================================================

            training_facts AS (
                SELECT
                    ce.id AS enrollment_id,
                    ce.user_id,
                    ce.course_id,
                    ce.enrolled_at,
                    ce.completed_at,

                    u.company_id,
                    u.ship_id,

                    (
                        ce.completion_status = 'completed'
                    ) IS TRUE AS is_completed

                FROM course_enrollments ce

                INNER JOIN scoped_crew u
                    ON u.user_id = ce.user_id

                INNER JOIN scoped_courses c
                    ON c.id = ce.course_id

                WHERE ce.assigned IS TRUE

                    AND ce.status IS DISTINCT FROM 'cancelled'

                    AND (
                        c.company_id IS NULL
                        OR c.company_id = u.company_id
                    )
            ),

            -- ================================================
            -- SCOPED ASSESSMENTS
            -- ================================================

            scoped_assessments AS (
                SELECT
                    a.assessment_id,
                    a.company_id

                FROM assessments a

                WHERE a.is_deleted IS NOT TRUE

                    AND (
                        $1::uuid IS NULL
                        OR a.company_id = $1::uuid
                        OR a.company_id IS NULL
                    )
            ),

            assessment_facts AS (
                SELECT
                    aa.user_id,
                    aa.assessment_id,
                    aa.status,
                    aa.submitted_at

                FROM assessment_attempts aa

                INNER JOIN scoped_crew u
                    ON u.user_id = aa.user_id

                INNER JOIN scoped_assessments a
                    ON a.assessment_id = aa.assessment_id

                WHERE (
                    a.company_id IS NULL
                    OR a.company_id = u.company_id
                )
            ),

            -- ================================================
            -- COMPETENCY MATRIX READINESS
            -- ================================================

            readiness_facts AS (
                SELECT
                    u.user_id,
                    u.company_id,
                    u.ship_id,

                    m.readiness_score::float8
                        AS readiness_score,

                    EXISTS (
                        SELECT 1

                        FROM certificates cert

                        WHERE cert.user_id = u.user_id

                            AND (
                                cert.company_id IS NULL
                                OR cert.company_id = u.company_id
                            )

                            AND (
                                cert.expiry_date < CURRENT_DATE

                                OR LOWER(
                                    COALESCE(cert.status::text, '')
                                ) IN ('expired', 'failed')
                            )
                    ) AS has_hard_stop

                FROM scoped_crew u

                LEFT JOIN user_competency_matrix m
                    ON m.user_id = u.user_id
            ),

            classified_readiness AS (
                SELECT
                    r.*,

                    CASE
                        WHEN has_hard_stop
                            THEN 'not_ready'

                        WHEN COALESCE(readiness_score, 0) >= 80
                            THEN 'ready'

                        WHEN COALESCE(readiness_score, 0) >= 50
                            THEN 'conditionally_ready'

                        ELSE 'not_ready'

                    END AS readiness_status

                FROM readiness_facts r
            ),

            -- ================================================
            -- KPI 1: FULLY READY SEAFARERS
            -- ================================================

            readiness_summary AS (
                SELECT
                    COUNT(*)::int AS total_seafarers,

                    COUNT(*) FILTER (
                        WHERE readiness_status = 'ready'
                    )::int AS fully_ready,

                    COUNT(*) FILTER (
                        WHERE readiness_status =
                            'conditionally_ready'
                    )::int AS conditionally_ready,

                    COUNT(*) FILTER (
                        WHERE readiness_status = 'not_ready'
                    )::int AS not_ready,

                    COUNT(*) FILTER (
                        WHERE readiness_score IS NOT NULL
                    )::int AS assessed_seafarers,

                    COALESCE(
                        ROUND(
                            COUNT(*) FILTER (
                                WHERE readiness_status = 'ready'
                            )::numeric

                            /

                            NULLIF(COUNT(*), 0)

                            * 100,

                            2
                        ),

                        0

                    )::float8 AS fully_ready_percentage

                FROM classified_readiness
            ),

            -- ================================================
            -- KPI 2: TRAINING COMPLETION
            -- ================================================

            training_summary AS (
                SELECT
                    COUNT(*)::int AS total_assigned,

                    COUNT(*) FILTER (
                        WHERE is_completed = TRUE
                    )::int AS total_completed,

                    COALESCE(
                        ROUND(
                            COUNT(*) FILTER (
                                WHERE is_completed = TRUE
                            )::numeric

                            /

                            NULLIF(COUNT(*), 0)

                            * 100,

                            2
                        ),

                        0

                    )::float8 AS completion_percentage

                FROM training_facts
            ),

            -- ================================================
            -- KPI 3: ACTIVE LEARNERS IN LAST 30 DAYS
            -- ================================================

            recent_learning_users AS (
                SELECT user_id

                FROM training_facts

                WHERE is_completed = TRUE

                    AND completed_at >=
                        NOW() - INTERVAL '30 days'

                    AND completed_at <= NOW()

                UNION

                SELECT user_id

                FROM assessment_facts

                WHERE status IN (
                    'submitted',
                    'evaluated'
                )

                    AND submitted_at >=
                        NOW() - INTERVAL '30 days'

                    AND submitted_at <= NOW()
            ),

            active_learner_counts AS (
                SELECT

                    (
                        SELECT COUNT(*)::int

                        FROM recent_learning_users
                    ) AS active_learners,

                    (
                        SELECT COUNT(*)::int

                        FROM scoped_crew
                    ) AS total_seafarers,

                    (
                        SELECT COUNT(*)::int

                        FROM scoped_courses
                    ) AS total_courses,

                    (
                        SELECT COUNT(*)::int

                        FROM scoped_assessments
                    ) AS total_assessments
            ),

            active_learner_summary AS (
                SELECT
                    a.*,

                    COALESCE(
                        ROUND(
                            a.active_learners::numeric

                            /

                            NULLIF(a.total_seafarers, 0)

                            * 100,

                            2
                        ),

                        0

                    )::float8 AS active_percentage

                FROM active_learner_counts a
            ),

            -- ================================================
            -- TRAINING COMPLETION BY SHIP
            -- ================================================

            training_completion_by_ship AS (
                SELECT
                    s.ship_id,
                    s.ship_name,
                    s.company_id,
                    s.company_name,

                    COUNT(t.enrollment_id)::int
                        AS training_assigned,

                    COUNT(t.enrollment_id) FILTER (
                        WHERE t.is_completed = TRUE
                    )::int AS training_completed,

                    COUNT(DISTINCT t.user_id)::int
                        AS assigned_learners,

                    COALESCE(
                        ROUND(
                            COUNT(t.enrollment_id) FILTER (
                                WHERE t.is_completed = TRUE
                            )::numeric

                            /

                            NULLIF(
                                COUNT(t.enrollment_id),
                                0
                            )

                            * 100,

                            2
                        ),

                        0

                    )::float8 AS completion_percentage,

                    MAX(
                        GREATEST(
                            t.enrolled_at,
                            t.completed_at
                        )
                    ) AS last_training_activity_at

                FROM scoped_ships s

                LEFT JOIN training_facts t
                    ON t.ship_id = s.ship_id
                    AND t.company_id = s.company_id

                GROUP BY
                    s.ship_id,
                    s.ship_name,
                    s.company_id,
                    s.company_name
            ),

            -- ================================================
            -- COMPETENCY GAPS
            -- ================================================

            competency_gaps AS (
                ${competencyQueries}
            ),

            -- ================================================
            -- VESSEL READINESS SUMMARY
            -- ================================================

            vessel_readiness AS (
                SELECT
                    s.ship_id,
                    s.ship_name,
                    s.company_id,
                    s.company_name,

                    COUNT(r.user_id)::int AS total_crew,

                    COUNT(r.user_id) FILTER (
                        WHERE r.readiness_score IS NOT NULL
                    )::int AS assessed_crew,

                    COALESCE(
                        ROUND(
                            AVG(r.readiness_score)::numeric,
                            1
                        ),

                        0

                    )::float8 AS readiness_percentage

                FROM scoped_ships s

                LEFT JOIN classified_readiness r
                    ON r.ship_id = s.ship_id
                    AND r.company_id = s.company_id

                GROUP BY
                    s.ship_id,
                    s.ship_name,
                    s.company_id,
                    s.company_name
            ),

            most_ready_vessels AS (
                SELECT *

                FROM vessel_readiness

                ORDER BY
                    readiness_percentage DESC,
                    assessed_crew DESC,
                    ship_name ASC,
                    ship_id ASC

                LIMIT 6
            )

            -- ================================================
            -- FINAL RESPONSE
            -- ================================================

            SELECT

                jsonb_build_object(

                    'fully_ready_seafarers',
                    (
                        SELECT to_jsonb(r)

                        FROM readiness_summary r
                    ),

                    'training_completion',
                    (
                        SELECT to_jsonb(t)

                        FROM training_summary t
                    ),

                    'active_learners',
                    (
                        SELECT to_jsonb(a)

                        FROM active_learner_summary a
                    )

                ) AS kpis,

                COALESCE(
                    (
                        SELECT jsonb_agg(
                            to_jsonb(t)

                            ORDER BY
                                t.completion_percentage DESC,
                                t.ship_name ASC,
                                t.ship_id ASC
                        )

                        FROM training_completion_by_ship t
                    ),

                    '[]'::jsonb

                ) AS training_completion_by_ship,

                COALESCE(
                    (
                        SELECT jsonb_agg(
                            jsonb_build_object(

                                'key', g.key,

                                'domain', g.domain,

                                'score', g.score,

                                'status',
                                CASE

                                    WHEN g.score >= 80
                                        THEN 'green'

                                    WHEN g.score >= 50
                                        THEN 'amber'

                                    ELSE 'red'

                                END
                            )

                            ORDER BY g.display_order
                        )

                        FROM competency_gaps g
                    ),

                    '[]'::jsonb

                ) AS competency_gaps,

                COALESCE(
                    (
                        SELECT jsonb_agg(
                            to_jsonb(v)

                            ORDER BY
                                v.readiness_percentage DESC,
                                v.assessed_crew DESC,
                                v.ship_name ASC,
                                v.ship_id ASC
                        )

                        FROM most_ready_vessels v
                    ),

                    '[]'::jsonb

                ) AS most_ready_vessels
        `;

        const result = await db.query(query, [
            companyId,
        ]);

        const row = result.rows[0];

        return res.status(200).json({
            success: true,

            data: {
                scope: {
                    role_id: roleId,
                    company_id: companyId,
                    all_companies: roleId === 1,
                },

                kpis: row.kpis,

                training_completion_by_ship:
                    row.training_completion_by_ship,

                competency_gaps:
                    row.competency_gaps,

                most_ready_vessels:
                    row.most_ready_vessels,

                calculation_basis: {
                    population:
                        "All registered crew and Masters",

                    exclude_test_data: false,

                    training_completion:
                        "Regular assigned training only",

                    readiness:
                        "Existing Competency Matrix readiness score and certificate hard stops",

                    active_learners:
                        "Training completions or assessment submissions in the last 30 days",

                    historical_ship_attribution:
                        "Current recorded user ship association",
                },

                generated_at: new Date().toISOString(),
            },
        });

    } catch (error) {
        console.error(
            "Error in getFleetInNumbers:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to fetch fleet information.",
        });
    }
};


// ============================================================
// GET TOP FOUR DASHBOARD KPIs
// GET /api/dashboard/kpis
// ============================================================

export const getDashboardKPIs = async (req, res) => {
    try {
        const roleId = Number(req.user?.role_id);

        if (![1, 2].includes(roleId)) {
            return res.status(403).json({
                success: false,
                message: "Access denied.",
            });
        }

        const companyId =
            roleId === 1
                ? null
                : req.user?.company_id;

        if (roleId === 2 && !companyId) {
            return res.status(403).json({
                success: false,
                message: "Company not assigned.",
            });
        }

        const query = `
            WITH scoped_crew AS (
                SELECT
                    u.user_id,
                    u.company_id

                FROM users u

                WHERE (
                    $1::uuid IS NULL
                    OR u.company_id = $1::uuid
                )

                AND (
                    u.role_id = 4

                    OR (
                        u.role_id = 3

                        AND UPPER(
                            TRIM(COALESCE(u.rank, ''))
                        ) IN ('MASTER', 'MSTR', 'CAPTAIN')
                    )
                )
            ),

            open_incidents AS (
                SELECT
                    ir.incident_id,

                    (
                        COALESCE(ir.training_requested, FALSE)

                        OR EXISTS (
                            SELECT 1
                            FROM incident_training_requests itr
                            WHERE itr.incident_id = ir.incident_id
                        )
                    ) AS has_training_request

                FROM incident_reports ir

                WHERE ir.is_deleted IS NOT TRUE

                    AND (
                        $1::uuid IS NULL
                        OR ir.company_id = $1::uuid
                    )

                    AND ir.closed_at IS NULL

                    AND LOWER(
                        TRIM(COALESCE(ir.status::text, ''))
                    ) NOT IN (
                        'closed',
                        'resolved',
                        'cancelled',
                        'canceled'
                    )
            ),

            incident_summary AS (
                SELECT
                    COUNT(*)::int AS open_incidents,

                    COUNT(*) FILTER (
                        WHERE has_training_request = FALSE
                    )::int AS incidents_without_training

                FROM open_incidents
            ),

            training_summary AS (
                SELECT

                    COUNT(DISTINCT ce.user_id) FILTER (
                        WHERE ce.completion_status
                            IS DISTINCT FROM 'completed'
                    )::int AS training_pending,

                    COUNT(DISTINCT ce.user_id)::int
                        AS learners_with_assigned_training

                FROM course_enrollments ce

                INNER JOIN scoped_crew u
                    ON u.user_id = ce.user_id

                INNER JOIN courses c
                    ON c.id = ce.course_id

                WHERE ce.assigned IS TRUE

                    AND ce.status IS DISTINCT FROM 'cancelled'

                    AND c.deleted_at IS NULL

                    AND (
                        c.company_id IS NULL
                        OR c.company_id = u.company_id
                    )

                    AND (
                        $1::uuid IS NULL
                        OR c.ship_id IS NULL
                        OR EXISTS (
                            SELECT 1
                            FROM ships s
                            WHERE s.ship_id = c.ship_id
                              AND s.company_id = $1::uuid
                        )
                    )
            ),

            module_summary AS (
                SELECT

                    COUNT(*) FILTER (
                        WHERE LOWER(
                            TRIM(COALESCE(c.status::text, ''))
                        ) IN ('active', 'published')
                    )::int AS active_modules,

                    COUNT(*) FILTER (
                        WHERE LOWER(
                            TRIM(COALESCE(c.status::text, ''))
                        ) = 'draft'
                    )::int AS draft_modules

                FROM courses c

                WHERE c.deleted_at IS NULL

                    AND (
                        $1::uuid IS NULL
                        OR c.company_id = $1::uuid
                        OR c.company_id IS NULL
                    )

                    AND (
                        $1::uuid IS NULL
                        OR c.ship_id IS NULL
                        OR EXISTS (
                            SELECT 1
                            FROM ships s
                            WHERE s.ship_id = c.ship_id
                              AND s.company_id = $1::uuid
                        )
                    )
            ),

            readiness_summary AS (
                SELECT

                    COUNT(DISTINCT u.user_id) FILTER (

                        WHERE COALESCE(m.readiness_score, 0) >= 80

                            AND NOT EXISTS (
                                SELECT 1

                                FROM certificates cert

                                WHERE cert.user_id = u.user_id

                                    AND (
                                        cert.company_id IS NULL
                                        OR cert.company_id = u.company_id
                                    )

                                    AND (
                                        cert.expiry_date < CURRENT_DATE

                                        OR LOWER(
                                            COALESCE(cert.status::text, '')
                                        ) IN ('expired', 'failed')
                                    )
                            )

                    )::int AS fully_ready_seafarers

                FROM scoped_crew u

                LEFT JOIN user_competency_matrix m
                    ON m.user_id = u.user_id
            )

            SELECT
                i.open_incidents,
                i.incidents_without_training,

                t.training_pending,
                t.learners_with_assigned_training,

                m.active_modules,
                m.draft_modules,

                r.fully_ready_seafarers,

                NULL::float8 AS fleet_compliance

            FROM incident_summary i

            CROSS JOIN training_summary t

            CROSS JOIN module_summary m

            CROSS JOIN readiness_summary r
        `;

        const result = await db.query(query, [
            companyId,
        ]);

        return res.status(200).json({
            success: true,
            data: result.rows[0],
        });

    } catch (error) {
        console.error(
            "Error in getDashboardKPIs:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to fetch dashboard KPIs.",
        });
    }
};

// ============================================================
// GET CRITICAL INCIDENTS WITHOUT TRAINING REQUESTS
// GET /api/dashboard/critical-incidents
// ============================================================

// ============================================================
// FETCH CRITICAL INCIDENT DATA
// ============================================================

async function fetchDashboardCriticalIncidents(scope) {
    const { companyId } = scope;

    const query = `
        WITH scoped_crew AS (
            SELECT
                u.user_id,
                u.company_id,
                u.ship_id,
                u.status

            FROM users u

            WHERE (
                $1::uuid IS NULL
                OR u.company_id = $1::uuid
            )

            AND (
                u.role_id = 4

                OR (
                    u.role_id = 3
                    AND UPPER(
                        TRIM(COALESCE(u.rank, ''))
                    ) IN (
                        'MASTER',
                        'MSTR',
                        'CAPTAIN'
                    )
                )
            )
        ),

        -- ====================================================
        -- CRITICAL INCIDENTS WITHOUT TRAINING REQUESTS
        -- ====================================================

        critical_incidents AS (
            SELECT
                ir.incident_id,
                ir.title,
                ir.severity,
                ir.status,
                ir.occurred_at,
                ir.created_at,
                ir.company_id,
                ir.ship_id,

                c.company_name,
                s.ship_name

            FROM incident_reports ir

            LEFT JOIN company c
                ON c.company_id = ir.company_id

            LEFT JOIN ships s
                ON s.ship_id = ir.ship_id
                AND s.company_id = ir.company_id

            WHERE ir.is_deleted IS NOT TRUE

                -- Existing incident visibility conditions

                AND (
                    $1::uuid IS NULL

                    OR ir.company_id = $1::uuid

                    OR EXISTS (
                        SELECT 1

                        FROM users u

                        WHERE u.user_id =
                            ir.reported_by_user_id

                            AND u.role_id = 1
                    )
                )

                -- Critical incidents only

                AND LOWER(
                    TRIM(
                        COALESCE(ir.severity::text, '')
                    )
                ) = 'critical'

                -- Incident must remain open

                AND ir.closed_at IS NULL

                AND LOWER(
                    TRIM(
                        COALESCE(ir.status::text, '')
                    )
                ) NOT IN (
                    'closed',
                    'resolved',
                    'cancelled',
                    'canceled'
                )

                -- Preserve existing request exclusion rules.
                -- Super Admin: any previous request.
                -- Company Admin: own company requests.

                AND NOT EXISTS (
                    SELECT 1

                    FROM incident_training_requests itr

                    WHERE itr.incident_id =
                        ir.incident_id

                        AND (
                            $1::uuid IS NULL

                            OR itr.company_id = $1::uuid
                        )
                )
        ),

        -- ====================================================
        -- IDENTIFIABLE VESSELS WITH CRITICAL INCIDENTS
        -- ====================================================

        affected_vessels AS (
            SELECT DISTINCT
                s.ship_id,
                s.company_id

            FROM critical_incidents ci

            INNER JOIN ships s
                ON s.ship_id = ci.ship_id

                AND (
                    ci.company_id IS NULL

                    OR s.company_id = ci.company_id
                )

            WHERE (
                $1::uuid IS NULL

                OR s.company_id = $1::uuid
            )
        ),

        -- ====================================================
        -- ONBOARD CREW ON IDENTIFIABLE AFFECTED VESSELS
        -- ====================================================

        affected_crew AS (
            SELECT DISTINCT u.user_id

            FROM scoped_crew u

            INNER JOIN affected_vessels s
                ON s.ship_id = u.ship_id
                AND s.company_id = u.company_id

            WHERE LOWER(
                COALESCE(u.status::text, '')
            ) = 'onboard'
        )

        -- ====================================================
        -- AGGREGATED INCIDENT DATA
        -- ====================================================

        SELECT

            COUNT(*)::int AS total_count,

            MIN(
                COALESCE(
                    occurred_at,
                    created_at
                )
            ) AS oldest_incident_at,

            FLOOR(
                EXTRACT(
                    EPOCH FROM (
                        NOW()
                        - MIN(
                            COALESCE(
                                occurred_at,
                                created_at
                            )
                        )
                    )
                ) / 86400
            )::int AS oldest_incident_days,

            (
                SELECT COUNT(*)::int

                FROM affected_vessels
            ) AS identifiable_vessel_count,

            CASE
                WHEN EXISTS (
                    SELECT 1
                    FROM affected_vessels
                )
                THEN (
                    SELECT COUNT(*)::int

                    FROM affected_crew
                )

                ELSE NULL

            END AS affected_seafarers,

            (
                SELECT COUNT(DISTINCT user_id)::int

                FROM scoped_crew
            ) AS total_seafarers,

            COALESCE(
                JSONB_AGG(
                    TO_JSONB(ci)

                    ORDER BY
                        COALESCE(
                            ci.occurred_at,
                            ci.created_at
                        ) DESC NULLS LAST,

                        ci.incident_id
                ),

                '[]'::jsonb

            ) AS incidents

        FROM critical_incidents ci
    `;

    const { rows } = await db.query(
        query,
        [companyId]
    );

    const row = rows[0];

    const totalCount =
        Number(row.total_count ?? 0);

    const totalSeafarers =
        Number(row.total_seafarers ?? 0);

    const priority =
        totalCount > 0
            ? buildDashboardAlertPriority(
                "critical_incidents",
                row.oldest_incident_days,
                row.affected_seafarers,
                totalSeafarers
            )
            : null;

    return {
        scope: serializeDashboardScope(scope),

        total_count: totalCount,

        oldest_incident_at:
            row.oldest_incident_at,

        oldest_incident_days:
            row.oldest_incident_days,

        identifiable_vessel_count:
            Number(
                row.identifiable_vessel_count ?? 0
            ),

        affected_seafarers:
            dashboardNumericValue(
                row.affected_seafarers
            ),

        total_seafarers: totalSeafarers,

        reach_basis:
            "Current onboard crew on identifiable incident vessels within the permitted scope.",

        incidents: row.incidents ?? [],

        priority,

        generated_at:
            new Date().toISOString(),
    };
}

// ============================================================
// GET CRITICAL INCIDENTS
// ============================================================

export const getCriticalIncidents = async (req, res) => {
    try {
        const scope =
            getOperationalDashboardScope(req);

        const data =
            await fetchDashboardCriticalIncidents(
                scope
            );

        return res.status(200).json({
            success: true,
            data,
        });

    } catch (error) {
        return sendOperationalDashboardError(
            res,
            error,
            "getCriticalIncidents"
        );
    }
};


// ============================================================
// DASHBOARD - SUBSCRIPTION REQUESTS
// SUPER ADMIN ONLY
// ============================================================

export const getDashboardSubscriptionRequests = async (req, res) => {
    try {
        if (Number(req.user?.role_id) !== 1) {
            return res.status(403).json({
                success: false,
                message: "Access denied",
            });
        }

        const [requestsResult, subscriptionsResult] =
            await Promise.all([
                db.query(`
                    SELECT
                        sr.request_id,
                        sr.company_id,
                        c.company_name,
                        sr.requested_at,
                        sr.status,

                        GREATEST(
                            CURRENT_DATE -
                            sr.requested_at::date,
                            0
                        )::int AS waiting_days

                    FROM subscription_requests sr

                    LEFT JOIN company c
                        ON c.company_id = sr.company_id

                    WHERE sr.status = 'pending'

                    ORDER BY sr.requested_at DESC
                `),

                db.query(`
                    WITH subscription_status AS (
                        SELECT
                            cs.subscription_id,
                            cs.company_id,
                            c.company_name,
                            cs.start_date,
                            cs.end_date,
                            cs.updated_at,

                            CASE
                                WHEN cs.end_date < CURRENT_DATE
                                    THEN 'expired'

                                WHEN cs.status::text = 'expired'
                                    THEN 'expired'

                                WHEN cs.status::text = 'paused'
                                    THEN 'paused'

                                WHEN cs.start_date > CURRENT_DATE
                                    THEN 'not_started'

                                WHEN cs.status::text = 'active'
                                    THEN 'active'

                                ELSE cs.status::text
                            END AS status

                        FROM company_subscriptions cs

                        LEFT JOIN company c
                            ON c.company_id = cs.company_id
                    ),

                    ranked_subscriptions AS (
                        SELECT
                            *,

                            ROW_NUMBER() OVER (
                                PARTITION BY status

                                ORDER BY
                                    updated_at DESC NULLS LAST,
                                    end_date DESC,
                                    subscription_id
                            ) AS row_number

                        FROM subscription_status

                        WHERE status IN (
                            'active',
                            'expired'
                        )
                    )

                    SELECT
                        subscription_id,
                        company_id,
                        company_name,
                        start_date,
                        end_date,
                        status

                    FROM ranked_subscriptions

                    WHERE row_number = 1

                    ORDER BY
                        CASE
                            WHEN status = 'active' THEN 1
                            ELSE 2
                        END
                `),
            ]);

        return res.status(200).json({
            success: true,

            data: {
                pending_count: requestsResult.rows.length,
                pending_requests: requestsResult.rows,
                recent_subscriptions: subscriptionsResult.rows,
            },
        });

    } catch (error) {
        console.error(
            "Get dashboard subscription requests error:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Unable to load subscription requests.",
        });
    }
};


// ============================================================
// GET DASHBOARD ALERT RULES
// ============================================================

export const getDashboardAlertRules = async (req, res) => {
    try {
        const scope =
            getOperationalDashboardScope(req);

        const rules =
            await loadDashboardAlertRules();

        return res.status(200).json({
            success: true,
            data: {
                ...rules,

                can_edit: scope.roleId === 1,

                allowed_options:
                    DASHBOARD_ALERT_RULE_OPTIONS,
            },
        });

    } catch (error) {
        return sendOperationalDashboardError(
            res,
            error,
            "getDashboardAlertRules"
        );
    }
};


// ============================================================
// UPDATE DASHBOARD ALERT RULES
// SUPER ADMIN ONLY
// ============================================================

export const updateDashboardAlertRules = async (req, res) => {
    try {
        const scope =
            getOperationalDashboardScope(req);

        if (scope.roleId !== 1) {
            return res.status(403).json({
                success: false,
                message:
                    "Only Super Admin can update dashboard alert rules.",
            });
        }

        const userId = Number(req.user?.user_id);

        if (!Number.isInteger(userId) || userId <= 0) {
            return res.status(401).json({
                success: false,
                message: "Invalid authenticated user.",
            });
        }

        const body = req.body;

        if (
            !body ||
            typeof body !== "object" ||
            Array.isArray(body)
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid request body.",
            });
        }

        const providedKeys = Object.keys(body);

        if (providedKeys.length === 0) {
            return res.status(400).json({
                success: false,
                message:
                    "At least one dashboard rule must be provided.",
            });
        }

        // Validate every supplied rule.
        for (const key of providedKeys) {
            if (
                !Object.prototype.hasOwnProperty.call(
                    DASHBOARD_ALERT_RULE_OPTIONS,
                    key
                )
            ) {
                return res.status(400).json({
                    success: false,
                    message: `Unsupported dashboard rule: ${key}`,
                });
            }

            const value = body[key];

            if (
                !Number.isInteger(value) ||
                !DASHBOARD_ALERT_RULE_OPTIONS[key].includes(
                    value
                )
            ) {
                return res.status(400).json({
                    success: false,
                    message: `${key} must be one of: ${
                        DASHBOARD_ALERT_RULE_OPTIONS[key].join(
                            ", "
                        )
                    }`,
                });
            }
        }

        const {
            course_completion_days,
            contract_lookahead_days,
            ship_inactive_days,
        } = body;

        // COALESCE preserves values that were not submitted.
        const { rows } = await db.query(
            `
            UPDATE public.dashboard_alert_rules

            SET
                course_completion_days = COALESCE(
                    $1::integer,
                    course_completion_days
                ),

                contract_lookahead_days = COALESCE(
                    $2::integer,
                    contract_lookahead_days
                ),

                ship_inactive_days = COALESCE(
                    $3::integer,
                    ship_inactive_days
                ),

                updated_by = $4,

                updated_at = NOW()

            WHERE id = 1

            RETURNING
                id,
                course_completion_days,
                contract_lookahead_days,
                ship_inactive_days,
                updated_by,
                created_at,
                updated_at
            `,
            [
                course_completion_days ?? null,
                contract_lookahead_days ?? null,
                ship_inactive_days ?? null,
                userId,
            ]
        );

        if (rows.length === 0) {
            throw new Error(
                "Dashboard alert rules have not been initialized."
            );
        }

        return res.status(200).json({
            success: true,
            message:
                "Dashboard alert rules updated successfully.",
            data: rows[0],
        });

    } catch (error) {
        return sendOperationalDashboardError(
            res,
            error,
            "updateDashboardAlertRules"
        );
    }
};


// ============================================================
// FETCH GENERAL ALERT DATA
// ============================================================

// ============================================================
// FETCH GENERAL ALERT DATA
// ============================================================

async function fetchDashboardGeneralAlerts(scope, rules) {

    const { roleId, companyId } = scope;

    const courseDays =
        rules.course_completion_days;

    const contractDays =
        rules.contract_lookahead_days;

    const shipInactiveDays =
        rules.ship_inactive_days;

    const query = `

        WITH scoped_crew AS (

            SELECT
                u.user_id,
                u.company_id,
                u.ship_id,
                u.rank,
                u.status,
                u.disembarkation_date

            FROM users u

            WHERE (
                $1::uuid IS NULL
                OR u.company_id = $1::uuid
            )

            AND (
                u.role_id = 4

                OR (
                    u.role_id = 3

                    AND UPPER(
                        TRIM(COALESCE(u.rank, ''))
                    ) IN (
                        'MASTER',
                        'MSTR',
                        'CAPTAIN'
                    )
                )
            )
        ),

        -- ====================================================
        -- ALERT 1: EXPIRED SUBSCRIPTIONS
        -- ====================================================

        expired_companies AS (

            SELECT
                c.company_id,
                expired.latest_expired_at

            FROM company c

            INNER JOIN LATERAL (

                SELECT
                    MAX(cs.end_date) AS latest_expired_at

                FROM company_subscriptions cs

                WHERE cs.company_id = c.company_id

                    AND cs.end_date < CURRENT_DATE

            ) expired

                ON expired.latest_expired_at IS NOT NULL

            WHERE c.is_active IS TRUE

                AND (
                    $1::uuid IS NULL
                    OR c.company_id = $1::uuid
                )

                AND NOT EXISTS (

                    SELECT 1

                    FROM company_subscriptions cs

                    WHERE cs.company_id = c.company_id

                        AND cs.start_date <= CURRENT_DATE

                        AND cs.end_date >= CURRENT_DATE

                        AND LOWER(
                            cs.status::text
                        ) = 'active'
                )
        ),

        -- ====================================================
        -- ALERT 2: UPCOMING SENIOR OFFICER DISEMBARKATION
        -- DYNAMIC CONTRACT LOOKAHEAD
        -- ====================================================

        upcoming_officers AS (

            SELECT
                u.user_id,
                u.disembarkation_date

            FROM scoped_crew u

            WHERE UPPER(
                TRIM(COALESCE(u.rank, ''))
            ) IN (
                'MASTER',
                'MSTR',
                'CAPTAIN',
                'CHIEF OFFICER',
                'CHIEF MATE',
                'C/O',
                'CHIEF ENGINEER',
                'C/E',
                'SECOND ENGINEER',
                '2ND ENGINEER',
                '2/E'
            )

            AND LOWER(
                COALESCE(u.status::text, '')
            ) = 'onboard'

            AND u.ship_id IS NOT NULL

            AND u.disembarkation_date::date

                BETWEEN CURRENT_DATE

                AND CURRENT_DATE + $3::int
        ),

        -- ====================================================
        -- ASSIGNED TRAINING RECORDS
        -- ====================================================

        training_records AS (

            SELECT
                ce.id,
                ce.user_id,
                ce.course_id,
                ce.enrolled_at,
                ce.completed_at,
                u.company_id,
                u.ship_id,

                (
                    ce.completion_status = 'completed'
                ) IS TRUE AS is_completed

            FROM course_enrollments ce

            INNER JOIN scoped_crew u

                ON u.user_id = ce.user_id

            INNER JOIN courses c

                ON c.id = ce.course_id

            WHERE ce.assigned IS TRUE

                AND ce.status IS DISTINCT FROM 'cancelled'

                AND c.deleted_at IS NULL

                AND (
                    c.company_id IS NULL
                    OR c.company_id = u.company_id
                )

                AND (
                    $1::uuid IS NULL

                    OR c.ship_id IS NULL

                    OR EXISTS (

                        SELECT 1

                        FROM ships s

                        WHERE s.ship_id = c.ship_id

                            AND s.company_id = $1::uuid
                    )
                )
        ),

        -- ====================================================
        -- TRAINING SUMMARY PER SHIP
        -- DYNAMIC COURSE COMPLETION DEADLINE
        -- ====================================================

        ship_training AS (

            SELECT
                s.ship_id,
                s.ship_name,
                s.company_id,

                COUNT(t.id)::int AS training_assigned,

                (
                    COUNT(t.id) FILTER (
                        WHERE t.is_completed = TRUE
                    )
                )::int AS training_completed,

                (
                    COUNT(t.id) FILTER (

                        WHERE t.is_completed = FALSE

                            AND t.enrolled_at < NOW()

                                - MAKE_INTERVAL(
                                    days => $2::int
                                )
                    )
                )::int AS overdue_assignments,

                MIN(t.enrolled_at) FILTER (

                    WHERE t.is_completed = FALSE

                        AND t.enrolled_at < NOW()

                            - MAKE_INTERVAL(
                                days => $2::int
                            )

                ) AS oldest_overdue_assignment,

                MAX(
                    GREATEST(
                        t.enrolled_at,
                        t.completed_at
                    )
                ) AS last_training_activity_at

            FROM ships s

            LEFT JOIN training_records t

                ON t.ship_id = s.ship_id

                AND t.company_id = s.company_id

            WHERE (
                $1::uuid IS NULL
                OR s.company_id = $1::uuid
            )

            GROUP BY
                s.ship_id,
                s.ship_name,
                s.company_id
        ),

        -- ====================================================
        -- ALERT 3: OVERDUE TRAINING WITH NO COMPLETIONS
        -- ====================================================

        zero_completion_ships AS (

            SELECT *

            FROM ship_training

            WHERE training_assigned > 0

                AND training_completed = 0

                AND overdue_assignments > 0
        ),

        overdue_affected_crew AS (

            SELECT DISTINCT
                t.user_id

            FROM training_records t

            INNER JOIN zero_completion_ships s

                ON s.ship_id = t.ship_id

                AND s.company_id = t.company_id

            WHERE t.is_completed = FALSE

                AND t.enrolled_at < NOW()

                    - MAKE_INTERVAL(
                        days => $2::int
                    )
        ),

        -- ====================================================
        -- ALERT 4: INACTIVE SHIPS
        -- DYNAMIC SHIP INACTIVITY PERIOD
        -- ====================================================

        inactive_ships AS (

            SELECT *

            FROM ship_training

            WHERE last_training_activity_at IS NOT NULL

                AND last_training_activity_at < NOW()

                    - MAKE_INTERVAL(
                        days => $4::int
                    )
        ),

        inactive_affected_crew AS (

            SELECT DISTINCT
                u.user_id

            FROM scoped_crew u

            INNER JOIN inactive_ships s

                ON s.ship_id = u.ship_id

                AND s.company_id = u.company_id

            WHERE LOWER(
                COALESCE(u.status::text, '')
            ) = 'onboard'
        ),

        -- ====================================================
        -- FULLY READY SEAFARERS
        -- EXISTING READINESS CONDITIONS
        -- ====================================================

        fully_ready AS (

            SELECT DISTINCT
                u.user_id

            FROM scoped_crew u

            INNER JOIN user_competency_matrix m

                ON m.user_id = u.user_id

            WHERE m.readiness_score >= 80

                AND NOT EXISTS (

                    SELECT 1

                    FROM certificates cert

                    WHERE cert.user_id = u.user_id

                        AND (
                            cert.company_id IS NULL

                            OR cert.company_id = u.company_id
                        )

                        AND (
                            cert.expiry_date < CURRENT_DATE

                            OR LOWER(
                                COALESCE(cert.status::text, '')
                            ) IN (
                                'expired',
                                'failed'
                            )
                        )
                )
        ),

        -- ====================================================
        -- ASSESSMENT RECORDS
        -- ====================================================

        assessment_records AS (

            SELECT
                aa.attempt_id,
                aa.user_id,
                aa.assessment_id,
                aa.attempt_number,
                aa.status,
                aa.is_passed,
                aa.reviewed_by,
                aa.submitted_at,
                aa.created_at

            FROM assessment_attempts aa

            INNER JOIN scoped_crew u

                ON u.user_id = aa.user_id

            INNER JOIN assessments a

                ON a.assessment_id = aa.assessment_id

            WHERE a.is_deleted IS NOT TRUE

                AND (
                    a.company_id IS NULL
                    OR a.company_id = u.company_id
                )
        ),

        -- ====================================================
        -- LATEST EVALUATED ATTEMPT PER ASSESSMENT
        -- ====================================================

        latest_attempts AS (

            SELECT DISTINCT ON (
                user_id,
                assessment_id
            )

                user_id,
                assessment_id,
                is_passed,

                COALESCE(
                    submitted_at,
                    created_at
                ) AS attempt_at

            FROM assessment_records

            WHERE status = 'evaluated'

                AND is_passed IS NOT NULL

            ORDER BY
                user_id,
                assessment_id,
                attempt_number DESC NULLS LAST,
                submitted_at DESC NULLS LAST,
                created_at DESC NULLS LAST,
                attempt_id DESC
        ),

        -- ====================================================
        -- ALERT 5: READY SEAFARERS WITH ASSESSMENT FAILURES
        -- ====================================================

        ready_with_failures AS (

            SELECT
                r.user_id,

                MIN(
                    a.attempt_at
                ) AS oldest_failure_at

            FROM fully_ready r

            INNER JOIN latest_attempts a

                ON a.user_id = r.user_id

            WHERE a.is_passed = FALSE

            GROUP BY r.user_id
        ),

        -- ====================================================
        -- ALERT 6: ASSESSMENT RESULTS WITHOUT REVIEWER
        -- ====================================================

        unreviewed_assessments AS (

            SELECT
                attempt_id,
                user_id,

                COALESCE(
                    submitted_at,
                    created_at
                ) AS attempt_at

            FROM assessment_records

            WHERE status = 'evaluated'

                AND reviewed_by IS NULL
        ),

        -- ====================================================
        -- ALERT 7: ONBOARD SEAFARERS WITHOUT A SHIP
        -- ====================================================

        onboard_without_ship AS (

            SELECT DISTINCT
                u.user_id,
                u.company_id

            FROM scoped_crew u

            WHERE LOWER(
                TRIM(
                    COALESCE(u.status::text, '')
                )
            ) = 'onboard'

                AND u.ship_id IS NULL
        )

        -- ====================================================
        -- FINAL AGGREGATED RESULTS
        -- ====================================================

        SELECT

            -- Total population within scope

            (
                SELECT COUNT(DISTINCT user_id)::int

                FROM scoped_crew

            ) AS total_seafarers,

            -- ================================================
            -- EXPIRED SUBSCRIPTIONS
            -- ================================================

            (
                SELECT COUNT(*)::int

                FROM expired_companies

            ) AS expired_company_count,

            (
                SELECT COUNT(DISTINCT u.user_id)::int

                FROM scoped_crew u

                INNER JOIN expired_companies c

                    ON c.company_id = u.company_id

            ) AS expired_company_crew,

            (
                SELECT MAX(

                    CURRENT_DATE - latest_expired_at::date

                )::int

                FROM expired_companies

            ) AS expired_subscription_days,

            -- ================================================
            -- UPCOMING OFFICERS
            -- ================================================

            (
                SELECT COUNT(DISTINCT user_id)::int

                FROM upcoming_officers

            ) AS upcoming_officer_count,

            (
                SELECT MIN(

                    disembarkation_date::date - CURRENT_DATE

                )::int

                FROM upcoming_officers

            ) AS nearest_disembarkation_days,

            -- ================================================
            -- OVERDUE TRAINING
            -- ================================================

            (
                SELECT COUNT(*)::int

                FROM zero_completion_ships

            ) AS zero_completion_ship_count,

            (
                SELECT COALESCE(

                    SUM(overdue_assignments),

                    0

                )::int

                FROM zero_completion_ships

            ) AS zero_completion_assignments,

            (
                SELECT COUNT(*)::int

                FROM overdue_affected_crew

            ) AS overdue_crew_count,

            (
                SELECT FLOOR(

                    EXTRACT(

                        EPOCH FROM (

                            NOW()

                            - MIN(oldest_overdue_assignment)

                            - MAKE_INTERVAL(days => $2::int)
                        )

                    ) / 86400

                )::int

                FROM zero_completion_ships

            ) AS oldest_training_overdue_days,

            (
                SELECT COALESCE(

                    JSONB_AGG(

                        TO_JSONB(s)

                        ORDER BY s.overdue_assignments DESC

                    ),

                    '[]'::jsonb
                )

                FROM zero_completion_ships s

            ) AS overdue_ships,

            -- ================================================
            -- INACTIVE SHIPS
            -- ================================================

            (
                SELECT COUNT(*)::int

                FROM inactive_ships

            ) AS inactive_ship_count,

            (
                SELECT COUNT(*)::int

                FROM inactive_affected_crew

            ) AS inactive_crew_count,

            (
                SELECT FLOOR(

                    EXTRACT(

                        EPOCH FROM (

                            NOW()

                            - MIN(last_training_activity_at)

                            - MAKE_INTERVAL(days => $4::int)
                        )

                    ) / 86400

                )::int

                FROM inactive_ships

            ) AS oldest_ship_overdue_days,

            (
                SELECT COALESCE(

                    JSONB_AGG(

                        TO_JSONB(s)

                        ORDER BY s.last_training_activity_at ASC

                    ),

                    '[]'::jsonb
                )

                FROM inactive_ships s

            ) AS inactive_ships,

            -- ================================================
            -- FULLY READY SEAFARERS WITH FAILURES
            -- ================================================

            (
                SELECT COUNT(*)::int

                FROM fully_ready

            ) AS fully_ready_count,

            (
                SELECT COUNT(*)::int

                FROM ready_with_failures

            ) AS ready_failed_assessment_count,

            (
                SELECT FLOOR(

                    EXTRACT(

                        EPOCH FROM (

                            NOW() - MIN(oldest_failure_at)
                        )

                    ) / 86400

                )::int

                FROM ready_with_failures

            ) AS oldest_failed_assessment_days,

            -- ================================================
            -- ASSESSMENTS WITHOUT REVIEWER
            -- ================================================

            (
                SELECT COUNT(*)::int

                FROM unreviewed_assessments

            ) AS unreviewed_assessment_count,

            (
                SELECT COUNT(DISTINCT user_id)::int

                FROM unreviewed_assessments

            ) AS unreviewed_crew_count,

            (
                SELECT FLOOR(

                    EXTRACT(

                        EPOCH FROM (

                            NOW() - MIN(attempt_at)
                        )

                    ) / 86400

                )::int

                FROM unreviewed_assessments

            ) AS oldest_unreviewed_days,

            -- ================================================
            -- ONBOARD SEAFARERS WITHOUT A SHIP
            -- ================================================

            (
                SELECT COUNT(DISTINCT user_id)::int

                FROM onboard_without_ship

            ) AS onboard_without_ship_count

    `;

    // ========================================================
    // EXECUTE QUERY WITH SAVED RULE CONFIGURATION
    // ========================================================

    const { rows } = await db.query(query, [
        companyId,          // $1
        courseDays,         // $2
        contractDays,       // $3
        shipInactiveDays,   // $4
    ]);

    const data = rows[0];

    const totalSeafarers =
        Number(data.total_seafarers ?? 0);

    const onboardWithoutShipCount =
        Number(data.onboard_without_ship_count ?? 0);

    // ========================================================
    // BUILD GENERAL ALERTS
    // ========================================================

    const alerts = [

        // ====================================================
        // ALERT 1: EXPIRED SUBSCRIPTIONS
        // ====================================================

        {
            key: "expired_subscriptions",

            title:
                roleId === 1

                    ? `${data.expired_company_count} companies still active after subscription expiry`

                    : "Your company subscription has expired",

            description:
                `${data.expired_company_crew} seafarers belong to the affected companies.`,

            count:
                data.expired_company_count,

            severity: "critical",

            unit: "companies",

            priority: buildDashboardAlertPriority(
                "expired_subscriptions",
                data.expired_subscription_days,
                data.expired_company_crew,
                totalSeafarers
            ),
        },

        // ====================================================
        // ALERT 2: UPCOMING SENIOR OFFICER DISEMBARKATION
        // ====================================================

        {
            key: "upcoming_officer_disembarkation",

            title:
                `${data.upcoming_officer_count} senior officers scheduled to disembark within ${contractDays} days`,

            description:
                "Masters, chief officers, chief engineers and second engineers. Relief arrangements are not currently tracked.",

            count:
                data.upcoming_officer_count,

            severity: "high",

            unit: "seafarers",

            priority: buildDashboardAlertPriority(
                "upcoming_officer_disembarkation",
                data.nearest_disembarkation_days,
                data.upcoming_officer_count,
                totalSeafarers
            ),
        },

        // ====================================================
        // ALERT 3: SHIPS WITH OVERDUE TRAINING
        // ====================================================

        {
            key: "ships_no_training_completion",

            title:
                `${data.zero_completion_ship_count} ships with overdue assigned training and none completed`,

            description:
                `${data.zero_completion_assignments} assigned training courses remain incomplete after the allowed ${courseDays}-day completion period.`,

            count:
                data.zero_completion_ship_count,

            severity: "high",

            unit: "ships",

            ships:
                data.overdue_ships ?? [],

            priority: buildDashboardAlertPriority(
                "ships_no_training_completion",
                data.oldest_training_overdue_days,
                data.overdue_crew_count,
                totalSeafarers
            ),
        },

        // ====================================================
        // ALERT 4: INACTIVE SHIPS
        // ====================================================

        {
            key: "ships_training_inactive",

            title:
                `${data.inactive_ship_count} ships with no recorded training activity for over ${shipInactiveDays} days`,

            description:
                "Based on the latest recorded training enrollment or completion date.",

            count:
                data.inactive_ship_count,

            severity: "high",

            unit: "ships",

            ships:
                data.inactive_ships ?? [],

            priority: buildDashboardAlertPriority(
                "ships_training_inactive",
                data.oldest_ship_overdue_days,
                data.inactive_crew_count,
                totalSeafarers
            ),
        },

        // ====================================================
        // ALERT 5: READY SEAFARERS WITH ASSESSMENT FAILURES
        // ====================================================

        {
            key: "ready_seafarers_failed_assessment",

            title:
                `${data.ready_failed_assessment_count} of ${data.fully_ready_count} fully ready seafarers have unresolved assessment failures`,

            description:
                "Based on the latest evaluated attempt for each assessment.",

            count:
                data.ready_failed_assessment_count,

            severity: "critical",

            unit: "seafarers",

            priority: buildDashboardAlertPriority(
                "ready_seafarers_failed_assessment",
                data.oldest_failed_assessment_days,
                data.ready_failed_assessment_count,
                totalSeafarers
            ),
        },

        // ====================================================
        // ALERT 6: ASSESSMENTS WITHOUT REVIEWER
        // ====================================================

        {
            key: "assessments_without_reviewer",

            title:
                `${data.unreviewed_assessment_count} assessment results without a recorded reviewer`,

            description:
                "Evaluated assessment results where no reviewer is recorded. Formal officer sign-off is not verified by this field.",

            count:
                data.unreviewed_assessment_count,

            severity: "high",

            unit: "assessment_results",

            priority: buildDashboardAlertPriority(
                "assessments_without_reviewer",
                data.oldest_unreviewed_days,
                data.unreviewed_crew_count,
                totalSeafarers
            ),
        },

        // ====================================================
        // ALERT 7: ONBOARD SEAFARERS WITHOUT A SHIP
        // ====================================================

        {
            key: "onboard_without_ship",

            title:
                `${onboardWithoutShipCount} seafarers marked onboard with no ship recorded`,

            description:
                "They are missing from every ship's readiness figures.",

            count:
                onboardWithoutShipCount,

            severity: "medium",

            unit: "seafarers",

            priority: buildDashboardAlertPriority(
                "onboard_without_ship",
                null,
                onboardWithoutShipCount,
                totalSeafarers
            ),
        },

    ];

    // ========================================================
    // ONLY RETURN ACTIVE ALERT CATEGORIES
    // ========================================================

    const activeAlerts = alerts.filter(
        (alert) => Number(alert.count) > 0
    );

    // ========================================================
    // RETURN GENERAL ALERTS
    // ========================================================

    return {

        scope:
            serializeDashboardScope(scope),

        rules: {

            course_completion_days:
                courseDays,

            contract_lookahead_days:
                contractDays,

            ship_inactive_days:
                shipInactiveDays,
        },

        total_seafarers:
            totalSeafarers,

        total_alerts:
            activeAlerts.length,

        alerts:
            activeAlerts,

        generated_at:
            new Date().toISOString(),
    };
}

// ============================================================
// GET GENERAL ALERTS
// ============================================================

export const getGeneralAlerts = async (req, res) => {
    try {
        const scope =
            getOperationalDashboardScope(req);

        const rules =
            await loadDashboardAlertRules();

        const data =
            await fetchDashboardGeneralAlerts(
                scope,
                rules
            );

        return res.status(200).json({
            success: true,
            data,
        });

    } catch (error) {
        return sendOperationalDashboardError(
            res,
            error,
            "getGeneralAlerts"
        );
    }
};


// ============================================================
// GET DASHBOARD ALERT RANKINGS
// ============================================================

export const getDashboardAlertRankings = async (req, res) => {
    try {
        const scope =
            getOperationalDashboardScope(req);

        // Use the same saved rules for this calculation.
        const rules =
            await loadDashboardAlertRules();

        // Fetch actual operational data in parallel.
        const [
            generalAlertsData,
            criticalIncidentsData,
        ] = await Promise.all([
            fetchDashboardGeneralAlerts(
                scope,
                rules
            ),

            fetchDashboardCriticalIncidents(
                scope
            ),
        ]);

        const rankedAlerts = [];

        // ====================================================
        // CRITICAL INCIDENT CATEGORY
        // ====================================================

        if (criticalIncidentsData.total_count > 0) {
            const count =
                criticalIncidentsData.total_count;

            const priority =
                criticalIncidentsData.priority;

            rankedAlerts.push({
                key: "critical_incidents",

                category: "exceptions",

                title:
                    `${count} critical ${
                        count === 1
                            ? "incident"
                            : "incidents"
                    } still open with no training requested`,

                count,

                unit: "incidents",

                ...priority,

                reach_basis:
                    criticalIncidentsData.reach_basis,
            });
        }

        // ====================================================
        // GENERAL ALERT CATEGORIES
        // ====================================================

        for (const alert of generalAlertsData.alerts) {
            let category = "exceptions";

            if (
                alert.key ===
                "ships_training_inactive"
            ) {
                category = "failed_syncs";
            }

            if (
                alert.key ===
                "ships_no_training_completion"
            ) {
                category = "overdue_training";
            }

            rankedAlerts.push({
                key: alert.key,

                category,

                title: alert.title,

                description: alert.description,

                count: Number(alert.count ?? 0),

                unit: alert.unit,

                ...alert.priority,
            });
        }

        // ====================================================
        // SORT BY PRIORITY
        //
        // Highest total score first.
        // Tie-breakers:
        // 1. Severity
        // 2. Urgency
        // 3. Stable alert key
        //
        // Alerts with unavailable scores appear last.
        // ====================================================

        rankedAlerts.sort((a, b) => {
            const scoreDifference =
                (b.score ?? -1) -
                (a.score ?? -1);

            if (scoreDifference !== 0) {
                return scoreDifference;
            }

            const severityDifference =
                (b.severity ?? -1) -
                (a.severity ?? -1);

            if (severityDifference !== 0) {
                return severityDifference;
            }

            const urgencyDifference =
                (b.urgency ?? -1) -
                (a.urgency ?? -1);

            if (urgencyDifference !== 0) {
                return urgencyDifference;
            }

            return a.key.localeCompare(b.key);
        });

        // Assign ranking position.
        const rankings = rankedAlerts.map(
            (alert, index) => ({
                rank:
                    alert.score === null
                        ? null
                        : index + 1,

                ...alert,
            })
        );

        // ====================================================
        // FILTER COUNTS
        //
        // Each category represents one operational issue.
        // ====================================================

        const filterCounts = {
            everything: rankings.length,

            exceptions: rankings.filter(
                (alert) =>
                    alert.category === "exceptions"
            ).length,

            failed_syncs: rankings.filter(
                (alert) =>
                    alert.category === "failed_syncs"
            ).length,

            overdue_training: rankings.filter(
                (alert) =>
                    alert.category === "overdue_training"
            ).length,
        };

        // ====================================================
        // RESPONSE
        // ====================================================

        return res.status(200).json({
            success: true,

            data: {
                scope:
                    serializeDashboardScope(scope),

                rules: {
                    id: rules.id,

                    course_completion_days:
                        rules.course_completion_days,

                    contract_lookahead_days:
                        rules.contract_lookahead_days,

                    ship_inactive_days:
                        rules.ship_inactive_days,

                    updated_by:
                        rules.updated_by,

                    updated_at:
                        rules.updated_at,

                    can_edit:
                        scope.roleId === 1,
                },

                allowed_rule_options:
                    DASHBOARD_ALERT_RULE_OPTIONS,

                scoring: {
                    max_severity: 50,
                    max_urgency: 30,
                    max_reach: 20,
                    max_score: 100,
                },

                total_seafarers:
                    generalAlertsData.total_seafarers,

                total_alerts:
                    rankings.length,

                filter_counts:
                    filterCounts,

                highest_priority_alert:
                    rankings.find(
                        (alert) => alert.score !== null
                    ) ?? null,

                rankings,

                generated_at:
                    new Date().toISOString(),
            },
        });

    } catch (error) {
        return sendOperationalDashboardError(
            res,
            error,
            "getDashboardAlertRankings"
        );
    }
};