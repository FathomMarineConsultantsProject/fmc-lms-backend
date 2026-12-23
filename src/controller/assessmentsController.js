import { db } from "../db.js";
import xlsx from "xlsx";
import { genuineEnrollment, getLinkedAssessmentAccess } from "./courseAssessmentAccess.js";
import { awardAssessmentSeaMiles } from "./seamilesController.js";

const isAdminRole = (roleId) => [1, 2, 3].includes(Number(roleId));

const getUserId = (req) => req.user?.user_id || req.user?.id;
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

async function checkAssessmentScope(req, assessmentId, client = db, options = {}) {
  const params = [assessmentId];

  let query = `
    SELECT a.assessment_id
    FROM assessments a
    WHERE a.assessment_id = $1
      AND a.is_deleted = false
  `;

  query += addScopeWhere(req, "a", params, options);

  const result = await client.query(query, params);
  return result.rowCount > 0;
}

const normalizeBool = (v, fallback = false) =>
  typeof v === "boolean" ? v : fallback;

const calculatePercentage = (score, total) => {
  if (!total || Number(total) <= 0) return 0;
  return Number(((Number(score) / Number(total)) * 100).toFixed(2));
};

const MCQ_TYPES = ["mcq_single", "mcq_multiple"];
const ASSESSMENT_TYPES = ["mcq_single", "mcq_multiple", "subjective"];

// ================= CREATE ASSESSMENT =================

export const createAssessment = async (req, res) => {
  const client = await db.connect();

  try {
    const userId = getUserId(req);
    const roleId = getRoleId(req);

    const {
      title,
      description,
      assessment_type,
      category,
      difficulty_level,
      passing_percentage,
      duration_minutes,
      instructions,
      is_published,
      allow_multiple_attempts,
      max_attempts,
      randomize_questions,
      show_result_immediately,
      company_id,
      ship_id,
      questions = [],
      course_id,
    } = req.body;

    if (!title || !assessment_type) {
      return res.status(400).json({
        success: false,
        message: "title and assessment_type are required",
      });
    }

    if (!ASSESSMENT_TYPES.includes(assessment_type)) {
      return res.status(400).json({
        success: false,
        message: "assessment_type must be mcq_single, mcq_multiple or subjective",
      });
    }

    if (!Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({
        success: false,
        message: "At least one question is required",
      });
    }

    if (course_id !== undefined &&
      (!Number.isInteger(Number(passing_percentage)) || Number(passing_percentage) < 1 || Number(passing_percentage) > 100)) {
      return res.status(400).json({ success: false,
        message: 'Course assessments require a passing percentage from 1 to 100' });
    }

    await client.query("BEGIN");

    let sourceCourse = null;
    if (course_id !== undefined) {
      if (![1, 2].includes(roleId) || !Number.isSafeInteger(Number(course_id)) || Number(course_id) < 1) {
        await client.query('ROLLBACK');
        return res.status(403).json({ success: false, message: 'Course assessment creation is not allowed' });
      }
      const courseResult = await client.query(`SELECT id, company_id, ship_id FROM courses
        WHERE id = $1 AND deleted_at IS NULL AND ($2::int = 1 OR company_id = $3)
        FOR UPDATE`, [course_id, roleId, req.user.company_id || null]);
      if (!courseResult.rowCount) {
        await client.query('ROLLBACK');
        return res.status(404).json({ success: false, message: 'Course not found or access denied' });
      }
      sourceCourse = courseResult.rows[0];
      const existing = await client.query(`SELECT ca.assessment_id FROM course_assessments ca
        JOIN assessments a ON a.assessment_id = ca.assessment_id AND a.is_deleted = false
        WHERE ca.course_id = $1`, [course_id]);
      if (existing.rowCount) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, message: 'Course already has an assessment' });
      }
      // A soft-deleted assessment may have held this unique course link.
      await client.query(`DELETE FROM course_assessments ca USING assessments a
        WHERE ca.course_id = $1 AND a.assessment_id = ca.assessment_id AND a.is_deleted = true`, [course_id]);
    }

    let totalMarks = 0;

    for (const q of questions) {
      totalMarks += Number(q.marks || 1);

      if (!ASSESSMENT_TYPES.includes(q.question_type)) {
        throw new Error("Invalid question_type");
      }

      if (q.question_type !== assessment_type) {
        throw new Error("All question_type values must match assessment_type");
      }

      if (MCQ_TYPES.includes(assessment_type)) {
        if (!Array.isArray(q.options) || q.options.length < 2) {
          throw new Error("MCQ questions must have at least 2 options");
        }

        const correctCount = q.options.filter((opt) => opt.is_correct).length;

        if (assessment_type === "mcq_single" && correctCount !== 1) {
          throw new Error("mcq_single questions must have exactly one correct option");
        }

        if (assessment_type === "mcq_multiple" && correctCount < 1) {
          throw new Error("mcq_multiple questions must have at least one correct option");
        }
      }

      if (assessment_type === "subjective" && q.options?.length) {
        throw new Error("Subjective questions cannot have options");
      }
    }

    const scope = sourceCourse
      ? { company_id: sourceCourse.company_id, ship_id: sourceCourse.ship_id }
      : getCreateScope(req);
    const assessmentResult = await client.query(

      `
      INSERT INTO assessments (
        title,
        description,
        assessment_type,
        category,
        difficulty_level,
        passing_percentage,
        duration_minutes,
        total_marks,
        instructions,
        is_published,
        allow_multiple_attempts,
        max_attempts,
        randomize_questions,
        show_result_immediately,
        company_id,
        ship_id,
        created_by,
        updated_by
      )
      VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
        $11,$12,$13,$14,$15,$16,$17,$18
      )
      RETURNING *
      `,
      [
        title,
        description || null,
        assessment_type,
        category || null,
        difficulty_level || null,
        passing_percentage || 0,
        duration_minutes || null,
        totalMarks,
        instructions || null,
        normalizeBool(is_published, false),
        sourceCourse ? true : (allow_multiple_attempts === undefined ? true : normalizeBool(allow_multiple_attempts, true)),
        sourceCourse ? null : (max_attempts === undefined ? null : max_attempts),
        normalizeBool(randomize_questions, false),
        normalizeBool(show_result_immediately, true),
        scope.company_id,
        scope.ship_id,
        userId,
        userId,
      ]
    );

    const assessment = assessmentResult.rows[0];

    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];

      const questionResult = await client.query(
        `
        INSERT INTO assessment_questions (
          assessment_id,
          question_text,
          question_type,
          marks,
          question_order,
          explanation,
          is_required
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        RETURNING *
        `,
        [
          assessment.assessment_id,
          q.question_text,
          q.question_type,
          q.marks || 1,
          q.question_order || i + 1,
          q.explanation || null,
          q.is_required !== false,
        ]
      );

      const question = questionResult.rows[0];

      if (MCQ_TYPES.includes(assessment_type)) {
        for (let j = 0; j < q.options.length; j++) {
          const opt = q.options[j];

          await client.query(
            `
            INSERT INTO assessment_options (
              question_id,
              option_text,
              is_correct,
              option_order
            )
            VALUES ($1,$2,$3,$4)
            `,
            [
              question.question_id,
              opt.option_text,
              normalizeBool(opt.is_correct, false),
              opt.option_order || j + 1,
            ]
          );
        }
      }
    }

    if (sourceCourse) {
      await client.query(`INSERT INTO course_assessments (course_id, assessment_id, created_by)
        VALUES ($1, $2, $3)`, [sourceCourse.id, assessment.assessment_id, userId]);
    }
    await client.query("COMMIT");

    return res.status(201).json({
      success: true,
      message: "Assessment created successfully",
      data: assessment,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Create assessment error:", error);

    return res.status(500).json({
      success: false,
      message: error.message || "Failed to create assessment",
    });
  } finally {
    client.release();
  }
};

// ================= GET ASSESSMENTS =================

export const getAssessments = async (req, res) => {
  try {
    const roleId = getRoleId(req);
    const user = req.user;

    let query = `
      SELECT 
        a.*,
        COUNT(q.question_id)::INTEGER AS question_count
      FROM assessments a
      LEFT JOIN assessment_questions q 
        ON q.assessment_id = a.assessment_id 
        AND q.is_deleted = false
      WHERE a.is_deleted = false
    `;

    const params = [];

    query += addScopeWhere(req, "a", params, {
      includeGlobal: true,
      publishedOnly: true,
    });

    query += `
      GROUP BY a.assessment_id
      ORDER BY a.created_at DESC
    `;

    const result = await db.query(query, params);

    return res.json({
      success: true,
      count: result.rows.length,
      data: result.rows,
    });
  } catch (error) {
    console.error("Get assessments error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch assessments",
    });
  }
};

// ================= GET ASSESSMENT BY ID =================

export const getAssessmentById = async (req, res) => {
  try {
    const { assessmentId } = req.params;
    const roleId = getRoleId(req);
    const user = req.user;

    const allowed = await checkAssessmentScope(req, assessmentId, db, { includeGlobal: true });

    if (!allowed) {
      return res.status(404).json({
        success: false,
        message: "Assessment not found",
      });
    }

    const assessmentResult = await db.query(
      `
      SELECT *
      FROM assessments
      WHERE assessment_id = $1
      AND is_deleted = false
      `,
      [assessmentId]
    );

    const assessment = assessmentResult.rows[0];

    if (!assessment) {
      return res.status(404).json({
        success: false,
        message: "Assessment not found",
      });
    }

    if (roleId === 4 && !assessment.is_published) {
      return res.status(403).json({
        success: false,
        message: "Assessment is not published",
      });
    }

    const questionsResult = await db.query(
      `
      SELECT *
      FROM assessment_questions
      WHERE assessment_id = $1
      AND is_deleted = false
      ORDER BY question_order ASC
      `,
      [assessmentId]
    );

    const questions = [];

    for (const q of questionsResult.rows) {
      const optionsResult = await db.query(
        `
        SELECT 
          option_id,
          question_id,
          option_text,
          option_order
          ${isAdminRole(roleId) ? ", is_correct" : ""}
        FROM assessment_options
        WHERE question_id = $1
        ORDER BY option_order ASC
        `,
        [q.question_id]
      );

      const visibleQuestion = roleId === 4
        ? (({ explanation, ...rest }) => rest)(q)
        : q;
      questions.push({
        ...visibleQuestion,
        options: optionsResult.rows,
      });
    }

    return res.json({
      success: true,
      data: {
        ...assessment,
        questions,
      },
    });
  } catch (error) {
    console.error("Get assessment by id error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch assessment",
    });
  }
};

// ================= UPDATE ASSESSMENT BASIC DETAILS =================

export const updateAssessment = async (req, res) => {
  try {
    const { assessmentId } = req.params;
    const userId = getUserId(req);
    const roleId = getRoleId(req);

    const {
      title,
      description,
      category,
      difficulty_level,
      passing_percentage,
      duration_minutes,
      instructions,
      is_published,
      allow_multiple_attempts,
      max_attempts,
      randomize_questions,
      show_result_immediately,
      company_id,
      ship_id,
    } = req.body;

    const allowed = await checkAssessmentScope(req, assessmentId);

    if (!allowed) {
      return res.status(404).json({
        success: false,
        message: "Assessment not found",
      });
    }

    if (roleId === 1 && (company_id !== undefined || ship_id !== undefined)) {
      const linked = await db.query(`SELECT c.company_id, c.ship_id FROM course_assessments ca
        JOIN courses c ON c.id = ca.course_id WHERE ca.assessment_id = $1`, [assessmentId]);
      if (linked.rowCount &&
        ((company_id !== undefined && String(company_id || '') !== String(linked.rows[0].company_id || '')) ||
         (ship_id !== undefined && String(ship_id || '') !== String(linked.rows[0].ship_id || '')))) {
        return res.status(400).json({ success: false, message: 'Course assessment scope must match its course' });
      }
    }

    const params = [
      title ?? null,
      description ?? null,
      category ?? null,
      difficulty_level ?? null,
      passing_percentage ?? null,
      duration_minutes ?? null,
      instructions ?? null,
      is_published ?? null,
      allow_multiple_attempts ?? null,
      max_attempts ?? null,
      randomize_questions ?? null,
      show_result_immediately ?? null,
    ];

    let query = `
      UPDATE assessments
      SET
        title = COALESCE($1, title),
        description = COALESCE($2, description),
        category = COALESCE($3, category),
        difficulty_level = COALESCE($4, difficulty_level),
        passing_percentage = COALESCE($5, passing_percentage),
        duration_minutes = COALESCE($6, duration_minutes),
        instructions = COALESCE($7, instructions),
        is_published = COALESCE($8, is_published),
        allow_multiple_attempts = COALESCE($9, allow_multiple_attempts),
        max_attempts = COALESCE($10, max_attempts),
        randomize_questions = COALESCE($11, randomize_questions),
        show_result_immediately = COALESCE($12, show_result_immediately)
    `;

    // Only superadmin can change assessment company/ship scope
    if (roleId === 1) {
      params.push(company_id ?? null);
      query += `, company_id = COALESCE($${params.length}, company_id)`;

      params.push(ship_id ?? null);
      query += `, ship_id = COALESCE($${params.length}, ship_id)`;
    }

    params.push(userId);
    query += `, updated_by = $${params.length}, updated_at = NOW()`;

    params.push(assessmentId);
    query += `
      WHERE assessment_id = $${params.length}
        AND is_deleted = false
      RETURNING *
    `;

    const result = await db.query(query, params);

    return res.json({
      success: true,
      message: "Assessment updated successfully",
      data: result.rows[0],
    });
  } catch (error) {
    console.error("Update assessment error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update assessment",
    });
  }
};

// ================= UPDATE ASSESSMENT QUESTIONS + OPTIONS =================

// export const updateAssessmentQuestions = async (req, res) => {
//   const client = await db.connect();

//   try {
//     const { assessmentId } = req.params;
//     const { questions = [] } = req.body;

//     if (!Array.isArray(questions) || questions.length === 0) {
//       return res.status(400).json({
//         success: false,
//         message: "questions array is required",
//       });
//     }

//     await client.query("BEGIN");

//     const assessmentResult = await client.query(
//       `
//       SELECT assessment_id, assessment_type
//       FROM assessments
//       WHERE assessment_id = $1
//       AND is_deleted = false
//       `,
//       [assessmentId]
//     );

//     const allowed = await checkAssessmentScope(req, assessmentId, client);

//     if (!allowed) {
//       throw new Error("Assessment not found");
//     }

//     if (assessmentResult.rows.length === 0) {
//       throw new Error("Assessment not found");
//     }

//     const assessment = assessmentResult.rows[0];

//     let totalMarks = 0;

//     for (const q of questions) {
//       totalMarks += Number(q.marks || 1);

//       if (!ASSESSMENT_TYPES.includes(q.question_type)) {
//         throw new Error("Invalid question_type");
//       }

//       if (q.question_type !== assessment.assessment_type) {
//         throw new Error("Question type must match assessment type");
//       }

//       if (MCQ_TYPES.includes(assessment.assessment_type)) {
//         if (!Array.isArray(q.options) || q.options.length < 2) {
//           throw new Error("MCQ questions must have at least 2 options");
//         }

//         const correctCount = q.options.filter((opt) => opt.is_correct).length;

//         if (assessment.assessment_type === "mcq_single" && correctCount !== 1) {
//           throw new Error("mcq_single question must have exactly one correct option");
//         }

//         if (assessment.assessment_type === "mcq_multiple" && correctCount < 1) {
//           throw new Error("mcq_multiple question must have at least one correct option");
//         }
//       }

//       if (assessment.assessment_type === "subjective" && q.options?.length) {
//         throw new Error("Subjective questions cannot have options");
//       }
//     }

//     await client.query(
//       `
//     UPDATE assessment_questions
//     SET is_deleted = true,
//         updated_at = NOW()
//     WHERE assessment_id = $1
//       AND is_deleted = false
//   `,
//       [assessmentId]
//     );

//     for (let i = 0; i < questions.length; i++) {
//       const q = questions[i];

