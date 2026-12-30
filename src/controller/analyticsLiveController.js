// ============================================================
// ANALYTICS LIVE MARINE DASHBOARD
// ============================================================
// Read-only endpoints behind the /analytics page.
//
// Mounted at /api/analytics-live (roles 1 and 2 only).
//   GET /                -> every section in one call (each section is
//                           independent: one failure does not break the rest)
//   GET /:section        -> a single section
//
// Filters (query string, same as /api/analytics): companyId, shipId,
// dateFrom, dateTo. Company admins are locked to their own company.
//
// Everything is calculated from the live database. Nothing is invented:
// when a figure has no data source it is returned as null so the UI can
// leave it out.
// ============================================================

import { db } from "../db.js";
import {
  fmiScope,
  fmiSendError,
  fmiError,
  fmiCombinedCte,
  fmiMatrixCombinedCte,
  fmiMatrixDomainValuesSql,
} from "./analyticsController.js";
import { PILLARS, PILLAR_REQUIRED, TRAINING_TARGET } from "../config/pillarConfig.js";
import { rankGroup, departmentOf, RANK_GROUPS } from "../utils/rankGroups.js";
import { SEAMILES_TIERS } from "./seamilesController.js";
// ------------------------------------------------------------
// helpers
// ------------------------------------------------------------

// ============================================================
// SELECT ANALYTICS DATA SOURCE
// ============================================================

const getPillarCombinedCte = (scope) => {

  return scope?.matrixPillars === true

    ? fmiMatrixCombinedCte

    : fmiCombinedCte;

};
const pct = (n, d, digits = 1) =>
  d > 0 ? Number(((100 * n) / d).toFixed(digits)) : null;

const round = (v, digits = 1) =>
  v == null || !Number.isFinite(Number(v)) ? null : Number(Number(v).toFixed(digits));

const avg = (list) => {
  const v = list.filter((x) => x != null && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};

// Date filters (dateFrom/dateTo) belong to period-based sections only.
const withoutDates = (scope) => {
  const params = [...scope.params];
  params[5] = null;
  params[6] = null;
  return params;
};

const isoDate = (d) => d.toISOString().slice(0, 10);

function monthEnds(count) {
  // Last `count` month-ends including today for the current month.
  const now = new Date();
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    if (i === 0) {
      out.push(isoDate(now));
    } else {
      out.push(isoDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i + 1, 0))));
    }
  }
  return out;
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthLabel = (iso) => MONTH_NAMES[Number(iso.slice(5, 7)) - 1];

// Totals used to derive the five pillar scores, per group.
const PILLAR_SUMS = (alias = "p") => `
  COUNT(${alias}.user_id)::int AS crew,

  COALESCE(
    SUM(${alias}.training_eligible), 0
  )::int AS training_eligible,

  COALESCE(
    SUM(${alias}.training_completed), 0
  )::int AS training_completed,

  COALESCE(
    SUM(${alias}.assessment_evaluated), 0
  )::int AS assess_evaluated,

  COALESCE(
    SUM(${alias}.assessment_passed), 0
  )::int AS assess_passed,

  COALESCE(
    SUM(${alias}.assessment_failed), 0
  )::int AS assess_failed,

  COALESCE(
    SUM(${alias}.assessment_score_sum), 0
  )::float8 AS score_sum,

  COALESCE(
    SUM(${alias}.assessment_score_count), 0
  )::int AS score_count,

  COALESCE(
    SUM(${alias}.assessment_attempts), 0
  )::int AS assess_attempts,

  COALESCE(
    SUM(${alias}.certificates_held), 0
  )::int AS certs_held,

  COALESCE(
    SUM(${alias}.certificates_valid), 0
  )::int AS certs_valid,

  COALESCE(
    SUM(${alias}.immersive_attempted), 0
  )::int AS immersive_attempted,

  COALESCE(
    SUM(${alias}.immersive_certified), 0
  )::int AS immersive_certified,

  COALESCE(
    SUM(${alias}.immersive_not_certified), 0
  )::int AS immersive_not_certified,

  COALESCE(
    SUM(${alias}.readiness_score), 0
  )::float8 AS readiness_sum,

  COUNT(${alias}.readiness_score)::int AS readiness_n
`;

const addSums = (a, b) => {
  const out = { ...a };
  for (const k of Object.keys(b)) {
    if (typeof b[k] === "number") out[k] = (out[k] || 0) + b[k];
  }
  return out;
};
// ============================================================
// COMPETENCY MATRIX - BUILD RANK SCORE ROW
// ============================================================

function buildMatrixRankRow({
  key,
  name,
  sums,
  rowType,
  department,
  rankVariants = []
}) {

  // Reuse existing pillar calculations
  const p = pillarsFromSums(sums);

  // ========================================================
  // PERCENTAGE SCORES
  // ========================================================

  const percentages = {

    learn: p.learn,

    competency: p.competency,

    immersive: p.immersive,

    assurance: p.assurance,

    intelligence: p.intelligence

  };

  // ========================================================
  // LEVEL 1 TO 4 SCORES
  // ========================================================

  const scores = {

    learn: toScale(percentages.learn),

    competency: toScale(percentages.competency),

    immersive: toScale(percentages.immersive),

    assurance: toScale(percentages.assurance),

    intelligence: toScale(percentages.intelligence)

  };

  const overallPercentage = round(
    avg(Object.values(percentages)),
    1
  );

  const overall = round(
    avg(Object.values(scores)),
    1
  );

  const levels = Object.fromEntries(
    Object.entries(scores).map(([pillar, score]) => [
      pillar,
      levelOf(score)
    ])
  );

  // ========================================================
  // FINAL ROW
  // ========================================================

  return {

    key,

    name,

    rank: name,

    row_type: rowType,

    department,

    rank_variants: rankVariants,

    crew: Number(sums.crew || 0),

    percentages,

    scores,

    levels,

    overall_percentage: overallPercentage,

    overall,

    overallLevel: levelOf(overall),

    status: statusOf(overall)

  };

}


// One row of sums -> pillar scores and index.
function pillarsFromSums(s) {
  const pillars = {
    // Learn
    learn: pct(
      s.training_completed,
      s.training_eligible
    ),

    // Competency
    competency: pct(
      s.assess_passed,
      s.assess_evaluated
    ),

    // Immersive
    immersive: pct(
      s.immersive_certified,
      s.immersive_attempted
    ),

    // Assurance
    assurance: pct(
      s.certs_valid,
      s.certs_held
    ),

    // Intelligence
    intelligence:
      s.readiness_n > 0
        ? round(
            s.readiness_sum / s.readiness_n
          )
        : null,
  };

  // Overall competency index
  pillars.index = round(
    avg([
      pillars.learn,
      pillars.competency,
      pillars.immersive,
      pillars.assurance,
      pillars.intelligence,
    ]),
    0
  );

  return pillars;
}

const weakestPillar = (p) => {
  const entries = PILLARS.filter((x) => p[x.key] != null).map((x) => ({ key: x.key, label: x.label, value: p[x.key] }));
  if (!entries.length) return null;
  return entries.reduce((m, e) => (e.value < m.value ? e : m));
};

const q = async (sql, params) => (await db.query(sql, params)).rows;

const pearson = (xs, ys) => {
  const n = xs.length;
  if (n < 3) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  if (sxx === 0 || syy === 0) return null;
  return round(sxy / Math.sqrt(sxx * syy), 2);
};

// ------------------------------------------------------------
// SECTIONS
// ------------------------------------------------------------

// Live Fleet Snapshot
async function snapshot(scope) {
  const rows = await q(
    `${fmiCombinedCte}
     SELECT
       (SELECT COUNT(*)::int FROM fmi_ships) AS total_ships,
       (SELECT COUNT(*)::int FROM fmi_companies) AS total_companies,
       COUNT(*) FILTER (WHERE LOWER(COALESCE(p.status, '')) = 'onboard')::int AS onboard,
       ${PILLAR_SUMS("p")}
     FROM fmi_per_crew p`,
    scope.params
  );
  const s = rows[0];

  const [inc] = await q(
    `SELECT COUNT(*)::int AS n
       FROM public.incident_reports ir
      WHERE ir.is_deleted IS NOT TRUE
        AND ir.closed_at IS NULL
        AND LOWER(COALESCE(ir.status, '')) NOT IN ('closed', 'resolved', 'completed')
        AND ($1::uuid IS NULL OR ir.company_id = $1::uuid)
        AND ($2::int IS NULL OR ir.ship_id = $2::int)`,
    [scope.params[0], scope.params[1]]
  );

  const [mods] = await q(
    `SELECT COUNT(*)::int AS n
       FROM public.courses c
      WHERE c.deleted_at IS NULL
        AND ($1::uuid IS NULL OR c.company_id IS NULL OR c.company_id = $1::uuid)`,
    [scope.params[0]]
  );

  return {
    totalShips: s.total_ships,
    totalCompanies: s.total_companies,
    seafarers: s.crew,
    onboard: s.onboard,
    trainingCompletion: pct(s.training_completed, s.training_eligible, 0),
    trainingPending: Math.max(s.training_eligible - s.training_completed, 0),
    certificateValidity: pct(s.certs_valid, s.certs_held, 0),
    openIncidents: inc.n,
    activeModules: mods.n,
  };
}

