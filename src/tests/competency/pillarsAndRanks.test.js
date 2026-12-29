import test from "node:test";
import assert from "node:assert/strict";

import {
    fixtures,
    testScope
} from "../setup.js";

import {
    api,
    assertStatus,
    assertCount,
    getData
} from "../helpers/apiClient.js";


// ============================================================
// 1. GET COMPETENCY PILLARS
// ============================================================

test("Pillars: fetch successfully", async () => {

    const response = await api.get("/pillars", {
        query: testScope
    });

    assertStatus(response, 200);

    const data = getData(response);

    assert.ok(data.summary);

    assert.ok(
        Array.isArray(data.pillars)
    );

    assert.equal(
        data.pillars.length,
        data.summary.total_pillars
    );

});


// ============================================================
// 2. VALIDATE PILLAR KPI COUNTS
// ============================================================

test("Pillars: validate KPI calculations", async () => {

    const response = await api.get("/pillars", {
        query: testScope
    });

    assertStatus(response, 200);

    const { summary } = getData(response);

    const total = assertCount(
        summary.total_pillars,
        "total_pillars"
    );

    const met = assertCount(
        summary.pillars_met,
        "pillars_met"
    );

    const belowTarget = assertCount(
        summary.pillars_below_target,
        "pillars_below_target"
    );

    const withoutResults = assertCount(
        summary.pillars_without_results,
        "pillars_without_results"
    );

    assert.equal(

        met + belowTarget + withoutResults,

        total,

        "Pillar counts do not match total pillars"

    );

    assert.ok(

        Number(summary.people_with_results) <=
        Number(summary.total_crew)

    );

});


// ============================================================
// 3. VALIDATE PILLAR GAP CALCULATIONS
// ============================================================

test("Pillars: validate individual pillar gaps", async () => {

    const response = await api.get("/pillars", {
        query: testScope
    });

    assertStatus(response, 200);

    const { pillars } = getData(response);

    for (const pillar of pillars) {

        assert.ok(pillar.key);

        if (pillar.achieved == null) {

            assert.equal(
                pillar.status,
                "no_results"
            );

            assert.equal(pillar.gap, null);

            continue;

        }

        const expectedGap = Math.max(

            Number(pillar.required) -
            Number(pillar.achieved),

            0

        );

        assert.ok(

            Math.abs(
                Number(pillar.gap) - expectedGap
            ) <= 0.051,

            `Incorrect gap for ${pillar.key}`

        );

        const expectedStatus =

            Number(pillar.achieved) >=
            Number(pillar.required)

                ? "met"
                : "below_target";

        assert.equal(
            pillar.status,
            expectedStatus
        );

    }

});


// ============================================================
// 4. GET RANK MATRIX
// ============================================================

test("Ranks: fetch successfully", async () => {

    const response = await api.get("/ranks", {
        query: testScope
    });

    assertStatus(response, 200);

    const data = getData(response);

    assert.ok(
        Array.isArray(data.ranks)
    );

    assert.ok(
        Array.isArray(data.departments)
    );

    assert.equal(
        data.total_ranks,
        data.ranks.length
    );

    assertCount(
        data.total_crew,
        "total_crew"
    );

});


// ============================================================
// 5. VALIDATE RANK-WISE CREW COUNTS
// ============================================================

test("Ranks: validate crew aggregation", async () => {

    const response = await api.get("/ranks", {
        query: testScope
    });

    assertStatus(response, 200);

    const data = getData(response);

    const rankCrew = data.ranks.reduce(

        (sum, rank) =>

            sum + assertCount(
                rank.crew,
                "rank crew"
            ),

        0

    );

    const departmentCrew = data.departments.reduce(

        (sum, department) =>

            sum + assertCount(
                department.crew,
                "department crew"
            ),

        0

    );

    assert.equal(
        rankCrew,
        Number(data.total_crew)
    );

    assert.equal(
        departmentCrew,
        Number(data.total_crew)
    );

});


// ============================================================
// 6. VALIDATE RANK PROFICIENCY SCORES
// ============================================================

test("Ranks: validate proficiency score range", async () => {

    const response = await api.get("/ranks", {
        query: testScope
    });

    assertStatus(response, 200);

    const data = getData(response);

    for (const rank of data.ranks) {

        assert.ok(rank.scores);

        for (const score of Object.values(rank.scores)) {

            // Missing measurements may return null
            if (score == null) {
                continue;
            }

            assert.ok(

                Number(score) >= 1 &&
                Number(score) <= 4,

                `Invalid proficiency score for ${rank.name}`

            );

        }

    }

});


// ============================================================
// 7. COMPANY AND VESSEL FILTERS
// ============================================================

test(

    "Pillars and ranks: apply company and vessel filters",

    {
        skip: !fixtures.companyId ||
              !fixtures.shipId
    },

    async () => {

        for (const endpoint of ["/pillars", "/ranks"]) {

            const response = await api.get(endpoint, {

                query: testScope

            });

            assertStatus(response, 200);

            assert.equal(

                response.data.filters.companyId,

                fixtures.companyId

            );

            assert.equal(

                Number(response.data.filters.shipId),

                fixtures.shipId

            );

        }

    }

);


// ============================================================
// 8. INVALID FILTER VALIDATION
// ============================================================

test("Pillars and ranks: reject invalid filters", async () => {

    for (const endpoint of ["/pillars", "/ranks"]) {

        const invalidCompany = await api.get(endpoint, {

            query: {
                company_id: "invalid-uuid"
            }

        });

        assertStatus(invalidCompany, 400);

        const invalidShip = await api.get(endpoint, {

            query: {
                ship_id: "invalid-ship"
            }

        });

        assertStatus(invalidShip, 400);

    }

});