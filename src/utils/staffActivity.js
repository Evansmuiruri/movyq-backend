/**
 * Write one line to the owner-visible activity feed. Never throws: logging must not break a sale.
 * owner_id is worked out from the business or the employee account when the caller does not pass it.
 */
function logStaffActivity(db, { owner_id = null, business_id = null, staff_id = null, staff_name = null, action, ref_type = null, ref_id = null, summary = null, amount = null }) {
    try {
        let owner = owner_id;
        if (!owner && business_id) owner = (db.prepare('SELECT user_id FROM businesses WHERE id = ?').get(business_id) || {}).user_id;
        if (!owner && staff_id) owner = (db.prepare('SELECT owner_id FROM staff_accounts WHERE id = ?').get(staff_id) || {}).owner_id;
        if (!owner) return;
        db.prepare(`
            INSERT INTO staff_activity (owner_id, business_id, staff_id, staff_name, action, ref_type, ref_id, summary, amount)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(owner, business_id, staff_id, staff_name, action, ref_type, ref_id, summary, amount);
    } catch (err) {
        console.error('Could not write staff activity:', err.message);
    }
}

module.exports = { logStaffActivity };
