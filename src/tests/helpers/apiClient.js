import assert from "node:assert/strict";

import {
    config
} from "../setup.js";


// ============================================================
// COMMON API CLIENT
// ============================================================

export async function request(

    endpoint,

    {
        method = "GET",
        token = config.defaultToken,
        query = {},
        body
    } = {}

) {

    const url = new URL(

        `${config.baseUrl}/api/matrix${endpoint}`

    );

    // Add query parameters
    for (const [key, value] of Object.entries(query)) {

        if (
            value !== undefined &&
            value !== null &&
            value !== ""
        ) {

            url.searchParams.set(
                key,
                String(value)
            );

        }

    }

    const headers = {

        Accept: "application/json",

        "Content-Type": "application/json"

    };

    if (token) {

        headers.Authorization =
            `Bearer ${token}`;

    }

    const response = await fetch(

        url,

        {

            method,
            headers,

            signal: AbortSignal.timeout(
                config.timeout
            ),

            ...(body !== undefined && {
                body: JSON.stringify(body)
            })

        }

    );

    const rawText = await response.text();

    let data = null;

    if (rawText) {

        try {

            data = JSON.parse(rawText);

        } catch {

            data = {
                raw: rawText.slice(0, 1000)
            };

        }

    }

    return {

        status: response.status,

        data,

        headers: response.headers

    };

}


// ============================================================
// HTTP METHODS
// ============================================================

export const api = {

    get(endpoint, options = {}) {

        return request(endpoint, {
            ...options,
            method: "GET"
        });

    },

    post(endpoint, body, options = {}) {

        return request(endpoint, {
            ...options,
            method: "POST",
            body
        });

    },

    patch(endpoint, body, options = {}) {

        return request(endpoint, {
            ...options,
            method: "PATCH",
            body
        });

    },

    delete(endpoint, options = {}) {

        return request(endpoint, {
            ...options,
            method: "DELETE"
        });

    }

};


// ============================================================
// STATUS ASSERTION
// ============================================================

export function assertStatus(
    response,
    expectedStatus
) {

    const expected = Array.isArray(expectedStatus)
        ? expectedStatus
        : [expectedStatus];

    assert.ok(

        expected.includes(response.status),

        `Expected HTTP ${expected.join(" or ")}, ` +
        `received ${response.status}. ` +
        `Message: ${
            response.data?.message ||
            "No response message"
        }`

    );

}


// ============================================================
// EXTRACT RESPONSE DATA
// ============================================================

export function getData(response) {

    assert.ok(
        response.data &&
        typeof response.data === "object",
        "Expected a JSON response"
    );

    assert.equal(
        response.data.success !== false,
        true,
        "API returned success=false"
    );

    return response.data.data ?? response.data;

}


// ============================================================
// EXTRACT LIST DATA
// ============================================================

export function getRows(response) {

    const data = getData(response);

    const rows = Array.isArray(data)
        ? data
        : data.rows ??
          data.items ??
          data.data;

    assert.ok(

        Array.isArray(rows),

        "Expected an array of records"

    );

    return rows;

}


// ============================================================
// EXTRACT DEVELOPMENT PLAN
// ============================================================

export function getPlan(response) {

    const data = getData(response);

    const plan =
        data.development_plan ??
        data.plan ??
        data;

    assert.ok(

        plan?.plan_id,

        "Response does not contain plan_id"

    );

    return plan;

}


// ============================================================
// VALIDATE NON-NEGATIVE NUMERIC VALUE
// ============================================================

export function assertCount(value, field) {

    assert.ok(

        value !== null &&
        value !== undefined &&
        value !== "" &&
        typeof value !== "boolean",

        `${field} is missing`

    );

    const count = Number(value);

    assert.ok(

        Number.isSafeInteger(count) &&
        count >= 0,

        `${field} must be a non-negative integer`

    );

    return count;

}