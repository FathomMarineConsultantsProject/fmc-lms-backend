import { db } from "../db.js";
import crypto from "crypto";
import { PutObjectCommand, DeleteObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { s3, S3_BUCKET, AWS_REGION, SIGNED_URL_EXPIRES } from "../config/s3.js";
import { awardTrainingSeaMiles } from "./seamilesController.js";
import { generateAssessmentQuestions } from "./aiController.js";
import { genuineEnrollment } from "./courseAssessmentAccess.js";
import { getCourseAssessmentContext } from "./courseAssessmentContext.js";

const VALID_CONTENT_MODES = new Set(["single_training", "course"]);
const VALID_CONTENT_TYPES = new Set([
  "youtube",
  "document",
  "video_file",
  "image",
  "ppt",
]);

const getRoleId = (req) => Number(req.user?.role_id);

function getCreateScope(req) {
  const roleId = getRoleId(req);

  if (roleId === 1) {
    return {
      company_id: req.body.company_id || null,
      ship_id: req.body.ship_id || null,
    };
  }

  if (roleId === 2) {
    return {
      company_id: req.user.company_id,
      ship_id: req.body.ship_id || null,
    };
  }

  return {
    company_id: req.user.company_id,
    ship_id: req.user.ship_id || null,
  };
}

function addScopeWhere(req, alias, params, options = {}) {
  const roleId = getRoleId(req);
  const publishedOnly = options.publishedOnly || false;
  const includeGlobal = options.includeGlobal || false;

  if (roleId === 1) return "";

  let sql = "";

  params.push(req.user.company_id);

  if (includeGlobal) {
    sql += ` AND (${alias}.company_id = $${params.length} OR ${alias}.company_id IS NULL)`;
  } else {
    sql += ` AND ${alias}.company_id = $${params.length}`;
  }

  if (roleId === 3 || roleId === 4) {
    params.push(req.user.ship_id);
    sql += ` AND (${alias}.ship_id = $${params.length} OR ${alias}.ship_id IS NULL)`;
  }

  if (roleId === 4 && publishedOnly) {
    sql += ` AND ${alias}.is_published = true`;
  }

  return sql;
}

async function checkCourseScope(req, courseId, client = db, options = {}) {
  const params = [courseId];

  let query = `
    SELECT c.id
    FROM courses c
    WHERE c.id = $1
      AND c.deleted_at IS NULL
  `;

  query += addScopeWhere(req, "c", params, options);

  const result = await client.query(query, params);
  return result.rowCount > 0;
}
const getAuthUserId = (req) => req.user?.user_id ?? req.user?.id ?? null;

async function getManageableCourse(req, courseId) {
  if (![1, 2].includes(getRoleId(req))) return null;
  const result = await db.query(`SELECT id, title, description, department, company_id, ship_id
    FROM courses WHERE id = $1 AND deleted_at IS NULL
    AND ($2::int = 1 OR company_id = $3)`,
    [courseId, getRoleId(req), req.user.company_id || null]);
  return result.rows[0] || null;
}

export async function getCourseAssessment(req, res) {
  try {
    const courseId = Number(req.params.courseId);
    if (!Number.isSafeInteger(courseId) || courseId < 1) return res.status(400).json({ message: 'Invalid course id' });
    const allowed = await checkCourseScope(req, courseId, db, { includeGlobal: true });
    if (!allowed) return res.status(404).json({ message: 'Course not found' });
    const result = await db.query(`SELECT a.assessment_id, a.title, a.is_published
      FROM course_assessments ca JOIN assessments a ON a.assessment_id = ca.assessment_id
      WHERE ca.course_id = $1 AND a.is_deleted = false`, [courseId]);
    const roleId = getRoleId(req);
    const canManage = !!(await getManageableCourse(req, courseId));
    const canGenerate = canManage && !result.rowCount;
    let canTake = roleId === 1 || roleId === 2;
    let completed = false;
    if (!canTake) {
      const enrollment = await db.query(`SELECT completion_status, ${genuineEnrollment()} AS entitled
        FROM course_enrollments ce WHERE ce.course_id = $1 AND ce.user_id = $2`,
        [courseId, getAuthUserId(req)]);
      completed = enrollment.rows[0]?.completion_status === 'completed';
      canTake = !!enrollment.rows[0]?.entitled && completed;
    }
    const assessment = result.rows[0] || null;
    return res.json({
      assessment, can_generate: canGenerate, can_manage: canManage,
      can_take: canTake && !!assessment?.is_published, completed,
      locked_reason: !assessment?.is_published ? 'Assessment is not published.'
        : !canTake ? 'Complete this training to take its assessment.' : null
    });
  } catch (error) {
    console.error('getCourseAssessment error:', error);
    return res.status(500).json({ message: 'Failed to fetch course assessment' });
  }
}

export async function generateCourseAssessment(req, res) {
  try {
    const courseId = Number(req.params.courseId);
    if (!Number.isSafeInteger(courseId) || courseId < 1) return res.status(400).json({ message: 'Invalid course id' });
    const course = await getManageableCourse(req, courseId);
    if (!course) return res.status(404).json({ message: 'Course not found or access denied' });
    const linked = await db.query(`SELECT a.assessment_id FROM course_assessments ca
      JOIN assessments a ON a.assessment_id = ca.assessment_id AND a.is_deleted = false
      WHERE ca.course_id = $1`, [courseId]);
    if (linked.rowCount) return res.status(409).json({ message: 'Course already has an assessment', assessment_id: linked.rows[0].assessment_id });
    const context = await getCourseAssessmentContext(req, courseId);
    if (!context) return res.status(404).json({ message: 'Course not found or access denied' });
    return generateAssessmentQuestions({
      ...req, body: {
        title: context.title,
        description: context.description, assessment_type: req.body.assessment_type,
        question_count: req.body.question_count, difficulty_level: req.body.difficulty_level,
        category: context.department.slice(0, 100) || undefined
      }
    }, res);
  } catch (error) {
    console.error('generateCourseAssessment error:', error);
    return res.status(500).json({ message: 'Failed to generate course assessment' });
  }
}

const normalizeString = (value) => {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s ? s : null;
};

function validateCoursePayload(body, isUpdate = false) {
  const errors = [];

  const title = normalizeString(body.title);
  const description = normalizeString(body.description);
  const department = normalizeString(body.department);
  const predefined_course_title = normalizeString(body.predefined_course_title);

  const ranks = Array.isArray(body.ranks) ? body.ranks : [];
  const ship_types = Array.isArray(body.ship_types) ? body.ship_types : [];

  const content_mode = isUpdate
    ? (body.content_mode !== undefined ? normalizeString(body.content_mode) : undefined)
    : (normalizeString(body.content_mode) || "course");

  const contents = Array.isArray(body.contents) ? body.contents : [];

  if (!isUpdate || body.title !== undefined) {
    if (!title) errors.push("title is required");
  }

  if (!isUpdate || body.department !== undefined) {
    if (!department) errors.push("department is required");
  }

  if (body.content_mode !== undefined) {
    if (!content_mode || !VALID_CONTENT_MODES.has(content_mode)) {
      errors.push("content_mode must be single_training or course");
    }
  }

  if (!isUpdate || body.contents !== undefined) {
    if (!Array.isArray(contents) || contents.length === 0) {
      errors.push("contents must be a non-empty array");
    }
  }

  if (Array.isArray(contents) && body.contents !== undefined) {
    if (content_mode === "single_training" && contents.length > 1) {
      errors.push("single_training can only have 1 content item");
    }

    contents.forEach((item, index) => {
      const content_title = normalizeString(item.content_title);
      const content_type = normalizeString(item.content_type);
      const youtube_url = normalizeString(item.youtube_url);
      const sort_order = item.sort_order ?? index + 1;

      if (!content_title) {
        errors.push(`contents[${index}].content_title is required`);
      }

      if (!content_type || !VALID_CONTENT_TYPES.has(content_type)) {
        errors.push(
          `contents[${index}].content_type must be one of youtube, document, video_file, image, ppt`
        );
      }

      if (content_type === "youtube" && !youtube_url) {
        errors.push(`contents[${index}].youtube_url is required for youtube content`);
      }

      if (content_type !== "youtube" && youtube_url) {
        errors.push(`contents[${index}].youtube_url is only allowed for youtube content`);
      }

      if (!Number.isInteger(Number(sort_order)) || Number(sort_order) < 1) {
        errors.push(`contents[${index}].sort_order must be a positive integer`);
      }
    });
  }

  return {
    errors,
    payload: {
      title,
      description,
      department,
      predefined_course_title,
      content_mode,
      contents,
      ranks,
      ship_types
    },
  };
}

async function fetchCourseWithContents(courseId) {
  const courseResult = await db.query(
    `
      SELECT
  c.id,
  c.title,
  c.description,
  c.department,
  c.predefined_course_title,
  c.status,
  c.content_mode,
  c.certificate_prefix,
  c.company_id,
  c.ship_id,
  c.ranks,
  c.ship_types,
  c.created_by,
  c.updated_by,
  c.created_at,
  c.updated_at,
  c.deleted_at
      FROM courses c
      WHERE c.id = $1
        AND c.deleted_at IS NULL
    `,
    [courseId]
  );

  if (!courseResult.rowCount) return null;

  const contentsResult = await db.query(
    `
      SELECT
        cc.id,
        cc.course_id,
        cc.content_title,
        cc.content_description,
        cc.content_type,
        cc.youtube_url,
        cc.sort_order,
        cc.created_at,
        cc.updated_at
      FROM course_contents cc
      WHERE cc.course_id = $1
      ORDER BY cc.sort_order ASC, cc.id ASC
    `,
    [courseId]
  );

  const contents = contentsResult.rows;

  if (!contents.length) {
    return {
      ...courseResult.rows[0],
      contents: [],
    };
  }

  const contentIds = contents.map((c) => c.id);

  const mediaResult = await db.query(
    `
      SELECT
        ccm.course_content_id,
        mf.id AS media_file_id,
        mf.original_file_name,
        mf.stored_file_name,
        mf.file_type,
        mf.mime_type,
        mf.file_size_bytes,
        mf.storage_provider,
        mf.upload_status,
        mf.created_at AS media_created_at,
        ms3.bucket_name,
        ms3.object_key,
        ms3.file_url,
        ms3.region
      FROM course_content_media ccm
      JOIN media_files mf
        ON mf.id = ccm.media_file_id
      LEFT JOIN media_storage_s3 ms3
        ON ms3.media_file_id = mf.id
      WHERE ccm.course_content_id = ANY($1::bigint[])
      ORDER BY mf.id ASC
    `,
    [contentIds]
  );

  const mediaByContentId = new Map();

  for (const row of mediaResult.rows) {
    if (!mediaByContentId.has(row.course_content_id)) {
      mediaByContentId.set(row.course_content_id, []);
    }
    mediaByContentId.get(row.course_content_id).push(row);
  }

  return {
    ...courseResult.rows[0],
    contents: contents.map((content) => ({
      ...content,
      media: mediaByContentId.get(content.id) || [],
    })),
  };
}

function sanitizeFileName(name = "") {
  return String(name).replace(/[^a-zA-Z0-9._-]/g, "_");
}

function buildStoredFileName(originalName) {
  return `${crypto.randomUUID()}-${sanitizeFileName(originalName)}`;
}

function generateCertificatePrefix(title) {
  if (!title) return null;

  // remove spaces & special chars
  let clean = String(title)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");

  // if less than 4 chars → pad with X
  if (clean.length < 4) {
    return clean.padEnd(4, "X");
  }

  // otherwise take first 4 chars
  return clean.slice(0, 4);
}

function getFileTypeFromMime(mimeType) {
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("video/")) return "video_file";

  if (
    mimeType === "application/vnd.ms-powerpoint" ||
    mimeType === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  ) {
    return "ppt";
  }

  if (
    mimeType === "application/pdf" ||
    mimeType === "application/msword" ||
    mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return "document";
  }

  return null;
}

function addMonths(dateInput, months) {
  const date = new Date(dateInput);
  const d = new Date(date);
  d.setMonth(d.getMonth() + months);
  return d;
}

function toDateOnlyString(dateInput) {
  const date = new Date(dateInput);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}


// ============================================================
// COURSE ENGAGEMENT - HELPER FUNCTIONS
// ============================================================


// ============================================================
// 1. ERROR HANDLING
// ============================================================

function engagementError(status, message) {
  const error = new Error(message);
  error.engagementStatus = status;
  return error;
}


// ============================================================
// 2. ID VALIDATION
// ============================================================

