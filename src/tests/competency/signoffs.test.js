import test from "node:test";
import assert from "node:assert/strict";

import {

    config,
    fixtures,
    testScope,
    requireFixtures,
    daysFromNow,
    addMonths,
    buildSignoff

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
// 1. GET SIGN-OFF OVERVIEW
// ============================================================

test("Sign-offs: fetch overview", async () => {

    const response = await api.get(

        "/signoffs/overview",

        {
            query: testScope
        }

    );

    assertStatus(response, 200);

    const data = getData(response);

    const fields = [

        "total_crew",
        "signoffs_recorded",
        "people_signed_off",
        "proficient_or_expert",
        "to_check_again",
        "overdue",
        "valid_signoffs"

    ];

    for (const field of fields) {

        assertCount(
            data[field],
            field
        );

    }

    assert.ok(

        data.people_signed_off <=
        data.total_crew

    );

    assert.ok(

        data.people_signed_off <=
        data.signoffs_recorded

    );

    assert.ok(

        data.overdue <=
        data.to_check_again

    );

    assert.ok(

        data.proficient_or_expert <=
        data.signoffs_recorded

    );

});


// ============================================================
// 2. GET SEAFARERS FOR MODAL
// ============================================================

test("Sign-offs: fetch seafarer options", async () => {

    const response = await api.get(

        "/signoffs/seafarers",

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

    for (const user of rows) {

        assert.ok(user.user_id);

        assert.ok(user.company_id);

    }

});


// ============================================================
// 3. SEARCH SEAFARERS
// ============================================================

test("Sign-offs: search seafarers by name or ship", async () => {

    const response = await api.get(

        "/signoffs/seafarers",

        {

            query: {

                ...testScope,

                search: "diamond",

                page: 1,

                limit: 25

            }

        }

    );

    assertStatus(response, 200);

    const rows = getRows(response);

    for (const user of rows) {

        const searchableText = [

            user.full_name,
            user.ship_name,
            user.seafarer_id

        ]

            .filter(Boolean)

            .join(" ")

            .toLowerCase();

        assert.ok(

            searchableText.includes("diamond")

        );

    }

});


// ============================================================
// 4. GET ALL SIGN-OFFS
// ============================================================

test("Sign-offs: fetch sign-off records", async () => {

    const response = await api.get(

        "/signoffs",

        {

            query: {

                ...testScope,

                page: 1,

                limit: 25

            }

        }

    );

    assertStatus(response, 200);

    const rows = getRows(response);

    assert.ok(rows.length <= 25);

    for (const row of rows) {

        assert.ok(row.signoff_id);

        assert.ok(row.user_id);

    }

});


// ============================================================
// 5. FILTER BY COMPETENCY
// ============================================================

test("Sign-offs: filter by competency", async () => {

    const response = await api.get(

        "/signoffs",

        {

            query: {

                ...testScope,

                competency: "navigation"

            }

        }

    );

    assertStatus(response, 200);

    for (const row of getRows(response)) {

        assert.equal(

            row.competency,

            "navigation"

        );

    }

});


// ============================================================
// 6. FILTER BY LEVEL
// ============================================================

test("Sign-offs: filter by proficiency level", async () => {

    const response = await api.get(

        "/signoffs",

        {

            query: {

                ...testScope,

                competency_level: 3

            }

        }

    );

    assertStatus(response, 200);

    for (const row of getRows(response)) {

        assert.equal(

            Number(row.competency_level),

            3

        );

    }

});


// ============================================================
// 7. FILTER BY REVIEW STATUS
// ============================================================

for (const status of [

    "valid",
    "review_due",
    "overdue"

]) {

    test(`Sign-offs: filter ${status}`, async () => {

        const response = await api.get(

            "/signoffs",

            {

                query: {

                    ...testScope,

                    review_status: status

                }

            }

        );

        assertStatus(response, 200);

        for (const row of getRows(response)) {

            assert.equal(

                row.review_status,

                status

            );

        }

    });

}


// ============================================================
// 8. VALIDATE INVALID SIGN-OFF REQUESTS
// ============================================================

const invalidRequests = [

    {

        name: "invalid competency",

        body: {
            competency: "invalid_competency"
        }

    },

    {

        name: "invalid proficiency level",

        body: {
            competency_level: 5
        }

    },

    {

        name: "empty assessor name",

        body: {
            assessor_name: " "
        }

    },

    {

        name: "invalid verification method",

        body: {
            verification_method: "invalid_method"
        }

    },

    {

        name: "invalid review interval",

        body: {
            review_interval_months: 7
        }

    },

    {

        name: "invalid sign-off date",

        body: {
            signoff_date: "invalid-date"
        }

    },

    {

        name: "impossible calendar date",

        body: {
            signoff_date: "2026-02-30"
        }

    }

];


for (const invalid of invalidRequests) {

    test(

        `Sign-offs: reject ${invalid.name}`,

        async () => {

            const response = await api.post(

                "/signoffs",

                buildSignoff({

                    user_id:
                        fixtures.userId ??
                        2147483647,

                    ...invalid.body

                }),

                {
                    query: testScope
                }

            );

            assertStatus(response, 400);

        }

    );

}


// ============================================================
// 9. INVALID SIGN-OFF ID
// ============================================================

test("Sign-offs: reject invalid ID", async () => {

    const response = await api.get(

        "/signoffs/invalid-id",

        {
            query: testScope
        }

    );

    assertStatus(response, 400);

});


// ============================================================
// 10. INVALID REVIEW STATUS
// ============================================================

test("Sign-offs: reject invalid review status", async () => {

    const response = await api.get(

        "/signoffs",

        {

            query: {

                review_status: "invalid_status"

            }

        }

    );

    assertStatus(response, 400);

});


// ============================================================
// 11. REJECT FUTURE SIGN-OFF DATE
// ============================================================

test(

    "Sign-offs: reject future date",

    {

        skip: !config.allowWrites

            ? "Requires isolated write-test environment"

            : !fixtures.userId

                ? "Set TEST_USER_ID"

                : false

    },

    async () => {

        const response = await api.post(

            "/signoffs",

            buildSignoff({

                signoff_date: daysFromNow(30)

            }),

            {
                query: testScope
            }

        );

        assertStatus(response, 400);

    }

);


// ============================================================
// 12. CREATE MANUAL SIGN-OFF AND VERIFY
// ============================================================

test(

    "Sign-offs: create record and calculate review date",

    {

        skip: config.allowWrites

            ? false

            : "Enable TEST_ALLOW_WRITES on isolated database"

    },

    async (t) => {

        requireFixtures("userId");

        const body = buildSignoff();

        // CREATE SIGN-OFF
        const created = await api.post(

            "/signoffs",

            body,

            {
                query: testScope
            }

        );

        assertStatus(created, 201);

        const signoff = getData(created);

        assert.ok(signoff.signoff_id);

        assert.equal(

            signoff.user_id,

            fixtures.userId

        );

        assert.equal(

            signoff.competency,

            body.competency

        );

        assert.equal(

            signoff.competency_level,

            3

        );

        assert.equal(

            signoff.assessor_name,

            body.assessor_name

        );

        assert.equal(

            signoff.plan_id,

            null

        );

        // VERIFY GENERATED REVIEW DATE
        const expectedReviewDate = addMonths(

            body.signoff_date,

            body.review_interval_months

        );

        assert.equal(

            String(
                signoff.next_review_date
            ).slice(0, 10),

            expectedReviewDate

        );

        t.diagnostic(

            `Created sign-off: ${signoff.signoff_id}`

        );

        // GET CREATED SIGN-OFF
        const fetched = await api.get(

            `/signoffs/${signoff.signoff_id}`,

            {
                query: testScope
            }

        );

        assertStatus(fetched, 200);

        const record = getData(fetched);

        assert.equal(

            String(record.signoff_id),

            String(signoff.signoff_id)

        );

        assert.equal(

            record.review_status,

            "valid"

        );

    }

);


// ============================================================
// 13. VERIFY SIGN-OFF HISTORY
// ============================================================

test(

    "Sign-offs: preserve history and show latest record",

    {

        skip: config.allowWrites

            ? false

            : "Enable TEST_ALLOW_WRITES on isolated database"

    },

    async () => {

        requireFixtures("userId");

        // FIRST SIGN-OFF
        const first = await api.post(

            "/signoffs",

            buildSignoff({

                competency_level: 2

            }),

            {
                query: testScope
            }

        );

        assertStatus(first, 201);

        const firstRecord = getData(first);

        // SECOND SIGN-OFF
        const second = await api.post(

            "/signoffs",

            buildSignoff({

                competency_level: 4

            }),

            {
                query: testScope
            }

        );

        assertStatus(second, 201);

        const secondRecord = getData(second);

        assert.notEqual(

            String(firstRecord.signoff_id),

            String(secondRecord.signoff_id)

        );

        // LATEST SIGN-OFF
        const latest = await api.get(

            "/signoffs",

            {

                query: {

                    ...testScope,

                    user_id: fixtures.userId,

                    competency:
                        fixtures.courseCompetency,

                    latest_only: true

                }

            }

        );

        assertStatus(latest, 200);

        const latestRows = getRows(latest);

        assert.equal(latestRows.length, 1);

        assert.equal(

            String(latestRows[0].signoff_id),

            String(secondRecord.signoff_id)

        );

        assert.equal(

            latestRows[0].competency_level,

            4

        );

        // GET HISTORY
        const history = await api.get(

            "/signoffs",

            {

                query: {

                    ...testScope,

                    user_id: fixtures.userId,

                    competency:
                        fixtures.courseCompetency,

                    latest_only: false,

                    page: 1,

                    limit: 100

                }

            }

        );

        assertStatus(history, 200);

        const historyRows = getRows(history);

        assert.ok(

            historyRows.some(row =>

                String(row.signoff_id) ===
                String(firstRecord.signoff_id)

            ),

            "Previous sign-off record was not preserved"

        );

        assert.ok(

            historyRows.some(row =>

                String(row.signoff_id) ===
                String(secondRecord.signoff_id)

            ),

            "Latest sign-off record is missing"

        );

    }

);


// ============================================================
// 14. SIGN OFF DEVELOPMENT PLAN HELPER
// ============================================================

async function verifyPlanSignoff(

    planId,

    competency,

    actionType,

    verificationMethod

) {

    // GET READY DEVELOPMENT PLAN
    const before = await api.get(

        `/development-plans/${planId}`,

        {
            query: testScope
        }

    );

    assertStatus(before, 200);

    const plan = getPlan(before);

    assert.equal(

        plan.action_type,

        actionType

    );

    const body = buildSignoff({

        competency,

        verification_method:
            verificationMethod

    });

    // User ID is derived from the development plan
    delete body.user_id;

    // CREATE DEVELOPMENT PLAN SIGN-OFF
    const response = await api.post(

        `/development-plans/${planId}/signoff`,

        body,

        {
            query: testScope
        }

    );

    assertStatus(response, 201);

    const data = getData(response);

    assert.ok(data.signoff.signoff_id);

    assert.equal(

        String(data.signoff.plan_id),

        String(planId)

    );

    assert.equal(

        data.development_plan.status,

        "completed"

    );

    // VERIFY PLAN IN DATABASE THROUGH GET API
    const after = await api.get(

        `/development-plans/${planId}`,

        {
            query: testScope
        }

    );

    assertStatus(after, 200);

    assert.equal(

        getPlan(after).status,

        "completed"

    );

    // VERIFY SIGN-OFF EXISTS
    const signoff = await api.get(

        `/signoffs/${data.signoff.signoff_id}`,

        {
            query: testScope
        }

    );

    assertStatus(signoff, 200);

    assert.equal(

        String(getData(signoff).plan_id),

        String(planId)

    );

    // PREVENT DUPLICATE SIGN-OFF
    const duplicate = await api.post(

        `/development-plans/${planId}/signoff`,

        body,

        {
            query: testScope
        }

    );

    assertStatus(duplicate, 409);

}


// ============================================================
// 15. SIGN OFF COMPLETED COURSE PLAN
// ============================================================

test(

    "Sign-offs: complete course development plan",

    {

        skip: !config.allowWrites

            ? "Write tests disabled"

            : !fixtures.readyCoursePlanId

                ? "Set TEST_READY_COURSE_PLAN_ID"

                : false

    },

    async () => {

        await verifyPlanSignoff(

            fixtures.readyCoursePlanId,

            fixtures.courseCompetency,

            "assign_course",

            "training_review"

        );

    }

);


// ============================================================
// 16. SIGN OFF PASSED ASSESSMENT PLAN
// ============================================================

test(

    "Sign-offs: complete assessment development plan",

    {

        skip: !config.allowWrites

            ? "Write tests disabled"

            : !fixtures.readyAssessmentPlanId

                ? "Set TEST_READY_ASSESSMENT_PLAN_ID"

                : false

    },

    async () => {

        await verifyPlanSignoff(

            fixtures.readyAssessmentPlanId,

            fixtures.assessmentCompetency,

            "retake_assessment",

            "assessment_review"

        );

    }

);