//       const questionResult = await client.query(
//         `
//         INSERT INTO assessment_questions (
//           assessment_id,
//           question_text,
//           question_type,
//           marks,
//           question_order,
//           explanation,
//           is_required
//         )
//         VALUES ($1,$2,$3,$4,$5,$6,$7)
//         RETURNING *
//         `,
//         [
//           assessmentId,
//           q.question_text,
//           q.question_type,
//           q.marks || 1,
//           q.question_order || i + 1,
//           q.explanation || null,
//           q.is_required !== false,
//         ]
//       );

//       const question = questionResult.rows[0];

//       if (MCQ_TYPES.includes(assessment.assessment_type)) {
//         for (let j = 0; j < q.options.length; j++) {
//           const opt = q.options[j];

//           await client.query(
//             `
//             INSERT INTO assessment_options (
//               question_id,
//               option_text,
//               is_correct,
//               option_order
//             )
//             VALUES ($1,$2,$3,$4)
//             `,
//             [
//               question.question_id,
//               opt.option_text,
//               normalizeBool(opt.is_correct, false),
//               opt.option_order || j + 1,
//             ]
//           );
//         }
//       }
//     }

//     await client.query(
//       `
//       UPDATE assessments
//       SET total_marks = $1,
//           updated_at = NOW()
//       WHERE assessment_id = $2
//       `,
//       [totalMarks, assessmentId]
//     );

//     await client.query("COMMIT");

//     return res.json({
//       success: true,
//       message: "Assessment questions updated successfully",
//     });
//   } catch (error) {
//     await client.query("ROLLBACK");
//     console.error("Update assessment questions error:", error);

//     return res.status(500).json({
//       success: false,
//       message: error.message || "Failed to update assessment questions",
//     });
//   } finally {
//     client.release();
//   }
// };



export const updateAssessmentQuestions = async (req, res) => {
  const client = await db.connect();
  let transactionStarted = false;

  try {
    const { assessmentId } = req.params;
    const {
      questions,
      deletedQuestionIds = [],
      deletedOptionIds = [],
    } = req.body;

    // --------------------------------------------------
    // 1. Validate the request structure
    // --------------------------------------------------
    if (!Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({
        success: false,
        message: "At least one question is required",
      });
    }

    if (
      !Array.isArray(deletedQuestionIds) ||
      !Array.isArray(deletedOptionIds)
    ) {
      return res.status(400).json({
        success: false,
        message:
          "deletedQuestionIds and deletedOptionIds must be arrays",
      });
    }

    // Reject duplicate deletion IDs instead of silently removing them.
    const uniqueDeletedQuestionIds = [...new Set(deletedQuestionIds)];
    const uniqueDeletedOptionIds = [...new Set(deletedOptionIds)];

    if (
      uniqueDeletedQuestionIds.length !== deletedQuestionIds.length
    ) {
      throw Object.assign(
        new Error("Duplicate IDs in deletedQuestionIds"),
        { statusCode: 400 }
      );
    }

    if (
      uniqueDeletedOptionIds.length !== deletedOptionIds.length
    ) {
      throw Object.assign(
        new Error("Duplicate IDs in deletedOptionIds"),
        { statusCode: 400 }
      );
    }

    await client.query("BEGIN");
    transactionStarted = true;

    // --------------------------------------------------
    // 2. Lock and authorize the assessment
    // --------------------------------------------------
    const assessmentResult = await client.query(
      `
      SELECT assessment_id, assessment_type
      FROM assessments
      WHERE assessment_id = $1
        AND is_deleted = false
      FOR UPDATE
      `,
      [assessmentId]
    );

    const allowed = await checkAssessmentScope(
      req,
      assessmentId,
      client
    );

    if (!allowed || assessmentResult.rows.length === 0) {
      throw Object.assign(
        new Error("Assessment not found or access denied"),
        { statusCode: 404 }
      );
    }

    const assessmentType =
      assessmentResult.rows[0].assessment_type;

    // --------------------------------------------------
    // 3. Load and lock every question, including deleted
    //    questions, because question_order is globally unique
    //    within the assessment, including soft-deleted rows.
    // --------------------------------------------------
    const allQuestionsResult = await client.query(
      `
      SELECT question_id, question_order, is_deleted
      FROM assessment_questions
      WHERE assessment_id = $1
      ORDER BY question_order
      FOR UPDATE
      `,
      [assessmentId]
    );

    const activeQuestions = allQuestionsResult.rows.filter(
      (q) => !q.is_deleted
    );

    const existingQuestionIds = new Set(
      activeQuestions.map((q) => q.question_id)
    );

    const submittedQuestionIds = new Set();
    const allSubmittedOptionIds = new Set();
    const questionOptionIds = new Map();

    let totalMarks = 0;

    // --------------------------------------------------
    // 4. Validate all questions and options before updates
    // --------------------------------------------------
    for (const [index, q] of questions.entries()) {
      if (
        typeof q.question_text !== "string" ||
        !q.question_text.trim()
      ) {
        throw new Error(
          `Question ${index + 1}: question_text is required`
        );
      }

      if (q.question_id) {
        if (!existingQuestionIds.has(q.question_id)) {
          throw new Error(
            `Question ${q.question_id} does not belong to this assessment or is deleted`
          );
        }

        if (submittedQuestionIds.has(q.question_id)) {
          throw new Error(
            `Duplicate question_id: ${q.question_id}`
          );
        }

        submittedQuestionIds.add(q.question_id);
      }

      if (!ASSESSMENT_TYPES.includes(q.question_type)) {
        throw new Error(
          `Question ${index + 1}: invalid question_type`
        );
      }

      if (q.question_type !== assessmentType) {
        throw new Error(
          `Question ${index + 1}: question_type must match assessment type`
        );
      }

      const marks = Number(q.marks ?? 1);

      if (!Number.isFinite(marks) || marks < 0) {
        throw new Error(
          `Question ${index + 1}: marks must be a non-negative number`
        );
      }

      totalMarks += marks;

      if (MCQ_TYPES.includes(assessmentType)) {
        if (!Array.isArray(q.options) || q.options.length < 2) {
          throw new Error(
            `Question ${index + 1}: MCQ questions require at least 2 options`
          );
        }

        const correctCount = q.options.filter(
          (option) =>
            normalizeBool(option.is_correct, false)
        ).length;

        if (
          assessmentType === "mcq_single" &&
          correctCount !== 1
        ) {
          throw new Error(
            `Question ${index + 1}: exactly one correct option is required`
          );
        }

        if (
          assessmentType === "mcq_multiple" &&
          correctCount < 1
        ) {
          throw new Error(
            `Question ${index + 1}: at least one correct option is required`
          );
        }

        const optionIdsForQuestion = new Set();

        for (const [optionIndex, option] of q.options.entries()) {
          if (
            typeof option.option_text !== "string" ||
            !option.option_text.trim()
          ) {
            throw new Error(
              `Question ${index + 1}, option ${optionIndex + 1}: option_text is required`
            );
          }

          if (option.option_id) {
            if (optionIdsForQuestion.has(option.option_id)) {
              throw new Error(
                `Duplicate option_id: ${option.option_id}`
              );
            }

            if (allSubmittedOptionIds.has(option.option_id)) {
              throw new Error(
                `Option ${option.option_id} is submitted more than once`
              );
            }

            optionIdsForQuestion.add(option.option_id);
            allSubmittedOptionIds.add(option.option_id);
          }
        }

        if (q.question_id) {
          questionOptionIds.set(
            q.question_id,
            optionIdsForQuestion
          );
        } else if (optionIdsForQuestion.size > 0) {
          throw new Error(
            `New question ${index + 1} cannot use existing option IDs`
          );
        }
      } else if (q.options?.length) {
        throw new Error(
          `Question ${index + 1}: subjective questions cannot have options`
        );
      }
    }

    // A submitted option cannot also be explicitly deleted.
    for (const optionId of uniqueDeletedOptionIds) {
      if (allSubmittedOptionIds.has(optionId)) {
        throw new Error(
          `Option ${optionId} cannot be both submitted and deleted`
        );
      }
    }

    // --------------------------------------------------
    // 5. Validate requested question deletions
    // --------------------------------------------------
    for (const questionId of uniqueDeletedQuestionIds) {
      if (!existingQuestionIds.has(questionId)) {
        throw new Error(
          `Cannot delete question ${questionId}: it does not belong to this assessment or is already deleted`
        );
      }

      if (submittedQuestionIds.has(questionId)) {
        throw new Error(
          `Question ${questionId} cannot be both submitted and deleted`
        );
      }
    }

    if (uniqueDeletedQuestionIds.length > 0) {
      const usedQuestions = await client.query(
        `
        SELECT DISTINCT q.question_id
        FROM assessment_questions q
        WHERE q.assessment_id = $1
          AND q.question_id = ANY($2::uuid[])
          AND (
            EXISTS (
              SELECT 1
              FROM assessment_answers aa
              WHERE aa.question_id = q.question_id
            )
            OR EXISTS (
              SELECT 1
              FROM assessment_attempt_questions aaq
              WHERE aaq.question_id = q.question_id
            )
          )
        `,
        [assessmentId, uniqueDeletedQuestionIds]
      );

      if (usedQuestions.rows.length > 0) {
        throw Object.assign(
          new Error(
            "Some questions have assessment history and cannot be deleted. Preserve them or implement historical question snapshots first."
          ),
          { statusCode: 409 }
        );
      }
    }

    // --------------------------------------------------
    // 6. Validate option ownership BEFORE any mutations
    // --------------------------------------------------
    const submittedOptionEntries = [];

    for (const q of questions) {
      if (!MCQ_TYPES.includes(assessmentType) || !q.question_id) {
        continue;
      }

      for (const option of q.options) {
        if (option.option_id) {
          submittedOptionEntries.push({
            optionId: option.option_id,
            questionId: q.question_id,
          });
        }
      }
    }

    if (submittedOptionEntries.length > 0) {
      const submittedIds = submittedOptionEntries.map(
        (item) => item.optionId
      );

      const optionsResult = await client.query(
        `
        SELECT o.option_id, o.question_id
        FROM assessment_options o
        JOIN assessment_questions q
          ON q.question_id = o.question_id
        WHERE o.option_id = ANY($1::uuid[])
          AND q.assessment_id = $2
        FOR UPDATE OF o
        `,
        [submittedIds, assessmentId]
      );

      const optionOwnership = new Map(
        optionsResult.rows.map((option) => [
          option.option_id,
          option.question_id,
        ])
      );

      for (const item of submittedOptionEntries) {
        if (optionOwnership.get(item.optionId) !== item.questionId) {
          throw new Error(
            `Option ${item.optionId} does not belong to question ${item.questionId}`
          );
        }
      }
    }

    // Validate explicit option deletions against this assessment.
    let deletedOptions = [];

    if (uniqueDeletedOptionIds.length > 0) {
      const deletedOptionsResult = await client.query(
        `
        SELECT o.option_id, o.question_id, o.option_order
        FROM assessment_options o
        JOIN assessment_questions q
          ON q.question_id = o.question_id
        WHERE o.option_id = ANY($1::uuid[])
          AND q.assessment_id = $2
        FOR UPDATE OF o
        `,
        [uniqueDeletedOptionIds, assessmentId]
      );

      if (
        deletedOptionsResult.rows.length !==
        uniqueDeletedOptionIds.length
      ) {
        throw new Error(
          "One or more deleted option IDs do not belong to this assessment"
        );
      }

      deletedOptions = deletedOptionsResult.rows;

      // Do not delete an option that belongs to a question
      // that is also being deleted in this request.
      const deletedQuestionSet = new Set(
        uniqueDeletedQuestionIds
      );

      for (const option of deletedOptions) {
        if (deletedQuestionSet.has(option.question_id)) {
          throw new Error(
            `Option ${option.option_id} cannot be explicitly deleted while its question is also being deleted`
          );
        }
      }

      const usedOptions = await client.query(
        `
        SELECT DISTINCT o.option_id
        FROM assessment_options o
        WHERE o.option_id = ANY($1::uuid[])
          AND EXISTS (
            SELECT 1
            FROM assessment_answers aa
            WHERE aa.selected_option_id = o.option_id
               OR o.option_id = ANY(
                 COALESCE(aa.selected_option_ids, ARRAY[]::uuid[])
               )
          )
        `,
        [uniqueDeletedOptionIds]
      );

      if (usedOptions.rows.length > 0) {
        throw Object.assign(
          new Error(
            "Some options have been used in saved answers and cannot be deleted without preserving historical results."
          ),
          { statusCode: 409 }
        );
      }
    }

    // --------------------------------------------------
    // 7. Temporarily shift ALL question orders
    //    This includes soft-deleted rows to avoid the
    //    assessment_id + question_order unique constraint.
    // --------------------------------------------------
    const maxQuestionOrderResult = await client.query(
      `
      SELECT COALESCE(MAX(question_order), 0) AS max_order
      FROM assessment_questions
      WHERE assessment_id = $1
      `,
      [assessmentId]
    );

    const maxQuestionOrder = Number(
      maxQuestionOrderResult.rows[0].max_order
    );

    const questionOrderOffset =
      maxQuestionOrder +
      allQuestionsResult.rows.length +
      questions.length +
      100;

    await client.query(
      `
      UPDATE assessment_questions
      SET question_order = question_order + $2
      WHERE assessment_id = $1
      `,
      [assessmentId, questionOrderOffset]
    );

    // Soft-delete explicitly selected questions.
    if (uniqueDeletedQuestionIds.length > 0) {
      await client.query(
        `
        UPDATE assessment_questions
        SET is_deleted = true,
            updated_at = NOW()
        WHERE assessment_id = $1
          AND question_id = ANY($2::uuid[])
          AND is_deleted = false
        `,
        [assessmentId, uniqueDeletedQuestionIds]
      );
    }

    // --------------------------------------------------
    // 8. Update questions and process their options
    // --------------------------------------------------
    for (const [index, q] of questions.entries()) {
      const questionOrder = index + 1;
      const marks = Number(q.marks ?? 1);
      let questionId = q.question_id;

      if (questionId) {
        await client.query(
          `
          UPDATE assessment_questions
          SET question_text = $1,
              question_type = $2,
              marks = $3,
              question_order = $4,
              explanation = $5,
              is_required = $6,
              updated_at = NOW()
          WHERE question_id = $7
            AND assessment_id = $8
            AND is_deleted = false
          `,
          [
            q.question_text.trim(),
            q.question_type,
            marks,
            questionOrder,
            q.explanation ?? null,
            q.is_required !== false,
            questionId,
            assessmentId,
          ]
        );
      } else {
        const insertedQuestion = await client.query(
          `
          INSERT INTO assessment_questions (
            assessment_id,
            question_text,
            question_type,
            marks,
            question_order,
            explanation,
            is_required
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7)
          RETURNING question_id
          `,
          [
            assessmentId,
            q.question_text.trim(),
            q.question_type,
            marks,
            questionOrder,
            q.explanation ?? null,
            q.is_required !== false,
          ]
        );

        questionId = insertedQuestion.rows[0].question_id;
      }

      if (!MCQ_TYPES.includes(assessmentType)) {
        continue;
      }

      // Lock and retrieve existing options before changing their order.
      const existingOptionsResult = await client.query(
        `
        SELECT option_id, option_order
        FROM assessment_options
        WHERE question_id = $1
        ORDER BY option_order
        FOR UPDATE
        `,
        [questionId]
      );

      const existingOptions = existingOptionsResult.rows;
      const existingOptionIds = new Set(
        existingOptions.map((option) => option.option_id)
      );

      const submittedIds = new Set(
        q.options
          .filter((option) => option.option_id)
          .map((option) => option.option_id)
      );

      // Existing options omitted from the payload are retained.
      // Explicitly deleted options will be removed later.
      const explicitDeletionSet = new Set(
        uniqueDeletedOptionIds
      );

      const omittedOptions = existingOptions
        .filter(
          (option) =>
            !submittedIds.has(option.option_id) &&
            !explicitDeletionSet.has(option.option_id)
        )
        .sort((a, b) => a.option_order - b.option_order);

      // Shift all options for this question into a temporary
      // range so swaps cannot violate (question_id, option_order).
      if (existingOptions.length > 0) {
        const maxOptionOrder = Math.max(
          ...existingOptions.map((option) =>
            Number(option.option_order)
          )
        );

        const optionOrderOffset =
          maxOptionOrder +
          existingOptions.length +
          q.options.length +
          omittedOptions.length +
          100;

        await client.query(
          `
          UPDATE assessment_options
          SET option_order = option_order + $2
          WHERE question_id = $1
          `,
          [questionId, optionOrderOffset]
        );
      }

      // Apply submitted options in the requested order.
      for (const [optionIndex, option] of q.options.entries()) {
        const optionOrder = optionIndex + 1;
        const isCorrect = normalizeBool(
          option.is_correct,
          false
        );

        if (option.option_id) {
          // Defensive check; ownership was already validated above.
          if (!existingOptionIds.has(option.option_id)) {
            throw new Error(
              `Option ${option.option_id} does not belong to question ${questionId}`
            );
          }

          await client.query(
            `
            UPDATE assessment_options
            SET option_text = $1,
                is_correct = $2,
                option_order = $3
            WHERE option_id = $4
              AND question_id = $5
            `,
            [
              option.option_text.trim(),
              isCorrect,
              optionOrder,
              option.option_id,
              questionId,
            ]
          );
        } else {
          await client.query(
            `
            INSERT INTO assessment_options (
              question_id,
              option_text,
              is_correct,
              option_order
            )
            VALUES ($1, $2, $3, $4)
            `,
            [
              questionId,
              option.option_text.trim(),
              isCorrect,
              optionOrder,
            ]
          );
        }
      }

      // Preserve omitted options and give them orders after the
      // submitted options. This keeps option_order unique and
      // prevents temporary high values from accumulating.
      let nextOrder = q.options.length + 1;

      for (const option of omittedOptions) {
        await client.query(
          `
          UPDATE assessment_options
          SET option_order = $1
          WHERE option_id = $2
            AND question_id = $3
          `,
          [nextOrder, option.option_id, questionId]
        );

        nextOrder++;
      }
    }

    // --------------------------------------------------
    // 9. Delete explicitly selected options only
    // --------------------------------------------------
    if (uniqueDeletedOptionIds.length > 0) {
      await client.query(
        `
        DELETE FROM assessment_options
        WHERE option_id = ANY($1::uuid[])
        `,
        [uniqueDeletedOptionIds]
      );

      // Compact option orders for affected questions.
      const affectedQuestionIds = [
        ...new Set(
          deletedOptions.map((option) => option.question_id)
        ),
      ];

      for (const questionId of affectedQuestionIds) {
        const remainingOptionsResult = await client.query(
          `
          SELECT option_id
          FROM assessment_options
          WHERE question_id = $1
          ORDER BY option_order, option_id
          FOR UPDATE
          `,
          [questionId]
        );

        const remainingOptions = remainingOptionsResult.rows;

        if (remainingOptions.length === 0) {
          continue;
        }

        const maxOrderResult = await client.query(
          `
          SELECT COALESCE(MAX(option_order), 0) AS max_order
          FROM assessment_options
          WHERE question_id = $1
          `,
          [questionId]
        );

        const offset =
          Number(maxOrderResult.rows[0].max_order) +
          remainingOptions.length +
          100;

        await client.query(
          `
          UPDATE assessment_options
          SET option_order = option_order + $2
          WHERE question_id = $1
          `,
          [questionId, offset]
        );

        for (const [index, option] of remainingOptions.entries()) {
          await client.query(
            `
            UPDATE assessment_options
            SET option_order = $1
            WHERE option_id = $2
              AND question_id = $3
            `,
            [index + 1, option.option_id, questionId]
          );
        }
      }
    }

    // --------------------------------------------------
    // 10. Update assessment totals and commit
    // --------------------------------------------------
    await client.query(
      `
      UPDATE assessments
      SET total_marks = $1,
          updated_by = $2,
          updated_at = NOW()
      WHERE assessment_id = $3
      `,
      [totalMarks, getUserId(req), assessmentId]
    );

    await client.query("COMMIT");
    transactionStarted = false;

    return res.json({
      success: true,
      message: "Assessment questions updated successfully",
      data: {
        assessment_id: assessmentId,
        question_count: questions.length,
        total_marks: totalMarks,
      },
    });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error(
          "Rollback updateAssessmentQuestions error:",
          rollbackError
        );
      }
    }

    console.error("Update assessment questions error:", error);

    return res.status(error.statusCode || 400).json({
      success: false,
      message:
        error.message || "Failed to update assessment questions",
    });
  } finally {
    client.release();
  }
};