function engagementId(value, name) {

  // Preserve BIGINT identifiers without JavaScript precision loss

  if (
    typeof value !== "string" &&
    !Number.isSafeInteger(value)
  ) {
    throw engagementError(400, `Invalid ${name}`);
  }

  const text = String(value);

  if (
    !/^[1-9][0-9]{0,18}$/.test(text) ||
    BigInt(text) > 9223372036854775807n
  ) {
    throw engagementError(400, `Invalid ${name}`);
  }

  return text;
}


// ============================================================
// 3. COMMENT AND REVIEW TEXT VALIDATION
// ============================================================

function engagementText(value, name, optional = false) {

  // Allow empty values for optional written reviews

  if (
    optional &&
    (
      value == null ||
      (typeof value === "string" && !value.trim())
    )
  ) {
    return null;
  }

  // Validate required text and maximum length

  if (
    typeof value !== "string" ||
    !value.trim() ||
    [...value.trim()].length > 2000 ||
    value.includes("\0")
  ) {
    throw engagementError(
      400,
      `${name} must contain 1 to 2000 characters`
    );
  }

  return value.trim();
}


// ============================================================
// 4. COURSE ENGAGEMENT ACCESS AND AUTHORIZATION
// ============================================================

async function getCourseEngagementContext(req, client) {

  // Extract authenticated user ID

  const authId = getAuthUserId(req);

  if (!authId) {
    throw engagementError(401, "Unauthorized");
  }

  const userId = engagementId(authId, "user ID");

  // users.user_id is INTEGER in PostgreSQL

  if (BigInt(userId) > 2147483647n) {
    throw engagementError(
      401,
      "Invalid authenticated user"
    );
  }

  // Validate course ID

  const courseId = engagementId(
    req.params.courseId,
    "course ID"
  );

  // Fetch current user information from the database

  const userResult = await client.query(
    `
        SELECT
            user_id,
            role_id,
            company_id,
            ship_id
        FROM users
        WHERE user_id = $1
        FOR SHARE
        `,
    [userId]
  );

  const user = userResult.rows[0];

  if (!user) {
    throw engagementError(401, "Unauthorized");
  }

  // Validate role

  const roleId = Number(user.role_id);

  if (![1, 2, 3, 4].includes(roleId)) {
    throw engagementError(403, "Access denied");
  }

  // Non-superadmins must belong to a company

  if (roleId !== 1 && !user.company_id) {
    throw engagementError(
      403,
      "Company access required"
    );
  }

  // Apply existing course access and scoping rules

  const scopedReq = { user };

  const params = [courseId];

  const scope = addScopeWhere(
    scopedReq,
    "c",
    params,
    {
      includeGlobal: true
    }
  );

  // Validate course existence and access

  const courseResult = await client.query(
    `
        SELECT
            c.id,
            c.company_id,
            c.ship_id
        FROM courses c
        WHERE c.id = $1
          AND c.deleted_at IS NULL
        ${scope}
        FOR SHARE
        `,
    params
  );

  const course = courseResult.rows[0];

  if (!course) {
    throw engagementError(
      404,
      "Course not found"
    );
  }

  // Return authenticated engagement context

  return {

    courseId,

    userId: user.user_id,

    roleId,

    isSuperadmin: roleId === 1,

    canModerate: [1, 2, 3].includes(roleId),

    companyId:
      course.company_id ??
      user.company_id ??
      null
  };
}


// ============================================================
// 5. COURSE ENGAGEMENT SCOPE PARAMETERS
// ============================================================

function engagementScope(ctx) {

  return [
    ctx.courseId,
    ctx.isSuperadmin,
    ctx.companyId
  ];
}


// ============================================================
// 6. COMPANY-LEVEL DATA VISIBILITY
// ============================================================

function engagementVisibility(alias) {

  return `
        (
            $2::boolean
            OR ${alias}.company_id
                IS NOT DISTINCT FROM $3::uuid
        )
    `;
}


// ============================================================
// 7. COMMENT AND REVIEW OWNERSHIP
// ============================================================

function engagementOwner(ctx, row) {

  return String(row.user_id) === String(ctx.userId);
}


// ============================================================
// 8. TRANSACTION MANAGEMENT AND COMMON RESPONSE HANDLING
// ============================================================

async function runCourseEngagement(req, res, operation) {

  let client;

  try {

    // Acquire database connection

    client = await db.connect();

    // Start transaction

    await client.query("BEGIN");

    // Validate authentication and course access

    const ctx = await getCourseEngagementContext(
      req,
      client
    );

    // Execute controller operation

    const result = await operation(client, ctx);

    // Commit transaction

    await client.query("COMMIT");

    // Return successful response

    return res
      .status(result.status ?? 200)
      .json({
        success: true,
        ...result.body
      });

  } catch (error) {

    // Roll back transaction on failure

    if (client) {

      try {

        await client.query("ROLLBACK");

      } catch (rollbackError) {

        console.error(
          "Course engagement rollback:",
          rollbackError
        );
      }
    }

    // Determine HTTP status code

    const status = error.engagementStatus || 500;

    // Log unexpected server errors

    if (status === 500) {

      console.error(
        "Course engagement error:",
        error
      );
    }

    // Return error response

    return res.status(status).json({

      success: false,

      message:
        status === 500
          ? "Course engagement request failed"
          : error.message
    });

  } finally {

    // Release database connection

    if (client) {
      client.release();
    }
  }
}


// ============================================================
// 9. FIND AND VALIDATE COURSE COMMENT
// ============================================================

async function findEngagementComment(
  client,
  ctx,
  commentId,
  lock = false
) {

  const result = await client.query(
    `
        SELECT cc.*

        FROM course_comments cc

        WHERE cc.course_id = $1

          AND ${engagementVisibility("cc")}

          AND cc.comment_id = $4

          AND cc.deleted_at IS NULL

        ${lock ? "FOR UPDATE" : ""}
        `,
    [
      ...engagementScope(ctx),
      commentId
    ]
  );

  // Validate comment existence and accessibility

  if (!result.rows[0]) {

    throw engagementError(
      404,
      "Comment not found"
    );
  }

  return result.rows[0];
}


// ============================================================
// 10. COURSE RATING AND REVIEW ELIGIBILITY
// ============================================================

async function canReviewCourse(client, ctx) {

  const result = await client.query(
    `
        SELECT EXISTS (
            SELECT 1
            FROM course_enrollments ce
            WHERE ce.course_id = $1
              AND ce.user_id = $2
              AND ce.completion_status = 'completed'
        ) AS eligible
        `,
    [
      ctx.courseId,
      ctx.userId
    ]
  );

  return result.rows[0]?.eligible === true;
}
//=====================================================================
export async function createCourse(req, res) {
  let client;
  let transactionStarted = false;
  let incidentId = null;

  try {
    // =====================================================
    // 1. Extract optional incident ID
    // =====================================================

    const {
      incident_id,
      ...coursePayload
    } = req.body ?? {};

    incidentId = incident_id ?? null;

    // Validate incident UUID if provided.
    if (
      incidentId !== null &&
      (
        typeof incidentId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          incidentId
        )
      )
    ) {
      return res.status(400).json({
        message: "Invalid incident ID",
      });
    }

    // =====================================================
    // 2. Existing course payload validation
    // =====================================================

    const { errors, payload } = validateCoursePayload(
      coursePayload,
      false
    );

    if (errors.length) {
      return res.status(400).json({
        message: "Validation failed",
        errors,
      });
    }

    const authUserId = getAuthUserId(req);


    // =====================================================
    // 3. Start database transaction
    // =====================================================

    client = await db.connect();

    await client.query("BEGIN");

    transactionStarted = true;

    let scope;

    let incidentTrainingMapping = null;

    // =====================================================
    // 4. Incident-based training validation
    // =====================================================

    if (incidentId !== null) {
      // Retrieve authenticated user's current information.
      const userResult = await client.query(
        `
        SELECT
          user_id,
          role_id,
          company_id
        FROM public.users
        WHERE user_id = $1
        `,
        [authUserId]
      );

      if (!userResult.rows.length) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return res.status(401).json({
          message: "Authenticated user not found",
        });
      }

      const user = userResult.rows[0];

      const roleId = Number(user.role_id);

      const isSuperadmin = roleId === 1;

      const isAdmin = roleId === 2;

      // Only Superadmin and Admin can create
      // incident-based training.
      if (!isSuperadmin && !isAdmin) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return res.status(403).json({
          message: "Only Superadmin and Admin can create incident-based training",
        });
      }

      // Admin must be associated with a company.
      if (isAdmin && !user.company_id) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return res.status(403).json({
          message: "User is not associated with a company",
        });
      }

      // ===================================================
      // 4.1. Determine incident training ownership
      // ===================================================

      scope = {
        company_id: isSuperadmin
          ? null
          : user.company_id,

        // Incident training is global or company-wide.
        // It is not restricted to a single ship.
        ship_id: null,
      };

      // ===================================================
      // 4.2. Retrieve incident
      // ===================================================

      const incidentResult = await client.query(
        `
        SELECT
          ir.incident_id,
          ir.title,
          ir.company_id,
          ir.ship_id,
          ir.visible_to_ship_only,

          EXISTS (
            SELECT 1
            FROM public.users u
            WHERE u.user_id = ir.reported_by_user_id
              AND u.role_id = 1
          ) AS created_by_superadmin

        FROM public.incident_reports ir

        WHERE ir.incident_id = $1
          AND ir.is_deleted IS NOT TRUE

        FOR SHARE OF ir
        `,
        [incidentId]
      );

      if (!incidentResult.rows.length) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return res.status(404).json({
          message: "Incident not found",
        });
      }

      const incident = incidentResult.rows[0];

      // ===================================================
      // 4.3. Validate incident access
      // ===================================================

      const belongsToCompany =
        user.company_id !== null &&
        incident.company_id !== null &&
        String(user.company_id) ===
        String(incident.company_id);

      const createdBySuperadmin =
        incident.created_by_superadmin === true;

      const canAccessIncident =
        isSuperadmin ||
        belongsToCompany ||
        createdBySuperadmin;

      if (!canAccessIncident) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return res.status(403).json({
          message: "You do not have access to this incident",
        });
      }

      // ===================================================
      // 4.4. Check existing training for the same scope
      // ===================================================

      const existingTrainingResult = await client.query(
        `
        SELECT
          itm.mapping_id,
          itm.course_id,
          itm.company_id,
          c.title,
          c.status,
          c.deleted_at

        FROM public.incident_training_mapping itm

        INNER JOIN public.courses c
          ON c.id = itm.course_id

        WHERE itm.incident_id = $1
          AND itm.company_id
              IS NOT DISTINCT FROM $2::uuid

        LIMIT 1
        `,
        [
          incidentId,
          scope.company_id,
        ]
      );

      if (existingTrainingResult.rows.length > 0) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return res.status(409).json({
          message: isSuperadmin
            ? "Global training already exists for this incident"
            : "Company training already exists for this incident",

          existing_training:
            existingTrainingResult.rows[0],
        });
      }

    } else {
      // ===================================================
      // 5. Normal course creation
      // ===================================================

      // Preserve existing ownership and scope behaviour
      // for normal courses and standalone training.
      scope = getCreateScope(req);
    }

    // =====================================================
    // 6. Generate certificate prefix
    // =====================================================

    const prefixSource =
      payload.predefined_course_title || payload.title;

    const certificatePrefix =
      generateCertificatePrefix(prefixSource);

    // =====================================================
    // 7. Create course
    // =====================================================

    const courseInsert = await client.query(
      `
      INSERT INTO courses (
        title,
        description,
        department,
        predefined_course_title,
        status,
        content_mode,
        certificate_prefix,
        company_id,
        ship_id,
        created_by,
        updated_by,
        ranks,
        ship_types
      )

      VALUES (
        $1,
        $2,
        $3,
        $4,
        'draft',
        $5,
        $6,
        $7,
        $8,
        $9,
        $9,
        $10,
        $11
      )

      RETURNING
        id,
        title,
        description,
        department,
        predefined_course_title,
        status,
        content_mode,
        certificate_prefix,
        company_id,
        ship_id,
        created_by,
        updated_by,
        created_at,
        updated_at,
        deleted_at
      `,
      [
        payload.title,
        payload.description,
        payload.department,
        payload.predefined_course_title,
        payload.content_mode,
        certificatePrefix,
        scope.company_id,
        scope.ship_id,
        authUserId,
        payload.ranks,
        payload.ship_types,
      ]
    );

    const course = courseInsert.rows[0];

    // =====================================================
    // 8. Create incident-to-training mapping
    // =====================================================

    if (incidentId !== null) {
      const mappingInsert = await client.query(
        `
        INSERT INTO public.incident_training_mapping (
          incident_id,
          course_id,
          company_id,
          created_by
        )

        VALUES (
          $1,
          $2,
          $3,
          $4
        )

        RETURNING
          mapping_id,
          incident_id,
          course_id,
          company_id,
          created_by,
          created_at,
          updated_at
        `,
        [
          incidentId,
          course.id,
          course.company_id,
          authUserId,
        ]
      );

      incidentTrainingMapping = mappingInsert.rows[0];
    }

    // =====================================================
    // 9. Create certificate issue
    // =====================================================

    const certificateIssueInsert = await client.query(
      `
      INSERT INTO certificate_issues (
        source_type,
        course_id,
        assessment_id,
        certificate_name,
        certificate_description,
        notes,
        issuing_authority,
        issue_date,
        expiry_date,
        issued_by_user_id,
        issued_by_name_snapshot,
        company_id,
        ship_id,
        created_at,
        updated_at
      )

      VALUES (
        'course',
        $1,
        NULL,
        $2,
        $3,
        NULL,
        'Fathom Marine Consultants',
        NOW(),
        $4,
        $5,
        NULL,
        $6,
        $7,
        NOW(),
        NOW()
      )

      RETURNING *
      `,
      [
        course.id,
        course.title,
        course.description,
        toDateOnlyString(addMonths(new Date(), 3)),
        authUserId,
        scope.company_id,
        scope.ship_id,
      ]
    );

    // =====================================================
    // 10. Create course contents
    // =====================================================

    const insertedContents = [];

    for (let i = 0; i < payload.contents.length; i++) {
      const item = payload.contents[i];

      const contentInsert = await client.query(
        `
        INSERT INTO course_contents (
          course_id,
          content_title,
          content_description,
          content_type,
          youtube_url,
          sort_order
        )

        VALUES (
          $1,
          $2,
          $3,
          $4,
          $5,
          $6
        )

        RETURNING
          id,
          course_id,
          content_title,
          content_description,
          content_type,
          youtube_url,
          sort_order,
          created_at,
          updated_at
        `,
        [
          course.id,
          normalizeString(item.content_title),
          normalizeString(item.content_description),
          normalizeString(item.content_type),
          normalizeString(item.youtube_url),
          Number(item.sort_order ?? i + 1),
        ]
      );

      insertedContents.push(contentInsert.rows[0]);
    }

    // =====================================================
    // 11. Commit transaction
    // =====================================================

    await client.query("COMMIT");

    transactionStarted = false;

    // =====================================================
    // 12. Return response
    // =====================================================

    return res.status(201).json({
      message: incidentId !== null
        ? "Incident training created successfully"
        : "Course created successfully",

      course: {
        ...course,
        contents: insertedContents,
      },

      certificate_issue:
        certificateIssueInsert.rows[0],

      ...(incidentId !== null && {
        incident_training_mapping:
          incidentTrainingMapping,
      }),
    });

  } catch (error) {

    // Roll back course, mapping, certificate and contents
    // if any database operation fails.
    if (client && transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error(
          "createCourse rollback error:",
          rollbackError
        );
      }
    }

    console.error("createCourse error:", error);

    // =====================================================
    // Handle duplicate incident training
    // =====================================================

    if (
      error.code === "23505" &&
      [
        "uq_itm_incident_company",
        "uq_itm_incident_global",
      ].includes(error.constraint)
    ) {
      return res.status(409).json({
        message: "Training already exists for this incident and scope",
      });
    }

    return res.status(500).json({
      message: incidentId !== null
        ? "Failed to create incident training"
        : "Failed to create course",
    });

  } finally {
    if (client) {
      client.release();
    }
  }
}

