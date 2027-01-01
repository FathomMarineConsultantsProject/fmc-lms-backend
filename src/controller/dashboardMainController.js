import { db } from "../db.js";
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
// GET GENERAL ALERTS
// GET /api/dashboard/general-alerts
// ============================================================

export async function getGeneralAlerts(req, res) {
  try {
    const { roleId, companyId } =
      getOperationalDashboardScope(req);

    const query = `
      ${OPERATIONAL_DASHBOARD_CTE},

      expired_companies AS (

        SELECT
          c.company_id,
          c.company_name

        FROM scoped_companies c

        WHERE c.is_active = TRUE

          AND EXISTS (

            SELECT 1

            FROM company_subscriptions cs

            WHERE cs.company_id = c.company_id

              AND cs.end_date < CURRENT_DATE

          )

          AND NOT EXISTS (

            SELECT 1

            FROM company_subscriptions cs

            WHERE cs.company_id = c.company_id

              AND cs.start_date <= CURRENT_DATE

              AND cs.end_date >= CURRENT_DATE

              AND LOWER(cs.status) = 'active'

          )

      ),

      upcoming_officers AS (

        SELECT *

        FROM scoped_crew

        WHERE UPPER(
          TRIM(COALESCE(rank, ''))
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
          COALESCE(status, '')
        ) = 'onboard'

        AND ship_id IS NOT NULL

        AND disembarkation_date::date
          BETWEEN CURRENT_DATE

          AND CURRENT_DATE + 30

      ),

      zero_completion_ships AS (

        SELECT *

        FROM ship_training_summary

        WHERE training_assigned > 0

          AND training_completed = 0

      ),

      inactive_ships AS (

        SELECT *

        FROM ship_training_summary

        WHERE last_training_activity_at

          < NOW() - INTERVAL '45 days'

      ),

      ready_with_failed_assessments AS (

        SELECT DISTINCT

          r.user_id

        FROM classified_readiness r

        INNER JOIN latest_evaluated_attempts aa

          ON aa.user_id = r.user_id

        WHERE r.readiness_status = 'ready'

          AND aa.is_passed = FALSE

      ),

      unreviewed_assessments AS (

        SELECT *

        FROM assessment_facts

        WHERE status = 'evaluated'

          AND reviewed_by IS NULL

      )

      SELECT

        (
          SELECT COUNT(*)::int
          FROM expired_companies
        ) AS expired_company_count,

        (
          SELECT COUNT(*)::int

          FROM scoped_crew u

          INNER JOIN expired_companies c

            ON c.company_id = u.company_id

        ) AS expired_company_crew,

        (
          SELECT COUNT(*)::int
          FROM upcoming_officers
        ) AS upcoming_officer_count,

        (
          SELECT COUNT(*)::int
          FROM zero_completion_ships
        ) AS zero_completion_ship_count,

        (
          SELECT COALESCE(
            SUM(training_assigned),
            0
          )::int

          FROM zero_completion_ships

        ) AS zero_completion_assignments,

        (
          SELECT COUNT(*)::int
          FROM inactive_ships
        ) AS inactive_ship_count,

        (
          SELECT COUNT(*)::int

          FROM classified_readiness

          WHERE readiness_status = 'ready'

        ) AS fully_ready_count,

        (
          SELECT COUNT(*)::int

          FROM ready_with_failed_assessments

        ) AS ready_failed_assessment_count,

        (
          SELECT COUNT(*)::int

          FROM unreviewed_assessments

        ) AS unreviewed_assessment_count

    `;

    const result = await db.query(query, [
      companyId,
    ]);

    const data = result.rows[0];

    const alerts = [

      {
        key: "expired_subscriptions",

        title:
          roleId === 1
            ? `${data.expired_company_count} companies still active after subscription expiry`
            : "Your company subscription has expired",

        description:
          `${data.expired_company_crew} seafarers belong to the affected companies.`,

        count: data.expired_company_count,

        severity: "critical",

        unit: "companies",
      },

      {
        key: "upcoming_officer_disembarkation",

        title:
          `${data.upcoming_officer_count} senior officers scheduled to disembark within 30 days`,

        description:
          "Masters, chief officers, chief engineers and second engineers. Relief arrangements are not currently tracked.",

        count: data.upcoming_officer_count,

        severity: "high",

        unit: "seafarers",
      },

      {
        key: "ships_no_training_completion",

        title:
          `${data.zero_completion_ship_count} ships with training assigned and none completed`,

        description:
          `${data.zero_completion_assignments} assigned training courses have no recorded completion.`,

        count: data.zero_completion_ship_count,

        severity: "high",

        unit: "ships",
      },

      {
        key: "ships_training_inactive",

        title:
          `${data.inactive_ship_count} ships with no recorded training activity for over 45 days`,

        description:
          "Based on the latest recorded training enrollment or completion date.",

        count: data.inactive_ship_count,

        severity: "high",

        unit: "ships",
      },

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
      },

      {
        key: "assessments_without_reviewer",

        title:
          `${data.unreviewed_assessment_count} assessment results without a recorded reviewer`,

        description:
          "Evaluated assessment results where no reviewer is recorded. This does not establish that a formal officer sign-off is missing.",

        count:
          data.unreviewed_assessment_count,

        severity: "high",

        unit: "assessment_results",
      },

    ];

    const activeAlerts = alerts.filter(
      (alert) => Number(alert.count) > 0
    );

    return res.status(200).json({
      success: true,

      data: {
        scope: {
          role_id: roleId,
          company_id: companyId,
          all_companies: roleId === 1,
        },

        total_alerts: activeAlerts.length,

        alerts: activeAlerts,

        generated_at: new Date().toISOString(),
      },
    });

  } catch (error) {
    return sendOperationalDashboardError(
      res,
      error,
      "getGeneralAlerts"
    );
  }
}

