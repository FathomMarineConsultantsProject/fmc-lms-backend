// src/controller/incidentsController.js
import { db } from "../db.js";
import validator from "validator";
import { generateIncidentDashboard } from "./aiController.js";

const ROLE_SUPERADMIN = 1;
const ROLE_ADMIN = 2;
const ROLE_SUBADMIN = 3;
const ROLE_CREW = 4;

const isUuid = (v) => validator.isUUID(v + "");

const getIncidentForTraining = async (incidentId, user) => {
    const { rows } = await db.query(
        `
        SELECT
            ir.*,

            EXISTS (
                SELECT 1
                FROM public.users u
                WHERE u.user_id = ir.reported_by_user_id
                  AND u.role_id = $2
            ) AS created_by_superadmin,

            ird.department,
            ird.direct_cause,
            ird.contributing_conditions,
            ird.immediate_correction,
            ird.capa_actions

        FROM public.incident_reports ir

        LEFT JOIN public.incident_report_details ird
            ON ird.incident_id = ir.incident_id

        WHERE ir.incident_id = $1
          AND ir.is_deleted IS NOT TRUE
        `,
        [incidentId, ROLE_SUPERADMIN]
    );

    if (!rows.length) {
        return {
            error: "Incident not found",
            status: 404,
        };
    }

    const incident = rows[0];

    if (!canAccessIncident(user, incident)) {
        return {
            error: "Forbidden: You do not have access to this incident",
            status: 403,
        };
    }

    return { incident };
};

const buildIncidentListQuery = (user) => {
  const roleId = Number(user.role_id);
  const companyId = user.company_id;

  // Superadmin can see every non-deleted incident.
  if (roleId === ROLE_SUPERADMIN) {
    return {
      text: `
        SELECT ir.*
        FROM incident_reports ir
        WHERE ir.is_deleted IS NOT TRUE
        ORDER BY ir.occurred_at DESC NULLS LAST, ir.created_at DESC
      `,
      values: [],
    };
  }

  // Other users see their company's incidents and
  // incidents created by a Superadmin.
  return {
    text: `
      SELECT ir.*
      FROM incident_reports ir
      WHERE ir.is_deleted IS NOT TRUE
        AND (
          ir.company_id = $1
          OR EXISTS (
            SELECT 1
            FROM users u
            WHERE u.user_id = ir.reported_by_user_id
              AND u.role_id = $2
          )
        )
      ORDER BY ir.occurred_at DESC NULLS LAST, ir.created_at DESC
    `,
    values: [companyId, ROLE_SUPERADMIN],
  };
};



const canAccessIncident = (user, incident) => {
  const roleId = Number(user?.role_id);

  if (roleId === ROLE_SUPERADMIN) {
    return true;
  }

  const belongsToCompany =
    user?.company_id != null &&
    incident?.company_id != null &&
    String(incident.company_id) === String(user.company_id);

  const createdBySuperadmin =
    incident?.created_by_superadmin === true;

  return belongsToCompany || createdBySuperadmin;
};


const canModifyIncident = (user, incident) => {
  const roleId = Number(user?.role_id);

  // Superadmin can edit every incident.
  if (roleId === ROLE_SUPERADMIN) {
    return true;
  }

  // Incidents created by Superadmin are restricted to Superadmin.
  if (incident?.created_by_superadmin === true) {
    return false;
  }

  // Only an Admin from the same company can edit
  // incidents created by company users.
  return (
    roleId === ROLE_ADMIN &&
    user?.company_id != null &&
    incident?.company_id != null &&
    String(user.company_id) === String(incident.company_id)
  );
};





export const getAllIncidents = async (req, res) => {
  try {
    const roleId = Number(req.user?.role_id);
    const companyId = req.user?.company_id || null;

    if (
      ![
        ROLE_SUPERADMIN,
        ROLE_ADMIN,
        ROLE_SUBADMIN,
        ROLE_CREW,
      ].includes(roleId)
    ) {
      return res.status(403).json({
        error: "Forbidden",
      });
    }

    const isSuperadmin = roleId === ROLE_SUPERADMIN;
    const isAdmin = roleId === ROLE_ADMIN;

    // =====================================================
    // 1. Retrieve incidents and applicable training mappings
    // =====================================================

    let queryText = `
      SELECT
        ir.*,

        EXISTS (
          SELECT 1
          FROM users u
          WHERE u.user_id = ir.reported_by_user_id
            AND u.role_id = $1
        ) AS created_by_superadmin,

        CASE
          WHEN ird.incident_id IS NULL THEN NULL
          ELSE to_jsonb(ird)
        END AS details,

        COALESCE(
          linked_training.training_mappings,
          '[]'::jsonb
        ) AS training_mappings

      FROM incident_reports ir

      LEFT JOIN incident_report_details ird
        ON ird.incident_id = ir.incident_id

      LEFT JOIN LATERAL (
        SELECT
          jsonb_agg(
            jsonb_build_object(
              'mapping_id', itm.mapping_id::text,
              'course_id', itm.course_id::text,
              'company_id', itm.company_id,
              'title', c.title,
              'department', c.department,
              'status', c.status,
              'content_mode', c.content_mode,
              'deleted_at', c.deleted_at,
              'valid_mapping', (
                c.company_id
                  IS NOT DISTINCT FROM itm.company_id
                AND c.ship_id IS NULL
              )
            )
          ) AS training_mappings

        FROM public.incident_training_mapping itm

        INNER JOIN public.courses c
          ON c.id = itm.course_id

        WHERE itm.incident_id = ir.incident_id

          AND (
            itm.company_id IS NULL
            OR itm.company_id = $2::uuid
          )

      ) linked_training ON TRUE

      WHERE ir.is_deleted IS NOT TRUE
    `;

    const queryValues = [
      ROLE_SUPERADMIN,
      isSuperadmin ? null : companyId,
    ];

    // =====================================================
    // 2. Preserve existing incident visibility
    // =====================================================

    // Superadmin sees all non-deleted incidents.
    // Other users see their company's incidents and
    // incidents created by a Superadmin.

    if (!isSuperadmin) {
      queryText += `
        AND (
          ir.company_id = $2::uuid

          OR EXISTS (
            SELECT 1
            FROM users u
            WHERE u.user_id = ir.reported_by_user_id
              AND u.role_id = $1
          )
        )
      `;
    }

    queryText += `
      ORDER BY
        ir.occurred_at DESC NULLS LAST,
        ir.created_at DESC
    `;

    const { rows } = await db.query(
      queryText,
      queryValues
    );

    // =====================================================
    // 3. Training helper functions
    // =====================================================

    const isTrainingStartable = (training) => {
      return Boolean(
        training &&
        training.valid_mapping &&
        !training.deleted_at
      );
    };

    const isTrainingEditable = (training) => {
      return Boolean(
        training &&
        training.valid_mapping &&
        training.status === "draft" &&
        !training.deleted_at
      );
    };

    const formatTraining = (training) => {
      if (!training || !training.valid_mapping) {
        return null;
      }

      const canManage =
        isSuperadmin ||
        (
          isAdmin &&
          training.company_id !== null &&
          String(training.company_id) ===
            String(companyId)
        );

      // Do not expose unavailable training details
      // to unauthorized users.
      if (
        !canManage &&
        !isTrainingStartable(training)
      ) {
        return null;
      }

      return {
        mapping_id: training.mapping_id,
        course_id: training.course_id,
        title: training.title,
        department: training.department,
        company_id: training.company_id,
        status: training.status,
        content_mode: training.content_mode,

        scope: training.company_id
          ? "company"
          : "global",

        is_deleted: Boolean(training.deleted_at),
      };
    };

    // =====================================================
    // 4. Prepare training status for every incident
    // =====================================================

    const incidents = rows.map((row) => {
      const {
        training_mappings,
        ...incident
      } = row;

      const trainings = Array.isArray(training_mappings)
        ? training_mappings
        : [];

      // ---------------------------------------------------
      // Global training
      // ---------------------------------------------------

      const globalTraining =
        trainings.find(
          (training) => training.company_id === null
        ) || null;

      // ---------------------------------------------------
      // Company-specific training
      // ---------------------------------------------------

      const companyTraining = isSuperadmin
        ? null
        : trainings.find(
            (training) =>
              training.company_id !== null &&
              String(training.company_id) ===
                String(companyId)
          ) || null;

      // ---------------------------------------------------
      // Company training takes priority over global
      // ---------------------------------------------------

      const activeTraining = isSuperadmin
        ? globalTraining
        : companyTraining || globalTraining;

      // ---------------------------------------------------
      // Creation permissions
      // ---------------------------------------------------

      const canCreateGlobalTraining =
        isSuperadmin && !globalTraining;

      const canCreateCompanyTraining =
        isAdmin &&
        !!companyId &&
        !companyTraining;

      // ---------------------------------------------------
      // Start training permission
      // ---------------------------------------------------

      const canStartTraining =
        isTrainingStartable(activeTraining);

      // ---------------------------------------------------
      // Continue editing draft training
      // ---------------------------------------------------

      const editableTraining = isSuperadmin
        ? globalTraining
        : isAdmin
          ? companyTraining
          : null;

      const canContinueEditing =
        isTrainingEditable(editableTraining);

      // ---------------------------------------------------
      // Return incident with training status
      // ---------------------------------------------------

      return {
        ...incident,

        training_status: {
          incident_id: incident.incident_id,

          global_training:
            formatTraining(globalTraining),

          company_training:
            formatTraining(companyTraining),

          active_training:
            formatTraining(activeTraining),

          has_global_training:
            Boolean(globalTraining),

          has_company_training:
            Boolean(companyTraining),

          actions: {
            can_create_global_training:
              canCreateGlobalTraining,

            can_create_company_training:
              canCreateCompanyTraining,

            can_start_training:
              canStartTraining,

            can_continue_editing:
              canContinueEditing,
          },
        },
      };
    });

    // Preserve existing array response.
    return res.status(200).json(incidents);

  } catch (error) {
    console.error("Error getting incidents:", error);

    return res.status(500).json({
      error: "Failed to fetch incidents",
    });
  }
};