export async function getCourses(req, res) {
  try {
    const params = [];

    let query = `
      SELECT
        c.id,
        c.title,
        c.description,
        c.department,
        c.predefined_course_title,
        c.status,
        c.content_mode,
        c.certificate_prefix,
        c.company_id,
        c.ship_id,
        c.ranks,
        c.ship_types,
        c.created_by,
        c.updated_by,
        c.created_at,
        c.updated_at,
        COUNT(cc.id)::int AS contents_count
      FROM courses c
      LEFT JOIN course_contents cc
        ON cc.course_id = c.id
      WHERE c.deleted_at IS NULL
    `;

    query += addScopeWhere(req, "c", params, { includeGlobal: true });

    query += `
      GROUP BY c.id
      ORDER BY c.created_at DESC
    `;

    const result = await db.query(query, params);

    return res.json({
      message: "Courses fetched successfully",
      courses: result.rows,
    });
  } catch (error) {
    console.error("getCourses error:", error);
    return res.status(500).json({
      message: "Failed to fetch courses",
      error: error.message,
    });
  }
}

export async function getCourseById(req, res) {
  try {
    const courseId = Number(req.params.id);

    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    const params = [courseId];

    let checkQuery = `
      SELECT c.id
      FROM courses c
      WHERE c.id = $1
        AND c.deleted_at IS NULL
    `;

    checkQuery += addScopeWhere(req, "c", params, { includeGlobal: true });

    const check = await db.query(checkQuery, params);

    if (!check.rowCount) {
      return res.status(404).json({ message: "Course not found" });
    }

    const course = await fetchCourseWithContents(courseId);

    return res.json({
      message: "Course fetched successfully",
      course,
    });
  } catch (error) {
    console.error("getCourseById error:", error);
    return res.status(500).json({
      message: "Failed to fetch course",
      error: error.message,
    });
  }
}

export async function getCoursesByUserId(req, res) {
  try {
    const { userId } = req.params;

    const params = [userId];

    let query = `
      SELECT
        c.id,
        c.title,
        c.description,
        c.department,
        c.predefined_course_title,
        c.status,
        c.content_mode,
        c.certificate_prefix,
        c.ranks,
        c.ship_types,
        ce.status AS enrollment_status,
        ce.enrolled_at,
        COUNT(cc.id)::int AS contents_count
      FROM course_enrollments ce
      JOIN courses c
        ON c.id = ce.course_id
      LEFT JOIN course_contents cc
        ON cc.course_id = c.id
      WHERE ce.user_id = $1
        AND c.deleted_at IS NULL
    `;

    query += addScopeWhere(req, "c", params, { includeGlobal: true });

    query += `
      GROUP BY
        c.id,
        ce.status,
        ce.enrolled_at
      ORDER BY ce.enrolled_at DESC
    `;

    const result = await db.query(query, params);

    return res.json({
      message: "Enrolled courses fetched successfully",
      courses: result.rows,
    });
  } catch (error) {
    console.error("getCoursesByUserId error:", error);
    return res.status(500).json({
      message: "Failed to fetch enrolled courses",
      error: error.message,
    });
  }
}