// ================= UPDATE QUESTION OPTIONS =================

// export const updateQuestionOptions = async (req, res) => {
//   const client = await db.connect();

//   try {
//     const { questionId } = req.params;
//     const { options = [] } = req.body;

//     if (!Array.isArray(options) || options.length < 2) {
//       return res.status(400).json({
//         success: false,
//         message: "At least 2 options are required",
//       });
//     }

//     await client.query("BEGIN");

//     const questionResult = await client.query(`
//   SELECT q.*, a.assessment_type
//   FROM assessment_questions q
//   JOIN assessments a ON a.assessment_id = q.assessment_id
//   WHERE q.question_id = $1
//   AND q.is_deleted = false
//   AND a.is_deleted = false
// `, [questionId]);

//     if (questionResult.rows.length === 0) {
//       throw new Error("Question not found");
//     }

//     const question = questionResult.rows[0];

//     const allowed = await checkAssessmentScope(req, question.assessment_id, client);

//     if (!allowed) {
//       throw new Error("Assessment not found");
//     }

//     if (!MCQ_TYPES.includes(question.question_type)) {
//       throw new Error("Options can only be updated for MCQ questions");
//     }

//     const correctCount = options.filter((opt) => opt.is_correct).length;

//     if (question.question_type === "mcq_single" && correctCount !== 1) {
//       throw new Error("mcq_single question must have exactly one correct option");
//     }

//     if (question.question_type === "mcq_multiple" && correctCount < 1) {
//       throw new Error("mcq_multiple question must have at least one correct option");
//     }

//     await client.query(
//       `
//       DELETE FROM assessment_options
//       WHERE question_id = $1
//       `,
//       [questionId]
//     );

//     for (let i = 0; i < options.length; i++) {
//       const opt = options[i];

//       await client.query(
//         `
//         INSERT INTO assessment_options (
//           question_id,
//           option_text,
//           is_correct,
//           option_order
//         )
//         VALUES ($1,$2,$3,$4)
//         `,
//         [
//           questionId,
//           opt.option_text,
//           normalizeBool(opt.is_correct, false),
//           opt.option_order || i + 1,
//         ]
//       );
//     }

//     await client.query("COMMIT");

//     return res.json({
//       success: true,
//       message: "Question options updated successfully",
//     });
//   } catch (error) {
//     await client.query("ROLLBACK");
//     console.error("Update question options error:", error);

//     return res.status(500).json({
//       success: false,
//       message: error.message || "Failed to update question options",
//     });
//   } finally {
//     client.release();
//   }
// };

export const updateQuestionOptions = async (req, res) => {
  const client = await db.connect();
  let transactionStarted = false;

  try {
    const { questionId } = req.params;
    const {
      options = [],
      deletedOptionIds = [],
    } = req.body;

    if (!Array.isArray(options) || options.length < 2) {
      return res.status(400).json({
        success: false,
        message: "At least 2 options are required",
      });
    }

    if (!Array.isArray(deletedOptionIds)) {
      return res.status(400).json({
        success: false,
        message: "deletedOptionIds must be an array",
      });
    }

    await client.query("BEGIN");
    transactionStarted = true;

    // Lock the question while its options are being updated.
    const questionResult = await client.query(
      `
      SELECT q.question_id, q.question_type, q.assessment_id
      FROM assessment_questions q
      JOIN assessments a
        ON a.assessment_id = q.assessment_id
      WHERE q.question_id = $1
        AND q.is_deleted = false
        AND a.is_deleted = false
      FOR UPDATE OF q
      `,
      [questionId]
    );

    if (questionResult.rows.length === 0) {
      const error = new Error("Question not found");
      error.statusCode = 404;
      throw error;
    }

    const question = questionResult.rows[0];

    const allowed = await checkAssessmentScope(
      req,
      question.assessment_id,
      client
    );

    if (!allowed) {
      const error = new Error("Access denied");
      error.statusCode = 403;
      throw error;
    }

    if (!MCQ_TYPES.includes(question.question_type)) {
      const error = new Error(
        "Options can only be updated for MCQ questions"
      );
      error.statusCode = 400;
      throw error;
    }

    // Validate option content and correct-answer rules.
    const submittedOptionIds = new Set();
    const normalizedOptions = [];

    for (const [index, option] of options.entries()) {
      if (
        typeof option.option_text !== "string" ||
        !option.option_text.trim()
      ) {
        const error = new Error(
          `Option ${index + 1}: option_text is required`
        );
        error.statusCode = 400;
        throw error;
      }

      if (
        option.option_id &&
        submittedOptionIds.has(option.option_id)
      ) {
        const error = new Error(
          `Duplicate option_id: ${option.option_id}`
        );
        error.statusCode = 400;
        throw error;
      }

      if (option.option_id) {
        submittedOptionIds.add(option.option_id);
      }

      normalizedOptions.push({
        ...option,
        option_text: option.option_text.trim(),
        is_correct: normalizeBool(option.is_correct, false),
      });
    }

    const correctCount = normalizedOptions.filter(
      (option) => option.is_correct
    ).length;

    if (
      question.question_type === "mcq_single" &&
      correctCount !== 1
    ) {
      const error = new Error(
        "mcq_single question must have exactly one correct option"
      );
      error.statusCode = 400;
      throw error;
    }

    if (
      question.question_type === "mcq_multiple" &&
      correctCount < 1
    ) {
      const error = new Error(
        "mcq_multiple question must have at least one correct option"
      );
      error.statusCode = 400;
      throw error;
    }

    const uniqueDeletedOptionIds = [
      ...new Set(deletedOptionIds),
    ];

    // An option cannot be submitted and deleted in the same request.
    for (const optionId of uniqueDeletedOptionIds) {
      if (submittedOptionIds.has(optionId)) {
        const error = new Error(
          `Option ${optionId} cannot be submitted and deleted`
        );
        error.statusCode = 400;
        throw error;
      }
    }

    // Lock and load existing options.
    const existingResult = await client.query(
      `
      SELECT option_id, option_order
      FROM assessment_options
      WHERE question_id = $1
      ORDER BY option_order
      FOR UPDATE
      `,
      [questionId]
    );

    const existingOptionIds = new Set(
      existingResult.rows.map((row) => row.option_id)
    );

    // Validate all submitted existing IDs before modifying options.
    for (const option of normalizedOptions) {
      if (
        option.option_id &&
        !existingOptionIds.has(option.option_id)
      ) {
        const error = new Error(
          `Option ${option.option_id} does not belong to question ${questionId}`
        );
        error.statusCode = 400;
        throw error;
      }
    }

    // Validate explicitly deleted IDs.
    for (const optionId of uniqueDeletedOptionIds) {
      if (!existingOptionIds.has(optionId)) {
        const error = new Error(
          `Option ${optionId} does not belong to question ${questionId}`
        );
        error.statusCode = 400;
        throw error;
      }
    }

    // Check that deletions will leave at least two options.
    const remainingCount =
      existingResult.rows.length -
      uniqueDeletedOptionIds.length +
      normalizedOptions.filter((option) => !option.option_id).length;

    if (remainingCount < 2) {
      const error = new Error(
        "An MCQ question must have at least 2 options"
      );
      error.statusCode = 400;
      throw error;
    }

    // Check historical references before deleting any options.
    if (uniqueDeletedOptionIds.length > 0) {
      const usedOptionsResult = await client.query(
        `
        SELECT DISTINCT o.option_id
        FROM assessment_options o
        WHERE o.question_id = $1
          AND o.option_id = ANY($2::uuid[])
          AND EXISTS (
            SELECT 1
            FROM assessment_answers aa
            WHERE aa.selected_option_id = o.option_id
               OR o.option_id = ANY(
                 COALESCE(
                   aa.selected_option_ids,
                   ARRAY[]::uuid[]
                 )
               )
          )
        `,
        [questionId, uniqueDeletedOptionIds]
      );

      if (usedOptionsResult.rows.length > 0) {
        const error = new Error(
          "Some options are referenced by saved answers and cannot be deleted."
        );
        error.statusCode = 409;
        throw error;
      }
    }

    // Temporarily move existing option orders out of the normal range.
    // This prevents unique (question_id, option_order) conflicts
    // when existing options are reordered.
    const maxOrderResult = await client.query(
      `
      SELECT COALESCE(MAX(option_order), 0) AS max_order
      FROM assessment_options
      WHERE question_id = $1
      `,
      [questionId]
    );

    const maxOrder = Number(maxOrderResult.rows[0].max_order);
    const orderOffset =
      maxOrder +
      existingResult.rows.length +
      normalizedOptions.length +
      100;

    if (existingResult.rows.length > 0) {
      await client.query(
        `
        UPDATE assessment_options
        SET option_order = option_order + $2
        WHERE question_id = $1
        `,
        [questionId, orderOffset]
      );
    }

    // Explicitly delete only options requested for deletion.
    if (uniqueDeletedOptionIds.length > 0) {
      await client.query(
        `
        DELETE FROM assessment_options
        WHERE question_id = $1
          AND option_id = ANY($2::uuid[])
        `,
        [questionId, uniqueDeletedOptionIds]
      );
    }

    // Update existing options in place; insert only new options.
    for (const [index, option] of normalizedOptions.entries()) {
      const optionOrder = index + 1;

      if (option.option_id) {
        await client.query(
          `
          UPDATE assessment_options
          SET option_text = $1,
              is_correct = $2,
              option_order = $3
          WHERE option_id = $4
            AND question_id = $5
          `,
          [
            option.option_text,
            option.is_correct,
            optionOrder,
            option.option_id,
            questionId,
          ]
        );
      } else {
        await client.query(
          `
          INSERT INTO assessment_options (
            question_id,
            option_text,
            is_correct,
            option_order
          )
          VALUES ($1, $2, $3, $4)
          `,
          [
            questionId,
            option.option_text,
            option.is_correct,
            optionOrder,
          ]
        );
      }
    }

    await client.query("COMMIT");
    transactionStarted = false;

    return res.status(200).json({
      success: true,
      message: "Question options updated successfully",
    });
  } catch (error) {
    if (transactionStarted) {
      await client.query("ROLLBACK");
    }

    console.error("Update question options error:", error);

    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to update question options",
    });
  } finally {
    client.release();
  }
};

// ================= DELETE ASSESSMENT =================

export const deleteAssessment = async (req, res) => {
  try {
    const { assessmentId } = req.params;
    const userId = getUserId(req);

    const params = [userId, assessmentId];

    let query = `
  UPDATE assessments a
  SET is_deleted = true,
      updated_by = $1,
      updated_at = NOW()
  WHERE a.assessment_id = $2
    AND a.is_deleted = false
`;

    query += addScopeWhere(req, "a", params);

    query += ` RETURNING a.assessment_id`;

    const result = await db.query(query, params);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Assessment not found",
      });
    }

    return res.json({
      success: true,
      message: "Assessment deleted successfully",
    });
  } catch (error) {
    console.error("Delete assessment error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to delete assessment",
    });
  }
};

// ================= DELETE QUESTION =================

// export const deleteQuestion = async (req, res) => {
//   const client = await db.connect();

//   try {
//     const { questionId } = req.params;

//     await client.query("BEGIN");

//     const questionResult = await client.query(
//       `
//       SELECT question_id, assessment_id, marks
//       FROM assessment_questions
//       WHERE question_id = $1
//       AND is_deleted = false
//       `,
//       [questionId]
//     );

//     if (questionResult.rows.length === 0) {
//       throw new Error("Question not found");
//     }

//     const question = questionResult.rows[0];

//     const allowed = await checkAssessmentScope(req, question.assessment_id, client);

//     if (!allowed) {
//       throw new Error("Assessment not found");
//     }

//     await client.query(
//       `
//       UPDATE assessment_questions
//       SET is_deleted = true,
//           updated_at = NOW()
//       WHERE question_id = $1
//       `,
//       [questionId]
//     );

