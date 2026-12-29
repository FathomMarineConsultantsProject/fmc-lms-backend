import test from "node:test";
import assert from "node:assert/strict";

import {

    tokens,
    fixtures,
    testScope

} from "../setup.js";

import {

    api,
    assertStatus,
    getRows

} from "../helpers/apiClient.js";


// ============================================================
// PROTECTED GET ENDPOINTS
// ============================================================

const protectedGetEndpoints = [

    "/pillars",

    "/ranks",

    "/gaps/overview",

    "/gaps/seafarers",

    "/development-plans",

    "/signoffs/overview",

    "/signoffs/seafarers",

    "/signoffs"

];


// ============================================================
// 1. SUPER ADMIN ACCESS
// ============================================================

test(

    "Permissions: Super Admin can access all three tabs",

    {

        skip: !tokens.superAdmin

            ? "Set TEST_SUPERADMIN_TOKEN"

            : false

    },

    async () => {

        for (const endpoint of protectedGetEndpoints) {

            const response = await api.get(

                endpoint,

                {

                    token: tokens.superAdmin,

                    query: testScope

                }

            );

            assertStatus(response, 200);

        }

    }

);


// ============================================================
// 2. ADMIN ACCESS
// ============================================================

test(

    "Permissions: Admin can access all three tabs",

    {

        skip: !tokens.admin

            ? "Set TEST_ADMIN_TOKEN"

            : false

    },

    async () => {

        for (const endpoint of protectedGetEndpoints) {

            const response = await api.get(

                endpoint,

                {

                    token: tokens.admin,

                    query: testScope

                }

            );

            assertStatus(response, 200);

        }

    }

);


// ============================================================
// 3. SUB ADMIN ACCESS DENIED
// ============================================================

test(

    "Permissions: Sub Admin cannot access new tabs",

    {

        skip: !tokens.subAdmin

            ? "Set TEST_SUBADMIN_TOKEN"

            : false

    },

    async () => {

        for (const endpoint of protectedGetEndpoints) {

            const response = await api.get(

                endpoint,

                {
                    token: tokens.subAdmin
                }

            );

            assertStatus(response, 403);

        }

    }

);


// ============================================================
// 4. CREW ACCESS DENIED
// ============================================================

test(

    "Permissions: Crew cannot access new tabs",

    {

        skip: !tokens.crew

            ? "Set TEST_CREW_TOKEN"

            : false

    },

    async () => {

        for (const endpoint of protectedGetEndpoints) {

            const response = await api.get(

                endpoint,

                {
                    token: tokens.crew
                }

            );

            assertStatus(response, 403);

        }

    }

);


// ============================================================
// 5. UNAUTHENTICATED ACCESS
// ============================================================

test("Permissions: reject unauthenticated requests", async () => {

    for (const endpoint of protectedGetEndpoints) {

        const response = await api.get(

            endpoint,

            {
                token: null
            }

        );

        assertStatus(response, 401);

    }

});


// ============================================================
// 6. INVALID AUTHENTICATION TOKEN
// ============================================================

test("Permissions: reject invalid JWT", async () => {

    const response = await api.get(

        "/pillars",

        {
            token: "invalid-jwt-token"
        }

    );

    assertStatus(response, [401, 403]);

});


// ============================================================
// 7. ADMIN OWN-COMPANY SCOPE
// ============================================================

test(

    "Permissions: Admin restricted to own company",

    {

        skip: !tokens.admin ||
              !fixtures.companyId

            ? "Admin token and company ID required"

            : false

    },

    async () => {

        for (const endpoint of ["/pillars", "/ranks"]) {

            const response = await api.get(

                endpoint,

                {

                    token: tokens.admin,

                    query: {

                        company_id:
                            fixtures.companyId

                    }

                }

            );

            assertStatus(response, 200);

            assert.equal(

                String(
                    response.data.filters.companyId
                ).toLowerCase(),

                fixtures.companyId.toLowerCase()

            );

        }

    }

);


// ============================================================
// 8. ADMIN CANNOT ACCESS ANOTHER COMPANY
// ============================================================

test(

    "Permissions: reject cross-company access",

    {

        skip: !tokens.admin ||
              !fixtures.companyId ||
              !fixtures.otherCompanyId

            ? "Admin token and two company IDs required"

            : false

    },

    async () => {

        assert.notEqual(

            fixtures.companyId.toLowerCase(),

            fixtures.otherCompanyId.toLowerCase(),

            "Other company must differ from admin company"

        );

        for (const endpoint of protectedGetEndpoints) {

            const response = await api.get(

                endpoint,

                {

                    token: tokens.admin,

                    query: {

                        company_id:
                            fixtures.otherCompanyId

                    }

                }

            );

            assertStatus(response, 403);

        }

    }

);


// ============================================================
// 9. VERIFY ADMIN SEAFARER RESULT SCOPE
// ============================================================

test(

    "Permissions: returned seafarers belong to admin company",

    {

        skip: !tokens.admin ||
              !fixtures.companyId

            ? "Admin token and company ID required"

            : false

    },

    async () => {

        const response = await api.get(

            "/signoffs/seafarers",

            {

                token: tokens.admin,

                query: {

                    page: 1,

                    limit: 100

                }

            }

        );

        assertStatus(response, 200);

        const rows = getRows(response);

        for (const user of rows) {

            assert.equal(

                String(
                    user.company_id
                ).toLowerCase(),

                fixtures.companyId.toLowerCase()

            );

        }

    }

);


// ============================================================
// 10. RESTRICT WRITE OPERATIONS
// ============================================================

const restrictedRoles = [

    {

        name: "Sub Admin",

        token: tokens.subAdmin

    },

    {

        name: "Crew",

        token: tokens.crew

    }

];


for (const role of restrictedRoles) {

    test(

        `Permissions: ${role.name} cannot modify competency records`,

        {

            skip: !role.token

                ? `${role.name} token is missing`

                : false

        },

        async () => {

            // Invalid payloads prevent accidental creation
            // if authorization middleware fails.

            // CREATE DEVELOPMENT PLAN
            const createPlan = await api.post(

                "/development-plans",

                {

                    user_id: "invalid-user",

                    action_type: "invalid_action"

                },

                {
                    token: role.token
                }

            );

            assertStatus(createPlan, 403);

            // UPDATE DEVELOPMENT PLAN
            const updatePlan = await api.patch(

                "/development-plans/invalid-id",

                {
                    status: "invalid_status"
                },

                {
                    token: role.token
                }

            );

            assertStatus(updatePlan, 403);

            // CREATE MANUAL SIGN-OFF
            const createSignoff = await api.post(

                "/signoffs",

                {

                    user_id: "invalid-user",

                    competency_level: 0

                },

                {
                    token: role.token
                }

            );

            assertStatus(createSignoff, 403);

            // SIGN OFF DEVELOPMENT PLAN
            const planSignoff = await api.post(

                "/development-plans/invalid-id/signoff",

                {},

                {
                    token: role.token
                }

            );

            assertStatus(planSignoff, 403);

        }

    );

}