export async function updateCourse(req, res) {
  const client = await db.connect();

  try {
    const courseId = Number(req.params.id);

    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    const checkParams = [courseId];

    let checkQuery = `
      SELECT c.id
      FROM courses c
      WHERE c.id = $1
        AND c.deleted_at IS NULL
    `;

    checkQuery += addScopeWhere(req, "c", checkParams);

    const existingCourse = await client.query(checkQuery, checkParams);

    if (!existingCourse.rowCount) {
      return res.status(404).json({ message: "Course not found" });
    }

    const { errors, payload } = validateCoursePayload(req.body, true);

    if (errors.length) {
      return res.status(400).json({
        message: "Validation failed",
        errors,
      });
    }

    const authUserId = getAuthUserId(req);

    await client.query("BEGIN");

    const bodyHasPredefinedCourseTitle =
      Object.prototype.hasOwnProperty.call(req.body, "predefined_course_title");

    await client.query(
      `
      UPDATE courses
      SET
        title = COALESCE($1, title),
        description = COALESCE($2, description),
        department = COALESCE($3, department),
        predefined_course_title = CASE
          WHEN $4::boolean THEN $5
          ELSE predefined_course_title
        END,
        content_mode = COALESCE($6, content_mode),
        updated_by = $7,
        updated_at = CURRENT_TIMESTAMP,
        ranks = COALESCE($9, ranks),
        ship_types = COALESCE($10, ship_types)
      WHERE id = $8
      `,
      [
        payload.title,
        payload.description,
        payload.department,
        bodyHasPredefinedCourseTitle,
        payload.predefined_course_title,
        payload.content_mode,
        authUserId,
        courseId,
        payload.ranks,
        payload.ship_types
      ]
    );


    if (Array.isArray(req.body.contents)) {
      for (let i = 0; i < payload.contents.length; i++) {
        const item = payload.contents[i];

        const contentTitle = normalizeString(item.content_title);
        const contentDescription = normalizeString(item.content_description);
        const contentType = normalizeString(item.content_type);
        const youtubeUrl = normalizeString(item.youtube_url);
        const sortOrder = Number(item.sort_order ?? i + 1);

        const hasExistingId =
          item.id !== undefined &&
          item.id !== null &&
          String(item.id).trim() !== "";

        if (hasExistingId) {
          // Update the existing module without changing its ID.
          const contentId = Number(item.id);

          if (!Number.isSafeInteger(contentId) || contentId <= 0) {
            const error = new Error("Invalid content ID.");
            error.statusCode = 400;
            throw error;
          }

          const updatedContent = await client.query(
            `
        UPDATE course_contents
        SET
          content_title = $1,
          content_description = $2,
          content_type = $3,
          youtube_url = $4,
          sort_order = $5,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $6
          AND course_id = $7
        RETURNING id
        `,
            [
              contentTitle,
              contentDescription,
              contentType,
              youtubeUrl,
              sortOrder,
              contentId,
              courseId,
            ]
          );

          if (!updatedContent.rowCount) {
            const error = new Error(
              `Content ID ${contentId} does not belong to this course.`
            );
            error.statusCode = 400;
            throw error;
          }
        } else {
          // Insert a module only when it is new.
          await client.query(
            `
        INSERT INTO course_contents (
          course_id,
          content_title,
          content_description,
          content_type,
          youtube_url,
          sort_order
        )
        VALUES ($1, $2, $3, $4, $5, $6)
        `,
            [
              courseId,
              contentTitle,
              contentDescription,
              contentType,
              youtubeUrl,
              sortOrder,
            ]
          );
        }
      }
    }


    await client.query("COMMIT");

    const course = await fetchCourseWithContents(courseId);

    return res.json({
      message: "Course updated successfully",
      course,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("updateCourse error:", error);
    return res.status(error.statusCode || 500).json({
      message: "Failed to update course",
      error: error.message,
    });
  } finally {
    client.release();
  }
}

export async function deleteCourse(req, res) {
  let client;
  let transactionStarted = false;

  try {
    const courseId = req.params.id;

    if (!/^[1-9]\d*$/.test(String(courseId))) {
      return res.status(400).json({
        message: "Invalid course id",
      });
    }

    client = await db.connect();

    await client.query("BEGIN");

    transactionStarted = true;

    // =====================================================
    // 1. Soft delete course using existing scope validation
    // =====================================================

    const params = [courseId];

    let query = `
      UPDATE courses c
      SET deleted_at = CURRENT_TIMESTAMP
      WHERE c.id = $1
        AND c.deleted_at IS NULL
    `;

    query += addScopeWhere(req, "c", params);

    query += `
      RETURNING c.id
    `;

    const result = await client.query(
      query,
      params
    );

    if (!result.rowCount) {
      await client.query("ROLLBACK");

      transactionStarted = false;

      return res.status(404).json({
        message: "Course not found or already deleted",
      });
    }

    // =====================================================
    // 2. Remove incident-to-training mapping, if available
    // =====================================================

    await client.query(
      `
      DELETE FROM public.incident_training_mapping
      WHERE course_id = $1
      `,
      [courseId]
    );

    // =====================================================
    // 3. Commit transaction
    // =====================================================

    await client.query("COMMIT");

    transactionStarted = false;

    return res.json({
      message: "Course deleted successfully",
    });

  } catch (error) {

    if (client && transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error(
          "deleteCourse rollback error:",
          rollbackError
        );
      }
    }

    console.error("deleteCourse error:", error);

    return res.status(500).json({
      message: "Failed to delete course",
    });

  } finally {
    if (client) {
      client.release();
    }
  }
}

export async function uploadCourseContentMedia(req, res) {
  const client = await db.connect();
  let transactionStarted = false;
  try {
    const courseId = Number(req.params.courseId);
    const contentId = Number(req.params.contentId);
    const authUserId = getAuthUserId(req);
    const files = req.files || [];

    const MAX_TOTAL_CONTENT_MEDIA_SIZE = 5 * 1024 * 1024; // 5 MB total per content

    if (!S3_BUCKET) {
      return res.status(500).json({
        message: "S3 bucket is not configured",
      });
    }

    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    if (!contentId || Number.isNaN(contentId)) {
      return res.status(400).json({ message: "Invalid content id" });
    }

    if (!files.length) {
      return res.status(400).json({ message: "At least one file is required" });
    }

    const allowed = await checkCourseScope(req, courseId, client);

    if (!allowed) {
      return res.status(404).json({ message: "Course not found" });
    }

    const contentResult = await client.query(
      `
        SELECT
          cc.id,
          cc.course_id,
          cc.content_type,
          c.deleted_at
        FROM course_contents cc
        JOIN courses c
          ON c.id = cc.course_id
        WHERE cc.id = $1
          AND cc.course_id = $2
          AND c.deleted_at IS NULL
        LIMIT 1
      `,
      [contentId, courseId]
    );

    if (!contentResult.rowCount) {
      return res.status(404).json({ message: "Course content not found" });
    }

    const content = contentResult.rows[0];

    if (content.content_type === "youtube") {
      return res.status(400).json({
        message: "YouTube content does not accept file upload",
      });
    }

    for (const file of files) {
      const fileType = getFileTypeFromMime(file.mimetype);

      if (!fileType) {
        return res.status(400).json({
          message: `Unsupported file type: ${file.mimetype}`,
        });
      }

      if (content.content_type !== fileType) {
        return res.status(400).json({
          message: `Uploaded file type (${fileType}) does not match content type (${content.content_type})`,
        });
      }
    }

    const existingSizeResult = await client.query(
      `
        SELECT COALESCE(SUM(mf.file_size_bytes), 0)::bigint AS total_size
        FROM course_content_media ccm
        JOIN media_files mf
          ON mf.id = ccm.media_file_id
        WHERE ccm.course_content_id = $1
      `,
      [contentId]
    );

    const existingTotalSize = Number(existingSizeResult.rows[0]?.total_size || 0);
    const newFilesTotalSize = files.reduce((sum, file) => sum + Number(file.size || 0), 0);

    if (existingTotalSize + newFilesTotalSize > MAX_TOTAL_CONTENT_MEDIA_SIZE) {
      return res.status(400).json({
        message: "Total upload size limit exceeded for this content",
        max_allowed_bytes: MAX_TOTAL_CONTENT_MEDIA_SIZE,
        existing_total_bytes: existingTotalSize,
        new_files_total_bytes: newFilesTotalSize,
        remaining_bytes: Math.max(0, MAX_TOTAL_CONTENT_MEDIA_SIZE - existingTotalSize),
      });
    }

    await client.query("BEGIN");
    transactionStarted = true;

    const uploadedMedia = [];

    for (const file of files) {
      const fileType = getFileTypeFromMime(file.mimetype);
      const storedFileName = buildStoredFileName(file.originalname);
      const s3Key = `courses/${courseId}/contents/${contentId}/${storedFileName}`;

      await s3.send(
        new PutObjectCommand({
          Bucket: S3_BUCKET,
          Key: s3Key,
          Body: file.buffer,
          ContentType: file.mimetype,
        })
      );

      const publicUrl = `https://${S3_BUCKET}.s3.${AWS_REGION}.amazonaws.com/${s3Key
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`;

      const mediaInsert = await client.query(
        `
          INSERT INTO media_files (
            original_file_name,
            stored_file_name,
            file_type,
            mime_type,
            file_size_bytes,
            storage_provider,
            local_path,
            uploaded_by,
            upload_status
          )
          VALUES ($1, $2, $3, $4, $5, 's3', NULL, $6, 'uploaded')
          RETURNING *
        `,
        [
          file.originalname,
          storedFileName,
          fileType,
          file.mimetype,
          file.size,
          authUserId,
        ]
      );

      const mediaFile = mediaInsert.rows[0];

      await client.query(
        `
          INSERT INTO media_storage_s3 (
            media_file_id,
            bucket_name,
            object_key,
            file_url,
            region
          )
          VALUES ($1, $2, $3, $4, $5)
        `,
        [mediaFile.id, S3_BUCKET, s3Key, publicUrl, AWS_REGION]
      );

      await client.query(
        `
          INSERT INTO course_content_media (
            course_content_id,
            media_file_id
          )
          VALUES ($1, $2)
        `,
        [contentId, mediaFile.id]
      );

      uploadedMedia.push({
        media_file_id: mediaFile.id,
        original_file_name: mediaFile.original_file_name,
        stored_file_name: mediaFile.stored_file_name,
        file_type: mediaFile.file_type,
        mime_type: mediaFile.mime_type,
        file_size_bytes: mediaFile.file_size_bytes,
        storage_provider: mediaFile.storage_provider,
        upload_status: mediaFile.upload_status,
        bucket_name: S3_BUCKET,
        object_key: s3Key,
        file_url: publicUrl,
        region: AWS_REGION,
      });
    }

    await client.query("COMMIT");

    return res.status(201).json({
      message: "Content media uploaded successfully",
      uploaded_count: uploadedMedia.length,
      media: uploadedMedia,
    });
  } catch (error) {
    if (transactionStarted) {
      await client.query("ROLLBACK");
    }
    console.error("uploadCourseContentMedia error:", error);
    return res.status(500).json({
      message: "Failed to upload content media",
      error: error.message,
    });
  } finally {
    client.release();
  }
}

export async function getCourseContentMediaSignedUrl(req, res) {
  try {
    const mediaFileId = Number(req.params.mediaFileId);

    if (!mediaFileId || Number.isNaN(mediaFileId)) {
      return res.status(400).json({ message: "Invalid media file id" });
    }

    const params = [mediaFileId];

    let query = `
      SELECT
        mf.id AS media_file_id,
        mf.original_file_name,
        mf.mime_type,
        ms3.bucket_name,
        ms3.object_key
      FROM media_files mf
      JOIN media_storage_s3 ms3
        ON ms3.media_file_id = mf.id
      JOIN course_content_media ccm
        ON ccm.media_file_id = mf.id
      JOIN course_contents cc
        ON cc.id = ccm.course_content_id
      JOIN courses c
        ON c.id = cc.course_id
      WHERE mf.id = $1
        AND c.deleted_at IS NULL
    `;

    query += addScopeWhere(req, "c", params, { includeGlobal: true });

    query += ` LIMIT 1`;

    const result = await db.query(query, params);

    if (!result.rowCount) {
      return res.status(404).json({ message: "Media file not found" });
    }

    const media = result.rows[0];

    const signedUrl = await getSignedUrl(
      s3,
      new GetObjectCommand({
        Bucket: media.bucket_name,
        Key: media.object_key,
        ResponseContentType: media.mime_type,
      }),
      { expiresIn: SIGNED_URL_EXPIRES }
    );

    return res.json({
      message: "Signed URL generated successfully",
      media_file_id: media.media_file_id,
      original_file_name: media.original_file_name,
      signed_url: signedUrl,
      expires_in_seconds: SIGNED_URL_EXPIRES,
    });
  } catch (error) {
    console.error("getCourseContentMediaSignedUrl error:", error);
    return res.status(500).json({
      message: "Failed to generate signed URL",
      error: error.message,
    });
  }
}

export async function deleteCourseContentMedia(req, res) {
  const client = await db.connect();

  try {
    const courseId = Number(req.params.courseId);
    const contentId = Number(req.params.contentId);
    const mediaFileId = Number(req.params.mediaFileId);

    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    if (!contentId || Number.isNaN(contentId)) {
      return res.status(400).json({ message: "Invalid content id" });
    }

    if (!mediaFileId || Number.isNaN(mediaFileId)) {
      return res.status(400).json({ message: "Invalid media file id" });
    }

    const allowed = await checkCourseScope(req, courseId, client);

    if (!allowed) {
      return res.status(404).json({ message: "Course not found" });
    }

    const result = await client.query(
      `
      SELECT
        ccm.course_content_id,
        mf.id AS media_file_id,
        ms3.bucket_name,
        ms3.object_key
      FROM course_content_media ccm
      JOIN course_contents cc ON cc.id = ccm.course_content_id
      JOIN media_files mf ON mf.id = ccm.media_file_id
      LEFT JOIN media_storage_s3 ms3 ON ms3.media_file_id = mf.id
      WHERE cc.course_id = $1
        AND ccm.course_content_id = $2
        AND mf.id = $3
      LIMIT 1
      `,
      [courseId, contentId, mediaFileId]
    );

    if (!result.rowCount) {
      return res.status(404).json({ message: "Media mapping not found" });
    }

    const media = result.rows[0];

    await client.query("BEGIN");

    if (media.bucket_name && media.object_key) {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: media.bucket_name,
          Key: media.object_key,
        })
      );
    }

    await client.query(`DELETE FROM course_content_media WHERE media_file_id = $1`, [mediaFileId]);
    await client.query(`DELETE FROM media_storage_s3 WHERE media_file_id = $1`, [mediaFileId]);
    await client.query(`DELETE FROM media_files WHERE id = $1`, [mediaFileId]);

    await client.query("COMMIT");

    return res.json({ message: "Content media deleted successfully" });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("deleteCourseContentMedia error:", error);
    return res.status(500).json({
      message: "Failed to delete content media",
      error: error.message,
    });
  } finally {
    client.release();
  }
}

export async function getCourseContentById(req, res) {
  try {
    const courseId = Number(req.params.courseId);
    const contentId = Number(req.params.contentId);

    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    if (!contentId || Number.isNaN(contentId)) {
      return res.status(400).json({ message: "Invalid content id" });
    }

    const allowed = await checkCourseScope(req, courseId, db, { includeGlobal: true });

    if (!allowed) {
      return res.status(404).json({ message: "Course not found" });
    }

    const contentResult = await db.query(
      `
      SELECT *
      FROM course_contents
      WHERE id = $1
        AND course_id = $2
      LIMIT 1
      `,
      [contentId, courseId]
    );

    if (!contentResult.rowCount) {
      return res.status(404).json({ message: "Course content not found" });
    }

    return res.json({
      message: "Course content fetched successfully",
      content: contentResult.rows[0],
    });
  } catch (error) {
    console.error("getCourseContentById error:", error);
    return res.status(500).json({
      message: "Failed to fetch course content",
      error: error.message,
    });
  }
}

export async function getCourseContentMedia(req, res) {
  try {
    const courseId = Number(req.params.courseId);
    const contentId = Number(req.params.contentId);

    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    if (!contentId || Number.isNaN(contentId)) {
      return res.status(400).json({ message: "Invalid content id" });
    }

    const allowed = await checkCourseScope(req, courseId, db, { includeGlobal: true });

    if (!allowed) {
      return res.status(404).json({ message: "Course not found" });
    }

    const contentCheck = await db.query(
      `
      SELECT id
      FROM course_contents
      WHERE id = $1
        AND course_id = $2
      LIMIT 1
      `,
      [contentId, courseId]
    );

    if (!contentCheck.rowCount) {
      return res.status(404).json({ message: "Course content not found" });
    }

    const mediaResult = await db.query(
      `
      SELECT
        ccm.course_content_id,
        mf.id AS media_file_id,
        mf.original_file_name,
        mf.stored_file_name,
        mf.file_type,
        mf.mime_type,
        mf.file_size_bytes,
        mf.storage_provider,
        mf.upload_status,
        mf.created_at AS media_created_at,
        ms3.bucket_name,
        ms3.object_key,
        ms3.file_url,
        ms3.region
      FROM course_content_media ccm
      JOIN media_files mf ON mf.id = ccm.media_file_id
      LEFT JOIN media_storage_s3 ms3 ON ms3.media_file_id = mf.id
      WHERE ccm.course_content_id = $1
      ORDER BY mf.id ASC
      `,
      [contentId]
    );

    return res.json({
      message: "Course content media fetched successfully",
      content_id: contentId,
      media: mediaResult.rows,
    });
  } catch (error) {
    console.error("getCourseContentMedia error:", error);
    return res.status(500).json({
      message: "Failed to fetch course content media",
      error: error.message,
    });
  }
}