//     await client.query(
//       `
//       UPDATE assessments
//       SET total_marks = COALESCE((
//         SELECT SUM(marks)
//         FROM assessment_questions
//         WHERE assessment_id = $1
//         AND is_deleted = false
//       ), 0),
//       updated_at = NOW()
//       WHERE assessment_id = $1
//       `,
//       [question.assessment_id]
//     );

//     await client.query("COMMIT");

//     return res.json({
//       success: true,
//       message: "Question deleted successfully",
//     });
//   } catch (error) {
//     await client.query("ROLLBACK");
//     console.error("Delete question error:", error);

//     return res.status(500).json({
//       success: false,
//       message: error.message || "Failed to delete question",
//     });
//   } finally {
//     client.release();
//   }
// };
export const deleteQuestion = async (req, res) => {
  const client = await db.connect();

  try {
    const { questionId } = req.params;

    await client.query("BEGIN");

    // 1. Fetch and lock the active question.
    const questionResult = await client.query(
      `
      SELECT question_id, assessment_id, marks
      FROM assessment_questions
      WHERE question_id = $1
        AND is_deleted = FALSE
      FOR UPDATE
      `,
      [questionId]
    );

    if (questionResult.rows.length === 0) {
      const error = new Error("Question not found or already deleted");
      error.statusCode = 404;
      throw error;
    }

    const question = questionResult.rows[0];

    // 2. Verify that the current user has access to this assessment.
    const allowed = await checkAssessmentScope(
      req,
      question.assessment_id,
      client
    );

    if (!allowed) {
      const error = new Error("Assessment not found");
      error.statusCode = 404;
      throw error;
    }

    // 3. Soft-delete the question.
    // Do not block deletion because of assessment attempt history.
    // Historical attempt and answer records remain intact.
    const deleteResult = await client.query(
      `
      UPDATE assessment_questions
      SET is_deleted = TRUE,
          updated_at = NOW()
      WHERE question_id = $1
        AND is_deleted = FALSE
      RETURNING question_id
      `,
      [questionId]
    );

    if (deleteResult.rowCount === 0) {
      const error = new Error("Question could not be deleted");
      error.statusCode = 409;
      throw error;
    }

    // 4. Recalculate total marks from active questions only.
    await client.query(
      `
      UPDATE assessments
      SET total_marks = COALESCE(
        (
          SELECT SUM(marks)
          FROM assessment_questions
          WHERE assessment_id = $1
            AND is_deleted = FALSE
        ),
        0
      ),
      updated_at = NOW()
      WHERE assessment_id = $1
      `,
      [question.assessment_id]
    );

    await client.query("COMMIT");

    return res.status(200).json({
      success: true,
      message: "Question deleted successfully",
      question_id: questionId,
    });
  } catch (error) {
    await client.query("ROLLBACK");

    console.error("Delete question error:", error);

    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to delete question",
    });
  } finally {
    client.release();
  }
};
// ================= DELETE OPTION =================

// export const deleteOption = async (req, res) => {
//   const client = await db.connect();

//   try {
//     const { optionId } = req.params;

//     await client.query("BEGIN");

//     const optionResult = await client.query(
//       `
//       SELECT o.*, q.question_type, q.assessment_id
// FROM assessment_options o
// JOIN assessment_questions q ON q.question_id = o.question_id
// WHERE o.option_id = $1
// AND q.is_deleted = false
//       `,
//       [optionId]
//     );

//     if (optionResult.rows.length === 0) {
//       throw new Error("Option not found");
//     }

//     const option = optionResult.rows[0];

//     const allowed = await checkAssessmentScope(req, option.assessment_id, client);

//     if (!allowed) {
//       throw new Error("Assessment not found");
//     }

//     const countResult = await client.query(
//       `
//       SELECT
//         COUNT(*)::INTEGER AS total_options,
//         COUNT(*) FILTER (WHERE is_correct = true)::INTEGER AS correct_options
//       FROM assessment_options
//       WHERE question_id = $1
//       `,
//       [option.question_id]
//     );

//     const totalOptions = Number(countResult.rows[0].total_options);
//     const correctOptions = Number(countResult.rows[0].correct_options);

//     if (totalOptions <= 2) {
//       throw new Error("MCQ question must have at least 2 options");
//     }

//     if (option.is_correct && correctOptions <= 1) {
//       throw new Error("Cannot delete the only correct option");
//     }

//     await client.query(
//       `
//       DELETE FROM assessment_options
//       WHERE option_id = $1
//       `,
//       [optionId]
//     );

//     await client.query("COMMIT");

//     return res.json({
//       success: true,
//       message: "Option deleted successfully",
//     });
//   } catch (error) {
//     await client.query("ROLLBACK");
//     console.error("Delete option error:", error);

//     return res.status(500).json({
//       success: false,
//       message: error.message || "Failed to delete option",
//     });
//   } finally {
//     client.release();
//   }
// };
export const deleteOption = async (req, res) => {
  const client = await db.connect();

  try {
    const { optionId } = req.params;

    await client.query("BEGIN");

    // 1. Fetch and lock the option and its parent question.
    const optionResult = await client.query(
      `
      SELECT
        o.option_id,
        o.question_id,
        o.option_text,
        o.is_correct,
        o.option_order,
        q.question_type,
        q.assessment_id
      FROM assessment_options o
      JOIN assessment_questions q
        ON q.question_id = o.question_id
      WHERE o.option_id = $1
        AND q.is_deleted = false
      FOR UPDATE OF o, q
      `,
      [optionId]
    );

    if (optionResult.rows.length === 0) {
      const error = new Error("Option not found");
      error.statusCode = 404;
      throw error;
    }

    const option = optionResult.rows[0];

    // 2. Verify assessment access.
    const allowed = await checkAssessmentScope(
      req,
      option.assessment_id,
      client
    );

    if (!allowed) {
      const error = new Error("Assessment not found");
      error.statusCode = 404;
      throw error;
    }

    // 3. Validate that this is an MCQ question.
    const mcqTypes = ["mcq_single", "mcq_multiple"];

    if (!mcqTypes.includes(option.question_type)) {
      const error = new Error(
        "Options can only be deleted from MCQ questions"
      );
      error.statusCode = 400;
      throw error;
    }

    // 4. Lock all options for this question.
    const optionsResult = await client.query(
      `
      SELECT option_id, is_correct, option_order
      FROM assessment_options
      WHERE question_id = $1
      ORDER BY option_order, option_id
      FOR UPDATE
      `,
      [option.question_id]
    );

    const existingOptions = optionsResult.rows;
    const totalOptions = existingOptions.length;
    const correctOptions = existingOptions.filter(
      (item) => item.is_correct === true
    ).length;

    // 5. Ensure at least two options remain.
    if (totalOptions <= 2) {
      const error = new Error(
        "MCQ question must have at least 2 options"
      );
      error.statusCode = 400;
      throw error;
    }

    // 6. Prevent removing the only correct answer.
    if (option.is_correct && correctOptions <= 1) {
      const error = new Error(
        "Cannot delete the only correct option"
      );
      error.statusCode = 400;
      throw error;
    }

    // 7. Protect historical answers.
    // Check both the single-choice and multiple-choice answer columns.
    const answerUsageResult = await client.query(
      `
      SELECT 1
      FROM assessment_answers aa
      WHERE aa.selected_option_id = $1
         OR $1 = ANY(
           COALESCE(aa.selected_option_ids, ARRAY[]::uuid[])
         )
      LIMIT 1
      `,
      [optionId]
    );

    if (answerUsageResult.rows.length > 0) {
      const error = new Error(
        "Cannot delete this option because it has been used in assessment answers"
      );
      error.statusCode = 409;
      throw error;
    }

    // 8. Delete the option.
    await client.query(
      `
      DELETE FROM assessment_options
      WHERE option_id = $1
      `,
      [optionId]
    );

    // 9. Reorder remaining options safely.
    // Move orders out of the way first to avoid unique constraint
    // conflicts on (question_id, option_order).
    const remainingOptions = existingOptions
      .filter((item) => item.option_id !== optionId)
      .sort(
        (a, b) =>
          a.option_order - b.option_order ||
          a.option_id.localeCompare(b.option_id)
      );

    const maxOrder = Math.max(
      ...existingOptions.map((item) => Number(item.option_order))
    );

    const offset = maxOrder + totalOptions + 100;

    await client.query(
      `
      UPDATE assessment_options
      SET option_order = option_order + $2
      WHERE question_id = $1
      `,
      [option.question_id, offset]
    );

    for (let index = 0; index < remainingOptions.length; index++) {
      await client.query(
        `
        UPDATE assessment_options
        SET option_order = $2
        WHERE option_id = $1
        `,
        [remainingOptions[index].option_id, index + 1]
      );
    }

    await client.query("COMMIT");

    return res.status(200).json({
      success: true,
      message: "Option deleted successfully",
    });
  } catch (error) {
    await client.query("ROLLBACK");

    console.error("Delete option error:", error);

    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to delete option",
    });
  } finally {
    client.release();
  }
};
// ================= START ASSESSMENT =================

export const startAssessment = async (req, res) => {
  try {
    const { assessmentId } = req.params;
    const userId = getUserId(req);
    const linkedAccess = await getLinkedAssessmentAccess(db, assessmentId, req.user);
    if (linkedAccess && (!linkedAccess.company_allowed || !linkedAccess.ship_allowed ||
      (![1, 2].includes(getRoleId(req)) && (!linkedAccess.entitled || linkedAccess.completion_status !== 'completed')))) {
      return res.status(403).json({ success: false, message: 'Complete your assigned course before starting this assessment' });
    }

    const params = [assessmentId];

    let query = `
      SELECT *
      FROM assessments a
      WHERE a.assessment_id = $1
        AND a.is_deleted = false
        AND a.is_published = true
    `;

    query += addScopeWhere(req, "a", params, {
      includeGlobal: true,
      publishedOnly: true,
    });

    const assessmentResult = await db.query(query, params);

    // Assessment not found
    if (assessmentResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Assessment not found or not published",
      });
    }

    const assessment = assessmentResult.rows[0];

    // Get previous attempts of this user
    const previousAttempts = await db.query(
      `
      SELECT COUNT(*)::INTEGER AS count
      FROM assessment_attempts
      WHERE assessment_id = $1
        AND user_id = $2
      `,
      [assessmentId, userId]
    );

    const attemptCount = previousAttempts.rows[0].count;

    const questionCountResult = await db.query(
      `
      SELECT COUNT(*)::INTEGER AS total_questions
      FROM assessment_questions
      WHERE assessment_id = $1
        AND is_deleted = false
      `,
      [assessmentId]
    );

    const totalQuestions =
      questionCountResult.rows[0].total_questions;

    // =====================================================
    // CREATE NEW ATTEMPT
    // =====================================================

    const attemptResult = await db.query(
      `
      INSERT INTO assessment_attempts (
        assessment_id,
        user_id,
        status,
        total_questions,
        attempt_number
      )
      VALUES ($1, $2, 'in_progress', $3, $4)
      RETURNING *
      `,
      [
        assessmentId,
        userId,
        totalQuestions,
        attemptCount + 1,
      ]
    );

    // =====================================================
    // RESPONSE
    // =====================================================

    return res.status(201).json({
      success: true,
      message: "Assessment started",
      data: attemptResult.rows[0],
    });

  } catch (error) {
    console.error("Start assessment error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to start assessment",
    });
  }
};

// ================= SUBMIT ASSESSMENT =================

export const submitAssessment = async (req, res) => {
  const client = await db.connect();

  try {
    const { assessmentId } = req.params;
    const userId = getUserId(req);
    const { attempt_id, answers = [] } = req.body;

    if (!attempt_id) {
      return res.status(400).json({
        success: false,
        message: "attempt_id is required",
      });
    }

    if (!Array.isArray(answers) || answers.length === 0) {
      return res.status(400).json({
        success: false,
        message: "answers array is required",
      });
    }

    await client.query("BEGIN");

    const attemptResult = await client.query(
      `
      SELECT aa.*, a.assessment_type, a.passing_percentage, a.total_marks
      FROM assessment_attempts aa
      JOIN assessments a ON a.assessment_id = aa.assessment_id
      WHERE aa.attempt_id = $1
      AND aa.assessment_id = $2
      AND aa.user_id = $3
      AND aa.status = 'in_progress'
      `,
      [attempt_id, assessmentId, userId]
    );

    if (attemptResult.rows.length === 0) {
      throw new Error("Valid in-progress attempt not found");
    }

    const attempt = attemptResult.rows[0];

    const allowed = await checkAssessmentScope(req, attempt.assessment_id, client, { includeGlobal: true });

    if (!allowed) {
      throw new Error("Assessment not found");
    }

    let scoreObtained = 0;
    let correctCount = 0;
    let subjectivePendingReview = false;

    for (const ans of answers) {
      const questionResult = await client.query(
        `
        SELECT *
        FROM assessment_questions
        WHERE question_id = $1
        AND assessment_id = $2
        AND is_deleted = false
        `,
        [ans.question_id, assessmentId]
      );

      if (questionResult.rows.length === 0) {
        throw new Error("Invalid question_id submitted");
      }

      const question = questionResult.rows[0];

      let selectedOptionId = ans.selected_option_id || null;
      let selectedOptionIds = Array.isArray(ans.selected_option_ids)
        ? ans.selected_option_ids
        : null;
      let answerText = ans.answer_text || null;
      let isCorrect = null;
      let marksAwarded = 0;

      if (question.question_type === "mcq_single") {
        if (!selectedOptionId) {
          throw new Error("selected_option_id is required for MCQ question");
        }

        const optionResult = await client.query(
          `
          SELECT *
          FROM assessment_options
          WHERE option_id = $1
          AND question_id = $2
          `,
          [selectedOptionId, question.question_id]
        );

        if (optionResult.rows.length === 0) {
          throw new Error("Invalid selected_option_id submitted");
        }

        const selectedOption = optionResult.rows[0];

        isCorrect = selectedOption.is_correct;

        if (isCorrect) {
          marksAwarded = Number(question.marks);
          scoreObtained += marksAwarded;
          correctCount += 1;
        }
      }

      if (question.question_type === "mcq_multiple") {
        if (!selectedOptionIds || selectedOptionIds.length === 0) {
          throw new Error("selected_option_ids array is required for MCQ multiple question");
        }

        const optionsResult = await client.query(
          `
    SELECT option_id, is_correct
    FROM assessment_options
    WHERE question_id = $1
    `,
          [question.question_id]
        );

        const allOptions = optionsResult.rows;

        const validOptionIds = allOptions.map((opt) => String(opt.option_id));
        const correctOptionIds = allOptions
          .filter((opt) => opt.is_correct)
          .map((opt) => String(opt.option_id))
          .sort();

        const submittedOptionIds = selectedOptionIds.map(String).sort();

        const hasInvalidOption = submittedOptionIds.some(
          (id) => !validOptionIds.includes(id)
        );

        if (hasInvalidOption) {
          throw new Error("Invalid selected_option_ids submitted");
        }

        isCorrect =
          submittedOptionIds.length === correctOptionIds.length &&
          submittedOptionIds.every((id, index) => id === correctOptionIds[index]);

        if (isCorrect) {
          marksAwarded = Number(question.marks);
          scoreObtained += marksAwarded;
          correctCount += 1;
        }
      }

      if (question.question_type === "subjective") {
        if (!answerText) {
          throw new Error("answer_text is required for subjective question");
        }

        subjectivePendingReview = true;
        isCorrect = null;
        marksAwarded = 0;
      }

      await client.query(
        `
        INSERT INTO assessment_answers (
  attempt_id,
  question_id,
  selected_option_id,
  selected_option_ids,
  answer_text,
  is_correct,
  marks_awarded
)
VALUES ($1,$2,$3,$4,$5,$6,$7)
ON CONFLICT (attempt_id, question_id)
DO UPDATE SET
  selected_option_id = EXCLUDED.selected_option_id,
  selected_option_ids = EXCLUDED.selected_option_ids,
  answer_text = EXCLUDED.answer_text,
  is_correct = EXCLUDED.is_correct,
  marks_awarded = EXCLUDED.marks_awarded,
  answered_at = NOW()
        `,
        [
          attempt_id,
          question.question_id,
          selectedOptionId,
          selectedOptionIds,
          answerText,
          isCorrect,
          marksAwarded,
        ]
      );
    }

    const percentage = calculatePercentage(scoreObtained, attempt.total_marks);
    const isPassed = subjectivePendingReview
      ? null
      : percentage >= Number(attempt.passing_percentage);

    const finalStatus = subjectivePendingReview ? "submitted" : "evaluated";

    const updatedAttempt = await client.query(
      `
      UPDATE assessment_attempts
      SET
        submitted_at = NOW(),
        status = $1,
        score_obtained = $2,
        percentage = $3,
        is_passed = $4,
        correct_answers_count = $5,
        subjective_pending_review = $6,
        updated_at = NOW()
      WHERE attempt_id = $7
      RETURNING *
      `,
      [
        finalStatus,
        scoreObtained,
        percentage,
        isPassed,
        correctCount,
        subjectivePendingReview,
        attempt_id,
      ]
    );

    await client.query("COMMIT");

    return res.json({
      success: true,
      message: subjectivePendingReview
        ? "Assessment submitted. Subjective answers are pending review."
        : "Assessment submitted and evaluated successfully",
      data: updatedAttempt.rows[0],
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Submit assessment error:", error);

    return res.status(500).json({
      success: false,
      message: error.message || "Failed to submit assessment",
    });
  } finally {
    client.release();
  }
};

// ================= RESULT =================

export const getAttemptResult = async (req, res) => {
  try {
    const { attemptId } = req.params;
    const userId = getUserId(req);
    const roleId = getRoleId(req);

    const params = [attemptId];

    let query = `
      SELECT 
        aa.*,
        a.title,
        a.assessment_type,
        a.passing_percentage,
        a.total_marks
      FROM assessment_attempts aa
      JOIN assessments a ON a.assessment_id = aa.assessment_id
      WHERE aa.attempt_id = $1
    `;

    query += addScopeWhere(req, "a", params, { includeGlobal: true });

    if (roleId === 4) {
      params.push(userId);
      query += ` AND aa.user_id = $${params.length}`;
    }

    const attemptResult = await db.query(query, params);

    if (attemptResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Result not found",
      });
    }

    if (roleId === 4 && attemptResult.rows[0].status === "in_progress") {
      return res.status(403).json({ success: false, message: "Results are available after submission" });
    }

    const answersResult = await db.query(
      `
  SELECT 
    ans.*,
    q.question_text,
    q.question_type,
    q.marks,
    opt.option_text AS selected_option_text,
    COALESCE(
      json_agg(
        json_build_object(
          'option_id', multi_opt.option_id,
          'option_text', multi_opt.option_text
        )
      ) FILTER (WHERE multi_opt.option_id IS NOT NULL),
      '[]'
    ) AS selected_options
  FROM assessment_answers ans
  JOIN assessment_questions q ON q.question_id = ans.question_id
  LEFT JOIN assessment_options opt ON opt.option_id = ans.selected_option_id
  LEFT JOIN assessment_options multi_opt 
    ON multi_opt.option_id = ANY(COALESCE(ans.selected_option_ids, ARRAY[]::uuid[]))
  WHERE ans.attempt_id = $1
  GROUP BY ans.answer_id, q.question_id, opt.option_text
  ORDER BY q.question_order ASC
  `,
      [attemptId]
    );

    return res.json({
      success: true,
      data: {
        attempt: attemptResult.rows[0],
        answers: answersResult.rows,
      },
    });
  } catch (error) {
    console.error("Get result error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch result",
    });
  }
};