// Training Completion Trend (cumulative completion rate at each month end)
async function trainingTrend(scope, req) {
  const months = Math.min(Math.max(parseInt(req.query.months, 10) || 6, 1), 24);
  const params = [...withoutDates(scope), monthEnds(months)];
  const rows = await q(
    `${fmiCombinedCte},
     d AS (SELECT x::date AS d FROM unnest($9::date[]) AS x)
     SELECT
       to_char(d.d, 'YYYY-MM-DD') AS as_of,
       (SELECT COUNT(*) FROM fmi_training_facts t
         WHERE t.status <> 'cancelled' AND t.completion_status = 'completed'
           AND t.completed_at::date <= d.d)::int AS completed,
       (SELECT COUNT(*) FROM fmi_training_facts t
         WHERE t.status <> 'cancelled' AND t.enrolled_at::date <= d.d)::int AS eligible
     FROM d ORDER BY d.d`,
    params
  );
  return {
    target: TRAINING_TARGET,
    points: rows.map((r) => ({
      asOf: r.as_of,
      month: monthLabel(r.as_of),
      completion: pct(r.completed, r.eligible, 1),
      target: TRAINING_TARGET,
      completed: r.completed,
      enrolled: r.eligible,
    })),
  };
}

// Incident Training Requests + new users + active users
async function incidentRequests(scope) {
  const [company, ship] = [scope.params[0], scope.params[1]];
  const rows = await q(
    `SELECT ir.incident_id, ir.title, itr.training_formats::text AS training_formats,
            itr.requested_at, itr.status
       FROM public.incident_training_requests itr
       JOIN public.incident_reports ir ON ir.incident_id = itr.incident_id
      WHERE ir.is_deleted IS NOT TRUE
        AND ($1::uuid IS NULL OR ir.company_id = $1::uuid)
        AND ($2::int IS NULL OR ir.ship_id = $2::int)
      ORDER BY itr.requested_at DESC`,
    [company, ship]
  );

  const byIncident = new Map();
  const formats = new Map();
  for (const r of rows) {
    const title = r.title || "Untitled incident";
    byIncident.set(title, (byIncident.get(title) || 0) + 1);
    let list = [];
    try {
      const parsed = JSON.parse(r.training_formats);
      list = Array.isArray(parsed) ? parsed : [];
    } catch {
      list = [];
    }
    for (const f of list) formats.set(f, (formats.get(f) || 0) + 1);
  }

  const [nu] = await q(
    `SELECT COUNT(*)::int AS n FROM public.users u
      WHERE u.created_at >= NOW() - INTERVAL '7 days'
        AND ($1::uuid IS NULL OR u.company_id = $1::uuid)
        AND ($2::int IS NULL OR u.ship_id = $2::int)`,
    [company, ship]
  );
  const [au] = await q(
    `SELECT COUNT(DISTINCT a.user_id)::int AS n FROM public.activity_logs a
      WHERE a.occurred_at >= NOW() - INTERVAL '15 days'
        AND ($1::uuid IS NULL OR a.company_id = $1::uuid)
        AND ($2::int IS NULL OR a.ship_id = $2::int)`,
    [company, ship]
  );

  return {
    totalRequests: rows.length,
    byIncident: [...byIncident.entries()]
      .map(([title, count]) => ({ title, count }))
      .sort((a, b) => b.count - a.count),
    formats: [...formats.entries()]
      .map(([format, count]) => ({ format, count }))
      .sort((a, b) => b.count - a.count),
    latestRequestAt: rows[0]?.requested_at ?? null,
    newUsersLast7Days: nu.n,
    activeUsersLast15Days: au.n,
  };
}

// Pillar values as of given dates (used for "now", "last month" and trends).
// ============================================================
// HISTORICAL PILLAR VALUES
// ============================================================

async function pillarsAsOf(scope, dates) {

  const params = [

    ...withoutDates(scope),

    dates

  ];

  const rows = await q(

    `
    ${getPillarCombinedCte(scope)},

    d AS (

      SELECT x::date AS d

      FROM unnest($9::date[]) AS x

    )

    SELECT

      TO_CHAR(d.d, 'YYYY-MM-DD') AS as_of,

      -- ================================================
      -- LEARN
      -- ================================================

      (

        SELECT COUNT(*)

        FROM fmi_training_facts t

        WHERE t.status <> 'cancelled'

          AND t.completion_status = 'completed'

          AND t.completed_at::date <= d.d

      )::int AS tc,

      (

        SELECT COUNT(*)

        FROM fmi_training_facts t

        WHERE t.status <> 'cancelled'

          AND t.enrolled_at::date <= d.d

      )::int AS te,

      -- ================================================
      -- COMPETENCY
      -- ================================================

      (

        SELECT COUNT(*)

        FROM fmi_attempt_facts x

        WHERE x.status = 'evaluated'

          AND x.is_passed IS NOT NULL

          AND COALESCE(

            x.submitted_at,

            x.started_at

          )::date <= d.d

      )::int AS ae,

      (

        SELECT COUNT(*)

        FROM fmi_attempt_facts x

        WHERE x.status = 'evaluated'

          AND x.is_passed IS TRUE

          AND COALESCE(

            x.submitted_at,

            x.started_at

          )::date <= d.d

      )::int AS ap,

      -- ================================================
      -- IMMERSIVE
      -- ================================================

      (

        SELECT COUNT(*)

        FROM fmi_immersive_facts i

        WHERE i.first_attempt_at::date <= d.d

      )::int AS immersive_attempted,

      (

        SELECT COUNT(*)

        FROM fmi_immersive_facts i

        WHERE i.first_attempt_at::date <= d.d

          AND i.first_certified_at IS NOT NULL

          AND i.first_certified_at::date <= d.d

      )::int AS immersive_certified,

      -- ================================================
      -- ASSURANCE
      -- ================================================

      (

        SELECT COUNT(*)

        FROM fmi_certificate_facts c

        WHERE (

          c.issue_date IS NULL

          OR c.issue_date <= d.d

        )

          AND c.computed_status <> 'revoked'

      )::int AS ch,

      (

        SELECT COUNT(*)

        FROM fmi_certificate_facts c

        WHERE (

          c.issue_date IS NULL

          OR c.issue_date <= d.d

        )

          AND c.computed_status NOT IN (

            'revoked',

            'failed'

          )

          AND (

            c.expiry_date IS NULL

            OR c.expiry_date >= d.d

          )

      )::int AS cv

    FROM d

    ORDER BY d.d
    `,

    params

  );

  // ========================================================
  // FINAL RESPONSE
  // ========================================================

  return rows.map((r) => ({

    asOf: r.as_of,

    learn: pct(

      r.tc,

      r.te

    ),

    competency: pct(

      r.ap,

      r.ae

    ),

    immersive: pct(

      r.immersive_certified,

      r.immersive_attempted

    ),

    assurance: pct(

      r.cv,

      r.ch

    )

  }));

}

// ============================================================
// LIVE PILLAR AGGREGATION
// ============================================================

async function liveSums(scope) {

  const rows = await q(

    `
    ${getPillarCombinedCte(scope)}

    SELECT

      ${PILLAR_SUMS("p")},

      COUNT(*) FILTER (
        WHERE p.readiness_status = 'unassessed'
      )::int AS unassessed,

      COUNT(*) FILTER (
        WHERE p.readiness_status = 'not_ready'
      )::int AS not_ready,

      COUNT(*) FILTER (
        WHERE p.certificate_hard_stops > 0
      )::int AS hard_stop_crew,

      COALESCE(
        SUM(p.matrix_total_assigned),
        0
      )::int AS matrix_assigned,

      COALESCE(
        SUM(p.matrix_total_completed),
        0
      )::int AS matrix_completed

    FROM fmi_per_crew p
    `,

    withoutDates(scope)

  );

  return rows[0];

}

// ============================================================
// FLEET COMPETENCY INDEX AND PILLAR PERFORMANCE
// ============================================================