export async function deleteCourseContent(req, res) {
  const client = await db.connect();

  try {
    const courseId = Number(req.params.courseId);
    const contentId = Number(req.params.contentId);

    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    if (!contentId || Number.isNaN(contentId)) {
      return res.status(400).json({ message: "Invalid content id" });
    }

    const allowed = await checkCourseScope(req, courseId, client);

    if (!allowed) {
      return res.status(404).json({ message: "Course not found" });
    }

    const contentResult = await client.query(
      `
      SELECT id
      FROM course_contents
      WHERE id = $1
        AND course_id = $2
      LIMIT 1
      `,
      [contentId, courseId]
    );

    if (!contentResult.rowCount) {
      return res.status(404).json({ message: "Course content not found" });
    }

    const mediaResult = await client.query(
      `
      SELECT
        mf.id AS media_file_id,
        ms3.bucket_name,
        ms3.object_key
      FROM course_content_media ccm
      JOIN media_files mf ON mf.id = ccm.media_file_id
      LEFT JOIN media_storage_s3 ms3 ON ms3.media_file_id = mf.id
      WHERE ccm.course_content_id = $1
      `,
      [contentId]
    );

    await client.query("BEGIN");

    for (const media of mediaResult.rows) {
      if (media.bucket_name && media.object_key) {
        await s3.send(
          new DeleteObjectCommand({
            Bucket: media.bucket_name,
            Key: media.object_key,
          })
        );
      }

      await client.query(`DELETE FROM course_content_media WHERE media_file_id = $1`, [media.media_file_id]);
      await client.query(`DELETE FROM media_storage_s3 WHERE media_file_id = $1`, [media.media_file_id]);
      await client.query(`DELETE FROM media_files WHERE id = $1`, [media.media_file_id]);
    }

    await client.query(`DELETE FROM course_contents WHERE id = $1 AND course_id = $2`, [contentId, courseId]);

    await client.query("COMMIT");

    return res.json({
      message: "Course content deleted successfully",
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("deleteCourseContent error:", error);
    return res.status(500).json({
      message: "Failed to delete course content",
      error: error.message,
    });
  } finally {
    client.release();
  }
}

export async function createCourseContent(req, res) {
  try {
    const courseId = Number(req.params.courseId);
    const { content_title, content_description, content_type, youtube_url, sort_order } = req.body;

    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    const params = [courseId];

    let checkQuery = `
      SELECT c.id
      FROM courses c
      WHERE c.id = $1
        AND c.deleted_at IS NULL
    `;

    checkQuery += addScopeWhere(req, "c", params);

    const courseCheck = await db.query(checkQuery, params);

    if (!courseCheck.rowCount) {
      return res.status(404).json({ message: "Course not found" });
    }

    const result = await db.query(
      `
      INSERT INTO course_contents (
        course_id,
        content_title,
        content_description,
        content_type,
        youtube_url,
        sort_order
      )
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
      `,
      [
        courseId,
        content_title,
        content_description,
        content_type,
        youtube_url || null,
        sort_order || 1,
      ]
    );

    return res.status(201).json({
      message: "Content created successfully",
      content: result.rows[0],
    });
  } catch (error) {
    console.error("createCourseContent error:", error);
    return res.status(500).json({
      message: "Failed to create content",
      error: error.message,
    });
  }
}

export async function updateCourseContent(req, res) {
  try {
    const courseId = Number(req.params.courseId);
    const contentId = Number(req.params.contentId);

    const { content_title, content_description, content_type, youtube_url, sort_order } = req.body;

    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    if (!contentId || Number.isNaN(contentId)) {
      return res.status(400).json({ message: "Invalid content id" });
    }

    const allowed = await checkCourseScope(req, courseId, db, { includeGlobal: true });

    if (!allowed) {
      return res.status(404).json({ message: "Course not found" });
    }

    const result = await db.query(
      `
      UPDATE course_contents
      SET
        content_title = COALESCE($1, content_title),
        content_description = COALESCE($2, content_description),
        content_type = COALESCE($3, content_type),
        youtube_url = COALESCE($4, youtube_url),
        sort_order = COALESCE($5, sort_order),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $6
        AND course_id = $7
      RETURNING *
      `,
      [
        content_title,
        content_description,
        content_type,
        youtube_url,
        sort_order,
        contentId,
        courseId,
      ]
    );

    if (!result.rowCount) {
      return res.status(404).json({ message: "Content not found" });
    }

    return res.json({
      message: "Content updated successfully",
      content: result.rows[0],
    });
  } catch (error) {
    console.error("updateCourseContent error:", error);
    return res.status(500).json({
      message: "Failed to update content",
      error: error.message,
    });
  }
}

export async function getCourseContentMediaById(req, res) {
  try {
    const courseId = Number(req.params.courseId);
    const contentId = Number(req.params.contentId);
    const mediaFileId = Number(req.params.mediaFileId);

    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    if (!contentId || Number.isNaN(contentId)) {
      return res.status(400).json({ message: "Invalid content id" });
    }

    if (!mediaFileId || Number.isNaN(mediaFileId)) {
      return res.status(400).json({ message: "Invalid media file id" });
    }

    const allowed = await checkCourseScope(req, courseId, db, { includeGlobal: true });

    if (!allowed) {
      return res.status(404).json({ message: "Course not found" });
    }

    const result = await db.query(
      `
      SELECT
        mf.id AS media_file_id,
        mf.original_file_name,
        mf.mime_type,
        mf.file_size_bytes,
        ms3.file_url,
        ms3.object_key
      FROM course_content_media ccm
      JOIN media_files mf ON mf.id = ccm.media_file_id
      LEFT JOIN media_storage_s3 ms3 ON ms3.media_file_id = mf.id
      JOIN course_contents cc ON cc.id = ccm.course_content_id
      WHERE cc.id = $1
        AND cc.course_id = $2
        AND mf.id = $3
      LIMIT 1
      `,
      [contentId, courseId, mediaFileId]
    );

    if (!result.rowCount) {
      return res.status(404).json({ message: "Media not found" });
    }

    return res.json({
      message: "Media fetched successfully",
      media: result.rows[0],
    });
  } catch (error) {
    console.error("getCourseContentMediaById error:", error);
    return res.status(500).json({
      message: "Failed to fetch media",
      error: error.message,
    });
  }
}

export async function replaceCourseContentMedia(req, res) {
  const client = await db.connect();

  try {
    const courseId = Number(req.params.courseId);
    const contentId = Number(req.params.contentId);
    const mediaFileId = Number(req.params.mediaFileId);
    const file = req.file;

    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    if (!contentId || Number.isNaN(contentId)) {
      return res.status(400).json({ message: "Invalid content id" });
    }

    if (!mediaFileId || Number.isNaN(mediaFileId)) {
      return res.status(400).json({ message: "Invalid media file id" });
    }

    if (!file) {
      return res.status(400).json({ message: "File required" });
    }

    const allowed = await checkCourseScope(req, courseId, client);

    if (!allowed) {
      return res.status(404).json({ message: "Course not found" });
    }

    const existing = await client.query(
      `
      SELECT
        ms3.bucket_name,
        ms3.object_key
      FROM course_content_media ccm
      JOIN course_contents cc ON cc.id = ccm.course_content_id
      JOIN media_files mf ON mf.id = ccm.media_file_id
      LEFT JOIN media_storage_s3 ms3 ON ms3.media_file_id = mf.id
      WHERE cc.course_id = $1
        AND cc.id = $2
        AND mf.id = $3
      LIMIT 1
      `,
      [courseId, contentId, mediaFileId]
    );

    if (!existing.rowCount) {
      return res.status(404).json({ message: "Media not found" });
    }

    // if (existing.rows[0].bucket_name && existing.rows[0].object_key) {
    //   await s3.send(
    //     new DeleteObjectCommand({
    //       Bucket: existing.rows[0].bucket_name,
    //       Key: existing.rows[0].object_key,
    //     })
    //   );
    // }

    const storedFileName = buildStoredFileName(file.originalname);
    const s3Key = `courses/${courseId}/contents/${contentId}/${storedFileName}`;

    await s3.send(
      new PutObjectCommand({
        Bucket: S3_BUCKET,
        Key: s3Key,
        Body: file.buffer,
        ContentType: file.mimetype,
      })
    );

    const publicUrl = `https://${S3_BUCKET}.s3.${AWS_REGION}.amazonaws.com/${s3Key}`;

    await client.query("BEGIN");

    await client.query(
      `
      UPDATE media_files
      SET
        original_file_name = $1,
        stored_file_name = $2,
        mime_type = $3,
        file_size_bytes = $4
      WHERE id = $5
      `,
      [file.originalname, storedFileName, file.mimetype, file.size, mediaFileId]
    );

    await client.query(
      `
      UPDATE media_storage_s3
      SET object_key = $1, file_url = $2
      WHERE media_file_id = $3
      `,
      [s3Key, publicUrl, mediaFileId]
    );

    await client.query("COMMIT");
    // Delete the old file after successful commit
    try {
      if (existing.rows[0].bucket_name && existing.rows[0].object_key) {
        await s3.send(
          new DeleteObjectCommand({
            Bucket: existing.rows[0].bucket_name,
            Key: existing.rows[0].object_key,
          })
        );
      }
    } catch (deleteError) {
      console.error("Failed to delete old S3 file:", deleteError);
    }
    return res.json({ message: "Media replaced successfully" });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("replaceCourseContentMedia error:", error);
    return res.status(500).json({
      message: "Failed to replace media",
      error: error.message,
    });
  } finally {
    client.release();
  }
}

export async function reorderCourseContents(req, res) {
  const client = await db.connect();

  try {
    const courseId = Number(req.params.courseId);
    const { contents } = req.body;

    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    if (!Array.isArray(contents) || !contents.length) {
      return res.status(400).json({ message: "contents array is required" });
    }

    const allowed = await checkCourseScope(req, courseId, client);

    if (!allowed) {
      return res.status(404).json({ message: "Course not found" });
    }

    await client.query("BEGIN");

    for (const item of contents) {
      await client.query(
        `
        UPDATE course_contents
        SET sort_order = $1,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
          AND course_id = $3
        `,
        [item.sort_order, item.id, courseId]
      );
    }

    await client.query("COMMIT");

    return res.json({
      message: "Contents reordered successfully",
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("reorderCourseContents error:", error);
    return res.status(500).json({
      message: "Failed to reorder contents",
      error: error.message,
    });
  } finally {
    client.release();
  }
}

// export async function completeCourseByLoggedInUser(req, res) {
//   const client = await db.connect();

//   try {
//     const courseId = Number(req.params.courseId);
//     const userId = getAuthUserId(req);

//     if (!userId) {
//       return res.status(401).json({ message: "Unauthorized" });
//     }

//     if (!courseId || Number.isNaN(courseId)) {
//       return res.status(400).json({ message: "Invalid course id" });
//     }

//     const courseCheck = await client.query(
//       `
//       SELECT id, title, deleted_at
//       FROM courses
//       WHERE id = $1
//         AND deleted_at IS NULL
//       LIMIT 1
//       `,
//       [courseId]
//     );

//     const allowed = await checkCourseScope(req, courseId, client, { includeGlobal: true });

//     if (!allowed) {
//       return res.status(404).json({ message: "Course not found" });
//     }

//     if (!courseCheck.rowCount) {
//       return res.status(404).json({ message: "Course not found" });
//     }

//     await client.query("BEGIN");

//     const existingEnrollment = await client.query(
//       `
//       SELECT user_id, course_id, status, completion_status, completed_at
//       FROM course_enrollments
//       WHERE user_id = $1
//         AND course_id = $2
//       LIMIT 1
//       `,
//       [userId, courseId]
//     );

//     if (existingEnrollment.rowCount) {
//       await client.query(
//         `
//         UPDATE course_enrollments
//         SET
//           status = 'completed',
//           completion_status = 'completed',
//           completed_at = NOW(),
//           updated_at = NOW()
//         WHERE user_id = $1
//           AND course_id = $2
//         `,
//         [userId, courseId]
//       );
//     } else {
//       await client.query(
//         `
//         INSERT INTO course_enrollments (
//           user_id,
//           course_id,
//           status,
//           enrolled_at,
//           completion_status,
//           completed_at,
//           updated_at
//         )
//         VALUES ($1, $2, 'completed', NOW(), 'completed', NOW(), NOW())
//         `,
//         [userId, courseId]
//       );
//     }

//     await client.query(
//       `
//       INSERT INTO course_completion_history (
//         user_id,
//         course_id,
//         completed_at,
//         created_at
//       )
//       VALUES ($1, $2, NOW(), NOW())
//       `,
//       [userId, courseId]
//     );

//     await client.query("COMMIT");

//     return res.json({
//       message: "Course marked as completed successfully",
//       user_id: userId,
//       course_id: courseId,
//       completed_at: new Date().toISOString(),
//     });
//   } catch (error) {
//     await client.query("ROLLBACK");
//     console.error("completeCourseByLoggedInUser error:", error);
//     return res.status(500).json({
//       message: "Failed to mark course as completed",
//       error: error.message,
//     });
//   } finally {
//     client.release();
//   }
// }


export async function completeCourseByLoggedInUser(req, res) {
  const client = await db.connect();

  try {
    const courseId = Number(req.params.courseId);
    const userId = getAuthUserId(req);

    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    const courseCheck = await client.query(
      `
      SELECT id, title, deleted_at
      FROM courses
      WHERE id = $1
        AND deleted_at IS NULL
      LIMIT 1
      `,
      [courseId]
    );

    const allowed = await checkCourseScope(
      req,
      courseId,
      client,
      { includeGlobal: true }
    );

    if (!allowed) {
      return res.status(404).json({
        message: "Course not found",
      });
    }

    if (!courseCheck.rowCount) {
      return res.status(404).json({
        message: "Course not found",
      });
    }

    await client.query("BEGIN");

    const existingEnrollment = await client.query(
      `
      SELECT
        user_id,
        course_id,
        status,
        completion_status,
        completed_at
      FROM course_enrollments
      WHERE user_id = $1
        AND course_id = $2
      LIMIT 1
      `,
      [userId, courseId]
    );

    if (existingEnrollment.rowCount) {
      await client.query(
        `
        UPDATE course_enrollments
        SET
          status = 'completed',
          completion_status = 'completed',
          completed_at = NOW(),
          updated_at = NOW()
        WHERE user_id = $1
          AND course_id = $2
        `,
        [userId, courseId]
      );
    } else {
      await client.query(
        `
        INSERT INTO course_enrollments (
          user_id,
          course_id,
          status,
          enrolled_at,
          completion_status,
          completed_at,
          updated_at
        )
        VALUES (
          $1,
          $2,
          'completed',
          NOW(),
          'completed',
          NOW(),
          NOW()
        )
        `,
        [userId, courseId]
      );
    }

    await client.query(
      `
      INSERT INTO course_completion_history (
        user_id,
        course_id,
        completed_at,
        created_at
      )
      VALUES (
        $1,
        $2,
        NOW(),
        NOW()
      )
      `,
      [userId, courseId]
    );

    // ==========================================
    // SEAMILES: TRAINING COMPLETED = +0.5
    // ==========================================
    await awardTrainingSeaMiles(
      client,
      userId,
      courseId
    );

    await client.query("COMMIT");

    return res.json({
      message: "Course marked as completed successfully",
      user_id: userId,
      course_id: courseId,
      completed_at: new Date().toISOString(),
    });
  } catch (error) {
    await client.query("ROLLBACK");

    console.error(
      "completeCourseByLoggedInUser error:",
      error
    );

    return res.status(500).json({
      message: "Failed to mark course as completed",
      error: error.message,
    });
  } finally {
    client.release();
  }
}



export async function getMyCourseCompletionStatus(req, res) {
  try {
    const courseId = Number(req.params.courseId);
    const userId = getAuthUserId(req);

    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    const allowed = await checkCourseScope(req, courseId, db, { includeGlobal: true });

    if (!allowed) {
      return res.status(404).json({ message: "Course not found" });
    }

    const result = await db.query(
      `
      SELECT
        ce.user_id,
        ce.course_id,
        ce.status,
        ce.completion_status,
        ce.enrolled_at,
        ce.completed_at,
        c.title
      FROM course_enrollments ce
      JOIN courses c
        ON c.id = ce.course_id
      WHERE ce.user_id = $1
        AND ce.course_id = $2
        AND c.deleted_at IS NULL
      LIMIT 1
      `,
      [userId, courseId]
    );

    if (!result.rowCount) {
      return res.json({
        message: "No completion record found",
        completed: false,
        user_id: userId,
        course_id: courseId,
      });
    }

    const row = result.rows[0];

    return res.json({
      message: "Course completion status fetched successfully",
      completed: row.completion_status === "completed",
      completion: row,
    });
  } catch (error) {
    console.error("getMyCourseCompletionStatus error:", error);
    return res.status(500).json({
      message: "Failed to fetch course completion status",
      error: error.message,
    });
  }
}

export async function getMyCompletedCourses(req, res) {
  try {
    const userId = getAuthUserId(req);

    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const params = [userId];

    let query = `
      SELECT
        ce.user_id,
        ce.course_id,
        ce.status,
        ce.completion_status,
        ce.enrolled_at,
        ce.completed_at,
        c.title,
        c.description,
        c.department,
        c.predefined_course_title,
        c.content_mode,
        c.certificate_prefix,
        c.company_id,
        c.ship_id,
        c.ranks,
        c.ship_types
      FROM course_enrollments ce
      JOIN courses c
        ON c.id = ce.course_id
      WHERE ce.user_id = $1
        AND ce.completion_status = 'completed'
        AND c.deleted_at IS NULL
    `;

    query += addScopeWhere(req, "c", params, { includeGlobal: true });

    query += `
      ORDER BY ce.completed_at DESC NULLS LAST, ce.enrolled_at DESC
    `;

    const result = await db.query(query, params);

    return res.json({
      message: "Completed courses fetched successfully",
      completed_courses: result.rows,
    });
  } catch (error) {
    console.error("getMyCompletedCourses error:", error);
    return res.status(500).json({
      message: "Failed to fetch completed courses",
      error: error.message,
    });
  }
}


//assign courses to users
export async function assignCourseToUsers(req, res) {
  const client = await db.connect();

  try {
    const roleId = getRoleId(req);

    // 1. Authorization Check: Only role IDs 1 (Superadmin), 2 (Admin), and 3 (Subadmin) can assign
    if (![1, 2, 3].includes(roleId)) {
      return res.status(403).json({
        message: "Forbidden: You do not have permission to assign courses."
      });
    }

    const courseId = Number(req.params.courseId);
    const { targetUserIds } = req.body;
    const assignerId = getAuthUserId(req);

    // 2. Validation
    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    if (!Array.isArray(targetUserIds) || targetUserIds.length === 0) {
      return res.status(400).json({ message: "targetUserIds must be a non-empty array" });
    }

    const validUserIds = targetUserIds.map(Number).filter(id => !Number.isNaN(id));

    if (validUserIds.length === 0) {
      return res.status(400).json({ message: "No valid user IDs provided" });
    }

    // 3. Course Scope Check: Ensure the assigner has access to this course
    const allowed = await checkCourseScope(req, courseId, client, { includeGlobal: true });

    if (!allowed) {
      return res.status(404).json({ message: "Course not found or access denied" });
    }

    await client.query("BEGIN");

    // 4. Existing Enrollment Check (Fetch the 'assigned' status too!)
    const existingEnrollments = await client.query(
      `
      SELECT user_id, assigned 
      FROM course_enrollments 
      WHERE course_id = $1 AND user_id = ANY($2::int[])
      `,
      [courseId, validUserIds]
    );

    // Categorize our users
    const existingRecords = existingEnrollments.rows;

    // Users who already have assigned = true
    const alreadyAssignedIds = existingRecords.filter(r => r.assigned).map(r => r.user_id);

    // Users who have assigned = false (self-enrolled, need an upgrade)
    const upgradeIds = existingRecords.filter(r => !r.assigned).map(r => r.user_id);

    // Users who have no record at all (need an insert)
    const newInsertIds = validUserIds.filter(id =>
      !alreadyAssignedIds.includes(id) && !upgradeIds.includes(id)
    );

    if (upgradeIds.length === 0 && newInsertIds.length === 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        message: "All provided users are already assigned to this course.",
        already_assigned: alreadyAssignedIds
      });
    }

    const processedRecords = [];

    // 5A. Database Update: Upgrade self-enrolled users to assigned
    if (upgradeIds.length > 0) {
      const updateResult = await client.query(
        `
        UPDATE course_enrollments
        SET assigned = true, updated_at = NOW()
        WHERE course_id = $1 AND user_id = ANY($2::int[])
        RETURNING *
        `,
        [courseId, upgradeIds]
      );
      processedRecords.push(...updateResult.rows);
    }

    // 5B. Database Insert: Insert brand new assigned users
    for (const userId of newInsertIds) {
      const insertResult = await client.query(
        `
        INSERT INTO course_enrollments (
          user_id,
          course_id,
          enrolled_by,
          assigned,
          status,
          enrolled_at,
          updated_at
        )
        VALUES ($1, $2, $3, true, 'enrolled', NOW(), NOW())
        RETURNING *
        `,
        [userId, courseId, assignerId]
      );
      processedRecords.push(insertResult.rows[0]);
    }

    await client.query("COMMIT");

    return res.status(201).json({
      message: "Course successfully assigned to users",
      new_assignments_count: newInsertIds.length,
      upgraded_assignments_count: upgradeIds.length,
      skipped_count: alreadyAssignedIds.length,
      data: {
        processed_users: processedRecords,
        skipped_users: alreadyAssignedIds
      },
    });

  } catch (error) {
    await client.query("ROLLBACK");
    console.error("assignCourseToUsers error:", error);
    return res.status(500).json({
      message: "Failed to assign course to users",
      error: error.message,
    });
  } finally {
    client.release();
  }
}

// get my assigned course
export async function getMyAssignedCourses(req, res) {
  try {
    const userId = getAuthUserId(req);

    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const params = [userId];

    let query = `
      SELECT
        ce.user_id,
        ce.course_id,
        ce.status,
        ce.completion_status,
        ce.assigned,
        ce.enrolled_at,
        ce.completed_at,
        c.title,
        c.description,
        c.department,
        c.predefined_course_title,
        c.content_mode,
        c.certificate_prefix,
        c.company_id,
        c.ship_id,
        c.ranks,
        c.ship_types
      FROM course_enrollments ce
      JOIN courses c
        ON c.id = ce.course_id
      WHERE ce.user_id = $1
        AND ce.assigned = true 
        AND c.deleted_at IS NULL
    `;

    // Apply the same data scoping rules you use for other endpoints
    query += addScopeWhere(req, "c", params, { includeGlobal: true });

    // Order by incomplete courses first, then by the most recently assigned
    query += `
      ORDER BY 
        CASE WHEN ce.completion_status = 'completed' THEN 1 ELSE 0 END, 
        ce.enrolled_at DESC
    `;

    const result = await db.query(query, params);

    return res.json({
      message: "Assigned courses fetched successfully",
      assigned_courses: result.rows,
    });
  } catch (error) {
    console.error("getMyAssignedCourses error:", error);
    return res.status(500).json({
      message: "Failed to fetch assigned courses",
      error: error.message,
    });
  }
}

//get completed assigned course
export async function getMyCompletedAssignedCourses(req, res) {
  try {
    const userId = getAuthUserId(req);

    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const params = [userId];

    let query = `
      SELECT
        ce.user_id,
        ce.course_id,
        ce.status,
        ce.completion_status,
        ce.assigned,
        ce.enrolled_at,
        ce.completed_at,
        c.title,
        c.description,
        c.department,
        c.predefined_course_title,
        c.content_mode,
        c.certificate_prefix,
        c.company_id,
        c.ship_id,
        c.ranks,
        c.ship_types
      FROM course_enrollments ce
      JOIN courses c
        ON c.id = ce.course_id
      WHERE ce.user_id = $1
        AND ce.assigned = true 
        AND ce.completion_status = 'completed' 
        AND c.deleted_at IS NULL
    `;

    // Apply your standard data scoping rules
    query += addScopeWhere(req, "c", params, { includeGlobal: true });

    // Order by the most recently completed courses first
    query += `
      ORDER BY ce.completed_at DESC
    `;

    const result = await db.query(query, params);

    return res.json({
      message: "Completed assigned courses fetched successfully",
      completed_assigned_courses: result.rows,
    });
  } catch (error) {
    console.error("getMyCompletedAssignedCourses error:", error);
    return res.status(500).json({
      message: "Failed to fetch completed assigned courses",
      error: error.message,
    });
  }
}

// assign courses to all users across multiple ships
export async function assignCourseToShips(req, res) {
  const client = await db.connect();

  try {
    const roleId = getRoleId(req);



    if (![1, 2].includes(roleId)) {
      return res.status(403).json({
        message: "Forbidden: You do not have permission to assign courses to entire ships."
      });
    }

    const courseId = Number(req.params.courseId);
    const { shipIds } = req.body;
    const assignerId = getAuthUserId(req);

    // 2. Validation
    if (!courseId || Number.isNaN(courseId)) {
      return res.status(400).json({ message: "Invalid course id" });
    }

    if (!Array.isArray(shipIds) || shipIds.length === 0) {
      return res.status(400).json({ message: "shipIds must be a non-empty array" });
    }

    const validShipIds = shipIds.map(Number).filter(id => !Number.isNaN(id));

    if (validShipIds.length === 0) {
      return res.status(400).json({ message: "No valid ship IDs provided" });
    }

    // 3. Course Scope Check: Ensure the assigner has access to this course
    const allowed = await checkCourseScope(req, courseId, client, { includeGlobal: true });

    if (!allowed) {
      return res.status(404).json({ message: "Course not found or access denied" });
    }

    // 4. Fetch all users belonging to the requested ships
    // Note: Adjust 'user_id' and 'users' table name to match your exact DB schema if needed
    const usersResult = await client.query(
      `
      SELECT user_id 
      FROM users 
      WHERE ship_id = ANY($1::int[]) 
      -- AND is_active = true -- Uncomment if you only want to assign to active crew
      `,
      [validShipIds]
    );

    const validUserIds = usersResult.rows.map(row => row.user_id);

    if (validUserIds.length === 0) {
      return res.status(404).json({ message: "No users found assigned to the selected ships." });
    }

    await client.query("BEGIN");

    // 5. Existing Enrollment Check
    const existingEnrollments = await client.query(
      `
      SELECT user_id, assigned 
      FROM course_enrollments 
      WHERE course_id = $1 AND user_id = ANY($2::int[])
      `,
      [courseId, validUserIds]
    );

    // Categorize our users
    const existingRecords = existingEnrollments.rows;

    // Users who already have assigned = true
    const alreadyAssignedIds = existingRecords.filter(r => r.assigned).map(r => r.user_id);

    // Users who have assigned = false (self-enrolled, need an upgrade)
    const upgradeIds = existingRecords.filter(r => !r.assigned).map(r => r.user_id);

    // Users who have no record at all (need an insert)
    const newInsertIds = validUserIds.filter(id =>
      !alreadyAssignedIds.includes(id) && !upgradeIds.includes(id)
    );

    if (upgradeIds.length === 0 && newInsertIds.length === 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        message: "All crew members on the selected ships are already assigned to this course.",
        already_assigned_count: alreadyAssignedIds.length
      });
    }

    const processedRecords = [];

    // 6A. Database Update: Upgrade self-enrolled users to assigned
    if (upgradeIds.length > 0) {
      const updateResult = await client.query(
        `
        UPDATE course_enrollments
        SET assigned = true, updated_at = NOW()
        WHERE course_id = $1 AND user_id = ANY($2::int[])
        RETURNING *
        `,
        [courseId, upgradeIds]
      );
      processedRecords.push(...updateResult.rows);
    }

    // 6B. Database Insert: Insert brand new assigned users
    // Note: For massive arrays of users, consider unnesting arrays in PostgreSQL for a single INSERT query instead of a loop.
    for (const userId of newInsertIds) {
      const insertResult = await client.query(
        `
        INSERT INTO course_enrollments (
          user_id,
          course_id,
          enrolled_by,
          assigned,
          status,
          enrolled_at,
          updated_at
        )
        VALUES ($1, $2, $3, true, 'enrolled', NOW(), NOW())
        RETURNING *
        `,
        [userId, courseId, assignerId]
      );
      processedRecords.push(insertResult.rows[0]);
    }

    await client.query("COMMIT");

    return res.status(201).json({
      message: "Course successfully assigned to multiple ships",
      ships_processed: validShipIds.length,
      total_users_targeted: validUserIds.length,
      new_assignments_count: newInsertIds.length,
      upgraded_assignments_count: upgradeIds.length,
      skipped_count: alreadyAssignedIds.length,
    });

  } catch (error) {
    await client.query("ROLLBACK");
    console.error("assignCourseToShips error:", error);
    return res.status(500).json({
      message: "Failed to assign course to ships",
      error: error.message,
    });
  } finally {
    client.release();
  }
}