// ================= MY RESULTS =================

export const getMyResults = async (req, res) => {
  try {
    const userId = getUserId(req);

    const params = [userId];

    let query = `
  SELECT 
    aa.*,
    a.title,
    a.assessment_type,
    a.difficulty_level,
    a.passing_percentage,
    a.total_marks
  FROM assessment_attempts aa
  JOIN assessments a ON a.assessment_id = aa.assessment_id
  WHERE aa.user_id = $1
`;

    query += addScopeWhere(req, "a", params, { includeGlobal: true });

    query += ` ORDER BY aa.created_at DESC`;

    const result = await db.query(query, params);

    return res.json({
      success: true,
      count: result.rows.length,
      data: result.rows,
    });
  } catch (error) {
    console.error("Get my results error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch my results",
    });
  }
};

// ================= ANALYTICS =================

export const getAssessmentAnalytics = async (req, res) => {
  try {
    const { assessmentId } = req.params;

    const allowed = await checkAssessmentScope(req, assessmentId, db, { includeGlobal: true });

    if (!allowed) {
      return res.status(404).json({
        success: false,
        message: "Assessment not found",
      });
    }

    const overviewResult = await db.query(
      `
      SELECT
        COUNT(*)::INTEGER AS total_attempts,
        COUNT(DISTINCT user_id)::INTEGER AS unique_users,
        AVG(percentage)::NUMERIC(5,2) AS average_percentage,
        MAX(percentage)::NUMERIC(5,2) AS highest_percentage,
        MIN(percentage)::NUMERIC(5,2) AS lowest_percentage,
        COUNT(*) FILTER (WHERE is_passed = true)::INTEGER AS passed_count,
        COUNT(*) FILTER (WHERE is_passed = false)::INTEGER AS failed_count,
        COUNT(*) FILTER (WHERE status = 'submitted')::INTEGER AS pending_review_count
      FROM assessment_attempts
      WHERE assessment_id = $1
      AND status IN ('submitted', 'evaluated')
      `,
      [assessmentId]
    );

    const questionStatsResult = await db.query(
      `
      SELECT
        q.question_id,
        q.question_text,
        q.question_type,
        q.marks,
        COUNT(ans.answer_id)::INTEGER AS total_answers,
        COUNT(ans.answer_id) FILTER (WHERE ans.is_correct = true)::INTEGER AS correct_answers,
        COUNT(ans.answer_id) FILTER (WHERE ans.is_correct = false)::INTEGER AS wrong_answers,
        AVG(ans.marks_awarded)::NUMERIC(10,2) AS average_marks
      FROM assessment_questions q
      LEFT JOIN assessment_answers ans ON ans.question_id = q.question_id
      WHERE q.assessment_id = $1
      AND q.is_deleted = false
      GROUP BY q.question_id
      ORDER BY q.question_order ASC
      `,
      [assessmentId]
    );

    return res.json({
      success: true,
      data: {
        overview: overviewResult.rows[0],
        question_stats: questionStatsResult.rows,
      },
    });
  } catch (error) {
    console.error("Assessment analytics error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch analytics",
    });
  }
};

// ======================== CREATE ASSESSMENT FROM EXCEL =================

export const createAssessmentFromExcel = async (req, res) => {
  const client = await db.connect();

  try {
    const userId = getUserId(req);

    const {
      title,
      description,
      assessment_type,
      category,
      difficulty_level,
      passing_percentage,
      duration_minutes,
      instructions,
      is_published,
      allow_multiple_attempts,
      max_attempts,
      randomize_questions,
      show_result_immediately,
      company_id,
      ship_id,
    } = req.body;

    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "Excel file is required",
      });
    }

    if (!title || !assessment_type) {
      return res.status(400).json({
        success: false,
        message: "title and assessment_type are required",
      });
    }

    if (!ASSESSMENT_TYPES.includes(assessment_type)) {
      return res.status(400).json({
        success: false,
        message: "assessment_type must be mcq_single, mcq_multiple or subjective",
      });
    }

    const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = xlsx.utils.sheet_to_json(sheet);

    if (!rows.length) {
      return res.status(400).json({
        success: false,
        message: "Excel is empty",
      });
    }

    await client.query("BEGIN");

    let totalMarks = 0;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];

      const questionText = row["question"];
      const marks = Number(row["total marks"] || 1);

      if (!questionText) {
        throw new Error(`Row ${i + 1}: question is required`);
      }

      if (!marks || marks <= 0) {
        throw new Error(`Row ${i + 1}: total marks must be greater than 0`);
      }

      totalMarks += marks;

      if (MCQ_TYPES.includes(assessment_type)) {
        const options = [
          row["option 1"],
          row["option 2"],
          row["option 3"],
          row["option 4"],
        ].filter(Boolean);

        if (options.length < 2) {
          throw new Error(`Row ${i + 1}: at least 2 options required`);
        }

        const correctRaw = String(row["correct options"] || "")
          .split(",")
          .map((v) => v.trim())
          .filter(Boolean);

        const correctIndexes = correctRaw.map((v) => Number(v) - 1);

        if (correctIndexes.some((idx) => Number.isNaN(idx) || idx < 0 || idx >= options.length)) {
          throw new Error(`Row ${i + 1}: correct options must be valid option numbers`);
        }

        if (assessment_type === "mcq_single" && correctIndexes.length !== 1) {
          throw new Error(`Row ${i + 1}: mcq_single must have exactly 1 correct option`);
        }

        if (assessment_type === "mcq_multiple" && correctIndexes.length < 1) {
          throw new Error(`Row ${i + 1}: mcq_multiple needs at least 1 correct option`);
        }
      }
    }

    const scope = getCreateScope(req);

    const assessmentResult = await client.query(
      `
      INSERT INTO assessments (
        title,
        description,
        assessment_type,
        category,
        difficulty_level,
        passing_percentage,
        duration_minutes,
        total_marks,
        instructions,
        is_published,
        allow_multiple_attempts,
        max_attempts,
        randomize_questions,
        show_result_immediately,
        company_id,
        ship_id,
        created_by,
        updated_by
      )
      VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
        $11,$12,$13,$14,$15,$16,$17,$18
      )
      RETURNING *
      `,
      [
        title,
        description || null,
        assessment_type,
        category || null,
        difficulty_level || null,
        passing_percentage || 0,
        duration_minutes || null,
        totalMarks,
        instructions || null,
        normalizeBool(is_published === "true" || is_published === true, false),
        allow_multiple_attempts === undefined ? true : normalizeBool(allow_multiple_attempts === "true" || allow_multiple_attempts === true, true),
        max_attempts === undefined ? null : max_attempts,
        normalizeBool(randomize_questions === "true" || randomize_questions === true, false),
        normalizeBool(show_result_immediately === "true" || show_result_immediately === true, true),
        scope.company_id,
        scope.ship_id,
        userId,
        userId,
      ]
    );

    const assessment = assessmentResult.rows[0];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];

      const questionText = row["question"];
      const marks = Number(row["total marks"] || 1);

      const questionResult = await client.query(
        `
        INSERT INTO assessment_questions (
          assessment_id,
          question_text,
          question_type,
          marks,
          question_order
        )
        VALUES ($1,$2,$3,$4,$5)
        RETURNING *
        `,
        [
          assessment.assessment_id,
          questionText,
          assessment_type,
          marks,
          Number(row["question no."] || i + 1),
        ]
      );

      const question = questionResult.rows[0];

      if (MCQ_TYPES.includes(assessment_type)) {
        const options = [
          row["option 1"],
          row["option 2"],
          row["option 3"],
          row["option 4"],
        ].filter(Boolean);

        const correctIndexes = String(row["correct options"] || "")
          .split(",")
          .map((v) => v.trim())
          .filter(Boolean)
          .map((v) => Number(v) - 1);

        for (let j = 0; j < options.length; j++) {
          await client.query(
            `
            INSERT INTO assessment_options (
              question_id,
              option_text,
              is_correct,
              option_order
            )
            VALUES ($1,$2,$3,$4)
            `,
            [
              question.question_id,
              options[j],
              correctIndexes.includes(j),
              j + 1,
            ]
          );
        }
      }
    }

    await client.query("COMMIT");

    return res.status(201).json({
      success: true,
      message: "Assessment created from Excel successfully",
      data: assessment,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Create assessment from Excel error:", error);

    return res.status(500).json({
      success: false,
      message: error.message || "Failed to create assessment from Excel",
    });
  } finally {
    client.release();
  }
};

// ================= BULK ASSIGN ASSESSMENT =================

export const assignAssessmentBulk = async (req, res) => {

  const { assessmentId } = req.params;

  const {
    company_id: bodyCompanyId,
    ship_ids = []
  } = req.body;

  const currentUserId = getUserId(req);
  const roleId = getRoleId(req);

  // =====================================================
  // 1. AUTHORIZATION
  // =====================================================

  if (![1, 2].includes(roleId)) {
    return res.status(403).json({
      success: false,
      message: "You do not have permission to assign assessments.",
    });
  }

  if (!currentUserId) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized",
    });
  }

  // =====================================================
  // 2. VALIDATE SELECTED SHIPS
  // =====================================================

  if (!Array.isArray(ship_ids) || ship_ids.length === 0) {
    return res.status(400).json({
      success: false,
      message: "Please select at least one ship.",
    });
  }

  if (
    ship_ids.some((id) =>
      !["number", "string"].includes(typeof id) ||
      !Number.isSafeInteger(Number(id)) ||
      Number(id) <= 0 ||
      Number(id) > 2147483647
    )
  ) {
    return res.status(400).json({
      success: false,
      message: "Invalid ship IDs provided.",
    });
  }

  const validShipIds = [
    ...new Set(ship_ids.map(Number)),
  ];

  // =====================================================
  // 3. DETERMINE COMPANY SCOPE
  // =====================================================

  let targetCompanyId = bodyCompanyId || null;

  // Admin is restricted to own company
  if (roleId === 2) {

    if (!req.user.company_id) {
      return res.status(403).json({
        success: false,
        message: "Company access required.",
      });
    }

    targetCompanyId = req.user.company_id;
  }

  const client = await db.connect();

  try {

    await client.query("BEGIN");

    // =====================================================
    // 4. VERIFY ASSESSMENT ACCESS
    // =====================================================

    const allowed = await checkAssessmentScope(
      req,
      assessmentId,
      client,
      { includeGlobal: true }
    );

    if (!allowed) {

      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Assessment not found or access denied.",
      });
    }

    // =====================================================
    // 5. FETCH ASSESSMENT SCOPE
    // =====================================================

    const assessmentResult = await client.query(
      `
      SELECT
        assessment_id,
        company_id,
        ship_id
      FROM assessments
      WHERE assessment_id = $1
        AND is_deleted = false
      FOR SHARE
      `,
      [assessmentId]
    );

    if (!assessmentResult.rowCount) {

      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Assessment not found.",
      });
    }

    const assessment = assessmentResult.rows[0];

    // =====================================================
    // 6. VALIDATE SHIP ACCESS
    // =====================================================

    const shipParams = [validShipIds];

    let shipQuery = `
      SELECT
        ship_id,
        company_id
      FROM ships
      WHERE ship_id = ANY($1::int[])
    `;

    // Restrict Admin to own company
    if (targetCompanyId) {

      shipParams.push(targetCompanyId);

      shipQuery += `
        AND company_id = $${shipParams.length}
      `;
    }

    shipQuery += ` FOR SHARE`;

    const shipResult = await client.query(
      shipQuery,
      shipParams
    );

    if (shipResult.rowCount !== validShipIds.length) {

      await client.query("ROLLBACK");

      return res.status(403).json({
        success: false,
        message: "One or more selected ships are invalid or outside your company.",
      });
    }

    // Company-specific assessment cannot be assigned
    // to ships belonging to another company

    if (
      assessment.company_id &&
      shipResult.rows.some(
        (ship) =>
          String(ship.company_id) !==
          String(assessment.company_id)
      )
    ) {

      await client.query("ROLLBACK");

      return res.status(403).json({
        success: false,
        message: "This assessment belongs to a different company.",
      });
    }

    // Ship-specific assessment cannot be assigned
    // to a different ship

    if (
      assessment.ship_id != null &&
      validShipIds.some(
        (shipId) => shipId !== Number(assessment.ship_id)
      )
    ) {

      await client.query("ROLLBACK");

      return res.status(403).json({
        success: false,
        message: "This assessment is restricted to a specific ship.",
      });
    }

    // =====================================================
    // 7. FETCH USERS FROM SELECTED SHIPS
    // =====================================================

    const userParams = [validShipIds];

    let userQuery = `
      SELECT
        u.user_id,
        u.company_id,
        u.ship_id
      FROM users u
      JOIN ships s
        ON s.ship_id = u.ship_id
        AND s.company_id = u.company_id
      WHERE u.ship_id = ANY($1::int[])
        AND u.role_id NOT IN (1, 2)
        AND u.company_id IS NOT NULL
    `;

    if (targetCompanyId) {

      userParams.push(targetCompanyId);

      userQuery += `
        AND u.company_id = $${userParams.length}
      `;
    }

    const crewResult = await client.query(
      userQuery,
      userParams
    );

    const crewMembers = crewResult.rows;

    if (crewMembers.length === 0) {

      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "No eligible users found on the selected ships.",
      });
    }

    // =====================================================
    // 8. BULK INSERT ASSIGNMENTS
    // =====================================================

    const values = [];
    const params = [];

    let paramIndex = 1;

    for (const crew of crewMembers) {

      params.push(
        assessmentId,
        crew.user_id,
        currentUserId,
        crew.company_id,
        crew.ship_id
      );

      values.push(`
        (
          $${paramIndex++},
          $${paramIndex++},
          $${paramIndex++},
          $${paramIndex++},
          $${paramIndex++}
        )
      `);
    }

    const insertQuery = `
      INSERT INTO assessment_assignments (
        assessment_id,
        user_id,
        assigned_by,
        company_id,
        ship_id
      )
      VALUES ${values.join(",")}
      ON CONFLICT (assessment_id, user_id)
      DO NOTHING
      RETURNING assignment_id;
    `;

    const insertResult = await client.query(
      insertQuery,
      params
    );

    const newlyAssignedCount = insertResult.rowCount;

    await client.query("COMMIT");

    // =====================================================
    // 9. RESPONSE
    // =====================================================

    return res.status(201).json({
      success: true,
      message: `Assessment successfully assigned to ${newlyAssignedCount} user(s).`,
      meta: {
        ships_processed: validShipIds.length,
        total_users_in_target: crewMembers.length,
        new_assignments: newlyAssignedCount,
        skipped_duplicates:
          crewMembers.length - newlyAssignedCount,
      },
    });

  } catch (error) {

    await client.query("ROLLBACK");

    console.error(
      "Bulk assign assessment error:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Failed to assign assessment",
    });

  } finally {

    client.release();
  }
};