// ============================================================
// GET LATEST TRAINING
// GET /api/dashboard/latest-training
// ============================================================

export async function getLatestDashboardTraining(
  req,
  res
) {
  try {
    const { roleId, companyId } =
      getOperationalDashboardScope(req);

    const query = `
      ${OPERATIONAL_DASHBOARD_CTE}

      SELECT

        (
          SELECT COUNT(*)::int

          FROM scoped_courses

        ) AS total_courses,

        COALESCE(

          (

            SELECT jsonb_agg(

              to_jsonb(latest)

              ORDER BY

                latest.created_at DESC NULLS LAST,

                latest.id DESC

            )

            FROM (

              SELECT

                c.id,
                c.title,
                c.department,
                c.status,
                c.company_id,
                c.ship_id,
                c.created_at,

                COUNT(cc.id)::int
                  AS contents_count

              FROM scoped_courses c

              LEFT JOIN course_contents cc

                ON cc.course_id = c.id

              GROUP BY

                c.id,
                c.title,
                c.department,
                c.status,
                c.company_id,
                c.ship_id,
                c.created_at

              ORDER BY

                c.created_at DESC NULLS LAST,

                c.id DESC

              LIMIT 5

            ) latest

          ),

          '[]'::jsonb

        ) AS courses

    `;

    const result = await db.query(query, [
      companyId,
    ]);

    return res.status(200).json({
      success: true,

      data: {
        scope: {
          role_id: roleId,
          company_id: companyId,
          all_companies: roleId === 1,
        },

        total_courses:
          result.rows[0].total_courses,

        latest_courses:
          result.rows[0].courses,
      },
    });

  } catch (error) {
    return sendOperationalDashboardError(
      res,
      error,
      "getLatestDashboardTraining"
    );
  }
}


// ============================================================
// GET FLEET IN NUMBERS
// GET /api/dashboard/fleet-in-numbers
// ============================================================