export const getIncidentById = async (req, res) => {
  const incidentId = req.params.id;

  if (!isUuid(incidentId)) {
    return res.status(400).json({
      error: "incident_id must be a UUID",
    });
  }

  try {
    const { rows } = await db.query(
      `
      SELECT
        ir.*,
        EXISTS (
          SELECT 1
          FROM users u
          WHERE u.user_id = ir.reported_by_user_id
            AND u.role_id = $2
        ) AS created_by_superadmin,

        ird.incident_id AS details_incident_id,
        ird.vessel_name_snapshot,
        ird.asset_identifier,
        ird.flag_or_managing_company,
        ird.reporter_name_snapshot,
        ird.reporter_rank,
        ird.department,
        ird.event_utc_offset,
        ird.incident_categories,
        ird.event_chronology,
        ird.operating_conditions,
        ird.actual_impacts,
        ird.potential_impacts,
        ird.injury_classification,
        ird.operational_delay_hours,
        ird.actual_effects_description,
        ird.credible_worst_outcome,
        ird.master_notified_at,
        ird.stabilized_at,
        ird.ongoing_dangers,
        ird.emt_convened_status,
        ird.external_statements_review_status,
        ird.notifications,
        ird.evidence_items,
        ird.vdr_cctv_recording_window,
        ird.investigation_leads,
        ird.rca_method,
        ird.direct_cause,
        ird.contributing_conditions,
        ird.immediate_correction,
        ird.capa_actions,
        ird.pms_work_order_references,
        ird.purchase_requisition_references,
        ird.car_reference,
        ird.safety_meeting_at,
        ird.safety_meeting_minutes_reference,
        ird.fleet_bulletin_lms_training_reference,
        ird.master_approval,
        ird.safety_officer_approval,
        ird.vessel_manager_approval,
        ird.marine_manager_approval,
        ird.marine_standards_approval,
        ird.action_effectiveness_status,
        ird.fleet_learning_status,
        ird.closure_justification,
        ird.created_at AS details_created_at,
        ird.updated_at AS details_updated_at
      FROM incident_reports ir
      LEFT JOIN incident_report_details ird
        ON ird.incident_id = ir.incident_id
      WHERE ir.incident_id = $1
        AND ir.is_deleted IS NOT TRUE
      `,
      [incidentId, ROLE_SUPERADMIN]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        error: "Incident not found",
      });
    }

    const row = rows[0];

    // Option A: Superadmin sees all incidents.
    // Other users see their company's incidents or
    // incidents created by a Superadmin.
    if (!canAccessIncident(req.user, row)) {
      return res.status(403).json({
        error: "Forbidden",
      });
    }

    const {
      details_incident_id,
      vessel_name_snapshot,
      asset_identifier,
      flag_or_managing_company,
      reporter_name_snapshot,
      reporter_rank,
      department,
      event_utc_offset,
      incident_categories,
      event_chronology,
      operating_conditions,
      actual_impacts,
      potential_impacts,
      injury_classification,
      operational_delay_hours,
      actual_effects_description,
      credible_worst_outcome,
      master_notified_at,
      stabilized_at,
      ongoing_dangers,
      emt_convened_status,
      external_statements_review_status,
      notifications,
      evidence_items,
      vdr_cctv_recording_window,
      investigation_leads,
      rca_method,
      direct_cause,
      contributing_conditions,
      immediate_correction,
      capa_actions,
      pms_work_order_references,
      purchase_requisition_references,
      car_reference,
      safety_meeting_at,
      safety_meeting_minutes_reference,
      fleet_bulletin_lms_training_reference,
      master_approval,
      safety_officer_approval,
      vessel_manager_approval,
      marine_manager_approval,
      marine_standards_approval,
      action_effectiveness_status,
      fleet_learning_status,
      closure_justification,
      details_created_at,
      details_updated_at,
      created_by_superadmin,
      ...incident
    } = row;

    const details =
      details_incident_id == null
        ? null
        : {
          incident_id: details_incident_id,
          vessel_name_snapshot,
          asset_identifier,
          flag_or_managing_company,
          reporter_name_snapshot,
          reporter_rank,
          department,
          event_utc_offset,
          incident_categories,
          event_chronology,
          operating_conditions,
          actual_impacts,
          potential_impacts,
          injury_classification,
          operational_delay_hours,
          actual_effects_description,
          credible_worst_outcome,
          master_notified_at,
          stabilized_at,
          ongoing_dangers,
          emt_convened_status,
          external_statements_review_status,
          notifications,
          evidence_items,
          vdr_cctv_recording_window,
          investigation_leads,
          rca_method,
          direct_cause,
          contributing_conditions,
          immediate_correction,
          capa_actions,
          pms_work_order_references,
          purchase_requisition_references,
          car_reference,
          safety_meeting_at,
          safety_meeting_minutes_reference,
          fleet_bulletin_lms_training_reference,
          master_approval,
          safety_officer_approval,
          vessel_manager_approval,
          marine_manager_approval,
          marine_standards_approval,
          action_effectiveness_status,
          fleet_learning_status,
          closure_justification,
          created_at: details_created_at,
          updated_at: details_updated_at,
        };

    return res.status(200).json({
      ...incident,
      details,
    });
  } catch (error) {
    console.error("Error getting incident:", error);

    return res.status(500).json({
      error: "Failed to fetch incident",
    });
  }
};







