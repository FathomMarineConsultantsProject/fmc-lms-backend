// ============================================================
// TEST ENVIRONMENT SETUP
// ============================================================

import assert from "node:assert/strict";

const env = process.env;


// ============================================================
// AUTHENTICATION TOKENS
// ============================================================

export const tokens = {

    superAdmin:
        env.TEST_SUPERADMIN_TOKEN?.trim() || null,

    admin:
        env.TEST_ADMIN_TOKEN?.trim() || null,

    subAdmin:
        env.TEST_SUBADMIN_TOKEN?.trim() || null,

    crew:
        env.TEST_CREW_TOKEN?.trim() || null

};


// ============================================================
// TEST CONFIGURATION
// ============================================================

export const config = {

    baseUrl: (
        env.TEST_BASE_URL ||
        "http://localhost:5000"
    ).replace(/\/+$/, ""),

    defaultToken:
        tokens.superAdmin ||
        tokens.admin ||
        null,

    timeout:
        Number(env.TEST_TIMEOUT_MS || 60000),

    allowWrites:
        env.TEST_ALLOW_WRITES === "true",

    excludeTestUsers:
        env.TEST_EXCLUDE_TEST_USERS === "true"

};


if (!config.defaultToken) {

    throw new Error(
        "Set TEST_SUPERADMIN_TOKEN or TEST_ADMIN_TOKEN"
    );

}

if (
    !Number.isFinite(config.timeout) ||
    config.timeout < 1000
) {

    throw new Error(
        "Invalid TEST_TIMEOUT_MS"
    );

}


// ============================================================
// VALIDATE NUMERIC USER / SHIP IDs
// ============================================================

function optionalInteger(value) {

    if (
        value === undefined ||
        value === null ||
        String(value).trim() === ""
    ) {
        return null;
    }

    const number = Number(value);

    if (
        !Number.isSafeInteger(number) ||
        number <= 0 ||
        number > 2147483647
    ) {

        throw new Error(
            `Invalid integer fixture: ${value}`
        );

    }

    return number;
}


// ============================================================
// TEST FIXTURES
// ============================================================

export const fixtures = {

    companyId:
        env.TEST_COMPANY_ID || null,

    otherCompanyId:
        env.TEST_OTHER_COMPANY_ID || null,

    shipId:
        optionalInteger(env.TEST_SHIP_ID),

    userId:
        optionalInteger(env.TEST_USER_ID),

    responsibleUserId:
        optionalInteger(
            env.TEST_RESPONSIBLE_USER_ID
        ),

    // Keep BIGINT and UUID identifiers as strings
    courseId:
        env.TEST_COURSE_ID || null,

    assessmentId:
        env.TEST_ASSESSMENT_ID || null,

    courseCompetency:
        env.TEST_COURSE_COMPETENCY ||
        "navigation",

    assessmentCompetency:
        env.TEST_ASSESSMENT_COMPETENCY ||
        "navigation",

    readyCoursePlanId:
        env.TEST_READY_COURSE_PLAN_ID || null,

    readyAssessmentPlanId:
        env.TEST_READY_ASSESSMENT_PLAN_ID || null

};


// ============================================================
// SHARED COMPANY AND VESSEL FILTERS
// ============================================================

export const testScope = {

    excludeTest:
        String(config.excludeTestUsers),

    ...(fixtures.companyId && {
        company_id: fixtures.companyId
    }),

    ...(fixtures.shipId && {
        ship_id: fixtures.shipId
    })

};


// ============================================================
// CHECK REQUIRED FIXTURES
// ============================================================

export function requireFixtures(...keys) {

    for (const key of keys) {

        const value = fixtures[key];

        assert.ok(

            value !== null &&
            value !== undefined &&
            value !== "",

            `Missing test fixture: ${key}`

        );

    }

}


// ============================================================
// DATE HELPERS
// ============================================================

export function daysFromNow(days = 0) {

    const date = new Date();

    date.setUTCDate(
        date.getUTCDate() + days
    );

    return date
        .toISOString()
        .slice(0, 10);

}


export function addMonths(dateString, months) {

    const [year, month, day] =
        dateString.split("-").map(Number);

    const target = new Date(
        Date.UTC(year, month - 1 + months, 1)
    );

    const lastDay = new Date(
        Date.UTC(
            target.getUTCFullYear(),
            target.getUTCMonth() + 1,
            0
        )
    ).getUTCDate();

    target.setUTCDate(
        Math.min(day, lastDay)
    );

    return target
        .toISOString()
        .slice(0, 10);

}


// ============================================================
// TEST DATA BUILDERS
// ============================================================

export function buildCoursePlan(overrides = {}) {

    requireFixtures(
        "userId",
        "courseId",
        "responsibleUserId"
    );

    return {

        user_id: fixtures.userId,

        gap_type: "training",

        gap_course_id: fixtures.courseId,

        action_type: "assign_course",

        course_id: fixtures.courseId,

        responsible_user_id:
            fixtures.responsibleUserId,

        due_date: daysFromNow(30),

        note: "Automated course development plan test",

        ...overrides

    };

}


export function buildAssessmentPlan(overrides = {}) {

    requireFixtures(
        "userId",
        "assessmentId",
        "responsibleUserId"
    );

    return {

        user_id: fixtures.userId,

        gap_type: "assessment",

        gap_assessment_id:
            fixtures.assessmentId,

        action_type: "retake_assessment",

        assessment_id:
            fixtures.assessmentId,

        responsible_user_id:
            fixtures.responsibleUserId,

        due_date: daysFromNow(30),

        note: "Automated assessment development plan test",

        ...overrides

    };

}


export function buildSignoff(overrides = {}) {

    return {

        user_id: fixtures.userId,

        competency:
            fixtures.courseCompetency,

        competency_level: 3,

        assessor_name:
            "Automated Test Assessor",

        verification_method:
            "observed_on_job",

        signoff_date: daysFromNow(),

        review_interval_months: 12,

        ...overrides

    };

}