async function pillars(scope) {

  const today = isoDate(new Date());

  const now = new Date();

  const lastMonthEnd = isoDate(

    new Date(

      Date.UTC(

        now.getUTCFullYear(),

        now.getUTCMonth(),

        0

      )

    )

  );

  // ========================================================
  // GET CURRENT AND HISTORICAL PILLAR DATA
  // ========================================================

  const [s, hist] = await Promise.all([

    liveSums(scope),

    pillarsAsOf(

      scope,

      [lastMonthEnd, today]

    )

  ]);

  const prev = hist.find(

    (h) => h.asOf === lastMonthEnd

  ) || {};

  const current = pillarsFromSums(s);

  // ========================================================
  // PILLAR SCORES
  // ========================================================

  const items = PILLARS.map(({ key, label }) => {

    const value = current[key];

    const previous =

      key === "intelligence"

        ? null

        : prev[key] ?? null;

    return {

      key,

      label,

      value:

        value == null

          ? null

          : Math.round(value),

      required: PILLAR_REQUIRED[key],

      previous:

        previous == null

          ? null

          : Math.round(previous),

      change:

        value != null &&
        previous != null

          ? Math.round(value) -
            Math.round(previous)

          : null,

      available: value != null,

      note:

        key === "immersive" &&
        value == null

          ? "No immersive training outcomes recorded for the selected crew."

          : null

    };

  });

  // ========================================================
  // CURRENT FLEET COMPETENCY INDEX
  // ========================================================

  const availableKeys = items

    .filter((i) => i.available)

    .map((i) => i.key);

  const indexNow = round(

    avg(

      availableKeys.map(

        (key) => current[key]

      )

    ),

    0

  );

  // ========================================================
  // PREVIOUS COMPETENCY INDEX
  // ========================================================

  const comparable = availableKeys.filter(

    (key) => prev[key] != null

  );

  const indexPrev =

    comparable.length === availableKeys.length &&
    comparable.length > 0

      ? round(

          avg(

            comparable.map(

              (key) => prev[key]

            )

          ),

          0

        )

      : null;

  // ========================================================
  // TOTAL CREW AND REQUIRED INDEX
  // ========================================================

  const crew = s.crew;

  const requiredAvg = round(

    avg(

      PILLARS.map(

        (p) => PILLAR_REQUIRED[p.key]

      )

    ),

    0

  );

  // ========================================================
  // ASSESSMENTS IN LAST THREE MONTHS
  // ========================================================

  const [quarter] = await q(

    `
    ${getPillarCombinedCte(scope)}

    SELECT COUNT(*)::int AS n

    FROM fmi_attempt_facts a

    WHERE a.started_at >=

      NOW() - INTERVAL '3 months'
    `,

    withoutDates(scope)

  );

  // ========================================================
  // COMPETENCY MAP HELPERS
  // ========================================================

  const measure = (

    key,

    label,

    value,

    unit = ""

  ) => ({

    key,

    label,

    value,

    unit

  });

  const keep = (list) =>

    list.filter(

      (m) => m.value != null

    );

  // ========================================================
  // INDIVIDUAL PILLAR METRICS
  // ========================================================

  const measures = {

    // ====================================================
    // LEARN
    // ====================================================

    learn: keep([

      measure(

        "completion",

        "Course completion",

        current.learn,

        "%"

      ),

      measure(

        "completed",

        "Modules completed",

        s.training_completed

      ),

      measure(

        "pending",

        "Training pending",

        Math.max(

          s.training_eligible -
          s.training_completed,

          0

        )

      )

    ]),

    // ====================================================
    // COMPETENCY
    // ====================================================

    competency: keep([

      measure(

        "passRate",

        "Assessment pass rate",

        current.competency,

        "%"

      ),

      measure(

        "quarter",

        "Assessments this quarter",

        quarter.n

      ),

      measure(

        "avgScore",

        "Average score",

        s.score_count > 0

          ? round(

              s.score_sum /
              s.score_count

            )

          : null,

        "%"

      ),

      measure(

        "failed",

        "Failed assessments",

        s.assess_failed

      )

    ]),

    // ====================================================
    // IMMERSIVE
    // ====================================================

    immersive: keep([

      measure(

        "certificationRate",

        "Certification rate",

        current.immersive,

        "%"

      ),

      measure(

        "attempted",

        scope.matrixPillars === true

          ? "People attempted"

          : "User-app pairs attempted",

        s.immersive_attempted

      ),

      measure(

        "certified",

        scope.matrixPillars === true

          ? "People certified"

          : "Certified user-app pairs",

        s.immersive_certified

      ),

      measure(

        "notCertified",

        "Not certified",

        s.immersive_not_certified

      )

    ]),

    // ====================================================
    // ASSURANCE
    // ====================================================

    assurance: keep([

      measure(

        "validity",

        "Certificate validity",

        current.assurance,

        "%"

      ),

      measure(

        "held",

        "Certificates held",

        s.certs_held

      ),

      measure(

        "hardStop",

        "Seafarers with a hard stop",

        s.hard_stop_crew

      )

    ]),

    // ====================================================
    // INTELLIGENCE
    // ====================================================

    intelligence: keep([

      measure(

        "readiness",

        "Readiness",

        current.intelligence,

        "%"

      ),

      measure(

        "notReady",

        "Not ready",

        s.not_ready + s.unassessed

      ),

      measure(

        "hardStop",

        "Certificate hard stops",

        s.hard_stop_crew

      )

    ])

  };

  // ========================================================
  // FINAL RESPONSE
  // ========================================================

  return {

    index: {

      value: indexNow,

      previous: indexPrev,

      change:

        indexNow != null &&
        indexPrev != null

          ? indexNow - indexPrev

          : null,

      target: requiredAvg,

      assessed:

        crew - s.unassessed,

      totalCrew: crew,

      openGaps: Math.max(

        s.matrix_assigned -
        s.matrix_completed,

        0

      ),

      atRisk: s.not_ready,

      pillarsCounted: availableKeys

    },

    pillars: items,

    measures,

    lastMonthEnd

  };

}

// Competency Index Trends (month ends, pillars that can be rebuilt from dates)
async function pillarTrends(scope, req) {
  // ====================================================
  // VALIDATE MONTHS
  // ====================================================

  const months = Math.min(
    Math.max(
      parseInt(req.query.months, 10) || 6,
      2
    ),
    24
  );

  const dates = monthEnds(months);

  // ====================================================
  // GET HISTORICAL AND CURRENT DATA
  // ====================================================

  const [hist, s] = await Promise.all([
    pillarsAsOf(scope, dates),

    liveSums(scope),
  ]);

  const intelligenceNow =
    pillarsFromSums(s).intelligence;

  // ====================================================
  // DETERMINE COMPARABLE INDEX BASIS
  // ====================================================

  const hasImmersiveHistory =
    hist.length > 0 &&
    hist.every(
      (h) => h.immersive != null
    );

  const indexBasis = [
    "learn",
    "competency",
    "assurance",
  ];

  // Include Immersive in the historical index only when
  // data exists for every selected month.

  if (hasImmersiveHistory) {
    indexBasis.splice(
      2,
      0,
      "immersive"
    );
  }

  // ====================================================
  // BUILD MONTHLY TREND POINTS
  // ====================================================

  const points = hist.map((h, i) => {
    const values = {
      learn: h.learn,

      competency: h.competency,

      immersive: h.immersive,

      assurance: h.assurance,

      intelligence:
        i === hist.length - 1
          ? intelligenceNow
          : null,
    };

    const indexValues = indexBasis.map(
      (key) => values[key]
    );

    const hasIndexData = indexValues.every(
      (value) => value != null
    );

    return {
      asOf: h.asOf,

      month: monthLabel(h.asOf),

      ...values,

      index: hasIndexData
        ? round(
            avg(indexValues),
            0
          )
        : null,
    };
  });

  // ====================================================
  // TARGET
  // ====================================================

  const target = round(
    avg(
      indexBasis.map(
        (key) => PILLAR_REQUIRED[key]
      )
    ),
    0
  );

  // ====================================================
  // FINAL RESPONSE
  // ====================================================

  return {
    points,

    target,

    required: PILLAR_REQUIRED,

    indexBasis,
  };
}

