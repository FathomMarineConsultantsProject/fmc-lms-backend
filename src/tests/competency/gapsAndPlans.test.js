import test from "node:test";
import assert from "node:assert/strict";

import {

    config,
    fixtures,
    testScope,
    requireFixtures,
    daysFromNow,
    buildCoursePlan,
    buildAssessmentPlan

} from "../setup.js";

import {

    api,
    assertStatus,
    assertCount,
    getData,
    getRows,
    getPlan

} from "../helpers/apiClient.js";


// ============================================================
// 1. GET GAPS OVERVIEW
// ============================================================

test("Gaps: fetch overview successfully", async () => {

    const response = await api.get(

        "/gaps/overview",

        {
            query: testScope
        }

    );

    assertStatus(response, 200);

    const data = getData(response);

    assert.ok(data.summary);

    assert.ok(

        Array.isArray(
            data.pending_courses_by_department
        )

    );

    assert.ok(

        Array.isArray(
            data.unresolved_assessments
        )

    );

});


// ============================================================
// 2. VALIDATE GAPS KPI COUNTS
// ============================================================

test("Gaps: validate overview KPIs", async () => {

    const response = await api.get(

        "/gaps/overview",

        {
            query: testScope
        }

    );

    assertStatus(response, 200);

    const { summary } = getData(response);

    const fields = [

        "total_crew",
        "people_with_gaps",
        "courses_to_finish",
        "people_with_failed_assessments",
        "development_plans_open",
        "overdue_plans",
        "people_without_plans"

    ];

    for (const field of fields) {

        assertCount(
            summary[field],
            field
        );

    }

    assert.ok(

        Number(summary.people_with_gaps) <=
        Number(summary.total_crew)

    );

    assert.ok(

        Number(summary.overdue_plans) <=
        Number(summary.development_plans_open)

    );

});


// ============================================================
// 3. GET SEAFARERS WITH GAPS
// ============================================================

test("Gaps: fetch seafarers with pagination", async () => {

    const response = await api.get(

        "/gaps/seafarers",

        {

            query: {

                ...testScope,

                page: 1,
                limit: 10

            }

        }

    );

    assertStatus(response, 200);

    const rows = getRows(response);

    assert.ok(rows.length <= 10);

    for (const row of rows) {

        assert.ok(
            row.user_id,
            "Missing seafarer ID"
        );

    }

});


// ============================================================
// 4. FILTER FAILED ASSESSMENTS
// ============================================================

test("Gaps: filter failed assessments", async () => {

    const response = await api.get(

        "/gaps/seafarers",

        {

            query: {

                ...testScope,

                filter: "failed_assessment"

            }

        }

    );

    assertStatus(response, 200);

    getRows(response);

});


// ============================================================
// 5. FILTER SEAFARERS WITHOUT PLANS
// ============================================================

test("Gaps: filter seafarers without plans", async () => {

    const response = await api.get(

        "/gaps/seafarers",

        {

            query: {

                ...testScope,

                filter: "no_plan"

            }

        }

    );

    assertStatus(response, 200);

    getRows(response);

});


// ============================================================
// 6. GET INDIVIDUAL SEAFARER GAPS
// ============================================================

test(

    "Gaps: fetch individual seafarer details",

    {
        skip: !fixtures.userId
    },

    async () => {

        const response = await api.get(

            `/gaps/seafarers/${fixtures.userId}`,

            {
                query: testScope
            }

        );

        assertStatus(response, 200);

        const data = getData(response);

        assert.equal(

            Number(data.user_id),

            fixtures.userId

        );

    }

);


// ============================================================
// 7. VALIDATE INVALID PAGINATION
// ============================================================

test("Gaps: reject invalid pagination", async () => {

    const response = await api.get(

        "/gaps/seafarers",

        {

            query: {
                page: -1,
                limit: 0
            }

        }

    );

    assertStatus(response, 400);

});


// ============================================================
// 8. GET ALL DEVELOPMENT PLANS
// ============================================================

test("Plans: fetch all development plans", async () => {

    const response = await api.get(

        "/development-plans",

        {

            query: {

                ...testScope,

                page: 1,
                limit: 10

            }

        }

    );

    assertStatus(response, 200);

    const rows = getRows(response);

    assert.ok(rows.length <= 10);

});


// ============================================================
// 9. DEVELOPMENT PLAN STATUS FILTERS
// ============================================================

for (const status of [

    "open",
    "in_progress",
    "awaiting_verification",
    "completed",
    "cancelled",
    "overdue"

]) {

    test(`Plans: filter status ${status}`, async () => {

        const response = await api.get(

            "/development-plans",

            {

                query: {

                    ...testScope,

                    status

                }

            }

        );

        assertStatus(response, 200);

        getRows(response);

    });

}


// ============================================================
// 10. INVALID DEVELOPMENT PLAN ACTION
// ============================================================

test("Plans: reject unsupported action", async () => {

    const response = await api.post(

        "/development-plans",

        {

            user_id: "invalid-user",

            gap_type: "training",

            action_type: "invalid_action",

            due_date: daysFromNow(30)

        },

        {
            query: testScope
        }

    );

    assertStatus(response, 400);

});