export const createIncident = async (req, res) => {
  const {
    ship_id,
    visible_to_ship_only,
    title,
    description,
    incident_type,
    severity,
    priority,
    location_on_ship,
    immediate_action,
    root_cause,
    lesson_learned,
    corrective_action,
    preventive_action,
    status,
    occurred_at,
    reported_at,
    closed_at,
    reference_code,
    details = {},
  } = req.body ?? {};

  // Validate required fields.
  if (typeof title !== "string" || !title.trim()) {
    return res.status(400).json({ error: "title is required" });
  }

  if (typeof description !== "string" || !description.trim()) {
    return res.status(400).json({ error: "description is required" });
  }

  if (!occurred_at || Number.isNaN(Date.parse(occurred_at))) {
    return res.status(400).json({
      error: "occurred_at must be a valid date and time",
    });
  }

  // Ship ID is optional.
  const shipId =
    ship_id === undefined || ship_id === null || ship_id === ""
      ? null
      : Number(ship_id);

  if (
    shipId !== null &&
    (!Number.isInteger(shipId) || shipId <= 0)
  ) {
    return res.status(400).json({
      error: "ship_id must be a positive integer",
    });
  }

  if (
    !details ||
    typeof details !== "object" ||
    Array.isArray(details)
  ) {
    return res.status(400).json({
      error: "details must be an object",
    });
  }

  const {
    role_id,
    company_id: myCompanyId,
    ship_id: myShipId,
    user_id: myUserId,
  } = req.user ?? {};

  const roleId = Number(role_id);

  if (
    ![ROLE_SUPERADMIN, ROLE_ADMIN, ROLE_SUBADMIN, ROLE_CREW].includes(
      roleId
    ) ||
    myUserId == null
  ) {
    return res.status(401).json({
      error: "Invalid authenticated user",
    });
  }

  // Whitelist of supported incident detail columns.
  const detailColumns = [
    "vessel_name_snapshot",
    "asset_identifier",
    "flag_or_managing_company",
    "reporter_name_snapshot",
    "reporter_rank",
    "department",
    "event_utc_offset",
    "incident_categories",
    "event_chronology",
    "operating_conditions",
    "actual_impacts",
    "potential_impacts",
    "injury_classification",
    "operational_delay_hours",
    "actual_effects_description",
    "credible_worst_outcome",
    "master_notified_at",
    "stabilized_at",
    "ongoing_dangers",
    "emt_convened_status",
    "external_statements_review_status",
    "notifications",
    "evidence_items",
    "vdr_cctv_recording_window",
    "investigation_leads",
    "rca_method",
    "direct_cause",
    "contributing_conditions",
    "immediate_correction",
    "capa_actions",
    "pms_work_order_references",
    "purchase_requisition_references",
    "car_reference",
    "safety_meeting_at",
    "safety_meeting_minutes_reference",
    "fleet_bulletin_lms_training_reference",
    "master_approval",
    "safety_officer_approval",
    "vessel_manager_approval",
    "marine_manager_approval",
    "marine_standards_approval",
    "action_effectiveness_status",
    "fleet_learning_status",
    "closure_justification",
  ];

  const jsonbColumns = new Set([
    "incident_categories",
    "actual_impacts",
    "potential_impacts",
    "notifications",
    "evidence_items",
    "capa_actions",
  ]);

  // Reject unsupported fields.
  const unknownFields = Object.keys(details).filter(
    (key) => !detailColumns.includes(key)
  );

  if (unknownFields.length) {
    return res.status(400).json({
      error: "Unknown incident detail fields",
      fields: unknownFields,
    });
  }

  // Validate JSONB fields.
  for (const key of jsonbColumns) {
    const value = details[key];

    if (value == null) continue;

    if (key === "notifications") {
      // New format: { recipients: string[], notes: string }
      if (
        typeof value !== "object" ||
        Array.isArray(value)
      ) {
        return res.status(400).json({
          error:
            "notifications must be an object containing recipients and notes",
        });
      }

      if (
        !Array.isArray(value.recipients) ||
        !value.recipients.every(
          (recipient) => typeof recipient === "string"
        )
      ) {
        return res.status(400).json({
          error: "notifications.recipients must be an array of strings",
        });
      }

      if (typeof value.notes !== "string") {
        return res.status(400).json({
          error: "notifications.notes must be a string",
        });
      }
    } else if (!Array.isArray(value)) {
      return res.status(400).json({
        error: `${key} must be an array or null`,
      });
    }
  }

  if (
    details.vessel_name_snapshot != null &&
    typeof details.vessel_name_snapshot !== "string"
  ) {
    return res.status(400).json({
      error: "vessel_name_snapshot must be a string",
    });
  }

  const client = await db.connect();
  let transactionStarted = false;

  try {
    await client.query("BEGIN");
    transactionStarted = true;

    let incidentCompanyId = myCompanyId ?? null;

    // Validate selected ship and enforce role-based ship scope.
    if (shipId !== null) {
      const shipResult = await client.query(
        `SELECT ship_id, company_id
         FROM ships
         WHERE ship_id = $1`,
        [shipId]
      );

      if (!shipResult.rowCount) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return res.status(404).json({
          error: "Ship not found",
        });
      }

      const ship = shipResult.rows[0];

      if (
        roleId !== ROLE_SUPERADMIN &&
        String(ship.company_id) !== String(myCompanyId)
      ) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return res.status(403).json({
          error: "Forbidden: ship is outside your company",
        });
      }

      if (
        [ROLE_SUBADMIN, ROLE_CREW].includes(roleId) &&
        Number(shipId) !== Number(myShipId)
      ) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return res.status(403).json({
          error: "Forbidden: ship is outside your scope",
        });
      }

      incidentCompanyId = ship.company_id;
    }

    // Company association is mandatory for regular users,
    // but optional for Superadmin.
    if (
      incidentCompanyId == null &&
      roleId !== ROLE_SUPERADMIN
    ) {
      await client.query("ROLLBACK");
      transactionStarted = false;

      return res.status(400).json({
        error:
          "A company association is required. Select a registered ship or ensure your account has a company assigned.",
      });
    }

    // Insert the main incident.
    const incidentResult = await client.query(
      `INSERT INTO incident_reports (
        ship_id,
        company_id,
        reported_by_user_id,
        visible_to_ship_only,
        title,
        description,
        incident_type,
        severity,
        priority,
        location_on_ship,
        immediate_action,
        root_cause,
        lesson_learned,
        corrective_action,
        preventive_action,
        status,
        occurred_at,
        reported_at,
        closed_at,
        reference_code
      )
      VALUES (
        $1, $2, $3, COALESCE($4, true),
        $5, $6, $7, $8, $9, $10,
        $11, $12, $13, $14, $15,
        COALESCE($16, 'Reported'),
        $17, COALESCE($18, NOW()), $19, $20
      )
      RETURNING *`,
      [
        shipId,
        incidentCompanyId,
        myUserId,
        visible_to_ship_only ?? null,
        title.trim(),
        description.trim(),
        incident_type || null,
        severity || null,
        priority || null,
        location_on_ship || null,
        immediate_action || null,
        root_cause || null,
        lesson_learned || null,
        corrective_action || null,
        preventive_action || null,
        status || null,
        occurred_at,
        reported_at || null,
        closed_at || null,
        reference_code || null,
      ]
    );

    const incident = incidentResult.rows[0];

    // Insert only supplied detail fields.
    const providedColumns = detailColumns.filter(
      (column) => details[column] !== undefined
    );

    const insertColumns = ["incident_id", ...providedColumns];

    const insertValues = [
      incident.incident_id,
      ...providedColumns.map((column) => {
        const value = details[column];

        return jsonbColumns.has(column) && value !== null
          ? JSON.stringify(value)
          : value;
      }),
    ];

    const placeholders = insertColumns.map((column, index) => {
      const placeholder = `$${index + 1}`;

      return jsonbColumns.has(column)
        ? `${placeholder}::jsonb`
        : placeholder;
    });

    const detailsResult = await client.query(
      `INSERT INTO incident_report_details (
        ${insertColumns.join(", ")}
      )
      VALUES (${placeholders.join(", ")})
      RETURNING *`,
      insertValues
    );

    await client.query("COMMIT");
    transactionStarted = false;

    return res.status(201).json({
      message: "Incident created successfully",
      incident: {
        ...incident,
        details: detailsResult.rows[0],
      },
    });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error(
          "Incident creation rollback failed:",
          rollbackError
        );
      }
    }

    console.error("Error creating incident:", error);

    return res.status(500).json({
      error: "Failed to create incident",
    });
  } finally {
    client.release();
  }
};