// Crew Readiness, Who Is Ready, Ready Crew by Vessel
async function readiness(scope) {
  const params = withoutDates(scope);
  const totalsQ = q(
    `${fmiCombinedCte}
     SELECT
       COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE p.readiness_status = 'ready')::int AS ready,
       COUNT(*) FILTER (WHERE p.readiness_status = 'conditionally_ready')::int AS conditional,
       COUNT(*) FILTER (WHERE p.readiness_status = 'not_ready')::int AS not_ready,
       COUNT(*) FILTER (WHERE p.readiness_status = 'unassessed')::int AS unassessed,
       COUNT(*) FILTER (WHERE p.certificate_hard_stops > 0)::int AS hard_stop,
       ROUND(AVG(p.readiness_score) FILTER (WHERE p.readiness_status = 'ready'), 0)::float8 AS ready_avg,
       ROUND(AVG(p.readiness_score) FILTER (WHERE p.readiness_status = 'conditionally_ready'), 0)::float8 AS conditional_avg
     FROM fmi_per_crew p`,
    params
  );

  const rankQ = q(
    `${fmiCombinedCte}
     SELECT p.rank, COUNT(*)::int AS n,
            COUNT(*) FILTER (WHERE p.readiness_status = 'ready')::int AS ready,
            COUNT(*) FILTER (WHERE p.readiness_status = 'conditionally_ready')::int AS conditional
       FROM fmi_per_crew p
      GROUP BY p.rank`,
    params
  );
  const vesselsQ = q(
    `${fmiCombinedCte}
     SELECT p.ship_id, p.ship_name,
            COUNT(*) FILTER (WHERE p.readiness_status = 'ready')::int AS ready,
            COUNT(*) FILTER (WHERE p.readiness_status = 'conditionally_ready')::int AS conditional
       FROM fmi_per_crew p
      WHERE p.ship_id IS NOT NULL
      GROUP BY p.ship_id, p.ship_name
      ORDER BY (COUNT(*) FILTER (WHERE p.readiness_status IN ('ready','conditionally_ready'))) DESC, p.ship_name`,
    params
  );

  const [[totals], rankRows, vessels] = await Promise.all([totalsQ, rankQ, vesselsQ]);

  const groups = new Map(RANK_GROUPS.concat("Other").map((g) => [g, { group: g, ready: 0, conditional: 0 }]));
  for (const r of rankRows) {
    const g = groups.get(rankGroup(r.rank));
    g.ready += r.ready;
    g.conditional += r.conditional;
  }
  const byRankGroup = [...groups.values()]
    .map((g) => ({ ...g, total: g.ready + g.conditional }))
    .filter((g) => g.group !== "Other" || g.total > 0);

  // crew per group (to say "2 of 16 ready engine officers are fully ready")
  const crewByGroup = new Map();
  for (const r of rankRows) {
    const g = rankGroup(r.rank);
    crewByGroup.set(g, (crewByGroup.get(g) || 0) + r.n);
  }

  const readyTotal = totals.ready + totals.conditional;
  return {
    total: totals.total,
    ready: totals.ready,
    conditionallyReady: totals.conditional,
    notReady: totals.not_ready,
    unassessed: totals.unassessed,
    notReadyIncludingUnassessed: totals.not_ready + totals.unassessed,
    readyPercent: pct(totals.ready, totals.total, 0),
    hardStopCrew: totals.hard_stop,
    hardStopPercent: pct(totals.hard_stop, totals.total, 0),
    readyOrConditional: readyTotal,
    averageScoreReady: totals.ready_avg,
    averageScoreConditional: totals.conditional_avg,
    byRankGroup: byRankGroup.map((g) => ({ ...g, crew: crewByGroup.get(g.group) || 0 })),
    byVessel: vessels.filter((v) => v.ready + v.conditional > 0),
    vesselsWithoutReadyCrew: vessels.filter((v) => v.ready + v.conditional === 0).length,
  };
}

// ============================================================
// COMPETENCY MATRIX - RANK NORMALIZATION
// ============================================================

const MATRIX_RANK_ALIASES = {

  "master": "master",
  "captain": "master",

  "chief officer": "chief officer",
  "chief mate": "chief officer",

  "second officer": "2nd officer",
  "2nd officer": "2nd officer",
  "2/o": "2nd officer",

  "third officer": "3rd officer",
  "3rd officer": "3rd officer",
  "3/o": "3rd officer",

  "chief engineer": "chief engineer",

  "second engineer": "2nd engineer",
  "2nd engineer": "2nd engineer",
  "2/e": "2nd engineer",

  "third engineer": "3rd engineer",
  "3rd engineer": "3rd engineer",
  "3/e": "3rd engineer",

  "fourth engineer": "4th engineer",
  "4th engineer": "4th engineer",
  "4/e": "4th engineer",

  "bosun": "bosun",
  "boatswain": "bosun",

  "able seaman": "ab",
  "ab": "ab",

  "ordinary seaman": "os",
  "os": "os"

};