// ============================================================
// 11. INVALID DEVELOPMENT PLAN ID
// ============================================================

test("Plans: reject invalid plan ID", async () => {

    const response = await api.get(

        "/development-plans/invalid-id",

        {
            query: testScope
        }

    );

    assertStatus(response, 400);

});


// ============================================================
// 12. COURSE DEVELOPMENT PLAN WORKFLOW
// ============================================================

test(

    "Plans: course assignment workflow",

    {

        skip: config.allowWrites

            ? false

            : "Enable TEST_ALLOW_WRITES on an isolated test database"

    },

    async (t) => {

        requireFixtures(

            "userId",
            "courseId",
            "responsibleUserId"

        );

        const body = buildCoursePlan();

        // CREATE PLAN
        const created = await api.post(

            "/development-plans",

            body,

            {
                query: testScope
            }

        );

        assertStatus(created, 201);

        const plan = getPlan(created);

        const planId = String(plan.plan_id);

        t.diagnostic(
            `Created course plan: ${planId}`
        );

        assert.equal(

            plan.action_type,

            "assign_course"

        );

        assert.ok(

            plan.enrollment_id ||
            getData(created).assignment?.enrollment_id,

            "Course enrollment reference is missing"

        );

        // GET CREATED PLAN
        const fetched = await api.get(

            `/development-plans/${planId}`,

            {
                query: testScope
            }

        );

        assertStatus(fetched, 200);

        assert.equal(

            String(getPlan(fetched).plan_id),

            planId

        );

        // PREVENT DUPLICATE ACTIVE PLAN
        const duplicate = await api.post(

            "/development-plans",

            body,

            {
                query: testScope
            }

        );

        assertStatus(duplicate, 409);

        // UPDATE PLAN
        const updated = await api.patch(

            `/development-plans/${planId}`,

            {

                due_date: daysFromNow(45),

                note: "Updated by automated test"

            },

            {
                query: testScope
            }

        );

        assertStatus(updated, 200);

        // VERIFY UPDATE
        const afterUpdate = await api.get(

            `/development-plans/${planId}`,

            {
                query: testScope
            }

        );

        assertStatus(afterUpdate, 200);

        assert.equal(

            getPlan(afterUpdate).note,

            "Updated by automated test"

        );

        // REJECT DIRECT COMPLETION
        const directCompletion = await api.patch(

            `/development-plans/${planId}`,

            {
                status: "completed"
            },

            {
                query: testScope
            }

        );

        assertStatus(directCompletion, 400);

        // CANCEL CREATED TEST PLAN
        const cancelled = await api.patch(

            `/development-plans/${planId}`,

            {
                status: "cancelled"
            },

            {
                query: testScope
            }

        );

        assertStatus(cancelled, 200);

        const finalPlan = await api.get(

            `/development-plans/${planId}`,

            {
                query: testScope
            }

        );

        assertStatus(finalPlan, 200);

        assert.equal(

            getPlan(finalPlan).status,

            "cancelled"

        );

    }

);


// ============================================================
// 13. ASSESSMENT DEVELOPMENT PLAN WORKFLOW
// ============================================================

test(

    "Plans: assessment assignment workflow",

    {

        skip: config.allowWrites

            ? false

            : "Enable TEST_ALLOW_WRITES on an isolated test database"

    },

    async (t) => {

        requireFixtures(

            "userId",
            "assessmentId",
            "responsibleUserId"

        );

        const body = buildAssessmentPlan();

        // CREATE ASSESSMENT PLAN
        const created = await api.post(

            "/development-plans",

            body,

            {
                query: testScope
            }

        );

        assertStatus(created, 201);

        const plan = getPlan(created);

        const planId = String(plan.plan_id);

        t.diagnostic(
            `Created assessment plan: ${planId}`
        );

        assert.equal(

            plan.action_type,

            "retake_assessment"

        );

        assert.equal(

            plan.assessment_id,

            fixtures.assessmentId

        );

        // VERIFY PLAN
        const fetched = await api.get(

            `/development-plans/${planId}`,

            {
                query: testScope
            }

        );

        assertStatus(fetched, 200);

        assert.equal(

            String(getPlan(fetched).plan_id),

            planId

        );

        // PREVENT DUPLICATE ACTIVE PLAN
        const duplicate = await api.post(

            "/development-plans",

            body,

            {
                query: testScope
            }

        );

        assertStatus(duplicate, 409);

        // REJECT DIRECT COMPLETION
        const completion = await api.patch(

            `/development-plans/${planId}`,

            {
                status: "completed"
            },

            {
                query: testScope
            }

        );

        assertStatus(completion, 400);

        // CANCEL CREATED TEST PLAN
        const cancelled = await api.patch(

            `/development-plans/${planId}`,

            {
                status: "cancelled"
            },

            {
                query: testScope
            }

        );

        assertStatus(cancelled, 200);

    }

);