// ============================================================
// ASSIGN COURSE TO MULTIPLE COMPANIES
// ============================================================

export async function assignCourseToCompanies(req, res) {
  const client = await db.connect();

  try {
    const roleId = getRoleId(req);
    const assignerId = getAuthUserId(req);
    const courseId = Number(req.params.courseId);
    const { companyIds } = req.body;

    // 1. Authorization
    if (![1, 2].includes(roleId)) {
      return res.status(403).json({
        message: "You do not have permission to assign courses to companies.",
      });
    }

    if (!assignerId) {
      return res.status(401).json({
        message: "Unauthorized",
      });
    }

    // 2. Validate course ID
    if (!Number.isSafeInteger(courseId) || courseId <= 0) {
      return res.status(400).json({
        message: "Invalid course ID",
      });
    }

    // 3. Validate company IDs
    if (!Array.isArray(companyIds) || companyIds.length === 0) {
      return res.status(400).json({
        message: "companyIds must be a non-empty array",
      });
    }

    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (
      companyIds.some(
        (id) =>
          typeof id !== "string" ||
          !uuidRegex.test(id.trim())
      )
    ) {
      return res.status(400).json({
        message: "Invalid company ID provided",
      });
    }

    const validCompanyIds = [
      ...new Set(
        companyIds.map((id) => id.trim().toLowerCase())
      ),
    ];

    // 4. Admin can assign courses only to their own company
    if (roleId === 2) {
      const adminCompanyId = String(
        req.user.company_id || ""
      ).toLowerCase();

      if (
        validCompanyIds.some((id) => id !== adminCompanyId)
      ) {
        return res.status(403).json({
          message: "You can only assign courses to your own company",
        });
      }
    }

    await client.query("BEGIN");

    // 5. Check course scope
    const allowed = await checkCourseScope(
      req,
      courseId,
      client,
      { includeGlobal: true }
    );

    if (!allowed) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        message: "Course not found or access denied",
      });
    }

    // 6. Fetch course information
    const courseResult = await client.query(
      `
      SELECT
        id,
        company_id,
        ship_id
      FROM courses
      WHERE id = $1
        AND deleted_at IS NULL
      FOR UPDATE
      `,
      [courseId]
    );

    if (!courseResult.rowCount) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        message: "Course not found",
      });
    }

    const course = courseResult.rows[0];

    // Company-specific courses cannot be assigned
    // to another company
    if (
      course.company_id &&
      validCompanyIds.some(
        (id) =>
          id !== String(course.company_id).toLowerCase()
      )
    ) {
      await client.query("ROLLBACK");

      return res.status(403).json({
        message: "This course belongs to a different company",
      });
    }

    // Ship-specific courses cannot be assigned
    // to an entire company
    if (course.ship_id != null) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        message: "Ship-specific courses cannot be assigned company-wide",
      });
    }

    // 7. Fetch users belonging to selected companies
    const usersResult = await client.query(
      `
      SELECT user_id
      FROM users
      WHERE company_id = ANY($1::uuid[])
        AND role_id IN (2, 3, 4)
      `,
      [validCompanyIds]
    );

    const validUserIds = usersResult.rows.map(
      (row) => row.user_id
    );

    if (validUserIds.length === 0) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        message: "No users found in the selected companies",
      });
    }

    // 8. Assign course to users
    // New users: create enrollment
    // Existing self-enrolled users: update assigned = true
    // Already assigned users: skip
    const assignmentResult = await client.query(
      `
      INSERT INTO course_enrollments (
        user_id,
        course_id,
        enrolled_by,
        assigned,
        status,
        enrolled_at,
        updated_at
      )
      SELECT
        target.user_id,
        $1,
        $2,
        true,
        'enrolled',
        NOW(),
        NOW()
      FROM UNNEST($3::int[]) AS target(user_id)

      ON CONFLICT (user_id, course_id)
      DO UPDATE SET
        assigned = true,
        updated_at = NOW()
      WHERE course_enrollments.assigned IS NOT TRUE

      RETURNING user_id
      `,
      [courseId, assignerId, validUserIds]
    );

    await client.query("COMMIT");

    // 9. Send response
    return res.status(201).json({
      message: "Course successfully assigned to selected companies",
      course_id: courseId,
      companies_processed: validCompanyIds.length,
      total_users_targeted: validUserIds.length,
      assigned_count: assignmentResult.rowCount,
      skipped_count:
        validUserIds.length - assignmentResult.rowCount,
    });

  } catch (error) {
    await client.query("ROLLBACK");

    console.error("assignCourseToCompanies error:", error);

    return res.status(500).json({
      message: "Failed to assign course to companies",
    });

  } finally {
    client.release();
  }
}
// ============================================================
// COURSE COMMENTS
// ============================================================