function normalizeMatrixRank(rank) {

  const normalized = String(rank || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");

  if (!normalized) {
    return "unknown rank";
  }

  return Object.prototype.hasOwnProperty.call(
    MATRIX_RANK_ALIASES,
    normalized
  )
    ? MATRIX_RANK_ALIASES[normalized]
    : normalized;

}

function formatMatrixRank(rank) {

  const upperCaseRanks = [
    "ab",
    "os",
    "eto",
    "reefer"
  ];

  if (upperCaseRanks.includes(rank)) {
    return rank.toUpperCase();
  }

  return rank.replace(
    /\b[a-z]/g,
    (letter) => letter.toUpperCase()
  );

}
// Companies, Ships & Crew
async function companies(scope) {
  const rows = await q(
    `${fmiCombinedCte},
     ship_agg AS (
       SELECT company_id, COUNT(*)::int AS ships,
              string_agg(ship_name, ', ' ORDER BY ship_name) AS ship_names
         FROM fmi_ships GROUP BY company_id
     ),
     crew_agg AS (SELECT company_id, COUNT(*)::int AS crew FROM fmi_crew GROUP BY company_id),
     acct_agg AS (
       SELECT company_id, COUNT(*)::int AS accounts
         FROM public.users WHERE company_id IS NOT NULL GROUP BY company_id
     )
     SELECT co.company_id, co.company_name, co.is_active,
            COALESCE(sa.ships, 0) AS ships,
            COALESCE(sa.ship_names, '') AS ship_names,
            COALESCE(ca.crew, 0) AS crew,
            COALESCE(aa.accounts, 0) AS accounts
       FROM fmi_companies co
       LEFT JOIN ship_agg sa ON sa.company_id = co.company_id
       LEFT JOIN crew_agg ca ON ca.company_id = co.company_id
       LEFT JOIN acct_agg aa ON aa.company_id = co.company_id
      ORDER BY COALESCE(aa.accounts, 0) DESC, co.company_name`,
    withoutDates(scope)
  );

  const list = rows.map((r) => ({
    companyId: r.company_id,
    name: r.company_name,
    active: r.is_active !== false,
    ships: r.ships,
    shipNames: r.ship_names ? r.ship_names.split(", ") : [],
    crew: r.crew,
    accounts: r.accounts,
  }));
  const totalAccounts = list.reduce((a, c) => a + c.accounts, 0);
  const withShips = list.filter((c) => c.ships > 0);
  const withoutShips = list.filter((c) => c.ships === 0);
  const top3 = list.slice(0, 3);
  const top3Accounts = top3.reduce((a, c) => a + c.accounts, 0);

  return {
    companies: list,
    totals: {
      companies: list.length,
      companiesWithShips: withShips.length,
      companiesWithoutShips: withoutShips.length,
      ships: list.reduce((a, c) => a + c.ships, 0),
      accounts: totalAccounts,
      withoutShipsAccounts: withoutShips.reduce((a, c) => a + c.accounts, 0),
      top3: top3.map((c) => c.name),
      top3SharePercent: pct(top3Accounts, totalAccounts, 0),
    },
    share: [
      ...top3.map((c) => ({ name: c.name, accounts: c.accounts, percent: pct(c.accounts, totalAccounts, 0) })),
      {
        name: "All others",
        accounts: totalAccounts - top3Accounts,
        percent: pct(totalAccounts - top3Accounts, totalAccounts, 0),
      },
    ],
    withoutShipsNames: withoutShips.map((c) => c.name),
  };
}

// Company fleet section (the template's "Seaspan Fleet"). Pick any company with
// ?companyId=...; a super admin with none selected gets the first company
// whose name starts with "Seaspan".
async function companyFleet(scope) {
  const params = withoutDates(scope);
  if (!params[0]) {
    if (scope.role !== 1) throw fmiError(403, "Company scope missing");
    const [c] = await q(
      `SELECT company_id FROM public.company WHERE company_name ILIKE 'seaspan%' ORDER BY company_name LIMIT 1`,
      []
    );
    if (!c) return { available: false, reason: "No Seaspan company found. Select a company." };
    params[0] = c.company_id;
  }

  const [co] = await q(`SELECT company_id, company_name FROM public.company WHERE company_id = $1::uuid`, [params[0]]);
  const vesselsRows = await q(
    `${fmiCombinedCte}
     SELECT s.ship_id, s.ship_name,
            COUNT(p.user_id)::int AS crew,
            (COALESCE(SUM(p.training_eligible), 0) + COALESCE(SUM(p.assessment_attempts), 0))::int AS sessions,
            COALESCE(SUM(p.assessment_score_sum), 0)::float8 AS score_sum,
            COALESCE(SUM(p.assessment_score_count), 0)::int AS score_count
       FROM fmi_ships s
       LEFT JOIN fmi_per_crew p ON p.ship_id = s.ship_id
      GROUP BY s.ship_id, s.ship_name
      ORDER BY s.ship_name`,
    params
  );
  const [crewTotals] = await q(
    `${fmiCombinedCte}
     SELECT COUNT(*)::int AS crew,
            COUNT(*) FILTER (WHERE p.ship_id IS NOT NULL)::int AS assigned
       FROM fmi_per_crew p`,
    params
  );

  const vessels = vesselsRows.map((v) => ({
    shipId: v.ship_id,
    name: v.ship_name,
    crew: v.crew,
    sessions: v.sessions,
    sessionsPerCrew: v.crew > 0 ? round(v.sessions / v.crew, 1) : null,
    averageScore: v.score_count > 0 ? round(v.score_sum / v.score_count, 0) : null,
    scoreCount: v.score_count,
  }));
  const scored = vessels.filter((v) => v.averageScore != null && v.crew > 0);

  const totalSessions = vessels.reduce((a, v) => a + v.sessions, 0);
  const scoreSum = vesselsRows.reduce((a, v) => a + v.score_sum, 0);
  const scoreCount = vesselsRows.reduce((a, v) => a + v.score_count, 0);

  const buckets = [
    { label: "80% and above", min: 80, max: 101 },
    { label: "70–79%", min: 70, max: 80 },
    { label: "60–69%", min: 60, max: 70 },
    { label: "Below 60%", min: -1, max: 60 },
  ].map((b) => ({ label: b.label, count: scored.filter((v) => v.averageScore >= b.min && v.averageScore < b.max).length }));

  const correlation = pearson(
    scored.map((v) => v.sessionsPerCrew ?? 0),
    scored.map((v) => v.averageScore)
  );

  return {
    available: true,
    company: { companyId: co?.company_id, name: co?.company_name },
    vessels: vessels.length,
    crew: crewTotals.crew,
    crewAssignedToVessels: crewTotals.assigned,
    trainingSessions: totalSessions,
    sessionsPerCrew: crewTotals.crew > 0 ? round(totalSessions / crewTotals.crew, 0) : null,
    averageScore: scoreCount > 0 ? round(scoreSum / scoreCount, 0) : null,
    distribution: buckets,
    vesselsWithoutScores: vessels.length - scored.length,
    scatter: scored.map((v) => ({
      name: v.name,
      crew: v.crew,
      sessionsPerCrew: v.sessionsPerCrew,
      averageScore: v.averageScore,
    })),
    correlation,
    byVessel: [...scored].sort((a, b) => b.averageScore - a.averageScore || b.crew - a.crew),
    definitions: {
      trainingSessions: "Course enrolments (not cancelled) plus assessment attempts",
      averageScore: "Average percentage across evaluated assessment attempts",
    },
  };
}

// ============================================================
// COMPANY COMPARISON
// ============================================================

async function companyComparison(scope) {

    const rows = await q(

        `
        ${getPillarCombinedCte(scope)}

        SELECT
            p.company_id,
            p.company_name,

            ${PILLAR_SUMS("p")}

        FROM fmi_per_crew p

        GROUP BY
            p.company_id,
            p.company_name
        `,

        withoutDates(scope)

    );

    const list = rows

        .filter((r) => r.crew > 0)

        .map((r) => {

            const p = pillarsFromSums(r);

            return {

                companyId: r.company_id,

                name: r.company_name,

                crew: r.crew,

                ...p,

                weakest: weakestPillar(p)

            };

        })

        .sort((a, b) => b.crew - a.crew);

    return {

        companies: list,

        pillars: PILLARS

    };

}

// ============================================================
// RANK-WISE PILLAR AGGREGATION
// ============================================================

async function rankSums(scope) {

  return q(

    `
    ${getPillarCombinedCte(scope)}

    SELECT

      p.rank,

      ${PILLAR_SUMS("p")}

    FROM fmi_per_crew p

    GROUP BY p.rank
    `,

    withoutDates(scope)

  );

}

// Department Comparison
async function departments(scope) {
  const rows = await rankSums(scope);
  const map = new Map();
  for (const r of rows) {
    const d = departmentOf(r.rank);
    map.set(d, addSums(map.get(d) || {}, r));
  }
  const total = [...map.values()].reduce((a, s) => a + (s.crew || 0), 0);
  const list = [...map.entries()]
    .filter(([name]) => name !== "Other")
    .map(([name, s]) => ({ name, crew: s.crew, sharePercent: pct(s.crew, total, 0), ...pillarsFromSums(s) }))
    .sort((a, b) => b.crew - a.crew);
  const other = map.get("Other");
  return {
    departments: list,
    totalCrew: total,
    unclassified: other ? other.crew : 0,
    note: "Department is derived from the rank text (Deck, Engine, Catering).",
  };
}

// Competency Matrix: rank x pillar on a 1-4 scale (1 + 3 * percent / 100).
const toScale = (v) => (v == null ? null : round(1 + (3 * v) / 100, 1));
const levelOf = (s) => (s == null ? null : s >= 3.5 ? 4 : s >= 3.0 ? 3 : s >= 2.5 ? 2 : 1);
const statusOf = (s) => (s == null ? null : s >= 3.2 ? "On track" : s >= 2.8 ? "Watch" : "Action");

async function rankMatrix(scope) {
  const rows = await rankSums(scope);
  const merged = new Map();
  for (const r of rows) {
    const key = (r.rank || "Unknown rank").trim() || "Unknown rank";
    merged.set(key, addSums(merged.get(key) || {}, r));
  }
  const list = [...merged.entries()]
    .map(([rank, s]) => {
      const p = pillarsFromSums(s);
      const scores = {
        learn: toScale(p.learn),
        competency: toScale(p.competency),
        immersive: toScale(p.immersive),
        assurance: toScale(p.assurance),
        intelligence: toScale(p.intelligence),
      };
      const overall = round(avg(Object.values(scores)), 1);
      return {
        rank,
        crew: s.crew,
        scores,
        levels: Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, levelOf(v)])),
        overall,
        overallLevel: levelOf(overall),
        status: statusOf(overall),
      };
    })
    .sort((a, b) => b.crew - a.crew)
    .slice(0, 12);
  return {
    rows: list,
    pillars: PILLARS,
    scale: "1 to 4, calculated as 1 + 3 x pillar percent / 100",
    legend: [
      { level: 4, label: "Expert", rule: "3.5 and above" },
      { level: 3, label: "Proficient", rule: "3.0 to 3.4" },
      { level: 2, label: "Developing", rule: "2.5 to 2.9" },
      { level: 1, label: "Gap", rule: "below 2.5" },
    ],
  };
}

// Certificate Validity (overall, ship-wise, rank-wise)
async function certificates(scope) {
  const rows = await q(
    `${fmiCombinedCte},
     cf AS (
       SELECT c.computed_status, u.ship_name, u.rank
         FROM fmi_certificate_facts c JOIN fmi_crew u ON u.user_id = c.user_id
     )
     SELECT ship_name, rank, computed_status, COUNT(*)::int AS n FROM cf GROUP BY 1, 2, 3`,
    withoutDates(scope)
  );
  const blank = () => ({ total: 0, active: 0, expiringSoon: 0, expired: 0, revoked: 0, failed: 0 });
  const add = (o, status, n) => {
    o.total += n;
    if (status === "active") o.active += n;
    else if (status === "expiring_soon") o.expiringSoon += n;
    else if (status === "expired") o.expired += n;
    else if (status === "revoked") o.revoked += n;
    else if (status === "failed") o.failed += n;
  };
  const overall = blank();
  const ships = new Map();
  const ranks = new Map();
  for (const r of rows) {
    add(overall, r.computed_status, r.n);
    const sk = r.ship_name || "No ship assigned";
    const rk = r.rank || "Unknown rank";
    if (!ships.has(sk)) ships.set(sk, blank());
    if (!ranks.has(rk)) ranks.set(rk, blank());
    add(ships.get(sk), r.computed_status, r.n);
    add(ranks.get(rk), r.computed_status, r.n);
  }
  const valid = (o) => o.active + o.expiringSoon;
  const fin = (name, o) => ({ name, ...o, valid: valid(o), validityPercent: pct(valid(o), o.total, 0) });
  return {
    overall: { ...overall, valid: valid(overall), validityPercent: pct(valid(overall), overall.total, 0) },
    ships: [...ships.entries()].map(([n, o]) => fin(n, o)).sort((a, b) => b.total - a.total),
    ranks: [...ranks.entries()].map(([n, o]) => fin(n, o)).sort((a, b) => b.total - a.total),
    definitions: { expiringSoonDays: 14 },
  };
}

// Seafarers needing attention. Rule based, from real records only:
// expired/revoked certificates, failed assessments, low readiness score.
async function attention(scope) {
  const rows = await q(
    `${fmiCombinedCte}
     SELECT p.user_id, p.seafarer_id, p.full_name, p.rank, p.company_name, p.ship_name,
            p.certificate_hard_stops, p.assessment_failed, p.readiness_score,
            (CASE WHEN p.certificate_hard_stops > 0 THEN 2 ELSE 0 END
             + CASE WHEN p.assessment_failed > 0 THEN 1 ELSE 0 END
             + CASE WHEN p.readiness_score IS NOT NULL AND p.readiness_score < 50 THEN 1 ELSE 0 END)::int AS issues,
            COUNT(*) OVER ()::int AS total
       FROM fmi_per_crew p
      WHERE p.certificate_hard_stops > 0 OR p.assessment_failed > 0
         OR (p.readiness_score IS NOT NULL AND p.readiness_score < 50)
      ORDER BY issues DESC, p.certificate_hard_stops DESC, p.readiness_score ASC NULLS LAST, p.user_id
      LIMIT 5`,
    withoutDates(scope)
  );
  return {
    total: rows[0]?.total ?? 0,
    rule: "Expired or revoked certificate, failed assessment, or readiness score below 50",
    rows: rows.map((r) => {
      const drivers = [];
      if (r.certificate_hard_stops > 0)
        drivers.push(`${r.certificate_hard_stops} expired or revoked certificate${r.certificate_hard_stops > 1 ? "s" : ""}`);
      if (r.assessment_failed > 0)
        drivers.push(`${r.assessment_failed} failed assessment${r.assessment_failed > 1 ? "s" : ""}`);
      if (r.readiness_score != null && Number(r.readiness_score) < 50)
        drivers.push(`readiness score ${Math.round(Number(r.readiness_score))}`);
      return {
        userId: r.user_id,
        seafarer: r.seafarer_id || r.full_name || `User ${r.user_id}`,
        rank: r.rank,
        company: r.company_name,
        ship: r.ship_name,
        keyDriver: drivers.join(", "),
        issues: r.issues,
      };
    }),
  };
}