export const updateIncident = async (req, res) => {
  const incidentId = req.params.id;

  if (!isUuid(incidentId)) {
    return res.status(400).json({
      error: "incident_id must be a UUID",
    });
  }

  const client = await db.connect();
  let transactionStarted = false;

  try {
    await client.query("BEGIN");
    transactionStarted = true;

    // Fetch and lock the incident, including its creator's role.
    const { rows } = await client.query(
      `
        SELECT
          ir.*,
          EXISTS (
            SELECT 1
            FROM users u
            WHERE u.user_id = ir.reported_by_user_id
              AND u.role_id = $2
          ) AS created_by_superadmin
        FROM incident_reports ir
        WHERE ir.incident_id = $1
          AND ir.is_deleted IS NOT TRUE
        FOR UPDATE OF ir
      `,
      [incidentId, ROLE_SUPERADMIN]
    );

    if (rows.length === 0) {
      await client.query("ROLLBACK");
      transactionStarted = false;

      return res.status(404).json({
        error: "Incident not found",
      });
    }

    const currentIncident = rows[0];

    // Superadmin can edit all incidents.
    // Only same-company Admins can edit company-user-created incidents.
    if (!canModifyIncident(req.user, currentIncident)) {
      await client.query("ROLLBACK");
      transactionStarted = false;

      return res.status(403).json({
        error: "You are not authorized to update this incident.",
      });
    }

    const body = req.body ?? {};

    const hasField = (field) =>
      Object.prototype.hasOwnProperty.call(body, field);

    // Validate main incident fields.
    const incidentColumns = [
      "visible_to_ship_only",
      "title",
      "description",
      "incident_type",
      "severity",
      "priority",
      "location_on_ship",
      "immediate_action",
      "root_cause",
      "lesson_learned",
      "corrective_action",
      "preventive_action",
      "status",
      "occurred_at",
      "reported_at",
      "closed_at",
      "reference_code",
    ];

    const incidentUpdates = incidentColumns.filter(hasField);

    if (
      hasField("title") &&
      (typeof body.title !== "string" || !body.title.trim())
    ) {
      await client.query("ROLLBACK");
      transactionStarted = false;

      return res.status(400).json({
        error: "title must be a non-empty string",
      });
    }

    if (
      hasField("description") &&
      (typeof body.description !== "string" ||
        !body.description.trim())
    ) {
      await client.query("ROLLBACK");
      transactionStarted = false;

      return res.status(400).json({
        error: "description must be a non-empty string",
      });
    }

    if (
      hasField("occurred_at") &&
      (!body.occurred_at ||
        Number.isNaN(Date.parse(body.occurred_at)))
    ) {
      await client.query("ROLLBACK");
      transactionStarted = false;

      return res.status(400).json({
        error: "occurred_at must be a valid date and time",
      });
    }

    // Validate ship_id only when supplied.
    let shipId = currentIncident.ship_id;
    let companyId = currentIncident.company_id;

    const roleId = Number(req.user?.role_id);

    if (hasField("ship_id")) {
      const suppliedShipId = body.ship_id;

      if (
        suppliedShipId !== null &&
        suppliedShipId !== "" &&
        (!Number.isInteger(Number(suppliedShipId)) ||
          Number(suppliedShipId) <= 0)
      ) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return res.status(400).json({
          error: "ship_id must be a positive integer or null",
        });
      }

      shipId =
        suppliedShipId === null || suppliedShipId === ""
          ? null
          : Number(suppliedShipId);

      if (shipId !== null) {
        const { rows: shipRows } = await client.query(
          `
            SELECT ship_id, company_id
            FROM ships
            WHERE ship_id = $1
          `,
          [shipId]
        );

        if (shipRows.length === 0) {
          await client.query("ROLLBACK");
          transactionStarted = false;

          return res.status(400).json({
            error: "Invalid ship_id. Ship not found.",
          });
        }

        const ship = shipRows[0];

        // Company users cannot select another company's ship.
        if (
          roleId !== ROLE_SUPERADMIN &&
          String(ship.company_id) !== String(req.user?.company_id)
        ) {
          await client.query("ROLLBACK");
          transactionStarted = false;

          return res.status(403).json({
            error: "You cannot assign a ship from another company.",
          });
        }

        // Subadmins and Crew must use their assigned ship.
        if (
          [ROLE_SUBADMIN, ROLE_CREW].includes(roleId) &&
          Number(ship.ship_id) !== Number(req.user?.ship_id)
        ) {
          await client.query("ROLLBACK");
          transactionStarted = false;

          return res.status(403).json({
            error: "Forbidden: ship is outside your scope",
          });
        }

        companyId = ship.company_id;
      }
    }

    // Company users cannot move incidents outside their company.
    if (
      roleId !== ROLE_SUPERADMIN &&
      String(companyId) !== String(req.user?.company_id)
    ) {
      await client.query("ROLLBACK");
      transactionStarted = false;

      return res.status(403).json({
        error: "You cannot update an incident belonging to another company.",
      });
    }

    // Update the main incident table.
    const mainValues = [incidentId];
    const mainSetClauses = [];

    for (const column of incidentUpdates) {
      let value = body[column];

      if (column === "title" || column === "description") {
        value = value.trim();
      }

      mainValues.push(value);

      mainSetClauses.push(
        `${column} = $${mainValues.length}`
      );
    }

    // Ship and company are updated together when ship_id is supplied.
    if (hasField("ship_id")) {
      mainValues.push(shipId);
      mainSetClauses.push(
        `ship_id = $${mainValues.length}`
      );

      mainValues.push(companyId);
      mainSetClauses.push(
        `company_id = $${mainValues.length}`
      );
    }

    if (mainSetClauses.length > 0) {
      mainSetClauses.push("updated_at = NOW()");

      await client.query(
        `
          UPDATE incident_reports
          SET ${mainSetClauses.join(", ")}
          WHERE incident_id = $1
            AND is_deleted IS NOT TRUE
        `,
        mainValues
      );
    }

    // Whitelist of supported incident detail columns.
    const detailColumns = [
      "vessel_name_snapshot",
      "asset_identifier",
      "flag_or_managing_company",
      "reporter_name_snapshot",
      "reporter_rank",
      "department",
      "event_utc_offset",
      "incident_categories",
      "event_chronology",
      "operating_conditions",
      "actual_impacts",
      "potential_impacts",
      "injury_classification",
      "operational_delay_hours",
      "actual_effects_description",
      "credible_worst_outcome",
      "master_notified_at",
      "stabilized_at",
      "ongoing_dangers",
      "emt_convened_status",
      "external_statements_review_status",
      "notifications",
      "evidence_items",
      "vdr_cctv_recording_window",
      "investigation_leads",
      "rca_method",
      "direct_cause",
      "contributing_conditions",
      "immediate_correction",
      "capa_actions",
      "pms_work_order_references",
      "purchase_requisition_references",
      "car_reference",
      "safety_meeting_at",
      "safety_meeting_minutes_reference",
      "fleet_bulletin_lms_training_reference",
      "master_approval",
      "safety_officer_approval",
      "vessel_manager_approval",
      "marine_manager_approval",
      "marine_standards_approval",
      "action_effectiveness_status",
      "fleet_learning_status",
      "closure_justification",
    ];

    const jsonbColumns = new Set([
      "incident_categories",
      "actual_impacts",
      "potential_impacts",
      "notifications",
      "evidence_items",
      "capa_actions",
    ]);

    if (hasField("details")) {
      const { details } = body;

      if (
        details === null ||
        typeof details !== "object" ||
        Array.isArray(details)
      ) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return res.status(400).json({
          error: "details must be an object",
        });
      }

      const invalidKeys = Object.keys(details).filter(
        (key) => !detailColumns.includes(key)
      );

      if (invalidKeys.length > 0) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return res.status(400).json({
          error: "Invalid incident detail fields",
          invalid_fields: invalidKeys,
        });
      }

      // Validate JSONB fields.
      // notifications is an object; all other JSONB fields are arrays.
      for (const key of jsonbColumns) {
        const value = details[key];

        // Allow null and skip fields that were not supplied.
        if (value === undefined || value === null) {
          continue;
        }

        if (key === "notifications") {
          if (
            typeof value !== "object" ||
            Array.isArray(value)
          ) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(400).json({
              error:
                "notifications must be an object containing recipients and notes",
            });
          }

          if (
            !Array.isArray(value.recipients) ||
            !value.recipients.every(
              (recipient) => typeof recipient === "string"
            )
          ) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(400).json({
              error:
                "notifications.recipients must be an array of strings",
            });
          }

          if (typeof value.notes !== "string") {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(400).json({
              error: "notifications.notes must be a string",
            });
          }

          continue;
        }

        // All other JSONB columns must remain arrays.
        if (!Array.isArray(value)) {
          await client.query("ROLLBACK");
          transactionStarted = false;

          return res.status(400).json({
            error: `${key} must be an array or null`,
          });
        }
      }

      if (
        details.vessel_name_snapshot !== undefined &&
        details.vessel_name_snapshot !== null &&
        typeof details.vessel_name_snapshot !== "string"
      ) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return res.status(400).json({
          error: "vessel_name_snapshot must be a string or null",
        });
      }

      const providedColumns = Object.keys(details);

      if (providedColumns.length > 0) {
        const detailValues = [incidentId];

        const detailSetClauses = providedColumns.map((column) => {
          let value = details[column];

          if (jsonbColumns.has(column)) {
            value = value === null ? null : JSON.stringify(value);
          }

          detailValues.push(value);

          const placeholder = `$${detailValues.length}`;

          return jsonbColumns.has(column)
            ? `${column} = ${placeholder}::jsonb`
            : `${column} = ${placeholder}`;
        });

        detailSetClauses.push("updated_at = NOW()");

        const { rowCount } = await client.query(
          `
            UPDATE incident_report_details
            SET ${detailSetClauses.join(", ")}
            WHERE incident_id = $1
          `,
          detailValues
        );

        if (rowCount === 0) {
          await client.query("ROLLBACK");
          transactionStarted = false;

          return res.status(404).json({
            error: "Incident details not found",
          });
        }
      }
    }

    await client.query("COMMIT");
    transactionStarted = false;

    // Return the updated incident with nested details.
    const { rows: responseRows } = await db.query(
      `
        SELECT
          ir.*,
          CASE
            WHEN d.incident_id IS NULL THEN NULL
            ELSE to_jsonb(d)
          END AS details
        FROM incident_reports ir
        LEFT JOIN incident_report_details d
          ON d.incident_id = ir.incident_id
        WHERE ir.incident_id = $1
          AND ir.is_deleted IS NOT TRUE
      `,
      [incidentId]
    );

    if (responseRows.length === 0) {
      return res.status(404).json({
        error: "Incident not found after update",
      });
    }

    const incident = responseRows[0];
    delete incident.created_by_superadmin;

    return res.status(200).json({
      message: "Incident updated successfully",
      incident,
    });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error(
          "Incident update rollback failed:",
          rollbackError
        );
      }
    }

    console.error("Error updating incident:", error);

    return res.status(500).json({
      error: "Failed to update incident",
    });
  } finally {
    client.release();
  }
};