// ================= GET ASSIGNED ASSESSMENTS FOR USER =================

export const getAssignedAssessments = async (req, res) => {
  const client = await db.connect();

  try {
    const currentUserId = getUserId(req);

    // SQL Query: Fetches assignments and joins with the user's latest attempt status
    const query = `
      WITH LatestAttempts AS (
          SELECT DISTINCT ON (assessment_id) 
              assessment_id, is_passed, status, score_obtained, created_at
          FROM assessment_attempts
          WHERE user_id = $1
          ORDER BY assessment_id, created_at DESC
      ), Eligible AS (
        SELECT assessment_id, MIN(due_date) AS due_date, MIN(created_at) AS created_at
        FROM (
          SELECT assessment_id, due_date, created_at FROM assessment_assignments WHERE user_id = $1
          UNION ALL
          SELECT ca.assessment_id, NULL AS due_date, ca.created_at
          FROM course_assessments ca
          JOIN courses c ON c.id = ca.course_id AND c.deleted_at IS NULL
          JOIN assessments linked_a ON linked_a.assessment_id = ca.assessment_id
          JOIN course_enrollments ce ON ce.course_id = c.id AND ce.user_id = $1
          WHERE ${genuineEnrollment()}
            AND ($2::int = 1 OR c.company_id = $3 OR c.company_id IS NULL)
            AND ($2::int NOT IN (3,4) OR c.ship_id = $4 OR c.ship_id IS NULL)
            AND ($2::int = 1 OR linked_a.company_id = $3 OR linked_a.company_id IS NULL)
            AND ($2::int NOT IN (3,4) OR linked_a.ship_id = $4 OR linked_a.ship_id IS NULL)
        ) sources GROUP BY assessment_id
      )
      SELECT 
          a.assessment_id, 
          a.title, 
          a.description, 
          a.assessment_type,
          a.category,
          a.difficulty_level,
          a.passing_percentage,
          a.duration_minutes,
          a.allow_multiple_attempts,
          a.max_attempts,
          (SELECT COUNT(*)::int FROM assessment_attempts at WHERE at.assessment_id = a.assessment_id AND at.user_id = $1) AS attempt_count,
          (SELECT COUNT(*) FROM assessment_questions aq WHERE aq.assessment_id = a.assessment_id AND aq.is_deleted = false) as question_count,
          aa.due_date,
          aa.created_at as assigned_at,
          ca.course_id AS linked_course_id,
          CASE WHEN ca.course_id IS NULL THEN true
            ELSE ce.completion_status = 'completed' AND (${genuineEnrollment()}) END AS can_take,
          COALESCE(la.is_passed, false) as is_completed,
          la.status as attempt_status,
          la.score_obtained
      FROM Eligible aa
      JOIN assessments a ON aa.assessment_id = a.assessment_id
      LEFT JOIN course_assessments ca ON ca.assessment_id = a.assessment_id
      LEFT JOIN course_enrollments ce ON ce.course_id = ca.course_id AND ce.user_id = $1
      LEFT JOIN LatestAttempts la ON a.assessment_id = la.assessment_id
      WHERE a.is_deleted = false
        AND a.is_published = true
      ORDER BY aa.due_date ASC NULLS LAST, aa.created_at DESC;
    `;

    const result = await client.query(query, [currentUserId, getRoleId(req), req.user.company_id || null, req.user.ship_id || null]);

    return res.status(200).json({
      success: true,
      count: result.rowCount,
      data: result.rows,
    });

  } catch (error) {
    console.error("Get assigned assessments error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch assigned assessments",
    });
  } finally {
    client.release();
  }
};

// ======================== UPLOAD ASSESSMENT FROM EXCEL =================

// export const uploadAssessmentExcel = async (req, res) => {
//   const client = await db.connect();

//   try {
//     const { assessmentId } = req.params;

//     if (!req.file) {
//       return res.status(400).json({
//         success: false,
//         message: "Excel file is required",
//       });
//     }

//     await client.query("BEGIN");

//     // get assessment
//     const assessmentResult = await client.query(
//       `SELECT * FROM assessments WHERE assessment_id = $1 AND is_deleted = false`,
//       [assessmentId]
//     );

//     if (assessmentResult.rows.length === 0) {
//       throw new Error("Assessment not found");
//     }

//     const assessment = assessmentResult.rows[0];

//     // parse excel
//     const workbook = xlsx.read(req.file.buffer, { type: "buffer" });
//     const sheet = workbook.Sheets[workbook.SheetNames[0]];
//     const rows = xlsx.utils.sheet_to_json(sheet);

//     if (!rows.length) {
//       throw new Error("Excel is empty");
//     }

//     let totalMarks = 0;

//     // delete old questions (same logic you fixed)
//     await client.query(
//       `DELETE FROM assessment_questions WHERE assessment_id = $1`,
//       [assessmentId]
//     );

//     for (let i = 0; i < rows.length; i++) {
//       const row = rows[i];

//       const questionText = row["question"];
//       const marks = Number(row["total marks"] || 1);

//       if (!questionText) {
//         throw new Error(`Row ${i + 1}: question is required`);
//       }

//       totalMarks += marks;

//       const questionResult = await client.query(
//         `
//         INSERT INTO assessment_questions (
//           assessment_id,
//           question_text,
//           question_type,
//           marks,
//           question_order
//         )
//         VALUES ($1,$2,$3,$4,$5)
//         RETURNING *
//         `,
//         [
//           assessmentId,
//           questionText,
//           assessment.assessment_type,
//           marks,
//           i + 1,
//         ]
//       );

//       const question = questionResult.rows[0];

//       // ================= MCQ =================
//       if (MCQ_TYPES.includes(assessment.assessment_type)) {
//         const options = [
//           row["option 1"],
//           row["option 2"],
//           row["option 3"],
//           row["option 4"],
//         ].filter(Boolean);

//         if (options.length < 2) {
//           throw new Error(`Row ${i + 1}: at least 2 options required`);
//         }

//         const correctRaw = String(row["correct options"] || "")
//           .split(",")
//           .map((v) => v.trim());

//         let correctIndexes = correctRaw.map((v) => Number(v) - 1);

//         if (assessment.assessment_type === "mcq_single" && correctIndexes.length !== 1) {
//           throw new Error(`Row ${i + 1}: mcq_single must have exactly 1 correct option`);
//         }

//         if (assessment.assessment_type === "mcq_multiple" && correctIndexes.length < 1) {
//           throw new Error(`Row ${i + 1}: mcq_multiple needs at least 1 correct`);
//         }

//         for (let j = 0; j < options.length; j++) {
//           await client.query(
//             `
//             INSERT INTO assessment_options (
//               question_id,
//               option_text,
//               is_correct,
//               option_order
//             )
//             VALUES ($1,$2,$3,$4)
//             `,
//             [
//               question.question_id,
//               options[j],
//               correctIndexes.includes(j),
//               j + 1,
//             ]
//           );
//         }
//       }

//       // ================= SUBJECTIVE =================
//       if (assessment.assessment_type === "subjective") {
//         // no options needed
//       }
//     }

//     await client.query(
//       `
//       UPDATE assessments
//       SET total_marks = $1,
//           updated_at = NOW()
//       WHERE assessment_id = $2
//       `,
//       [totalMarks, assessmentId]
//     );

//     await client.query("COMMIT");

//     return res.json({
//       success: true,
//       message: "Excel uploaded and questions created successfully",
//     });
//   } catch (error) {
//     await client.query("ROLLBACK");
//     console.error("Excel upload error:", error);

//     return res.status(500).json({
//       success: false,
//       message: error.message,
//     });
//   } finally {
//     client.release();
//   }
// };

// ================= USER RESULTS BY ROLE =================

export const getUserResultsByRole = async (req, res) => {
  try {
    const roleId = getRoleId(req);
    const userId = getUserId(req);

    const params = [];

    let query = `
      SELECT
        aa.attempt_id,
        aa.assessment_id,
        aa.user_id,
        aa.status,
        aa.score_obtained,
        aa.percentage,
        aa.is_passed,
        aa.correct_answers_count,
        aa.total_questions,
        aa.attempt_number,
        aa.started_at,
        aa.submitted_at,
        aa.created_at,

        a.title AS assessment_title,
        a.assessment_type,
        a.category,
        a.difficulty_level,
        a.passing_percentage,
        a.total_marks,

        u.full_name,
        u.email,
        u.role_id,
        u.company_id,
        u.ship_id,

        c.company_name,
        s.ship_name

      FROM assessment_attempts aa
      JOIN assessments a ON a.assessment_id = aa.assessment_id
      JOIN users u ON u.user_id = aa.user_id
      LEFT JOIN company c ON c.company_id = u.company_id
      LEFT JOIN ships s ON s.ship_id = u.ship_id
      WHERE a.is_deleted = false
    `;

    if (roleId === 1) {
      // superadmin sees all
    } else if (roleId === 2) {
      params.push(req.user.company_id);
      query += ` AND u.company_id = $${params.length}`;
    } else if (roleId === 3) {
      params.push(req.user.company_id);
      query += ` AND u.company_id = $${params.length}`;

      params.push(req.user.ship_id);
      query += ` AND u.ship_id = $${params.length}`;
    } else {
      params.push(userId);
      query += ` AND aa.user_id = $${params.length}`;
    }

    query += `
      ORDER BY aa.created_at DESC
    `;

    const result = await db.query(query, params);

    return res.json({
      success: true,
      count: result.rows.length,
      data: result.rows,
    });
  } catch (error) {
    console.error("Get user results by role error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch user results",
    });
  }
};

// ================= ANALYTICS BY ROLE =================

export const getAnalyticsByRole = async (req, res) => {
  try {
    const roleId = getRoleId(req);
    const userId = getUserId(req);

    const params = [];

    let whereSql = `
      WHERE a.is_deleted = false
      AND aa.status IN ('submitted', 'evaluated')
    `;

    if (roleId === 1) {
      // superadmin sees all
    } else if (roleId === 2) {
      params.push(req.user.company_id);
      whereSql += ` AND u.company_id = $${params.length}`;
    } else if (roleId === 3) {
      params.push(req.user.company_id);
      whereSql += ` AND u.company_id = $${params.length}`;

      params.push(req.user.ship_id);
      whereSql += ` AND u.ship_id = $${params.length}`;
    } else {
      params.push(userId);
      whereSql += ` AND aa.user_id = $${params.length}`;
    }

    const overviewResult = await db.query(
      `
      SELECT
        COUNT(*)::INTEGER AS total_attempts,
        COUNT(DISTINCT aa.user_id)::INTEGER AS total_users,
        COUNT(DISTINCT aa.assessment_id)::INTEGER AS total_assessments,
        AVG(aa.percentage)::NUMERIC(5,2) AS average_percentage,
        MAX(aa.percentage)::NUMERIC(5,2) AS highest_percentage,
        MIN(aa.percentage)::NUMERIC(5,2) AS lowest_percentage,
        COUNT(*) FILTER (WHERE aa.is_passed = true)::INTEGER AS passed_count,
        COUNT(*) FILTER (WHERE aa.is_passed = false)::INTEGER AS failed_count,
        COUNT(*) FILTER (WHERE aa.status = 'submitted')::INTEGER AS pending_review_count
      FROM assessment_attempts aa
      JOIN assessments a ON a.assessment_id = aa.assessment_id
      JOIN users u ON u.user_id = aa.user_id
      ${whereSql}
      `,
      params
    );

    const assessmentBreakdownResult = await db.query(
      `
      SELECT
        a.assessment_id,
        a.title,
        a.assessment_type,
        a.category,
        COUNT(*)::INTEGER AS total_attempts,
        COUNT(DISTINCT aa.user_id)::INTEGER AS unique_users,
        AVG(aa.percentage)::NUMERIC(5,2) AS average_percentage,
        COUNT(*) FILTER (WHERE aa.is_passed = true)::INTEGER AS passed_count,
        COUNT(*) FILTER (WHERE aa.is_passed = false)::INTEGER AS failed_count,
        COUNT(*) FILTER (WHERE aa.status = 'submitted')::INTEGER AS pending_review_count
      FROM assessment_attempts aa
      JOIN assessments a ON a.assessment_id = aa.assessment_id
      JOIN users u ON u.user_id = aa.user_id
      ${whereSql}
      GROUP BY a.assessment_id
      ORDER BY total_attempts DESC
      `,
      params
    );

    const userBreakdownResult = await db.query(
      `
      SELECT
        u.user_id,
        u.full_name,
        u.email,
        u.role_id,
        u.company_id,
        u.ship_id,
        c.company_name,
        s.ship_name,
        COUNT(*)::INTEGER AS total_attempts,
        AVG(aa.percentage)::NUMERIC(5,2) AS average_percentage,
        COUNT(*) FILTER (WHERE aa.is_passed = true)::INTEGER AS passed_count,
        COUNT(*) FILTER (WHERE aa.is_passed = false)::INTEGER AS failed_count,
        COUNT(*) FILTER (WHERE aa.status = 'submitted')::INTEGER AS pending_review_count
      FROM assessment_attempts aa
      JOIN assessments a ON a.assessment_id = aa.assessment_id
      JOIN users u ON u.user_id = aa.user_id
      LEFT JOIN company c ON c.company_id = u.company_id
      LEFT JOIN ships s ON s.ship_id = u.ship_id
      ${whereSql}
      GROUP BY u.user_id, c.company_name, s.ship_name
      ORDER BY total_attempts DESC
      `,
      params
    );

    return res.json({
      success: true,
      data: {
        overview: overviewResult.rows[0],
        assessment_breakdown: assessmentBreakdownResult.rows,
        user_breakdown: userBreakdownResult.rows,
      },
    });
  } catch (error) {
    console.error("Get analytics by role error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch analytics",
    });
  }
};

// ================= GET ASSESSMENT QUESTIONS =================

