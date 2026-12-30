import { db } from "../db.js";

// --- HELPER FUNCTION FOR ACCESS CONTROL ---
const checkAdminAccess = (req) => {
    const roleId = Number(req.user?.role_id);
    return roleId === 1 || roleId === 2;
};
// ==========================================
// STORE URL VALIDATION HELPER
// ==========================================

const isValidStoreUrl = (value, hostname) => {
    if (
        value === null ||
        value === undefined ||
        value === ''
    ) {
        return true;
    }

    if (typeof value !== 'string') {
        return false;
    }

    if (!value.trim()) {
        return true;
    }

    try {
        const url = new URL(value.trim());

        return (
            url.protocol === 'https:' &&
            url.hostname === hostname &&
            !url.username &&
            !url.password &&
            !url.port
        );
    } catch {
        return false;
    }
};
// ==========================================
// SCENARIOS CONTROLLERS
// ==========================================

export const getAllScenarios = async (req, res) => {
    try {
        const result = await db.query(
            `SELECT * FROM immersive_scenarios 
             WHERE deleted_at IS NULL 
             ORDER BY created_at DESC`
        );

        res.status(200).json({ scenarios: result.rows });
    } catch (error) {
        console.error('Error fetching scenarios:', error);
        res.status(500).json({ error: 'Failed to fetch scenarios' });
    }
};

export const createScenario = async (req, res) => {
    if (!checkAdminAccess(req)) {
        return res.status(403).json({
            error: 'Forbidden: Super Admin or Admin access required.'
        });
    }

    const {
        title,
        description,
        difficulty,
        duration_minutes,
        roles_count,
        weather,
        time_of_day,
        learning_objectives,
        play_store_url = null,
        app_store_url = null
    } = req.body;

    const created_by = req.user?.user_id || req.user?.id || null;

    // Validate application store URLs
    if (!isValidStoreUrl(play_store_url, 'play.google.com')) {
        return res.status(400).json({
            error: 'Invalid Google Play Store URL'
        });
    }

    if (!isValidStoreUrl(app_store_url, 'apps.apple.com')) {
        return res.status(400).json({
            error: 'Invalid Apple App Store URL'
        });
    }

    try {
        const result = await db.query(
            `INSERT INTO immersive_scenarios (
                title,
                description,
                difficulty,
                duration_minutes,
                roles_count,
                weather,
                time_of_day,
                learning_objectives,
                created_by,
                play_store_url,
                app_store_url
            )
            VALUES (
                $1, $2, $3, $4, $5, $6,
                $7, $8, $9, $10, $11
            )
            RETURNING *`,
            [
                title,
                description,
                difficulty || 'medium',
                parseInt(duration_minutes, 10) || 0,
                parseInt(roles_count, 10) || 1,
                weather,
                time_of_day,
                JSON.stringify(learning_objectives || []),
                created_by,
                play_store_url?.trim() || null,
                app_store_url?.trim() || null
            ]
        );

        res.status(201).json({
            message: 'Scenario created',
            scenario: result.rows[0]
        });
    } catch (error) {
        console.error('Error creating scenario:', error);

        res.status(500).json({
            error: 'Failed to create scenario'
        });
    }
};