// ============================================================
// 1. CREATE COURSE COMMENT OR REPLY
// POST /api/courses/:courseId/comments
// ============================================================

export async function createCourseComment(req, res) {

  return runCourseEngagement(
    req,
    res,
    async (client, ctx) => {

      const text = engagementText(
        req.body?.comment_text,
        "comment_text"
      );

      const parentId =
        req.body?.parent_comment_id == null
          ? null
          : engagementId(
            req.body.parent_comment_id,
            "parent comment ID"
          );

      let companyId = ctx.companyId;

      // Validate parent comment when creating a reply

      if (parentId !== null) {

        const parent = await findEngagementComment(
          client,
          ctx,
          parentId,
          true
        );

        // Restrict replies to a single level

        if (parent.parent_comment_id !== null) {

          throw engagementError(
            400,
            "Replies are limited to one level"
          );
        }

        // Maintain the parent comment's company scope

        companyId = parent.company_id;
      }

      // Insert comment or reply

      const result = await client.query(
        `
                INSERT INTO course_comments (
                    course_id,
                    user_id,
                    company_id,
                    parent_comment_id,
                    comment_text
                )
                VALUES ($1, $2, $3, $4, $5)
                RETURNING *
                `,
        [
          ctx.courseId,
          ctx.userId,
          companyId,
          parentId,
          text
        ]
      );

      return {

        status: 201,

        body: {

          message: parentId
            ? "Reply added successfully"
            : "Comment added successfully",

          comment: result.rows[0]
        }
      };
    }
  );
}


// ============================================================
// 2. GET ALL COURSE COMMENTS
// GET /api/courses/:courseId/comments
// ============================================================

export async function getCourseComments(req, res) {

  return runCourseEngagement(
    req,
    res,
    async (client, ctx) => {

      const result = await client.query(
        `
                SELECT
                    cc.comment_id,
                    cc.course_id,
                    cc.user_id,
                    cc.company_id,
                    cc.parent_comment_id,
                    cc.comment_text,
                    cc.created_at,
                    cc.updated_at,

                    u.full_name,

                    (
                        SELECT COUNT(*)::int

                        FROM course_comments r

                        WHERE r.course_id = cc.course_id

                          AND r.parent_comment_id =
                              cc.comment_id

                          AND r.company_id
                              IS NOT DISTINCT FROM cc.company_id

                          AND r.deleted_at IS NULL

                    ) AS reply_count

                FROM course_comments cc

                JOIN users u
                    ON u.user_id = cc.user_id

                WHERE cc.course_id = $1

                  AND ${engagementVisibility("cc")}

                  AND cc.parent_comment_id IS NULL

                  AND cc.deleted_at IS NULL

                ORDER BY
                    cc.created_at DESC,
                    cc.comment_id DESC
                `,
        engagementScope(ctx)
      );

      // Add comment-level permissions

      const comments = result.rows.map(row => ({

        ...row,

        can_edit: engagementOwner(ctx, row),

        can_delete:
          engagementOwner(ctx, row) ||
          ctx.canModerate
      }));

      return {

        body: {

          message: "Comments fetched successfully",

          total_comments: comments.length,

          comments
        }
      };
    }
  );
}


// ============================================================
// 3. GET ALL COURSE COMMENT REPLIES
// GET /api/courses/:courseId/comments/:commentId/replies
// ============================================================

export async function getCourseCommentReplies(req, res) {

  return runCourseEngagement(
    req,
    res,
    async (client, ctx) => {

      // Validate comment ID

      const commentId = engagementId(
        req.params.commentId,
        "comment ID"
      );

      // Validate parent comment and access

      const parent = await findEngagementComment(
        client,
        ctx,
        commentId,
        true
      );

      // Only root comments can have replies

      if (parent.parent_comment_id !== null) {

        throw engagementError(
          400,
          "Only root comments have replies"
        );
      }

      // Fetch all active replies

      const result = await client.query(
        `
                SELECT
                    cc.comment_id,
                    cc.course_id,
                    cc.user_id,
                    cc.company_id,
                    cc.parent_comment_id,
                    cc.comment_text,
                    cc.created_at,
                    cc.updated_at,

                    u.full_name

                FROM course_comments cc

                JOIN users u
                    ON u.user_id = cc.user_id

                WHERE cc.course_id = $1

                  AND ${engagementVisibility("cc")}

                  AND cc.parent_comment_id = $4

                  AND cc.deleted_at IS NULL

                  AND cc.company_id
                      IS NOT DISTINCT FROM $5::uuid

                ORDER BY
                    cc.created_at ASC,
                    cc.comment_id ASC
                `,
        [
          ...engagementScope(ctx),
          commentId,
          parent.company_id
        ]
      );

      // Add reply-level permissions

      const replies = result.rows.map(row => ({

        ...row,

        can_edit: engagementOwner(ctx, row),

        can_delete:
          engagementOwner(ctx, row) ||
          ctx.canModerate
      }));

      return {

        body: {

          message: "Replies fetched successfully",

          total_replies: replies.length,

          replies
        }
      };
    }
  );
}