export const deleteIncident = async (req, res) => {
  if (Number(req.user?.role_id) !== ROLE_SUPERADMIN) {
    return res.status(403).json({
      error: "Only Superadmin can delete incidents.",
    });
  }

  const incidentId = req.params.id;

  if (!isUuid(incidentId)) {
    return res.status(400).json({
      error: "incident_id must be a UUID",
    });
  }

  try {
    const { rows } = await db.query(
      `
        UPDATE incident_reports
        SET is_deleted = TRUE,
            updated_at = NOW()
        WHERE incident_id = $1
          AND is_deleted IS NOT TRUE
        RETURNING incident_id
      `,
      [incidentId]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        error: "Incident not found",
      });
    }

    return res.status(200).json({
      message: "Incident deleted successfully",
      incident_id: rows[0].incident_id,
    });
  } catch (error) {
    console.error("Error deleting incident:", error);

    return res.status(500).json({
      error: "Failed to delete incident",
    });
  }
};





//new incident training


export const getRequestedTrainings = async (req, res) => {
    const {
        company_id,
        ship_id,
    } = req.user;

    const roleId = Number(req.user?.role_id);

    try {
        let queryText = `
            SELECT
                itr.id AS request_id,
                itr.incident_id,

                ir.reference_code,
                ir.title,
                ir.description,
                ir.severity,
                ir.incident_type,
                ir.status AS incident_status,

                ir.company_id AS incident_company_id,
                ir.ship_id,

                itr.requested_by,
                itr.requested_by_name,
                itr.requested_by_username,
                itr.company_id AS requester_company_id,
                itr.role_id,

                itr.training_formats,
                itr.status AS training_request_status,
                itr.requested_at,

                itr.created_at,
                itr.updated_at

            FROM incident_training_requests itr

            INNER JOIN incident_reports ir
                ON ir.incident_id = itr.incident_id

            WHERE ir.is_deleted IS NOT TRUE
        `;

        const queryValues = [];

        if (roleId === ROLE_SUPERADMIN) {
            // Superadmin can view all training requests.
        } else if (roleId === ROLE_ADMIN) {
            // Admin can view requests for their company's incidents.
            if (!company_id) {
                return res.status(403).json({
                    error: "No company assigned to this user",
                });
            }

            queryValues.push(company_id);

            queryText += `
                AND ir.company_id = $${queryValues.length}
            `;

        } else if (
            roleId === ROLE_SUBADMIN ||
            roleId === ROLE_CREW
        ) {
            // Preserve existing company and ship visibility.
            if (!company_id || !ship_id) {
                return res.status(403).json({
                    error: "Company or ship not assigned",
                });
            }

            queryValues.push(company_id, ship_id);

            queryText += `
                AND ir.company_id = $${queryValues.length - 1}
                AND ir.ship_id = $${queryValues.length}
            `;

        } else {
            return res.status(403).json({
                error: "Forbidden",
            });
        }

        queryText += `
            ORDER BY itr.requested_at DESC
        `;

        const { rows } = await db.query(queryText, queryValues);

        return res.status(200).json({
            success: true,
            count: rows.length,
            data: rows,
        });

    } catch (error) {
        console.error("Error fetching requested trainings:", error);

        return res.status(500).json({
            error: "Failed to fetch requested trainings",
        });
    }
};




export const getRecentTrainingRequestCount = async (req, res) => {
  const { company_id, ship_id } = req.user;
  const roleId = Number(req.user?.role_id);

  try {
    let queryText = `
      SELECT COUNT(*)::int AS count
      FROM incident_reports
      WHERE is_deleted IS NOT TRUE
        AND training_requested = TRUE
        AND training_requested_at >= NOW() - INTERVAL '7 days'
    `;

    const queryValues = [];

    if (roleId === ROLE_SUPERADMIN) {
      // Superadmin can count all training requests.
    } else if (roleId === ROLE_ADMIN) {
      queryValues.push(company_id);
      queryText += ` AND company_id = $${queryValues.length}`;
    } else if (
      roleId === ROLE_SUBADMIN ||
      roleId === ROLE_CREW
    ) {
      queryValues.push(company_id, ship_id);
      queryText += `
        AND company_id = $${queryValues.length - 1}
        AND ship_id = $${queryValues.length}
      `;
    } else {
      return res.status(403).json({ error: "Forbidden" });
    }

    const { rows } = await db.query(queryText, queryValues);

    return res.status(200).json({
      count: rows[0].count,
    });
  } catch (error) {
    console.error("Error fetching recent training request count:", error);
    return res.status(500).json({
      error: "Failed to fetch count",
    });
  }
};






export const requestIncidentTraining = async (req, res) => {
    const incidentId = req.params.id;
    const { training_formats } = req.body ?? {};

    const user = req.user;
    const roleId = Number(user?.role_id);
    const requestedBy = Number(user?.user_id);

    const allowedFormats = ["2D", "3D", "Immersive"];

    // Validate incident UUID
    if (!isUuid(incidentId)) {
        return res.status(400).json({
            error: "incident_id must be a UUID",
        });
    }

    // Validate authenticated user
    if (!Number.isInteger(requestedBy) || requestedBy <= 0) {
        return res.status(401).json({
            error: "Unable to identify the authenticated user",
        });
    }

    // Only Superadmin and Admin can request training
    if (![ROLE_SUPERADMIN, ROLE_ADMIN].includes(roleId)) {
        return res.status(403).json({
            error: "Only Superadmin and Admin can request training",
        });
    }

    // Validate selected training formats
    if (
        !Array.isArray(training_formats) ||
        training_formats.length === 0 ||
        !training_formats.every(
            (format) =>
                typeof format === "string" &&
                allowedFormats.includes(format)
        ) ||
        new Set(training_formats).size !== training_formats.length
    ) {
        return res.status(400).json({
            error: "Select at least one valid training format: 2D, 3D or Immersive",
        });
    }

    const client = await db.connect();

    let transactionStarted = false;

    try {
        await client.query("BEGIN");
        transactionStarted = true;

        // Fetch requester details from users table
        const { rows: userRows } = await client.query(
            `
            SELECT
                user_id,
                full_name,
                username,
                company_id,
                role_id
            FROM users
            WHERE user_id = $1
            `,
            [requestedBy]
        );

        if (userRows.length === 0) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(401).json({
                error: "Authenticated user not found",
            });
        }

        const requester = userRows[0];

        const requestedByName =
            requester.full_name ||
            requester.username ||
            `User ${requester.user_id}`;

        const requestedByUsername = requester.username || null;

        // Superadmin may have NULL company_id
        const companyId = requester.company_id || null;

        const requesterRoleId = Number(requester.role_id);

        // Verify current role from database as well
        if (
            ![ROLE_SUPERADMIN, ROLE_ADMIN].includes(requesterRoleId)
        ) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(403).json({
                error: "Only Superadmin and Admin can request training",
            });
        }

        // Find and lock the incident
        const { rows: incidentRows } = await client.query(
            `
            SELECT *
            FROM incident_reports
            WHERE incident_id = $1
              AND is_deleted IS NOT TRUE
            FOR UPDATE
            `,
            [incidentId]
        );

        if (incidentRows.length === 0) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(404).json({
                error: "Incident not found",
            });
        }

        const incident = incidentRows[0];

        // Verify that the requester can access this incident
        if (!canAccessIncident(user, incident)) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(403).json({
                error: "Forbidden: You do not have access to this incident",
            });
        }

        // Create a separate training request record
        const { rows: requestRows } = await client.query(
            `
            INSERT INTO incident_training_requests (
                incident_id,
                requested_by,
                requested_by_name,
                requested_by_username,
                company_id,
                role_id,
                training_formats,
                status
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'Pending')
            RETURNING *
            `,
            [
                incidentId,
                requester.user_id,
                requestedByName,
                requestedByUsername,
                companyId,
                requesterRoleId,
                JSON.stringify(training_formats),
            ]
        );

        // Update summary fields in the incident table
        await client.query(
            `
            UPDATE incident_reports
            SET
                training_requested = TRUE,
                training_requested_at = NOW(),
                updated_at = NOW()
            WHERE incident_id = $1
            `,
            [incidentId]
        );

        await client.query("COMMIT");
        transactionStarted = false;

        return res.status(201).json({
            success: true,
            message: "Training requested successfully",
            training_request: requestRows[0],
        });

    } catch (error) {
        if (transactionStarted) {
            await client.query("ROLLBACK");
        }

        console.error("Error requesting training:", error);

        return res.status(500).json({
            error: "Failed to request training",
        });

    } finally {
        client.release();
    }
};