// Top Competency Gaps (training categories with the most seafarers behind)
async function topGaps(scope) {
  const rows = await q(
    `${fmiCombinedCte}
     SELECT d.domain AS element,
            COUNT(*) FILTER (WHERE d.assigned > d.completed)::int AS below
       FROM fmi_crew u
       JOIN public.user_competency_matrix m ON m.user_id = u.user_id
       CROSS JOIN LATERAL (VALUES ${fmiMatrixDomainValuesSql("m")}) AS d(domain, assigned, completed)
      WHERE d.assigned > 0
      GROUP BY d.domain
     HAVING COUNT(*) FILTER (WHERE d.assigned > d.completed) > 0
      ORDER BY below DESC, d.domain
      LIMIT 6`,
    withoutDates(scope)
  );
  return { rows: rows.map((r) => ({ element: r.element, seafarers: r.below })) };
}


// ============================================================
// SEAMILES & TRAINING ENGAGEMENT
// ============================================================

async function seamiles(scope) {
    const params = [
        ...withoutDates(scope),
        JSON.stringify(SEAMILES_TIERS),
    ];

    const rows = await q(
        `
        ${fmiCombinedCte},

        -- =================================================
        -- CREW SUMMARY AND READINESS
        -- =================================================

        crew_summary AS (
            SELECT
                COUNT(*)::int AS total_crew,

                COUNT(*) FILTER (
                    WHERE readiness_status = 'not_ready'
                )::int AS not_ready_crew,

                COUNT(*)::int AS readiness_total

            FROM fmi_per_crew
        ),

        -- =================================================
        -- ACTIVE CREW IN LAST 15 DAYS
        -- =================================================

        active_crew AS (
            SELECT
                COUNT(DISTINCT a.user_id)::int
                    AS active_crew_last_15_days

            FROM public.activity_logs a

            JOIN fmi_crew u
                ON u.user_id = a.user_id

            WHERE a.occurred_at >=
                NOW() - INTERVAL '15 days'

              AND a.occurred_at <= NOW()
        ),

        -- =================================================
        -- PENDING TRAINING
        -- =================================================

        pending_training AS (
            SELECT
                COUNT(*)::int AS pending_training

            FROM fmi_training_facts t

            WHERE t.assigned IS TRUE

              AND t.status IS DISTINCT FROM
                  'cancelled'

              AND t.completion_status IS DISTINCT FROM
                  'completed'
        ),

        -- =================================================
        -- WALLET PER CREW MEMBER
        -- =================================================

        crew_wallets AS (
            SELECT
                u.user_id,
                u.full_name,
                u.rank AS crew_rank,

                u.company_id,
                u.company_name,

                u.ship_id,
                u.ship_name,

                COALESCE(
                    SUM(sl.seamiles),
                    0
                ) AS current_balance,

                COALESCE(
                    SUM(sl.seamiles) FILTER (
                        WHERE sl.seamiles > 0
                    ),
                    0
                ) AS lifetime_earned,

                ABS(
                    COALESCE(
                        SUM(sl.seamiles) FILTER (
                            WHERE sl.seamiles < 0
                        ),
                        0
                    )
                ) AS lifetime_spent

            FROM fmi_crew u

            LEFT JOIN public.seamiles_ledger sl
                ON sl.user_id = u.user_id

            GROUP BY
                u.user_id,
                u.full_name,
                u.rank,
                u.company_id,
                u.company_name,
                u.ship_id,
                u.ship_name
        ),

        -- =================================================
        -- WALLET KPI SUMMARY
        -- =================================================

        wallet_summary AS (
            SELECT
                COALESCE(
                    SUM(current_balance) FILTER (
                        WHERE current_balance > 0
                    ),
                    0
                ) AS total_seamiles_held,

                COUNT(*) FILTER (
                    WHERE current_balance > 0
                )::int AS people_with_seamiles,

                ROUND(
                    AVG(current_balance) FILTER (
                        WHERE current_balance > 0
                    ),
                    2
                ) AS average_seamiles_held,

                COALESCE(
                    SUM(lifetime_earned),
                    0
                ) AS total_seamiles_earned,

                COALESCE(
                    SUM(lifetime_spent),
                    0
                ) AS total_seamiles_spent

            FROM crew_wallets
        ),

        -- =================================================
        -- SHARED TIER DEFINITIONS
        -- =================================================

        tier_definitions AS (
            SELECT
                t.tier_id,
                t.name,
                t.min_seamiles,

                LEAD(t.min_seamiles) OVER (
                    ORDER BY t.min_seamiles
                ) AS max_seamiles_exclusive

            FROM JSONB_TO_RECORDSET(
                $9::jsonb
            ) AS t (
                tier_id int,
                name text,
                min_seamiles numeric
            )
        ),

        -- =================================================
        -- ASSIGN TIER TO EACH CREW MEMBER
        -- =================================================

        crew_tiers AS (
            SELECT
                cw.*,

                td.tier_id,
                td.name AS tier_name

            FROM crew_wallets cw

            JOIN tier_definitions td
                ON cw.lifetime_earned >=
                   td.min_seamiles

                AND (
                    td.max_seamiles_exclusive
                        IS NULL

                    OR cw.lifetime_earned <
                        td.max_seamiles_exclusive
                )
        ),

        -- =================================================
        -- TIER DISTRIBUTION
        -- =================================================

        tier_distribution AS (
            SELECT
                td.tier_id,
                td.name,
                td.min_seamiles,
                td.max_seamiles_exclusive,

                COUNT(ct.user_id)::int
                    AS crew_count

            FROM tier_definitions td

            LEFT JOIN crew_tiers ct
                ON ct.tier_id = td.tier_id

            GROUP BY
                td.tier_id,
                td.name,
                td.min_seamiles,
                td.max_seamiles_exclusive
        ),

        -- =================================================
        -- LIFETIME SHIP LEADERBOARD
        -- =================================================

        ship_totals AS (
            SELECT
                s.ship_id,
                s.ship_name,

                s.company_id,
                cw.company_name,

                COUNT(cw.user_id)::int
                    AS crew_count,

                COUNT(cw.user_id) FILTER (
                    WHERE cw.lifetime_earned > 0
                )::int AS earning_crew_count,

                SUM(cw.lifetime_earned)
                    AS total_seamiles_earned

            FROM crew_wallets cw

            JOIN fmi_ships s
                ON s.ship_id = cw.ship_id

                AND s.company_id = cw.company_id

            GROUP BY
                s.ship_id,
                s.ship_name,
                s.company_id,
                cw.company_name

            HAVING SUM(cw.lifetime_earned) > 0
        ),

        ranked_ships AS (
            SELECT
                ROW_NUMBER() OVER (
                    ORDER BY
                        total_seamiles_earned DESC,
                        ship_id ASC
                )::int AS rank,

                *

            FROM ship_totals
        ),

        -- =================================================
        -- LIFETIME COMPANY LEADERBOARD
        -- =================================================

        company_totals AS (
            SELECT
                company_id,
                company_name,

                COUNT(*)::int
                    AS crew_count,

                COUNT(*) FILTER (
                    WHERE lifetime_earned > 0
                )::int AS earning_crew_count,

                SUM(lifetime_earned)
                    AS total_seamiles_earned

            FROM crew_wallets

            GROUP BY
                company_id,
                company_name

            HAVING SUM(lifetime_earned) > 0
        ),

        ranked_companies AS (
            SELECT
                ROW_NUMBER() OVER (
                    ORDER BY
                        total_seamiles_earned DESC,
                        company_id ASC
                )::int AS rank,

                *

            FROM company_totals
        ),

        -- =================================================
        -- LIFETIME CREW LEADERBOARD
        -- =================================================

        ranked_crew AS (
            SELECT
                ROW_NUMBER() OVER (
                    ORDER BY
                        lifetime_earned DESC,
                        user_id ASC
                )::int AS rank,

                user_id,
                full_name,
                crew_rank,

                company_id,
                company_name,

                ship_id,
                ship_name,

                lifetime_earned
                    AS total_seamiles_earned,

                lifetime_spent
                    AS total_seamiles_spent,

                current_balance,

                tier_id AS current_tier,
                tier_name

            FROM crew_tiers

            WHERE lifetime_earned > 0
        ),

        -- =================================================
        -- EXISTING MONTHLY SHIP LEADERBOARD
        -- =================================================
        -- Preserved for backward compatibility.

        ship_crew_counts AS (
            SELECT
                ship_id,
                company_id,

                COUNT(*)::int AS crew_count

            FROM fmi_crew

            WHERE ship_id IS NOT NULL

            GROUP BY
                ship_id,
                company_id
        ),

        monthly_ship_earnings AS (
            SELECT
                s.ship_id,
                s.ship_name,
                s.company_id,
                co.company_name,

                COUNT(DISTINCT sl.user_id)::int
                    AS earning_crew_count,

                SUM(sl.seamiles)
                    AS total_seamiles_earned

            FROM public.seamiles_ledger sl

            JOIN fmi_ships s
                ON s.ship_id = sl.ship_id

                AND s.company_id = sl.company_id

            JOIN fmi_companies co
                ON co.company_id = s.company_id

            JOIN public.users u
                ON u.user_id = sl.user_id

            CROSS JOIN fmi_filter f

            WHERE sl.seamiles > 0

              AND u.role_id = 4

              AND sl.created_at >= DATE_TRUNC(
                  'month',
                  NOW(),
                  'Asia/Kolkata'
              )

              AND sl.created_at <= NOW()

              AND (
                  f.rank IS NULL

                  OR LOWER(
                      COALESCE(u.rank, '')
                  ) = LOWER(f.rank)
              )

              AND (
                  f.crew_status IS NULL

                  OR LOWER(
                      COALESCE(u.status, '')
                  ) = LOWER(f.crew_status)
              )

              AND (
                  NOT f.exclude_test

                  OR COALESCE(
                      u.is_test_user,
                      false
                  ) = false
              )

            GROUP BY
                s.ship_id,
                s.ship_name,
                s.company_id,
                co.company_name
        ),

        monthly_ranked_ships AS (
            SELECT
                ROW_NUMBER() OVER (
                    ORDER BY
                        se.total_seamiles_earned DESC,
                        se.ship_id ASC
                )::int AS rank,

                se.ship_id,
                se.ship_name,

                se.company_id,
                se.company_name,

                COALESCE(
                    sc.crew_count,
                    0
                ) AS crew_count,

                se.earning_crew_count,

                se.total_seamiles_earned

            FROM monthly_ship_earnings se

            LEFT JOIN ship_crew_counts sc
                ON sc.ship_id = se.ship_id

                AND sc.company_id = se.company_id
        )

        -- =================================================
        -- FINAL RESPONSE
        -- =================================================

        SELECT
            cs.total_crew,

            ac.active_crew_last_15_days,

            pt.pending_training,

            cs.not_ready_crew,

            cs.readiness_total,

            ws.total_seamiles_held,

            ws.people_with_seamiles,

            ws.average_seamiles_held,

            ws.total_seamiles_earned,

            ws.total_seamiles_spent,

            ROUND(
                100.0 * cs.not_ready_crew
                / NULLIF(cs.readiness_total, 0),
                2
            ) AS not_ready_percentage,

            -- Existing monthly earnings

            (
                SELECT COALESCE(
                    SUM(total_seamiles_earned),
                    0
                )

                FROM monthly_ship_earnings

            ) AS earned_this_month,

            -- Existing monthly top 5 leaderboard

            (
                SELECT COALESCE(
                    JSONB_AGG(
                        TO_JSONB(rs)
                        ORDER BY rs.rank
                    ),
                    '[]'::jsonb
                )

                FROM monthly_ranked_ships rs

                WHERE rs.rank <= 5

            ) AS leaderboard,

            -- Overall five-tier distribution

            (
                SELECT COALESCE(
                    JSONB_AGG(
                        TO_JSONB(td)
                        ORDER BY td.tier_id
                    ),
                    '[]'::jsonb
                )

                FROM tier_distribution td

            ) AS tier_distribution,

            -- New lifetime ship leaderboard

            (
                SELECT COALESCE(
                    JSONB_AGG(
                        TO_JSONB(rs)
                        ORDER BY rs.rank
                    ),
                    '[]'::jsonb
                )

                FROM ranked_ships rs

                WHERE rs.rank <= 10

            ) AS ship_leaderboard,

            -- New lifetime company leaderboard

            (
                SELECT COALESCE(
                    JSONB_AGG(
                        TO_JSONB(rc)
                        ORDER BY rc.rank
                    ),
                    '[]'::jsonb
                )

                FROM ranked_companies rc

                WHERE rc.rank <= 10

            ) AS company_leaderboard,

            -- New lifetime crew leaderboard

            (
                SELECT COALESCE(
                    JSONB_AGG(
                        TO_JSONB(rc)
                        ORDER BY rc.rank
                    ),
                    '[]'::jsonb
                )

                FROM ranked_crew rc

                WHERE rc.rank <= 10

            ) AS crew_leaderboard

        FROM crew_summary cs

        CROSS JOIN active_crew ac

        CROSS JOIN pending_training pt

        CROSS JOIN wallet_summary ws
        `,
        params
    );

    const data = rows[0];

    const toNullableNumber = (value) =>
        value == null
            ? null
            : Number(value);

    return {
        // =============================================
        // EXISTING FIELDS
        // =============================================

        total_crew: Number(
            data.total_crew
        ),

        active_crew_last_15_days: Number(
            data.active_crew_last_15_days
        ),

        pending_training: Number(
            data.pending_training
        ),

        not_ready_crew: Number(
            data.not_ready_crew
        ),

        readiness_total: Number(
            data.readiness_total
        ),

        earned_this_month: Number(
            data.earned_this_month
        ),

        leaderboard:
            data.leaderboard || [],

        total_seamiles_earned: Number(
            data.total_seamiles_earned
        ),

        total_seamiles_spent: Number(
            data.total_seamiles_spent
        ),

        // =============================================
        // NEW KPI SUMMARY
        // =============================================

        summary: {
            total_crew: Number(
                data.total_crew
            ),

            total_seamiles_held: Number(
                data.total_seamiles_held
            ),

            people_with_seamiles: Number(
                data.people_with_seamiles
            ),

            average_seamiles_held:
                toNullableNumber(
                    data.average_seamiles_held
                ),

            not_ready_crew: Number(
                data.not_ready_crew
            ),

            readiness_total: Number(
                data.readiness_total
            ),

            not_ready_percentage:
                toNullableNumber(
                    data.not_ready_percentage
                ),
        },

        // =============================================
        // FIVE-TIER DISTRIBUTION
        // =============================================

        tier_distribution:
            data.tier_distribution || [],

        // =============================================
        // THREE LIFETIME LEADERBOARDS
        // =============================================

        leaderboards: {
            ships:
                data.ship_leaderboard || [],

            companies:
                data.company_leaderboard || [],

            crew:
                data.crew_leaderboard || [],
        },
    };
}
// ------------------------------------------------------------
// ROUTER ENTRY POINTS
// ------------------------------------------------------------
// ============================================================
// COMPETENCY PILLAR SCOPE
// ============================================================