export async function getFleetInNumbers(req, res) {
  try {
    const { roleId, companyId } =
      getOperationalDashboardScope(req);

    // All column names below are generated from
    // the fixed server-side competency list.

    const competencyQueries =
      DASHBOARD_COMPETENCY_DOMAINS.map(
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

    const query = `

      ${OPERATIONAL_DASHBOARD_CTE},

      readiness_summary AS (

        SELECT

          COUNT(*)::int
            AS total_seafarers,

          COUNT(*) FILTER (

            WHERE readiness_status = 'ready'

          )::int AS fully_ready,

          COUNT(*) FILTER (

            WHERE readiness_status =
              'conditionally_ready'

          )::int AS conditionally_ready,

          COUNT(*) FILTER (

            WHERE readiness_status =
              'not_ready'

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

      training_summary AS (

        SELECT

          COUNT(*)::int
            AS total_assigned,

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

          )::float8
            AS completion_percentage

        FROM training_facts

      ),

      recent_learning_users AS (

        SELECT DISTINCT user_id

        FROM training_facts

        WHERE is_completed = TRUE

          AND completed_at >=

            NOW() - INTERVAL '30 days'

        UNION

        SELECT DISTINCT user_id

        FROM assessment_facts

        WHERE status IN (
          'submitted',
          'evaluated'
        )

          AND submitted_at >=

            NOW() - INTERVAL '30 days'

      ),

      learning_summary AS (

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

          ) AS total_assessments,

          COALESCE(

            ROUND(

              (
                SELECT COUNT(*)

                FROM recent_learning_users

              )::numeric

              /

              NULLIF(

                (
                  SELECT COUNT(*)

                  FROM scoped_crew

                ),

                0

              )

              * 100,

              2

            ),

            0

          )::float8 AS active_percentage

      ),

      competency_gaps AS (

        ${competencyQueries}

      ),

      vessel_readiness_summary AS (

        SELECT

          s.ship_id,
          s.ship_name,
          s.company_id,
          s.company_name,

          COUNT(u.user_id)::int
            AS total_crew,

          COUNT(u.user_id) FILTER (

            WHERE u.readiness_score
              IS NOT NULL

          )::int AS assessed_crew,

          COALESCE(

            ROUND(

              AVG(
                u.readiness_score
              )::numeric,

              1

            ),

            0

          )::float8 AS readiness_percentage

        FROM scoped_ships s

        LEFT JOIN classified_readiness u

          ON u.ship_id = s.ship_id

          AND u.company_id

            IS NOT DISTINCT FROM s.company_id

        GROUP BY

          s.ship_id,
          s.ship_name,
          s.company_id,
          s.company_name

      ),

      top_ready_vessels AS (

        SELECT *

        FROM vessel_readiness_summary

        ORDER BY

          readiness_percentage DESC,

          assessed_crew DESC,

          ship_name ASC,

          ship_id ASC

        LIMIT 6

      )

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

            SELECT to_jsonb(l)

            FROM learning_summary l

          )

        ) AS kpis,

        COALESCE(

          (

            SELECT jsonb_agg(

              to_jsonb(s)

              ORDER BY

                s.completion_percentage DESC,

                s.ship_name ASC,

                s.ship_id ASC

            )

            FROM ship_training_summary s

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

            FROM top_ready_vessels v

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
            "Existing competency matrix readiness score and certificate hard stops",

          active_learners:
            "Recorded training completions or assessment submissions in the last 30 days",

          historical_ship_attribution:
            "Current recorded user ship association",
        },

        generated_at: new Date().toISOString(),
      },
    });

  } catch (error) {
    return sendOperationalDashboardError(
      res,
      error,
      "getFleetInNumbers"
    );
  }
}


// ============================================================
// GET TOP FOUR DASHBOARD KPIs
// GET /api/dashboard/kpis
// ============================================================

export async function getDashboardKPIs(req, res) {
    try {
        const { roleId, companyId } =
            getOperationalDashboardScope(req);

        const query = `

            ${OPERATIONAL_DASHBOARD_CTE},

            ${DASHBOARD_OPEN_INCIDENTS_CTE},

            -- ================================================
            -- KPI 1 - OPEN INCIDENTS
            -- ================================================

            incident_summary AS (
                SELECT
                    COUNT(*)::int
                        AS open_incidents,

                    COUNT(*) FILTER (
                        WHERE has_training_request = FALSE
                    )::int
                        AS incidents_without_training

                FROM dashboard_open_incidents
            ),

            -- ================================================
            -- KPI 2 - TRAINING PENDING
            -- ================================================

            training_summary AS (
                SELECT

                    COUNT(DISTINCT user_id) FILTER (
                        WHERE is_completed = FALSE
                    )::int
                        AS training_pending,

                    COUNT(DISTINCT user_id)::int
                        AS learners_with_assigned_training

                FROM training_facts
            ),

            -- ================================================
            -- KPI 3 - ACTIVE MODULES
            -- ================================================

            module_summary AS (
                SELECT

                    COUNT(*) FILTER (
                        WHERE LOWER(
                            TRIM(
                                COALESCE(status::text, '')
                            )
                        ) IN (
                            'active',
                            'published'
                        )
                    )::int
                        AS active_modules,

                    COUNT(*) FILTER (
                        WHERE LOWER(
                            TRIM(
                                COALESCE(status::text, '')
                            )
                        ) = 'draft'
                    )::int
                        AS draft_modules

                FROM scoped_courses
            ),

            -- ================================================
            -- KPI 4 - FLEET READINESS INFORMATION
            -- ================================================

            readiness_summary AS (
                SELECT

                    COUNT(*) FILTER (
                        WHERE readiness_status = 'ready'
                    )::int
                        AS fully_ready_seafarers

                FROM classified_readiness
            )

            -- ================================================
            -- FINAL RESPONSE
            -- ================================================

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

        const row = result.rows[0];

        return res.status(200).json({
            success: true,

            data: {
                open_incidents:
                    row.open_incidents,

                incidents_without_training:
                    row.incidents_without_training,

                training_pending:
                    row.training_pending,

                learners_with_assigned_training:
                    row.learners_with_assigned_training,

                active_modules:
                    row.active_modules,

                draft_modules:
                    row.draft_modules,

                fleet_compliance:
                    row.fleet_compliance,

                fully_ready_seafarers:
                    row.fully_ready_seafarers,
            },
        });

    } catch (error) {
        return sendOperationalDashboardError(
            res,
            error,
            "getDashboardKPIs"
        );
    }
}

// ============================================================
// GET CRITICAL INCIDENTS WITHOUT TRAINING REQUESTS
// GET /api/dashboard/critical-incidents
// ============================================================

export async function getCriticalIncidents(req, res) {
    try {
        const { roleId, companyId } =
            getOperationalDashboardScope(req);

        const query = `

            WITH

            ${DASHBOARD_OPEN_INCIDENTS_CTE},

            -- ================================================
            -- CRITICAL INCIDENTS WITHOUT TRAINING
            -- ================================================

            critical_incidents AS (
                SELECT
                    incident_id,
                    title,
                    severity,
                    status,
                    occurred_at,
                    created_at,
                    company_id,
                    company_name,
                    ship_id,
                    ship_name

                FROM dashboard_open_incidents

                WHERE LOWER(
                    TRIM(
                        COALESCE(severity::text, '')
                    )
                ) = 'critical'

                AND has_training_request = FALSE
            )

            -- ================================================
            -- FINAL RESPONSE
            -- ================================================

            SELECT

                COUNT(*)::int AS total_count,

                MIN(
                    COALESCE(
                        occurred_at,
                        created_at
                    )
                ) AS oldest_incident_at,

                COALESCE(
                    jsonb_agg(

                        to_jsonb(ci)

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

                total_count:
                    row.total_count,

                oldest_incident_at:
                    row.oldest_incident_at,

                incidents:
                    row.incidents,
            },
        });

    } catch (error) {
        return sendOperationalDashboardError(
            res,
            error,
            "getCriticalIncidents"
        );
    }
}