//ai
export const generateDashboard = async (req, res) => {

  const roleId = req.user?.role_id;
  if (roleId !== 1 && roleId !== 2) {
    return res.status(403).json({
      error: 'Access denied. Only Admins and Superadmins can regenerate AI analytics.'
    })
  }
  const { incident_id } = req.params;

  try {
    // Fetch ALL mandatory fields from the form/database
    const fetchQuery = `
      SELECT 
        title, 
        incident_type, 
        severity, 
        priority, 
        location_on_ship, 
        ship_id, 
        occurred_at, 
        description 
      FROM incident_reports 
      WHERE incident_id = $1
    `;

    const fetchResult = await db.query(fetchQuery, [incident_id]);

    if (fetchResult.rows.length === 0) {
      return res.status(404).json({ error: 'Incident not found' })
    }

    const incidentData = fetchResult.rows[0];

    //validation to check description is not empty
    if (!incidentData.description || incidentData.description.trim() === '') {
      return res.status(400).json({ error: "Description is required to generate analysis" });
    }

    //passing object to gemini api
    const aiDashboardData = await generateIncidentDashboard(incidentData);

    //save the ai content in the JSONB column
    const updateQuery = `
      UPDATE incident_reports
      SET
        ai_dashboard_data = $1,
        updated_at = CURRENT_TIMESTAMP
      WHERE incident_id = $2
      RETURNING ai_dashboard_data, updated_at;
    `;

    const updateResult = await db.query(updateQuery, [aiDashboardData, incident_id]);

    return res.status(200).json({
      message: 'Dashboard regenerated successfully',
      data: updateResult.rows[0].ai_dashboard_data,
      last_updated: updateResult.rows[0].updated_at
    });
  } catch (error) {
    console.error('Error generating AI dashboard:', error);
    return res.status(500).json({ error: 'Failed to process AI dashboard generation.' });

  }
}


export const getIncidentTraining = async (req, res) => {
    const incidentId = req.params.id;

    const user = req.user;
    const roleId = Number(user?.role_id);
    const companyId = user?.company_id || null;

    if (
        !user?.user_id ||
        ![
            ROLE_SUPERADMIN,
            ROLE_ADMIN,
            ROLE_SUBADMIN,
            ROLE_CREW,
        ].includes(roleId)
    ) {
        return res.status(401).json({
            error: "Invalid authenticated user",
        });
    }

    if (!isUuid(incidentId)) {
        return res.status(400).json({
            error: "incident_id must be a UUID",
        });
    }

    try {
        // Validate incident and access permissions.
        const incidentResult = await getIncidentForTraining(
            incidentId,
            user
        );

        if (incidentResult.error) {
            return res.status(incidentResult.status).json({
                error: incidentResult.error,
            });
        }

        const isSuperadmin = roleId === ROLE_SUPERADMIN;
        const isAdmin = roleId === ROLE_ADMIN;

        // Retrieve global and current company training.
        const { rows } = await db.query(
            `
            SELECT
                itm.mapping_id,
                itm.incident_id,
                itm.course_id,
                itm.company_id,
                itm.created_by,
                itm.created_at,

                c.title,
                c.description,
                c.department,
                c.status,
                c.content_mode,
                c.deleted_at,

                (
                    c.company_id
                        IS NOT DISTINCT FROM itm.company_id
                    AND c.ship_id IS NULL
                ) AS valid_mapping

            FROM public.incident_training_mapping itm

            INNER JOIN public.courses c
                ON c.id = itm.course_id

            WHERE itm.incident_id = $1
              AND (
                  itm.company_id IS NULL
                  OR itm.company_id = $2::uuid
              )
            `,
            [
                incidentId,
                isSuperadmin ? null : companyId,
            ]
        );

        // Identify global training.
        const globalTraining =
            rows.find(
                (training) => training.company_id === null
            ) || null;

        // Identify company-specific training.
        const companyTraining = isSuperadmin
            ? null
            : rows.find(
                (training) =>
                    training.company_id !== null &&
                    String(training.company_id) ===
                    String(companyId)
            ) || null;

        // Company-specific training takes priority.
        const activeTraining = isSuperadmin
            ? globalTraining
            : companyTraining || globalTraining;

        // Only published, non-deleted training can be started.
        const isStartable = (training) =>
            Boolean(
                training &&
                training.valid_mapping &&
                !training.deleted_at
            );

        const canStartTraining =
            isStartable(activeTraining);

        // Training creation permissions.
        const canCreateGlobalTraining =
            isSuperadmin && !globalTraining;

        const canCreateCompanyTraining =
            isAdmin &&
            !!companyId &&
            !companyTraining;

        // Identify editable training.
        const editableTraining = isSuperadmin
            ? globalTraining
            : isAdmin
                ? companyTraining
                : null;

        const canContinueEditing = Boolean(
            editableTraining &&
            editableTraining.valid_mapping &&
            editableTraining.status === "draft" &&
            !editableTraining.deleted_at
        );

        // Format training information without exposing
        // unpublished training to unauthorized users.
        const formatTraining = (training) => {
            if (!training || !training.valid_mapping) {
                return null;
            }

            const canManage =
                isSuperadmin ||
                (
                    isAdmin &&
                    training.company_id !== null &&
                    String(training.company_id) ===
                    String(companyId)
                );

            if (!canManage && !isStartable(training)) {
                return null;
            }

            return {
                mapping_id: training.mapping_id,
                course_id: training.course_id,
                title: training.title,
                department: training.department,
                company_id: training.company_id,
                status: training.status,
                scope: training.company_id
                    ? "company"
                    : "global",
                is_deleted: Boolean(training.deleted_at),
            };
        };

        return res.status(200).json({
            success: true,

            data: {
                incident_id: incidentId,

                global_training:
                    formatTraining(globalTraining),

                company_training:
                    formatTraining(companyTraining),

                active_training:
                    formatTraining(activeTraining),

                has_global_training:
                    Boolean(globalTraining),

                has_company_training:
                    Boolean(companyTraining),

                actions: {
                    can_create_global_training:
                        canCreateGlobalTraining,

                    can_create_company_training:
                        canCreateCompanyTraining,

                    can_start_training:
                        canStartTraining,

                    can_continue_editing:
                        canContinueEditing,
                },
            },
        });

    } catch (error) {
        console.error(
            "Error fetching incident training:",
            error
        );

        return res.status(500).json({
            error: "Failed to fetch incident training",
        });
    }
};