const withCompetencyPillars = (handler) => {

    return (scope, req) => {

        return handler(

            {
                ...scope,

                matrixPillars: true
            },

            req

        );

    };

};

// ============================================================
// ROUTER ENTRY POINTS
// ============================================================

export const SECTIONS = {

    snapshot,

    trainingTrend,

    incidentRequests,

    // Certificate-based competency pillars
    pillars: withCompetencyPillars(pillars),

    // Historical pillar performance
    pillarTrends: withCompetencyPillars(pillarTrends),

    readiness,

    companies,

    companyFleet,

    // Company-wise pillar comparison
    companyComparison: withCompetencyPillars(companyComparison),

    // Department-wise pillar comparison
    departments: withCompetencyPillars(departments),

    // Rank-wise pillar performance
    rankMatrix: withCompetencyPillars(rankMatrix),

    certificates,

    attention,

    topGaps,

    seamiles

};

export const getAnalyticsLiveSection = async (req, res) => {
  try {
    const name = req.params.section;
    const fn = Object.prototype.hasOwnProperty.call(SECTIONS, name) ? SECTIONS[name] : null;
    if (!fn) return res.status(404).json({ success: false, message: `Unknown section: ${name}` });
    const scope = fmiScope(req);
    const data = await fn(scope, req);
    return res.status(200).json({ success: true, data, filters: scope.filters });
  } catch (error) {
    return fmiSendError(res, error, "getAnalyticsLiveSection");
  }
};

