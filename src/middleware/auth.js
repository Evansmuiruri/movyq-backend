const jwt = require('jsonwebtoken');
const { checkStaffAccess } = require('./staffAccess');

function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access denied. No token provided.' });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    // Employee tokens are checked against the staff allowlist before anything else runs
    if (decoded.role === 'staff') {
      const result = checkStaffAccess(req, res, decoded);
      if (!result.ok) return res.status(result.status).json(result.body);
    }

    req.user = decoded;
    next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Token expired. Please login again.' });
    }
    return res.status(403).json({ error: 'Invalid token.' });
  }
}

// `did` ties the token to the phone or browser it was issued to, so removing that device ends the session.
function generateToken(user, deviceId) {
  return jwt.sign(
    { 
      id: user.id, 
      email: user.email,
      name: user.name,
      sv: Number(user.token_version || 0),
      ...(deviceId ? { did: String(deviceId) } : {})
    },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
  );
}

/**
 * Token for an employee account. `id` is the OWNER's user id so the employee's records belong to the
 * owner's account; `role: 'staff'` makes authenticateToken apply the restricted staff rules.
 */
function generateStaffToken(staff, business) {
  return jwt.sign(
    {
      id: staff.owner_id || business.user_id,
      role: 'staff',
      staff_id: staff.id,
      business_id: staff.business_id || null,
      employee_id: staff.employee_id || null,
      name: staff.display_name,
      sv: staff.session_version
    },
    process.env.JWT_SECRET,
    { expiresIn: process.env.STAFF_JWT_EXPIRES_IN || '12h' }
  );
}

module.exports = {
  authenticateToken,
  generateToken,
  generateStaffToken
};