export const getIncidentTrainingPrefill = async (req, res) => {
    const incidentId = req.params.id;

    const user = req.user;
    const roleId = Number(user?.role_id);

    if (!user?.user_id) {
        return res.status(401).json({
            error: "Invalid authenticated user",
        });
    }

    // Only Superadmin and Admin can create training.
    if (![ROLE_SUPERADMIN, ROLE_ADMIN].includes(roleId)) {
        return res.status(403).json({
            error: "Only Superadmin and Admin can create incident training",
        });
    }

    if (!isUuid(incidentId)) {
        return res.status(400).json({
            error: "incident_id must be a UUID",
        });
    }

    const isSuperadmin = roleId === ROLE_SUPERADMIN;

    // Superadmin creates global training.
    // Admin creates company-specific training.
    const companyId = isSuperadmin
        ? null
        : user.company_id;

    if (!isSuperadmin && !companyId) {
        return res.status(403).json({
            error: "User is not associated with a company",
        });
    }

    try {
        // Validate incident and access permissions.
        const incidentResult = await getIncidentForTraining(
            incidentId,
            user
        );

        if (incidentResult.error) {
            return res.status(incidentResult.status).json({
                error: incidentResult.error,
            });
        }

        const incident = incidentResult.incident;

        // Check whether training already exists
        // for the applicable scope.
        const { rows: existingTrainings } = await db.query(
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
            [incidentId, companyId]
        );

        if (existingTrainings.length > 0) {
            return res.status(409).json({
                error: isSuperadmin
                    ? "Global training already exists for this incident"
                    : "Company training already exists for this incident",

                existing_training: existingTrainings[0],
            });
        }

        // Prevent automatically copying another company's
        // or a restricted incident's details into training
        // with a broader audience.
        const isRestrictedIncident = Boolean(
            incident.company_id ||
            incident.ship_id ||
            incident.visible_to_ship_only
        );

        const belongsToOtherCompany = Boolean(
            incident.company_id &&
            String(incident.company_id) !== String(companyId)
        );

        const requiresSanitization = isSuperadmin
            ? isRestrictedIncident
            : belongsToOtherCompany ||
              Boolean(incident.visible_to_ship_only);

        // Prepare training form data.
        const prefill = {
            incident_id: incident.incident_id,

            title: requiresSanitization
                ? "Incident-Based Safety Training"
                : incident.title,

            description: requiresSanitization
                ? ""
                : incident.description || "",

            department: incident.department || "",

            predefined_course_title: null,

            content_mode: "course",

            status: "draft",

            company_id: companyId,

            ship_id: null,

            ranks: [],

            ship_types: [],
        };

        // Additional incident information for the author.
        // Keep this separate from published course content.
        const incidentContext = {
            incident_id: incident.incident_id,

            reference_code: incident.reference_code,

            title: incident.title,

            description: incident.description,

            incident_type: incident.incident_type,

            severity: incident.severity,

            priority: incident.priority,

            department: incident.department,

            root_cause: incident.root_cause,

            corrective_action: incident.corrective_action,

            preventive_action: incident.preventive_action,

            immediate_action: incident.immediate_action,

            lesson_learned: incident.lesson_learned,

            direct_cause: incident.direct_cause,

            contributing_conditions:
                incident.contributing_conditions,

            immediate_correction:
                incident.immediate_correction,

            capa_actions:
                incident.capa_actions || [],

            training_requested:
                incident.training_requested || false,

            training_request_type:
                incident.training_request_type || [],
        };

        return res.status(200).json({
            success: true,

            data: {
                incident_id: incidentId,

                training_scope: isSuperadmin
                    ? "global"
                    : "company",

                prefill,

                incident_context: incidentContext,

                requires_sanitization:
                    requiresSanitization,
            },
        });

    } catch (error) {
        console.error(
            "Error fetching incident training prefill:",
            error
        );

        return res.status(500).json({
            error: "Failed to fetch incident training prefill",
        });
    }
};


// ============================================================
// REQUEST TRAINING FOR MULTIPLE CRITICAL INCIDENTS
// ============================================================