export const getAssessmentQuestions = async (req, res) => {
  try {
    const { assessmentId } = req.params;

    const allowed = await checkAssessmentScope(
      req,
      assessmentId,
      db,
      { includeGlobal: true }
    );

    if (!allowed) {
      return res.status(404).json({
        success: false,
        message: "Assessment not found",
      });
    }

    const assessmentResult = await db.query(
      `
      SELECT
        assessment_id,
        title,
        assessment_type,
        duration_minutes,
        instructions,
        randomize_questions
      FROM assessments
      WHERE assessment_id = $1
      AND is_deleted = false
      `,
      [assessmentId]
    );

    if (assessmentResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Assessment not found",
      });
    }

    const assessment = assessmentResult.rows[0];

    const questionsResult = await db.query(
      `
      SELECT
        question_id,
        question_text,
        question_type,
        marks,
        question_order,
        is_required
      FROM assessment_questions
      WHERE assessment_id = $1
      AND is_deleted = false
      ORDER BY question_order ASC
      `,
      [assessmentId]
    );

    const questions = [];

    for (const q of questionsResult.rows) {
      let options = [];

      if (MCQ_TYPES.includes(q.question_type)) {
        const optionsResult = await db.query(
          `
          SELECT
            option_id,
            option_text,
            option_order
          FROM assessment_options
          WHERE question_id = $1
          ORDER BY option_order ASC
          `,
          [q.question_id]
        );

        options = optionsResult.rows;
      }

      questions.push({
        ...q,
        options,
      });
    }

    return res.json({
      success: true,
      data: {
        assessment,
        questions,
      },
    });
  } catch (error) {
    console.error("Get assessment questions error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch questions",
    });
  }
};


//------------------------------------------------------


// ======================================================
// CHECK ASSESSMENT ACCESS
// ======================================================

const checkAssessmentAccess = async (
  req,
  assessmentId,
  client = db
) => {
  const roleId = getRoleId(req);

  const params = [assessmentId];

  let query = `
    SELECT
      a.assessment_id,
      a.title,
      a.assessment_type,
      a.randomize_questions,
      a.passing_percentage,
      a.total_marks,
      a.allow_multiple_attempts,
      a.max_attempts,
      a.is_published,
      a.duration_minutes,
      a.instructions
    FROM assessments a
    WHERE a.assessment_id = $1
      AND a.is_deleted = false
  `;

  if (roleId !== 1) {
    params.push(req.user.company_id);

    query += `
      AND (
        a.company_id = $${params.length}
        OR a.company_id IS NULL
      )
    `;

    if (roleId === 3 || roleId === 4) {
      params.push(req.user.ship_id);

      query += `
        AND (
          a.ship_id = $${params.length}
          OR a.ship_id IS NULL
        )
      `;
    }
  }

  const result = await client.query(query, params);

  return result.rows[0] || null;
};

// ======================================================
// START ASSESSMENT ATTEMPT
// ======================================================

export const startAssessmentAttempt = async (req, res) => {
  const client = await db.connect();

  try {
    const { assessmentId } = req.params;
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User authentication required",
      });
    }

    await client.query("BEGIN");
    const linkedAccess = await getLinkedAssessmentAccess(client, assessmentId, req.user);
    if (linkedAccess && (!linkedAccess.company_allowed || !linkedAccess.ship_allowed ||
      (![1, 2].includes(getRoleId(req)) && (!linkedAccess.entitled || linkedAccess.completion_status !== 'completed')))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Complete your assigned course before starting this assessment' });
    }

    // --------------------------------------------------
    // 1. GET ASSESSMENT
    // --------------------------------------------------

    const assessment = await checkAssessmentAccess(
      req,
      assessmentId,
      client
    );

    if (!assessment) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Assessment not found",
      });
    }

    if (!assessment.is_published) {
      await client.query("ROLLBACK");

      return res.status(403).json({
        success: false,
        message: "Assessment is not published",
      });
    }

    // --------------------------------------------------
    // 2. GET PREVIOUS ATTEMPT COUNT
    // --------------------------------------------------

    const previousAttemptsResult = await client.query(
      `
      SELECT COUNT(*)::INTEGER AS count
      FROM assessment_attempts
      WHERE assessment_id = $1
        AND user_id = $2
      `,
      [assessmentId, userId]
    );

    const attemptCount = Number(
      previousAttemptsResult.rows[0].count || 0
    );

    // --------------------------------------------------
    // 3. Preserve the count for attempt_number; attempts have no product limit.
    // --------------------------------------------------

    // --------------------------------------------------
    // 4. GET QUESTIONS
    // --------------------------------------------------
    // If randomize_questions = true:
    //     questions are shuffled once.
    //
    // If randomize_questions = false:
    //     original question_order is used.
    // --------------------------------------------------

    const questionsResult = await client.query(
      `
      SELECT
        question_id,
        question_order
      FROM assessment_questions
      WHERE assessment_id = $1
        AND is_deleted = false
      ${assessment.randomize_questions
        ? "ORDER BY RANDOM()"
        : "ORDER BY question_order ASC"
      }
      `,
      [assessmentId]
    );

    const questions = questionsResult.rows;

    if (questions.length === 0) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        success: false,
        message: "Assessment has no questions",
      });
    }

    // --------------------------------------------------
    // 5. CREATE NEW ATTEMPT
    // --------------------------------------------------

    const attemptResult = await client.query(
      `
      INSERT INTO assessment_attempts (
        assessment_id,
        user_id,
        status,
        total_questions,
        attempt_number
      )
      VALUES (
        $1,
        $2,
        'in_progress',
        $3,
        $4
      )
      RETURNING *
      `,
      [
        assessmentId,
        userId,
        questions.length,
        attemptCount + 1,
      ]
    );

    const attempt = attemptResult.rows[0];

    // --------------------------------------------------
    // 6. STORE QUESTION ORDER FOR THIS ATTEMPT
    // --------------------------------------------------

    const attemptQuestionValues = [];
    const attemptQuestionParams = [];

    let paramIndex = 1;

    for (let i = 0; i < questions.length; i++) {
      attemptQuestionParams.push(
        attempt.attempt_id,
        questions[i].question_id,
        i + 1
      );

      attemptQuestionValues.push(
        `($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2})`
      );

      paramIndex += 3;
    }

    await client.query(
      `
      INSERT INTO assessment_attempt_questions (
        attempt_id,
        question_id,
        question_order
      )
      VALUES ${attemptQuestionValues.join(", ")}
      `,
      attemptQuestionParams
    );

    // --------------------------------------------------
    // 7. COMMIT
    // --------------------------------------------------

    await client.query("COMMIT");

    // --------------------------------------------------
    // 8. RESPONSE
    // --------------------------------------------------

    return res.status(201).json({
      success: true,
      message: "Assessment attempt started successfully",
      data: {
        attempt_id: attempt.attempt_id,
        assessment_id: attempt.assessment_id,
        user_id: attempt.user_id,
        attempt_number: attempt.attempt_number,
        total_questions: attempt.total_questions,
        status: attempt.status,
      },
    });
  } catch (error) {
    await client.query("ROLLBACK");

    console.error(
      "Start assessment attempt error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        error.message ||
        "Failed to start assessment attempt",
    });
  } finally {
    client.release();
  }
};

// ======================================================
// GET QUESTIONS FOR ATTEMPT
// ======================================================

export const getAssessmentAttemptQuestions = async (
  req,
  res
) => {
  try {
    const { assessmentId, attemptId } = req.params;

    const userId = getUserId(req);
    const roleId = getRoleId(req);

    const params = [attemptId, assessmentId];

    let query = `
      SELECT
        aa.attempt_id,
        aa.assessment_id,
        aa.user_id,
        aa.status,
        aa.total_questions,
        aa.attempt_number,
        a.title,
        a.assessment_type,
        a.duration_minutes,
        a.instructions
      FROM assessment_attempts aa
      JOIN assessments a
        ON a.assessment_id = aa.assessment_id
      WHERE aa.attempt_id = $1
        AND aa.assessment_id = $2
        AND a.is_deleted = false
    `;

    if (roleId === 4) {
      params.push(userId);

      query += `
        AND aa.user_id = $${params.length}
      `;
    }

    const attemptResult = await db.query(
      query,
      params
    );

    if (attemptResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Assessment attempt not found",
      });
    }

    const attempt = attemptResult.rows[0];

    const questionsResult = await db.query(
      `
      SELECT
        aaq.question_order,
        aq.question_id,
        aq.question_text,
        aq.question_type,
        aq.marks,
        aq.is_required
      FROM assessment_attempt_questions aaq
      JOIN assessment_questions aq
        ON aq.question_id = aaq.question_id
      WHERE aaq.attempt_id = $1
        AND aq.assessment_id = $2
      ORDER BY aaq.question_order ASC
      `,
      [attemptId, assessmentId]
    );

    const questions = [];

    for (const question of questionsResult.rows) {
      let options = [];

      if (MCQ_TYPES.includes(question.question_type)) {
        const optionsResult = await db.query(
          `
          SELECT
            option_id,
            option_text,
            option_order
          FROM assessment_options
          WHERE question_id = $1
          ORDER BY option_order ASC
          `,
          [question.question_id]
        );

        options = optionsResult.rows;
      }

      questions.push({
        question_order: question.question_order,
        question_id: question.question_id,
        question_text: question.question_text,
        question_type: question.question_type,
        marks: question.marks,
        is_required: question.is_required,
        options,
      });
    }

    return res.json({
      success: true,
      data: {
        attempt,
        questions,
      },
    });
  } catch (error) {
    console.error(
      "Get assessment attempt questions error:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Failed to fetch assessment attempt questions",
    });
  }
};

// ======================================================
// CHECK AND SAVE ONE ANSWER
// ======================================================

export const checkAssessmentAttemptAnswer = async (
  req,
  res
) => {
  const client = await db.connect();

  try {
    const { assessmentId, attemptId } = req.params;

    const {
      question_id,
      selected_option_id,
      selected_option_ids,
      answer_text,
    } = req.body;

    const userId = getUserId(req);

    await client.query("BEGIN");

    const attemptResult = await client.query(
      `
      SELECT
        aa.*,
        a.assessment_type
      FROM assessment_attempts aa
      JOIN assessments a
        ON a.assessment_id = aa.assessment_id
      WHERE aa.attempt_id = $1
        AND aa.assessment_id = $2
        AND aa.user_id = $3
        AND aa.status = 'in_progress'
      `,
      [
        attemptId,
        assessmentId,
        userId,
      ]
    );

    if (attemptResult.rows.length === 0) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message:
          "Valid in-progress assessment attempt not found",
      });
    }

    const questionResult = await client.query(
      `
      SELECT aq.*
      FROM assessment_attempt_questions aaq
      JOIN assessment_questions aq
        ON aq.question_id = aaq.question_id
      WHERE aaq.attempt_id = $1
        AND aaq.question_id = $2
        AND aq.assessment_id = $3
      `,
      [
        attemptId,
        question_id,
        assessmentId,
      ]
    );

    if (questionResult.rows.length === 0) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        success: false,
        message:
          "Question does not belong to this assessment attempt",
      });
    }

    const question = questionResult.rows[0];

    let isCorrect = null;
    let marksAwarded = 0;

    let correctOptionId = null;
    let correctOptionText = null;

    let correctOptionIds = [];
    let correctOptions = [];

    // --------------------------------------------------
    // SINGLE MCQ
    // --------------------------------------------------

    if (question.question_type === "mcq_single") {
      if (!selected_option_id) {
        throw new Error(
          "selected_option_id is required"
        );
      }

      const selectedResult = await client.query(
        `
        SELECT
          option_id,
          option_text,
          is_correct
        FROM assessment_options
        WHERE option_id = $1
          AND question_id = $2
        `,
        [
          selected_option_id,
          question_id,
        ]
      );

      if (selectedResult.rows.length === 0) {
        throw new Error(
          "Invalid selected_option_id"
        );
      }

      const selectedOption =
        selectedResult.rows[0];

      isCorrect = selectedOption.is_correct;

      if (isCorrect) {
        marksAwarded = Number(question.marks);
      }

      const correctResult = await client.query(
        `
        SELECT
          option_id,
          option_text
        FROM assessment_options
        WHERE question_id = $1
          AND is_correct = true
        `,
        [question_id]
      );

      if (correctResult.rows.length > 0) {
        correctOptionId =
          correctResult.rows[0].option_id;

        correctOptionText =
          correctResult.rows[0].option_text;

        correctOptionIds = [
          String(correctOptionId)
        ];

        correctOptions = [
          {
            option_id: correctOptionId,
            option_text: correctOptionText
          }
        ];
      }
    }

    // --------------------------------------------------
    // MULTIPLE MCQ
    // --------------------------------------------------

    if (question.question_type === "mcq_multiple") {
      if (
        !Array.isArray(selected_option_ids) ||
        selected_option_ids.length === 0
      ) {
        throw new Error(
          "selected_option_ids is required"
        );
      }

      const optionsResult = await client.query(
        `
        SELECT
          option_id,
          option_text,
          is_correct
        FROM assessment_options
        WHERE question_id = $1
        `,
        [question_id]
      );

      const allOptions = optionsResult.rows;

      const validOptionIds = allOptions.map(
        (option) => String(option.option_id)
      );

      const submittedOptionIds =
        selected_option_ids.map(String);

      const hasInvalidOption =
        submittedOptionIds.some(
          (id) => !validOptionIds.includes(id)
        );

      if (hasInvalidOption) {
        throw new Error(
          "One or more selected options are invalid"
        );
      }

      const correctIds = allOptions
        .filter((option) => option.is_correct)
        .map((option) => String(option.option_id))
        .sort();

      const submittedIds = [
        ...submittedOptionIds,
      ].sort();

      isCorrect =
        correctIds.length === submittedIds.length &&
        correctIds.every(
          (id, index) => id === submittedIds[index]
        );

      if (isCorrect) {
        marksAwarded = Number(question.marks);
      }

      correctOptionIds = correctIds;

      correctOptions = allOptions
        .filter((option) => option.is_correct)
        .map((option) => ({
          option_id: option.option_id,
          option_text: option.option_text,
        }));
    }

    // --------------------------------------------------
    // SUBJECTIVE
    // --------------------------------------------------

    if (question.question_type === "subjective") {
      if (
        !answer_text ||
        !String(answer_text).trim()
      ) {
        throw new Error(
          "answer_text is required"
        );
      }

      isCorrect = null;
      marksAwarded = 0;
    }

    // --------------------------------------------------
    // SAVE ANSWER
    // --------------------------------------------------

    await client.query(
      `
      INSERT INTO assessment_answers (
        attempt_id,
        question_id,
        selected_option_id,
        selected_option_ids,
        answer_text,
        is_correct,
        marks_awarded,
        answered_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())

      ON CONFLICT (attempt_id, question_id)

      DO UPDATE SET
        selected_option_id =
          EXCLUDED.selected_option_id,

        selected_option_ids =
          EXCLUDED.selected_option_ids,

        answer_text =
          EXCLUDED.answer_text,

        is_correct =
          EXCLUDED.is_correct,

        marks_awarded =
          EXCLUDED.marks_awarded,

        answered_at =
          NOW()
      `,
      [
        attemptId,
        question_id,
        selected_option_id || null,
        Array.isArray(selected_option_ids)
          ? selected_option_ids
          : null,
        answer_text || null,
        isCorrect,
        marksAwarded,
      ]
    );

    await client.query("COMMIT");

    return res.json({
  success: true,
  data: {
    question_id,
    is_correct: isCorrect,
    marks_awarded: marksAwarded,
    correct_option_id: correctOptionId,
    correct_option_text: correctOptionText,
    correct_option_ids: correctOptionIds,
    correct_options: correctOptions,
    status: "evaluated",
  },
});
  } catch (error) {
    await client.query("ROLLBACK");

    console.error(
      "Check assessment attempt answer error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        error.message || "Failed to check answer",
    });
  } finally {
    client.release();
  }
};

// ======================================================
// SUBMIT ASSESSMENT ATTEMPT
// ======================================================

// export const submitAssessmentAttempt = async (
//   req,
//   res
// ) => {
//   const client = await db.connect();