export const updateScenario = async (req, res) => {
    if (!checkAdminAccess(req)) {
        return res.status(403).json({
            error: 'Forbidden: Super Admin or Admin access required.'
        });
    }

    const { id } = req.params;

    const {
        title,
        description,
        difficulty,
        duration_minutes,
        roles_count,
        weather,
        time_of_day,
        learning_objectives,
        play_store_url,
        app_store_url
    } = req.body;

    // Validate application store URLs
    if (!isValidStoreUrl(play_store_url, 'play.google.com')) {
        return res.status(400).json({
            error: 'Invalid Google Play Store URL'
        });
    }

    if (!isValidStoreUrl(app_store_url, 'apps.apple.com')) {
        return res.status(400).json({
            error: 'Invalid Apple App Store URL'
        });
    }

    try {
        const result = await db.query(
            `UPDATE immersive_scenarios
             SET
                title = COALESCE($1, title),
                description = COALESCE($2, description),
                difficulty = COALESCE($3, difficulty),
                duration_minutes = COALESCE($4, duration_minutes),
                roles_count = COALESCE($5, roles_count),
                weather = COALESCE($6, weather),
                time_of_day = COALESCE($7, time_of_day),
                learning_objectives = COALESCE($8, learning_objectives),

                play_store_url = CASE
                    WHEN $9::boolean THEN $10::text
                    ELSE play_store_url
                END,

                app_store_url = CASE
                    WHEN $11::boolean THEN $12::text
                    ELSE app_store_url
                END,

                updated_at = CURRENT_TIMESTAMP

             WHERE id = $13
               AND deleted_at IS NULL

             RETURNING *`,
            [
                title,
                description,
                difficulty,
                duration_minutes
                    ? parseInt(duration_minutes, 10)
                    : null,
                roles_count
                    ? parseInt(roles_count, 10)
                    : null,
                weather,
                time_of_day,
                learning_objectives
                    ? JSON.stringify(learning_objectives)
                    : null,

                play_store_url !== undefined,
                play_store_url?.trim() || null,

                app_store_url !== undefined,
                app_store_url?.trim() || null,

                id
            ]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: 'Scenario not found'
            });
        }

        res.status(200).json({
            message: 'Scenario updated',
            scenario: result.rows[0]
        });
    } catch (error) {
        console.error('Error updating scenario:', error);

        res.status(500).json({
            error: 'Failed to update scenario'
        });
    }
};

// ==========================================
// EQUIPMENT CONTROLLERS
// ==========================================

export const getAllEquipment = async (req, res) => {
    try {
        const result = await db.query(
            `SELECT * FROM immersive_equipment 
             WHERE deleted_at IS NULL 
             ORDER BY created_at DESC`
        );
        res.status(200).json({ equipment: result.rows });
    } catch (error) {
        console.error('Error fetching equipment:', error);
        res.status(500).json({ error: 'Failed to fetch equipment' });
    }
};

export const createEquipment = async (req, res) => {
    
    if (!checkAdminAccess(req)) {
        return res.status(403).json({ error: 'Forbidden: Super Admin or Admin access required.' });
    }

    const { title, model, type, location, status, specs } = req.body;

    try {
        const result = await db.query(
            `INSERT INTO immersive_equipment 
            (title, model, type, location, status, specs) 
            VALUES ($1, $2, $3, $4, $5, $6) 
            RETURNING *`,
            [title, model, type, location, status || 'available', JSON.stringify(specs || [])]
        );
        res.status(201).json({ message: 'Equipment added', equipment: result.rows[0] });
    } catch (error) {
        console.error('Error adding equipment:', error);
        res.status(500).json({ error: 'Failed to add equipment' });
    }
};

export const updateEquipmentStatus = async (req, res) => {
    
    if (!checkAdminAccess(req)) {
        return res.status(403).json({ error: 'Forbidden: Super Admin or Admin access required.' });
    }

    const { id } = req.params;
    const { status } = req.body; 

    if (!['available', 'booked', 'maintenance'].includes(status)) {
        return res.status(400).json({ error: 'Invalid status provided.' });
    }

    try {
        const result = await db.query(
            `UPDATE immersive_equipment 
             SET status = $1, updated_at = CURRENT_TIMESTAMP 
             WHERE id = $2 AND deleted_at IS NULL
             RETURNING *`,
            [status, id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Equipment not found' });
        }

        res.status(200).json({ message: 'Status updated successfully', equipment: result.rows[0] });
    } catch (error) {
        console.error('Error updating equipment status:', error);
        res.status(500).json({ error: 'Failed to update equipment status' });
    }
};

export const updateEquipmentDetails = async (req, res) => {
    
    if (!checkAdminAccess(req)) {
        return res.status(403).json({ error: 'Forbidden: Super Admin or Admin access required.' });
    }

    const { id } = req.params;
    const { title, model, type, location, specs } = req.body;

    try {
        const result = await db.query(
            `UPDATE immersive_equipment 
             SET title = COALESCE($1, title), model = COALESCE($2, model), type = COALESCE($3, type), location = COALESCE($4, location), specs = COALESCE($5, specs), updated_at = CURRENT_TIMESTAMP 
             WHERE id = $6 AND deleted_at IS NULL
             RETURNING *`,
            [title, model, type, location, specs ? JSON.stringify(specs) : null, id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Equipment not found' });
        }

        res.status(200).json({ message: 'Equipment details updated', equipment: result.rows[0] });
    } catch (error) {
        console.error('Error updating equipment:', error);
        res.status(500).json({ error: 'Failed to update equipment details' });
    }
};