export const getAnalyticsLiveAll = async (req, res) => {
  try {
    const scope = fmiScope(req);
    const names = Object.keys(SECTIONS);
    const settled = await Promise.allSettled(names.map((n) => SECTIONS[n](scope, req)));
    const data = {};
    const errors = {};
    settled.forEach((r, i) => {
      if (r.status === "fulfilled") data[names[i]] = r.value;
      else {
        console.error(`analytics-live ${names[i]}:`, r.reason);
        errors[names[i]] = r.reason?.message || "Failed";
      }
    });
    return res.status(200).json({ success: true, data, errors, filters: scope.filters });
  } catch (error) {
    return fmiSendError(res, error, "getAnalyticsLiveAll");
  }
};

// ============================================================
// COMPETENCY MATRIX - PILLARS DATA
// ============================================================

// ============================================================
// COMPETENCY MATRIX - RANKS AND DEPARTMENTS
// ============================================================

export async function getMatrixRanksData(scope) {

  // Use competency-specific analytics scope.

  scope = {

    ...scope,

    matrixPillars: true

  };

  const rows = await rankSums(scope);

  const rankMap = new Map();

  const departmentMap = new Map();

  // ========================================================
  // NORMALIZE AND MERGE RANKS
  // ========================================================

  for (const row of rows) {

    const rankKey = normalizeMatrixRank(row.rank);

    if (!rankMap.has(rankKey)) {

      rankMap.set(rankKey, {

        sums: {},

        variants: new Set()

      });

    }

    const entry = rankMap.get(rankKey);

    entry.sums = addSums(entry.sums, row);

    if (row.rank != null) {

      entry.variants.add(row.rank);

    }

  }

  // ========================================================
  // BUILD INDIVIDUAL RANK ROWS
  // ========================================================

  const rankRows = [];

  for (const [rankKey, entry] of rankMap.entries()) {

    const rankName = formatMatrixRank(rankKey);

    const rankVariants = [...entry.variants];

    // Reuse existing department classification.

    let department =
      departmentOf(rankName) || "Other";

    // Try original rank text if normalized rank is unclassified.

    if (department === "Other") {

      for (const variant of rankVariants) {

        const classified = departmentOf(variant);

        if (classified && classified !== "Other") {

          department = classified;

          break;

        }

      }

    }

    // ======================================================
    // AGGREGATE DEPARTMENT SUMS
    // ======================================================

    departmentMap.set(

      department,

      addSums(

        departmentMap.get(department) || {},

        entry.sums

      )

    );

    // ======================================================
    // CREATE RANK ROW
    // ======================================================

    rankRows.push(

      buildMatrixRankRow({

        key: `rank:${rankKey}`,

        name: rankName,

        sums: entry.sums,

        rowType: "rank",

        department,

        rankVariants

      })

    );

  }

  // ========================================================
  // BUILD DEPARTMENT SUMMARY ROWS
  // ========================================================

  const departmentRows = Array.from(
    departmentMap.entries()
  ).map(([department, sums]) =>

    buildMatrixRankRow({

      key: `department:${department.toLowerCase()}`,

      name: department,

      sums,

      rowType: "department",

      department

    })

  );

  // ========================================================
  // SORT DEPARTMENTS
  // ========================================================

  const departmentOrder = {

    deck: 1,

    engine: 2,

    catering: 3,

    other: 4

  };

  departmentRows.sort((a, b) => {

    const orderA =
      departmentOrder[a.name.toLowerCase()] ?? 99;

    const orderB =
      departmentOrder[b.name.toLowerCase()] ?? 99;

    return orderA - orderB;

  });

  // ========================================================
  // SORT RANKS
  // ========================================================

  const rankOrder = {

    "master": 1,

    "chief officer": 2,

    "2nd officer": 3,

    "3rd officer": 4,

    "cadet": 5,

    "deck cadet": 6,

    "bosun": 7,

    "ab": 8,

    "os": 9,

    "chief engineer": 10,

    "2nd engineer": 11,

    "3rd engineer": 12,

    "4th engineer": 13,

    "electrician": 14,

    "eto": 15,

    "fitter": 16,

    "oiler": 17,

    "wiper": 18,

    "engine cadet": 19,

    "cook": 20,

    "steward": 21

  };

  rankRows.sort((a, b) => {

    const keyA = normalizeMatrixRank(a.name);

    const keyB = normalizeMatrixRank(b.name);

    const orderA = rankOrder[keyA] ?? 999;

    const orderB = rankOrder[keyB] ?? 999;

    return (

      orderA - orderB ||

      a.name.localeCompare(b.name)

    );

  });

  // ========================================================
  // TOTAL CREW
  // ========================================================

  const totalCrew = rankRows.reduce(

    (total, row) => total + row.crew,

    0

  );

  // ========================================================
  // FINAL RESPONSE
  // ========================================================

  return {

    total_crew: totalCrew,

    total_ranks: rankRows.length,

    pillars: PILLARS,

    departments: departmentRows,

    ranks: rankRows,

    display_modes: [

      "level",

      "percent"

    ],

    scale: "1 to 4, calculated as 1 + 3 x pillar percent / 100",

    legend: [

      {
        level: 4,
        label: "Expert",
        rule: "3.5 and above"
      },

      {
        level: 3,
        label: "Proficient",
        rule: "3.0 to below 3.5"
      },

      {
        level: 2,
        label: "Developing",
        rule: "2.5 to below 3.0"
      },

      {
        level: 1,
        label: "Gap",
        rule: "Below 2.5"
      }

    ]

  };

}

// ============================================================
// COMPETENCY MATRIX - PILLARS DATA
// ============================================================

export async function getMatrixPillarsData(scope) {

  // ========================================================
  // ENABLE COMPETENCY-SPECIFIC ANALYTICS SCOPE
  // ========================================================

  scope = {

    ...scope,

    matrixPillars: true

  };

  // ========================================================
  // FETCH PILLARS AND COVERAGE DATA
  // ========================================================

  const [existingData, coverageRows] =
    await Promise.all([

      // Fetch existing pillar calculations.

      pillars(scope),

      // Count distinct crew with measurable results.

      q(

        `
        ${getPillarCombinedCte(scope)}

        SELECT

          COUNT(*)::int AS total_crew,

          COUNT(*) FILTER (

            WHERE

              p.training_eligible > 0

              OR p.assessment_evaluated > 0

              OR p.immersive_attempted > 0

              OR p.certificates_held > 0

              OR p.readiness_score IS NOT NULL

          )::int AS people_with_results

        FROM fmi_per_crew p
        `,

        withoutDates(scope)

      )

    ]);

  const coverage =
    coverageRows[0] || {};

  // ========================================================
  // ADD GAP AND STATUS INFORMATION
  // ========================================================

  const pillarRows =
    existingData.pillars.map((pillar) => {

      const achieved =

        pillar.value == null

          ? null

          : Number(pillar.value);

      const required =
        Number(pillar.required);

      const gap =

        achieved == null

          ? null

          : round(

              Math.max(
                required - achieved,
                0
              ),

              1

            );

      let status = "no_results";

      if (achieved != null) {

        status =

          achieved >= required

            ? "met"

            : "below_target";

      }

      return {

        ...pillar,

        achieved,

        required,

        gap,

        status,

        metrics:

          existingData.measures[pillar.key] || []

      };

    });

  // ========================================================
  // PILLAR KPI CALCULATIONS
  // ========================================================

  const measuredPillars =
    pillarRows.filter(

      (pillar) => pillar.achieved != null

    );

  const pillarsMet =
    measuredPillars.filter(

      (pillar) => pillar.status === "met"

    ).length;

  const pillarsBelowTarget =
    measuredPillars.filter(

      (pillar) => pillar.status === "below_target"

    ).length;

  const pillarsWithoutResults =

    pillarRows.length -
    measuredPillars.length;

  // ========================================================
  // FIND LARGEST SHORTFALL
  // ========================================================

  const largestShortfall = measuredPillars

    .filter(

      (pillar) => pillar.gap > 0

    )

    .reduce((largest, current) => {

      if (
        !largest ||
        current.gap > largest.gap
      ) {

        return current;

      }

      return largest;

    }, null);

  // ========================================================
  // FINAL RESPONSE
  // ========================================================

  return {

    summary: {

      competency_index:

        existingData.index.value,

      required_index:

        existingData.index.target,

      total_pillars:

        pillarRows.length,

      pillars_measured:

        measuredPillars.length,

      pillars_met:

        pillarsMet,

      pillars_below_target:

        pillarsBelowTarget,

      pillars_without_results:

        pillarsWithoutResults,

      largest_shortfall:

        largestShortfall

          ? {

              key: largestShortfall.key,

              label: largestShortfall.label,

              achieved: largestShortfall.achieved,

              required: largestShortfall.required,

              gap: largestShortfall.gap

            }

          : null,

      people_with_results:

        Number(
          coverage.people_with_results || 0
        ),

      total_crew:

        Number(
          coverage.total_crew || 0
        )

    },

    pillars: pillarRows,

    index: existingData.index,

    measures: existingData.measures,

    last_month_end: existingData.lastMonthEnd

  };

}