//   try {
//     const { assessmentId, attemptId } = req.params;

//     const userId = getUserId(req);

//     await client.query("BEGIN");

//     const attemptResult = await client.query(
//       `
//       SELECT
//         aa.*,
//         a.passing_percentage,
//         a.total_marks,
//         a.assessment_type
//       FROM assessment_attempts aa
//       JOIN assessments a
//         ON a.assessment_id = aa.assessment_id
//       WHERE aa.attempt_id = $1
//         AND aa.assessment_id = $2
//         AND aa.user_id = $3
//         AND aa.status = 'in_progress'
//       `,
//       [
//         attemptId,
//         assessmentId,
//         userId,
//       ]
//     );

//     if (attemptResult.rows.length === 0) {
//       await client.query("ROLLBACK");

//       return res.status(404).json({
//         success: false,
//         message: "Valid in-progress attempt not found",
//       });
//     }

//     const attempt = attemptResult.rows[0];

//     const scoreResult = await client.query(
//       `
//       SELECT
//         COALESCE(
//           SUM(marks_awarded),
//           0
//         ) AS score_obtained,

//         COUNT(*) FILTER (
//           WHERE is_correct = true
//         ) AS correct_answers_count,

//         COUNT(*) FILTER (
//           WHERE is_correct IS NULL
//         ) AS pending_answers

//       FROM assessment_answers
//       WHERE attempt_id = $1
//       `,
//       [attemptId]
//     );

//     const scoreData = scoreResult.rows[0];

//     const scoreObtained = Number(
//       scoreData.score_obtained
//     );

//     const correctAnswersCount = Number(
//       scoreData.correct_answers_count
//     );

//     const pendingAnswers = Number(
//       scoreData.pending_answers
//     );

//     const percentage = calculatePercentage(
//       scoreObtained,
//       attempt.total_marks
//     );

//     const subjectivePendingReview =
//       pendingAnswers > 0;

//     const isPassed = subjectivePendingReview
//       ? null
//       : percentage >=
//       Number(attempt.passing_percentage);

//     const finalStatus =
//       subjectivePendingReview
//         ? "submitted"
//         : "evaluated";

//     const updatedAttempt = await client.query(
//       `
//       UPDATE assessment_attempts
//       SET
//         submitted_at = NOW(),
//         status = $1,
//         score_obtained = $2,
//         percentage = $3,
//         is_passed = $4,
//         correct_answers_count = $5,
//         subjective_pending_review = $6,
//         updated_at = NOW()
//       WHERE attempt_id = $7
//       RETURNING *
//       `,
//       [
//         finalStatus,
//         scoreObtained,
//         percentage,
//         isPassed,
//         correctAnswersCount,
//         subjectivePendingReview,
//         attemptId,
//       ]
//     );

//     await client.query("COMMIT");

//     return res.json({
//       success: true,
//       message: subjectivePendingReview
//         ? "Assessment submitted. Subjective answers are pending review."
//         : "Assessment submitted and evaluated successfully",
//       data: updatedAttempt.rows[0],
//     });
//   } catch (error) {
//     await client.query("ROLLBACK");

//     console.error(
//       "Submit assessment attempt error:",
//       error
//     );

//     return res.status(500).json({
//       success: false,
//       message:
//         error.message ||
//         "Failed to submit assessment",
//     });
//   } finally {
//     client.release();
//   }
// };
export const submitAssessmentAttempt = async (
  req,
  res
) => {
  const client = await db.connect();

  try {
    const { assessmentId, attemptId } = req.params;

    const userId = getUserId(req);

    await client.query("BEGIN");

    const attemptResult = await client.query(
      `
      SELECT
        aa.*,
        a.passing_percentage,
        a.total_marks,
        a.assessment_type
      FROM assessment_attempts aa
      JOIN assessments a
        ON a.assessment_id = aa.assessment_id
      WHERE aa.attempt_id = $1
        AND aa.assessment_id = $2
        AND aa.user_id = $3
        AND aa.status = 'in_progress'
      `,
      [
        attemptId,
        assessmentId,
        userId,
      ]
    );

    if (attemptResult.rows.length === 0) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Valid in-progress attempt not found",
      });
    }

    const attempt = attemptResult.rows[0];

    const scoreResult = await client.query(
      `
      SELECT
        COALESCE(
          SUM(marks_awarded),
          0
        ) AS score_obtained,

        COUNT(*) FILTER (
          WHERE is_correct = true
        ) AS correct_answers_count,

        COUNT(*) FILTER (
          WHERE is_correct IS NULL
        ) AS pending_answers

      FROM assessment_answers
      WHERE attempt_id = $1
      `,
      [attemptId]
    );

    const scoreData = scoreResult.rows[0];

    const scoreObtained = Number(
      scoreData.score_obtained
    );

    const correctAnswersCount = Number(
      scoreData.correct_answers_count
    );

    const pendingAnswers = Number(
      scoreData.pending_answers
    );

    const percentage = calculatePercentage(
      scoreObtained,
      attempt.total_marks
    );

    const subjectivePendingReview =
      pendingAnswers > 0;

    const isPassed = subjectivePendingReview
      ? null
      : percentage >=
        Number(attempt.passing_percentage);

    const finalStatus =
      subjectivePendingReview
        ? "submitted"
        : "evaluated";

    const updatedAttempt = await client.query(
      `
      UPDATE assessment_attempts
      SET
        submitted_at = NOW(),
        status = $1,
        score_obtained = $2,
        percentage = $3,
        is_passed = $4,
        correct_answers_count = $5,
        subjective_pending_review = $6,
        updated_at = NOW()
      WHERE attempt_id = $7
      RETURNING *
      `,
      [
        finalStatus,
        scoreObtained,
        percentage,
        isPassed,
        correctAnswersCount,
        subjectivePendingReview,
        attemptId,
      ]
    );

    // ==========================================
    // SEAMILES
    // Passed linked assessment = +0.5
    // ==========================================
    if (isPassed === true) {
      await awardAssessmentSeaMiles(
        client,
        userId,
        assessmentId
      );
    }

    await client.query("COMMIT");

    return res.json({
      success: true,
      message: subjectivePendingReview
        ? "Assessment submitted. Subjective answers are pending review."
        : "Assessment submitted and evaluated successfully",
      data: updatedAttempt.rows[0],
    });
  } catch (error) {
    await client.query("ROLLBACK");

    console.error(
      "Submit assessment attempt error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        error.message ||
        "Failed to submit assessment",
    });
  } finally {
    client.release();
  }
};
// ======================================================
// GET ASSESSMENT ATTEMPT RESULT
// ======================================================

export const getAssessmentAttemptResult = async (
  req,
  res
) => {
  try {
    const { attemptId } = req.params;

    const userId = getUserId(req);
    const roleId = getRoleId(req);

    const params = [attemptId];

    let query = `
      SELECT
        aa.*,
        a.title,
        a.assessment_type,
        a.passing_percentage,
        a.total_marks
      FROM assessment_attempts aa
      JOIN assessments a
        ON a.assessment_id = aa.assessment_id
      WHERE aa.attempt_id = $1
        AND a.is_deleted = false
    `;

    if (roleId === 4) {
      params.push(userId);

      query += `
        AND aa.user_id = $${params.length}
      `;
    }

    const attemptResult = await db.query(
      query,
      params
    );

    if (attemptResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Attempt result not found",
      });
    }

    if (roleId === 4 && attemptResult.rows[0].status === "in_progress") {
      return res.status(403).json({ success: false, message: "Results are available after submission" });
    }

    const answersResult = await db.query(
      `
      SELECT
        ans.answer_id,
        ans.attempt_id,
        ans.question_id,

        ans.selected_option_id,
        ans.selected_option_ids,
        ans.answer_text,
        ans.is_correct,
        ans.marks_awarded,
        ans.answered_at,

        aaq.question_order,

        q.question_text,
        q.question_type,
        q.marks,
        q.explanation,

        selected_opt.option_text
          AS selected_option_text,

        COALESCE(
          (
            SELECT json_agg(
              json_build_object(
                'option_id',
                correct_opt.option_id,
                'option_text',
                correct_opt.option_text
              )
              ORDER BY correct_opt.option_order
            )
            FROM assessment_options correct_opt
            WHERE correct_opt.question_id = q.question_id
              AND correct_opt.is_correct = true
          ),
          '[]'::json
        ) AS correct_options

      FROM assessment_answers ans

      JOIN assessment_questions q
        ON q.question_id = ans.question_id

      JOIN assessment_attempt_questions aaq
        ON aaq.attempt_id = ans.attempt_id
        AND aaq.question_id = ans.question_id

      LEFT JOIN assessment_options selected_opt
        ON selected_opt.option_id =
          ans.selected_option_id

      WHERE ans.attempt_id = $1

      ORDER BY aaq.question_order ASC
      `,
      [attemptId]
    );

    return res.json({
      success: true,
      data: {
        attempt: attemptResult.rows[0],
        answers: answersResult.rows,
      },
    });
  } catch (error) {
    console.error(
      "Get assessment attempt result error:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Failed to fetch attempt result",
    });
  }
};

// ================= CREATE COURSE-LINKED ASSESSMENT =================

export const createCourseAssessment = async (req, res) => {
  const client = await db.connect();

  try {
    const userId = getUserId(req);
    const roleId = getRoleId(req);

    const { courseId } = req.params;

    // =====================================================
    // 1. VALIDATE COURSE ID
    // =====================================================

    if (!courseId || !/^\d+$/.test(String(courseId))) {
      return res.status(400).json({
        success: false,
        message: "Valid courseId is required",
      });
    }

    const numericCourseId = Number(courseId);

    // =====================================================
    // 2. GET COURSE + VERIFY IT EXISTS
    // =====================================================

    const courseResult = await client.query(
      `
      SELECT
        id,
        title,
        company_id,
        ship_id
      FROM courses
      WHERE id = $1
        AND deleted_at IS NULL
      `,
      [numericCourseId]
    );

    if (courseResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Course not found",
      });
    }

    const course = courseResult.rows[0];

    // =====================================================
    // 3. CHECK USER ACCESS TO THIS COURSE
    // =====================================================

    if (roleId !== 1) {
      // Company must match
      if (
        course.company_id !== null &&
        String(course.company_id) !== String(req.user.company_id)
      ) {
        return res.status(403).json({
          success: false,
          message: "You do not have access to this course",
        });
      }

      // For ship-level users, ship must match
      if (
        (roleId === 3 || roleId === 4) &&
        course.ship_id !== null &&
        Number(course.ship_id) !== Number(req.user.ship_id)
      ) {
        return res.status(403).json({
          success: false,
          message: "You do not have access to this course",
        });
      }
    }

    // =====================================================
    // 4. GET ASSESSMENT DATA
    // =====================================================

    const {
      title,
      description,
      assessment_type,
      category,
      difficulty_level,
      passing_percentage,
      duration_minutes,
      instructions,
      is_published,
      allow_multiple_attempts,
      max_attempts,
      randomize_questions,
      show_result_immediately,
      questions = [],
    } = req.body;

    // =====================================================
    // 5. VALIDATE BASIC FIELDS
    // =====================================================

    if (!title || !assessment_type) {
      return res.status(400).json({
        success: false,
        message: "title and assessment_type are required",
      });
    }

    if (!ASSESSMENT_TYPES.includes(assessment_type)) {
      return res.status(400).json({
        success: false,
        message:
          "assessment_type must be mcq_single, mcq_multiple or subjective",
      });
    }

    if (!Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({
        success: false,
        message: "At least one question is required",
      });
    }

    // =====================================================
    // 6. VALIDATE QUESTIONS
    // =====================================================

    let totalMarks = 0;

    for (const q of questions) {
      totalMarks += Number(q.marks || 1);

      if (!ASSESSMENT_TYPES.includes(q.question_type)) {
        return res.status(400).json({
          success: false,
          message: "Invalid question_type",
        });
      }

      if (q.question_type !== assessment_type) {
        return res.status(400).json({
          success: false,
          message:
            "All question_type values must match assessment_type",
        });
      }

      if (MCQ_TYPES.includes(assessment_type)) {
        if (!Array.isArray(q.options) || q.options.length < 2) {
          return res.status(400).json({
            success: false,
            message: "MCQ questions must have at least 2 options",
          });
        }

        const correctCount = q.options.filter(
          (opt) => opt.is_correct === true
        ).length;

        if (
          assessment_type === "mcq_single" &&
          correctCount !== 1
        ) {
          return res.status(400).json({
            success: false,
            message:
              "mcq_single questions must have exactly one correct option",
          });
        }

        if (
          assessment_type === "mcq_multiple" &&
          correctCount < 1
        ) {
          return res.status(400).json({
            success: false,
            message:
              "mcq_multiple questions must have at least one correct option",
          });
        }
      }

      if (
        assessment_type === "subjective" &&
        q.options?.length
      ) {
        return res.status(400).json({
          success: false,
          message: "Subjective questions cannot have options",
        });
      }
    }

    // =====================================================
    // 7. BEGIN TRANSACTION
    // =====================================================

    await client.query("BEGIN");

    // =====================================================
    // 8. DETERMINE SCOPE FROM COURSE
    // =====================================================

    // IMPORTANT:
    // We take company_id / ship_id from the course itself.
    // The frontend cannot override them.

    const companyId = course.company_id || null;
    const shipId = course.ship_id || null;

    // =====================================================
    // 9. CREATE ASSESSMENT
    // =====================================================

    const assessmentResult = await client.query(
      `
      INSERT INTO assessments (
        title,
        description,
        assessment_type,
        category,
        difficulty_level,
        passing_percentage,
        duration_minutes,
        total_marks,
        instructions,
        is_published,
        allow_multiple_attempts,
        max_attempts,
        randomize_questions,
        show_result_immediately,
        training_id,
        company_id,
        ship_id,
        created_by,
        updated_by
      )
      VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
        $11,$12,$13,$14,$15,$16,$17,$18,$19
      )
      RETURNING *
      `,
      [
        title,
        description || null,
        assessment_type,
        category || null,
        difficulty_level || null,
        passing_percentage || 0,
        duration_minutes || null,
        totalMarks,
        instructions || null,

        normalizeBool(is_published, false),
        normalizeBool(allow_multiple_attempts, true),
        max_attempts || null,
        normalizeBool(randomize_questions, false),
        normalizeBool(show_result_immediately, true),

        // COURSE LINK
        numericCourseId,

        // INHERITED FROM COURSE
        companyId,
        shipId,

        userId,
        userId,
      ]
    );

    const assessment = assessmentResult.rows[0];

    // =====================================================
    // 10. CREATE QUESTIONS
    // =====================================================

    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];

      const questionResult = await client.query(
        `
        INSERT INTO assessment_questions (
          assessment_id,
          question_text,
          question_type,
          marks,
          question_order,
          explanation,
          is_required
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        RETURNING *
        `,
        [
          assessment.assessment_id,
          q.question_text,
          q.question_type,
          q.marks || 1,
          q.question_order || i + 1,
          q.explanation || null,
          q.is_required !== false,
        ]
      );

      const question = questionResult.rows[0];

      // ===================================================
      // 11. CREATE OPTIONS
      // ===================================================

      if (MCQ_TYPES.includes(assessment_type)) {
        for (let j = 0; j < q.options.length; j++) {
          const opt = q.options[j];

          await client.query(
            `
            INSERT INTO assessment_options (
              question_id,
              option_text,
              is_correct,
              option_order
            )
            VALUES ($1,$2,$3,$4)
            `,
            [
              question.question_id,
              opt.option_text,
              normalizeBool(opt.is_correct, false),
              opt.option_order || j + 1,
            ]
          );
        }
      }
    }

    // =====================================================
    // 12. COMMIT
    // =====================================================

    await client.query("COMMIT");

    // =====================================================
    // 13. RESPONSE
    // =====================================================

    return res.status(201).json({
      success: true,
      message: "Course-linked assessment created successfully",
      data: assessment,
    });
  } catch (error) {
    await client.query("ROLLBACK");

    console.error(
      "Create course assessment error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        error.message ||
        "Failed to create course-linked assessment",
    });
  } finally {
    client.release();
  }
};