// ============================================================
// 4. UPDATE COURSE COMMENT OR REPLY
// PATCH /api/courses/:courseId/comments/:commentId
// ============================================================

export async function updateCourseComment(req, res) {

  return runCourseEngagement(
    req,
    res,
    async (client, ctx) => {

      // Validate comment ID

      const commentId = engagementId(
        req.params.commentId,
        "comment ID"
      );

      // Validate updated comment text

      const text = engagementText(
        req.body?.comment_text,
        "comment_text"
      );

      // Validate comment existence and access

      const row = await findEngagementComment(
        client,
        ctx,
        commentId,
        true
      );

      // Only the author can edit the comment

      if (!engagementOwner(ctx, row)) {

        throw engagementError(
          403,
          "You can edit only your own comments"
        );
      }

      // Update comment or reply

      const result = await client.query(
        `
                UPDATE course_comments

                SET comment_text = $1

                WHERE course_id = $2

                  AND comment_id = $3

                  AND deleted_at IS NULL

                RETURNING *
                `,
        [
          text,
          ctx.courseId,
          commentId
        ]
      );

      return {

        body: {

          message: "Comment updated successfully",

          comment: result.rows[0]
        }
      };
    }
  );
}


// ============================================================
// 5. DELETE COURSE COMMENT OR REPLY
// DELETE /api/courses/:courseId/comments/:commentId
// ============================================================

export async function deleteCourseComment(req, res) {

  return runCourseEngagement(
    req,
    res,
    async (client, ctx) => {

      // Validate comment ID

      const commentId = engagementId(
        req.params.commentId,
        "comment ID"
      );

      // Validate comment existence and access

      const row = await findEngagementComment(
        client,
        ctx,
        commentId,
        true
      );

      // Author or authorized moderator can delete

      if (
        !engagementOwner(ctx, row) &&
        !ctx.canModerate
      ) {

        throw engagementError(
          403,
          "You cannot delete this comment"
        );
      }

      // Soft-delete comment and its direct replies

      const result = await client.query(
        `
                UPDATE course_comments

                SET
                    deleted_at = NOW(),
                    deleted_by = $1

                WHERE course_id = $2

                  AND deleted_at IS NULL

                  AND company_id
                      IS NOT DISTINCT FROM $4::uuid

                  AND (
                      comment_id = $3
                      OR parent_comment_id = $3
                  )
                `,
        [
          ctx.userId,
          ctx.courseId,
          commentId,
          row.company_id
        ]
      );

      return {

        body: {

          message: "Comment deleted successfully",

          deleted_count: result.rowCount
        }
      };
    }
  );
}


// ============================================================
// COURSE RATINGS & REVIEWS
// ============================================================


// ============================================================
// 1. CREATE OR UPDATE COURSE RATING AND REVIEW
// PUT /api/courses/:courseId/reviews/me
// ============================================================

export async function upsertCourseReview(req, res) {

  return runCourseEngagement(
    req,
    res,
    async (client, ctx) => {

      const rating = req.body?.rating;

      // Validate rating

      if (
        !Number.isInteger(rating) ||
        rating < 1 ||
        rating > 5
      ) {

        throw engagementError(
          400,
          "rating must be an integer between 1 and 5"
        );
      }

      // Validate optional written review

      const text = engagementText(
        req.body?.review_text,
        "review_text",
        true
      );

      // Verify training completion and enrollment eligibility

      if (!await canReviewCourse(client, ctx)) {

        throw engagementError(
          403,
          "Complete an eligible training before submitting a review"
        );
      }

      // Insert new review or update existing review

      const result = await client.query(
        `
                INSERT INTO course_reviews (
                    course_id,
                    user_id,
                    company_id,
                    rating,
                    review_text
                )

                VALUES ($1, $2, $3, $4, $5)

                ON CONFLICT (course_id, user_id)

                DO UPDATE SET

                    rating = EXCLUDED.rating,

                    review_text = EXCLUDED.review_text,

                    deleted_at = NULL,

                    deleted_by = NULL

                WHERE course_reviews.company_id
                      IS NOT DISTINCT FROM EXCLUDED.company_id

                  AND (
                      course_reviews.deleted_at IS NULL

                      OR course_reviews.deleted_by =
                         EXCLUDED.user_id
                  )

                RETURNING *
                `,
        [
          ctx.courseId,
          ctx.userId,
          ctx.companyId,
          rating,
          text
        ]
      );

      // Prevent restoration of reviews removed by moderators

      if (!result.rowCount) {

        throw engagementError(
          409,
          "Review cannot be restored or updated. Contact an administrator."
        );
      }

      return {

        body: {

          message: "Rating and review saved successfully",

          review: result.rows[0]
        }
      };
    }
  );
}


// ============================================================
// 2. GET LOGGED-IN USER'S COURSE REVIEW
// GET /api/courses/:courseId/reviews/me
// ============================================================

export async function getMyCourseReview(req, res) {

  return runCourseEngagement(
    req,
    res,
    async (client, ctx) => {

      // Fetch logged-in user's active review

      const result = await client.query(
        `
                SELECT cr.*

                FROM course_reviews cr

                WHERE cr.course_id = $1

                  AND ${engagementVisibility("cr")}

                  AND cr.user_id = $4

                  AND cr.deleted_at IS NULL
                `,
        [
          ...engagementScope(ctx),
          ctx.userId
        ]
      );

      // Check whether user is eligible to submit a review

      const eligible = await canReviewCourse(
        client,
        ctx
      );

      return {

        body: {

          message: "Review fetched successfully",

          review: result.rows[0] ?? null,

          can_review: eligible
        }
      };
    }
  );
}


// ============================================================
// 3. GET ALL COURSE REVIEWS
// GET /api/courses/:courseId/reviews
// ============================================================

export async function getCourseReviews(req, res) {

  return runCourseEngagement(
    req,
    res,
    async (client, ctx) => {

      const rating = req.query?.rating;

      // Validate optional rating filter

      if (
        rating !== undefined &&
        (
          typeof rating !== "string" ||
          !/^[1-5]$/.test(rating)
        )
      ) {

        throw engagementError(
          400,
          "Invalid rating filter"
        );
      }

      // Default sorting

      const sort = req.query?.sort ?? "latest";

      // Allowlisted sorting options

      const orders = new Map([

        [
          "latest",
          "cr.created_at DESC, cr.review_id DESC"
        ],

        [
          "oldest",
          "cr.created_at ASC, cr.review_id ASC"
        ],

        [
          "highest",
          "cr.rating DESC, cr.review_id DESC"
        ],

        [
          "lowest",
          "cr.rating ASC, cr.review_id DESC"
        ]
      ]);

      // Validate sorting parameter

      if (!orders.has(sort)) {

        throw engagementError(
          400,
          "Invalid review sort"
        );
      }

      // Fetch all active written reviews

      const result = await client.query(
        `
                SELECT
                    cr.review_id,
                    cr.course_id,
                    cr.user_id,
                    cr.company_id,
                    cr.rating,
                    cr.review_text,
                    cr.created_at,
                    cr.updated_at,

                    u.full_name

                FROM course_reviews cr

                JOIN users u
                    ON u.user_id = cr.user_id

                WHERE cr.course_id = $1

                  AND ${engagementVisibility("cr")}

                  AND cr.deleted_at IS NULL

                  AND cr.review_text IS NOT NULL

                  AND (
                      $4::smallint IS NULL

                      OR cr.rating = $4::smallint
                  )

                ORDER BY ${orders.get(sort)}
                `,
        [
          ...engagementScope(ctx),
          rating ?? null
        ]
      );

      // Add review-level permissions

      const reviews = result.rows.map(row => ({

        ...row,

        can_edit: engagementOwner(ctx, row),

        can_delete:
          engagementOwner(ctx, row) ||
          ctx.canModerate
      }));

      return {

        body: {

          message: "Reviews fetched successfully",

          total_reviews: reviews.length,

          reviews
        }
      };
    }
  );
}


// ============================================================
// 4. DELETE LOGGED-IN USER'S COURSE REVIEW
// DELETE /api/courses/:courseId/reviews/me
// ============================================================

export async function deleteMyCourseReview(req, res) {

  return runCourseEngagement(
    req,
    res,
    async (client, ctx) => {

      // Soft-delete logged-in user's rating and review

      const result = await client.query(
        `
                UPDATE course_reviews cr

                SET
                    deleted_at = NOW(),
                    deleted_by = $4

                WHERE cr.course_id = $1

                  AND ${engagementVisibility("cr")}

                  AND cr.user_id = $4

                  AND cr.deleted_at IS NULL

                RETURNING cr.review_id
                `,
        [
          ...engagementScope(ctx),
          ctx.userId
        ]
      );

      // Validate review existence

      if (!result.rowCount) {

        throw engagementError(
          404,
          "Review not found"
        );
      }

      return {

        body: {

          message: "Rating and review deleted successfully"
        }
      };
    }
  );
}


// ============================================================
// 5. GET COURSE RATING SUMMARY
// GET /api/courses/:courseId/ratings/summary
// ============================================================

export async function getCourseRatingSummary(req, res) {

  return runCourseEngagement(
    req,
    res,
    async (client, ctx) => {

      // Calculate average rating, total ratings,
      // total written reviews and rating distribution

      const result = await client.query(
        `
                SELECT

                    ROUND(
                        AVG(cr.rating),
                        1
                    ) AS average_rating,

                    COUNT(*)::int AS total_ratings,

                    COUNT(*) FILTER (
                        WHERE cr.review_text IS NOT NULL
                    )::int AS total_reviews,

                    COUNT(*) FILTER (
                        WHERE cr.rating = 1
                    )::int AS rating_1,

                    COUNT(*) FILTER (
                        WHERE cr.rating = 2
                    )::int AS rating_2,

                    COUNT(*) FILTER (
                        WHERE cr.rating = 3
                    )::int AS rating_3,

                    COUNT(*) FILTER (
                        WHERE cr.rating = 4
                    )::int AS rating_4,

                    COUNT(*) FILTER (
                        WHERE cr.rating = 5
                    )::int AS rating_5

                FROM course_reviews cr

                WHERE cr.course_id = $1

                  AND ${engagementVisibility("cr")}

                  AND cr.deleted_at IS NULL
                `,
        engagementScope(ctx)
      );

      const r = result.rows[0];

      return {

        body: {

          message: "Rating summary fetched successfully",

          data: {

            course_id: ctx.courseId,

            average_rating:
              r.average_rating === null
                ? null
                : Number(r.average_rating),

            total_ratings: r.total_ratings,

            total_reviews: r.total_reviews,

            rating_distribution: {

              "1": r.rating_1,

              "2": r.rating_2,

              "3": r.rating_3,

              "4": r.rating_4,

              "5": r.rating_5
            }
          }
        }
      };
    }
  );
}


// ============================================================
// 6. ADMIN COURSE REVIEW MODERATION
// DELETE /api/courses/:courseId/reviews/:reviewId
// ============================================================

export async function moderateCourseReview(req, res) {

  return runCourseEngagement(
    req,
    res,
    async (client, ctx) => {

      // Only authorized administrators can moderate reviews

      if (!ctx.canModerate) {

        throw engagementError(
          403,
          "Moderator access required"
        );
      }

      // Validate review ID

      const reviewId = engagementId(
        req.params.reviewId,
        "review ID"
      );

      // Soft-delete review within authorized scope

      const result = await client.query(
        `
                UPDATE course_reviews cr

                SET
                    deleted_at = NOW(),
                    deleted_by = $5

                WHERE cr.course_id = $1

                  AND ${engagementVisibility("cr")}

                  AND cr.review_id = $4

                  AND cr.deleted_at IS NULL

                RETURNING cr.review_id
                `,
        [
          ...engagementScope(ctx),
          reviewId,
          ctx.userId
        ]
      );

      // Validate review existence

      if (!result.rowCount) {

        throw engagementError(
          404,
          "Review not found"
        );
      }

      return {

        body: {

          message: "Review removed successfully"
        }
      };
    }
  );
}