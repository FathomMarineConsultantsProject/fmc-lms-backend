import { db } from "../db.js";
import { departmentOf } from "../utils/rankGroups.js";

const SEAMILES_TIERS = [
    {
        tier_id: 1,
        name: "The Explorer / The Curious Mind",
        min_seamiles: 0,
    },
    {
        tier_id: 2,
        name: "The Navigator of Knowledge",
        min_seamiles: 10,
    },
    {
        tier_id: 3,
        name: "The Specialist / Operations Expertise",
        min_seamiles: 25,
    },
    {
        tier_id: 4,
        name: "The Expert / Trouble Shooter / Fire Fighter",
        min_seamiles: 50,
    },
    {
        tier_id: 5,
        name: "The Master Commander with a Curious Mind",
        min_seamiles: 100,
    },
];
// ======================================================
// SEAMILES CONTROLLER
// ======================================================

// +0.5 SeaMiles when training/course is completed
export const awardTrainingSeaMiles = async (
  client,
  userId,
  courseId
) => {
  const result = await client.query(
    `
    SELECT
      c.company_id,
      c.ship_id
    FROM courses c
    INNER JOIN course_completion_history cch
      ON cch.course_id = c.id
    WHERE cch.user_id = $1
      AND cch.course_id = $2
      AND c.deleted_at IS NULL
    LIMIT 1
    `,
    [userId, courseId]
  );

  if (!result.rowCount) {
    return;
  }

  const { company_id, ship_id } = result.rows[0];

  await client.query(
    `
    INSERT INTO seamiles_ledger (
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
      0.50,
      $4,
      'COURSE'
    )
    ON CONFLICT DO NOTHING
    `,
    [
      userId,
      company_id,
      ship_id,
      String(courseId),
    ]
  );
};


// +0.5 SeaMiles when linked assessment is passed
export const awardAssessmentSeaMiles = async (
  client,
  userId,
  assessmentId
) => {
  // Get assessment + linked training
  const assessmentResult = await client.query(
    `
    SELECT
      a.assessment_id,
      a.training_id,
      a.company_id,
      a.ship_id
    FROM assessments a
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

  // Standalone assessment = NO SeaMiles
  if (!assessment.training_id) {
    return;
  }

  // Training must be completed
  const completionResult = await client.query(
    `
    SELECT 1
    FROM course_completion_history
    WHERE user_id = $1
      AND course_id = $2
    LIMIT 1
    `,
    [userId, assessment.training_id]
  );

  if (!completionResult.rowCount) {
    return;
  }

  await client.query(
    `
    INSERT INTO seamiles_ledger (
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
      0.50,
      $4,
      'ASSESSMENT'
    )
    ON CONFLICT DO NOTHING
    `,
    [
      userId,
      assessment.company_id,
      assessment.ship_id,
      String(assessmentId),
    ]
  );
};


// +1 SeaMile when certificate is generated
export const awardCertificateSeaMiles = async (
  client,
  userId,
  certificateId
) => {
  const certificateResult = await client.query(
    `
    SELECT
      certificate_id,
      company_id,
      ship_id,
      course_id,
      assessment_id,
      issue_date
    FROM certificates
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

  // Certificate must actually be issued
  if (!certificate.issue_date) {
    return;
  }

  await client.query(
    `
    INSERT INTO seamiles_ledger (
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
      1.00,
      $4,
      'CERTIFICATE',
      $5
    )
    ON CONFLICT DO NOTHING
    `,
    [
      userId,
      certificate.company_id,
      certificate.ship_id,
      String(certificateId),
      JSON.stringify({
        course_id: certificate.course_id,
        assessment_id: certificate.assessment_id,
      }),
    ]
  );
};

export const awardAIUsageSeaMiles = async (client, userId) => {
  const userResult = await client.query(
    `
    SELECT
      company_id,
      ship_id
    FROM users
    WHERE user_id = $1
    LIMIT 1
    `,
    [userId]
  );

  if (!userResult.rowCount) {
    return;
  }

  const { company_id, ship_id } = userResult.rows[0];

  await client.query(
    `
    INSERT INTO seamiles_ledger (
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
      -1.00,
      'AI_USAGE',
      $4
    )
    `,
    [
      userId,
      company_id,
      ship_id,
      JSON.stringify({
        action: "chatbot_query"
      })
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