export const requestBulkIncidentTraining = async (req, res) => {
    // ========================================================
    // AUTHENTICATED USER
    // ========================================================

    const user = req.user;

    const roleId = Number(user?.role_id);
    const requestedBy = Number(user?.user_id);

    const { incident_ids } = req.body ?? {};

    // Training formats are fixed for bulk dashboard requests.

    const trainingFormats = [
        "3D",
        "Immersive",
    ];

    // ========================================================
    // AUTHENTICATION VALIDATION
    // ========================================================

    if (
        !Number.isInteger(requestedBy) ||
        requestedBy <= 0
    ) {
        return res.status(401).json({
            success: false,
            message: "Unable to identify the authenticated user.",
        });
    }

    // ========================================================
    // ROLE VALIDATION
    // ========================================================

    if (
        ![
            ROLE_SUPERADMIN,
            ROLE_ADMIN,
        ].includes(roleId)
    ) {
        return res.status(403).json({
            success: false,
            message:
                "Only Super Admin and Company Admin can request bulk incident training.",
        });
    }

    // ========================================================
    // VALIDATE INCIDENT IDS
    // ========================================================

    if (
        !Array.isArray(incident_ids) ||
        incident_ids.length === 0
    ) {
        return res.status(400).json({
            success: false,
            message:
                "incident_ids must be a non-empty array.",
        });
    }

    const invalidIncidentIds = incident_ids.some(
        (incidentId) =>
            typeof incidentId !== "string" ||
            !isUuid(incidentId.trim())
    );

    if (invalidIncidentIds) {
        return res.status(400).json({
            success: false,
            message:
                "Every incident ID must be a valid UUID.",
        });
    }

    // Remove duplicate IDs from the incoming request.
    // This does not restrict repeated individual requests.

    const uniqueIncidentIds = [
        ...new Set(
            incident_ids.map((incidentId) =>
                incidentId.trim().toLowerCase()
            )
        ),
    ];

    // ========================================================
    // DATABASE TRANSACTION
    // ========================================================

    let client = null;
    let transactionStarted = false;

    try {
        client = await db.connect();

        await client.query(
            "BEGIN ISOLATION LEVEL READ COMMITTED"
        );

        transactionStarted = true;

        // ====================================================
        // FETCH REQUESTER INFORMATION
        // ====================================================

        const requesterResult = await client.query(
            `
                SELECT
                    user_id,
                    full_name,
                    username,
                    company_id,
                    role_id

                FROM users

                WHERE user_id = $1
            `,
            [requestedBy]
        );

        if (requesterResult.rows.length === 0) {
            await client.query("ROLLBACK");

            transactionStarted = false;

            return res.status(401).json({
                success: false,
                message: "Authenticated user not found.",
            });
        }

        const requester = requesterResult.rows[0];

        const requesterRoleId = Number(
            requester.role_id
        );

        // ====================================================
        // VERIFY CURRENT DATABASE ROLE
        // ====================================================

        if (
            ![
                ROLE_SUPERADMIN,
                ROLE_ADMIN,
            ].includes(requesterRoleId) ||

            requesterRoleId !== roleId
        ) {
            await client.query("ROLLBACK");

            transactionStarted = false;

            return res.status(403).json({
                success: false,
                message: "Access denied. Please sign in again.",
            });
        }

        const isSuperAdmin =
            requesterRoleId === ROLE_SUPERADMIN;

        const isAdmin =
            requesterRoleId === ROLE_ADMIN;

        // Super Admin bulk requests are global.
        // Company Admin requests use their company ID.

        const companyId = isSuperAdmin
            ? null
            : requester.company_id;

        // ====================================================
        // VALIDATE COMPANY
        // ====================================================

        if (isAdmin && !companyId) {
            await client.query("ROLLBACK");

            transactionStarted = false;

            return res.status(403).json({
                success: false,
                message:
                    "No company assigned to the authenticated user.",
            });
        }

        const requestedByName =
            requester.full_name ||
            requester.username ||
            `User ${requester.user_id}`;

        const requestedByUsername =
            requester.username || null;

        // ====================================================
        // FETCH AND LOCK ELIGIBLE INCIDENTS
        //
        // Super Admin:
        // All eligible incidents.
        //
        // Company Admin:
        // 1. Own company incidents.
        // 2. Incidents created by Super Admin.
        //
        // Only critical and open incidents are eligible.
        // ====================================================

        const incidentResult = await client.query(
            `
                SELECT
                    ir.incident_id,
                    ir.title,
                    ir.company_id,
                    ir.ship_id,
                    ir.severity,
                    ir.status

                FROM incident_reports ir

                WHERE ir.incident_id = ANY($1::uuid[])

                    AND ir.is_deleted IS NOT TRUE

                    -- =========================================
                    -- INCIDENT ACCESS
                    -- =========================================

                    AND (
                        $2::uuid IS NULL

                        OR ir.company_id = $2::uuid

                        OR EXISTS (
                            SELECT 1

                            FROM users u

                            WHERE u.user_id =
                                ir.reported_by_user_id

                                AND u.role_id = $3
                        )
                    )

                    -- =========================================
                    -- CRITICAL INCIDENTS ONLY
                    -- =========================================

                    AND LOWER(
                        TRIM(
                            COALESCE(
                                ir.severity::text,
                                ''
                            )
                        )
                    ) = 'critical'

                    -- =========================================
                    -- OPEN INCIDENTS ONLY
                    -- =========================================

                    AND ir.closed_at IS NULL

                    AND LOWER(
                        TRIM(
                            COALESCE(
                                ir.status::text,
                                ''
                            )
                        )
                    ) NOT IN (
                        'closed',
                        'resolved',
                        'cancelled',
                        'canceled'
                    )

                ORDER BY ir.incident_id

                FOR UPDATE OF ir
            `,
            [
                uniqueIncidentIds,
                companyId,
                ROLE_SUPERADMIN,
            ]
        );

        const eligibleIncidents =
            incidentResult.rows;

        const eligibleIncidentIds =
            eligibleIncidents.map(
                (incident) => incident.incident_id
            );

        // Includes unavailable, deleted, closed,
        // non-critical or unauthorized incidents.

        const ineligibleCount =
            uniqueIncidentIds.length -
            eligibleIncidentIds.length;

        // ====================================================
        // NO ELIGIBLE INCIDENTS
        // ====================================================

        if (eligibleIncidentIds.length === 0) {
            await client.query("COMMIT");

            transactionStarted = false;

            return res.status(200).json({
                success: true,

                message:
                    "No eligible critical incidents were found.",

                data: {
                    total_requested:
                        uniqueIncidentIds.length,

                    eligible_incidents: 0,

                    successfully_requested: 0,

                    already_requested: 0,

                    ineligible_incidents:
                        ineligibleCount,

                    failed: 0,

                    training_formats:
                        trainingFormats,

                    requested_incidents: [],
                },
            });
        }

        // ====================================================
        // CHECK EXISTING TRAINING REQUESTS
        //
        // Super Admin:
        // Any existing request excludes the incident.
        //
        // Company Admin:
        // Only requests made by their own company
        // exclude the incident.
        //
        // This is intentionally executed after locking
        // the eligible incident records.
        // ====================================================

        const existingRequestsResult =
            await client.query(
                `
                    SELECT DISTINCT
                        itr.incident_id

                    FROM incident_training_requests itr

                    WHERE itr.incident_id =
                        ANY($1::uuid[])

                        AND (
                            $2::uuid IS NULL

                            OR itr.company_id = $2::uuid
                        )
                `,
                [
                    eligibleIncidentIds,
                    companyId,
                ]
            );

        const alreadyRequestedIds = new Set(
            existingRequestsResult.rows.map(
                (request) =>
                    String(request.incident_id)
            )
        );

        // ====================================================
        // FILTER OUT PREVIOUSLY REQUESTED INCIDENTS
        // ====================================================

        const pendingIncidentIds =
            eligibleIncidentIds.filter(
                (incidentId) =>
                    !alreadyRequestedIds.has(
                        String(incidentId)
                    )
            );

        const alreadyRequestedCount =
            eligibleIncidentIds.length -
            pendingIncidentIds.length;

        // ====================================================
        // ALL ELIGIBLE INCIDENTS ALREADY REQUESTED
        // ====================================================

        if (pendingIncidentIds.length === 0) {
            await client.query("COMMIT");

            transactionStarted = false;

            return res.status(200).json({
                success: true,

                message:
                    "Training has already been requested for all eligible incidents.",

                data: {
                    total_requested:
                        uniqueIncidentIds.length,

                    eligible_incidents:
                        eligibleIncidentIds.length,

                    successfully_requested: 0,

                    already_requested:
                        alreadyRequestedCount,

                    ineligible_incidents:
                        ineligibleCount,

                    failed: 0,

                    training_formats:
                        trainingFormats,

                    requested_incidents: [],
                },
            });
        }

        // ====================================================
        // INSERT BULK TRAINING REQUESTS
        //
        // One request record for each eligible incident.
        //
        // No unique database constraint is required.
        // ====================================================

        const insertResult = await client.query(
            `
                INSERT INTO incident_training_requests (
                    incident_id,
                    requested_by,
                    requested_by_name,
                    requested_by_username,
                    company_id,
                    role_id,
                    training_formats,
                    status,
                    requested_at,
                    created_at,
                    updated_at
                )

                SELECT
                    selected_incidents.incident_id,
                    $2,
                    $3,
                    $4,
                    $5::uuid,
                    $6,
                    $7::jsonb,
                    'Pending',
                    NOW(),
                    NOW(),
                    NOW()

                FROM UNNEST(
                    $1::uuid[]
                ) AS selected_incidents(incident_id)

                RETURNING
                    id AS request_id,
                    incident_id,
                    requested_by,
                    requested_by_name,
                    company_id,
                    role_id,
                    training_formats,
                    status,
                    requested_at
            `,
            [
                pendingIncidentIds,
                requester.user_id,
                requestedByName,
                requestedByUsername,
                companyId,
                requesterRoleId,
                JSON.stringify(trainingFormats),
            ]
        );

        const createdRequests =
            insertResult.rows;

        const createdIncidentIds =
            createdRequests.map(
                (request) => request.incident_id
            );

        // ====================================================
        // UPDATE INCIDENT SUMMARY FIELDS
        //
        // Retain compatibility with existing incident APIs
        // that use training_requested.
        //
        // The dashboard's company-specific eligibility
        // is determined by incident_training_requests.
        // ====================================================

        await client.query(
            `
                UPDATE incident_reports

                SET
                    training_requested = TRUE,

                    training_requested_at = NOW(),

                    updated_at = NOW()

                WHERE incident_id =
                    ANY($1::uuid[])
            `,
            [
                createdIncidentIds,
            ]
        );

        // ====================================================
        // COMMIT TRANSACTION
        // ====================================================

        await client.query("COMMIT");

        transactionStarted = false;

        // ====================================================
        // SUCCESS RESPONSE
        // ====================================================

        return res.status(201).json({
            success: true,

            message:
                "Bulk incident training requests created successfully.",

            data: {
                total_requested:
                    uniqueIncidentIds.length,

                eligible_incidents:
                    eligibleIncidentIds.length,

                successfully_requested:
                    createdRequests.length,

                already_requested:
                    alreadyRequestedCount,

                ineligible_incidents:
                    ineligibleCount,

                failed: 0,

                training_formats:
                    trainingFormats,

                requested_incidents:
                    createdRequests,
            },
        });

    } catch (error) {
        // ====================================================
        // ROLLBACK TRANSACTION
        // ====================================================

        if (client && transactionStarted) {
            try {
                await client.query("ROLLBACK");

            } catch (rollbackError) {
                console.error(
                    "Bulk incident training rollback failed:",
                    rollbackError
                );
            }
        }

        console.error(
            "Error in requestBulkIncidentTraining:",
            error
        );

        return res.status(500).json({
            success: false,

            message:
                "Failed to create bulk incident training requests.",
        });

    } finally {
        if (client) {
            client.release();
        }
    }
};


export const updateIncidentTrainingRequestStatus = async (req, res) => {
    // Only Super Admin can approve or decline training requests
    const roleId = Number(req.user?.role_id);

    if (roleId !== ROLE_SUPERADMIN) {
        return res.status(403).json({
            success: false,
            error: "Only Superadmin can approve or decline training requests",
        });
    }

    const requestId = String(req.params.requestId ?? "");
    const { status } = req.body ?? {};

    // Validate request ID
    if (
        !/^[1-9]\d{0,18}$/.test(requestId) ||
        BigInt(requestId) > 9223372036854775807n
    ) {
        return res.status(400).json({
            success: false,
            error: "Invalid training request ID",
        });
    }

    // Validate requested status
    const allowedStatuses = ["Approved", "Declined"];

    if (!allowedStatuses.includes(status)) {
        return res.status(400).json({
            success: false,
            error: "Status must be either Approved or Declined",
        });
    }

    try {
        // Update only the specific pending request
        const { rows } = await db.query(
            `
            UPDATE public.incident_training_requests
            SET
                status = $2,
                updated_at = NOW()
            WHERE id = $1::bigint
                AND status = 'Pending'
            RETURNING *
            `,
            [requestId, status]
        );

        // Check why the request was not updated
        if (rows.length === 0) {
            const existingRequest = await db.query(
                `
                SELECT
                    id,
                    incident_id,
                    status
                FROM public.incident_training_requests
                WHERE id = $1::bigint
                `,
                [requestId]
            );

            // Request does not exist
            if (existingRequest.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: "Training request not found",
                });
            }

            // Request has already been processed
            return res.status(409).json({
                success: false,
                error: "Only pending training requests can be approved or declined",
                current_status: existingRequest.rows[0].status,
            });
        }

        return res.status(200).json({
            success: true,
            message:
                status === "Approved"
                    ? "Training request approved successfully"
                    : "Training request declined successfully",
            data: rows[0],
        });

    } catch (error) {
        console.error(
            "Error updating incident training request status:",
            error
        );

        return res.status(500).json({
            success: false,
            error: "Failed to update training request status",
        });
    }
};