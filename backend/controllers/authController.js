const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { pool } = require('../config/db');
const { 
  validateRegisterNo, 
  cleanRegisterNo, 
  normalizeDob, 
  validateEmail, 
  validateStudentAge 
} = require('../utils/validators');
const { invalidateTokenCache } = require('../middleware/authMiddleware');
const { JWT_SECRET, isProduction } = require('../config/secrets');
const { logAdminAction } = require('../utils/auditLogger');
const { sendNow, sendInBackground, maskEmail, mailEnabled } = require('../utils/mailer');
const { verificationCode, accountCreated, passwordResetCode, passwordChangedNotice } = require('../utils/emailTemplates');
const { issueResetCode, checkResetCode, verifyResetToken } = require('../utils/passwordReset');
const { issueCode, checkCode } = require('../utils/emailVerification');
const { isLocked, recordFailure, clearFailures } = require('../utils/lockout');
const { checkPassword } = require('../utils/passwordPolicy');

// Dummy bcrypt hash for timing attack mitigation (cost factor 12)
const DUMMY_HASH = '$2b$12$cr1oA/k.M4Vhw16WcMib..0MuIGZshwoUFe3Rpmx7d9pAF/F6g.2a';
// O1 fix: Password verification helper supporting both raw and trimmed passwords
const verifyPassword = async (input, hash) => {
  const raw = String(input ?? '');
  if (await bcrypt.compare(raw, hash)) return true;
  const trimmed = raw.trim();
  return trimmed !== raw ? bcrypt.compare(trimmed, hash) : false;
};

/**
 * Signed short-lived (30m) Verification Pass for pending email verification.
 * Prevents unauthorized account takeover by proving the caller holds a valid registration or login pass.
 */
const createPendingToken = (studentId) => {
  return jwt.sign(
    { purpose: 'email-verify', sid: studentId },
    JWT_SECRET + ':email-verify',
    { algorithm: 'HS256', expiresIn: '30m' }
  );
};

const readPendingToken = (req) => {
  try {
    const rawToken = req.body?.pendingToken || req.headers['x-pending-token'];
    if (!rawToken || typeof rawToken !== 'string') return null;
    const decoded = jwt.verify(rawToken.trim(), JWT_SECRET + ':email-verify', { algorithms: ['HS256'] });
    return decoded && decoded.purpose === 'email-verify' && decoded.sid ? decoded.sid : null;
  } catch {
    return null;
  }
};


// Cookie options: In production cross-domain setups (e.g. Vercel client -> Render API), SameSite='none' with Secure=true is required.
const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: isProduction,
  sameSite: 'lax',
  maxAge: 24 * 60 * 60 * 1000, // 24 hours for students (M6 fix)
  path: '/'
};

// S13 fix: Shorter session lifetime (12h) for administrative privileges
const ADMIN_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: isProduction,
  sameSite: 'lax',
  maxAge: 12 * 60 * 60 * 1000, // 12 hours
  path: '/'
};

/**
 * Student eligibility verification against whitelist
 * POST /api/auth/student/verify-eligibility
 * Body: { registerNo, dob }
 */
const verifyStudentEligibility = async (req, res) => {
  try {
    const { registerNo, dob } = req.body;
    const cleanReg = cleanRegisterNo(registerNo);
    const normalizedDob = normalizeDob(dob);

    if (!cleanReg || !normalizedDob || !validateRegisterNo(cleanReg)) {
      return res.status(400).json({
        success: false,
        message: 'Valid Register Number and Date of Birth are required.'
      });
    }

    const lockKey = `verify:${cleanReg}`;
    if (await isLocked(lockKey)) {
      return res.status(429).json({
        success: false,
        status: 'RATE_LIMITED',
        message: 'Too many verification attempts for this Register Number. Please try again after 15 minutes.'
      });
    }

    // Age validation: plausible student age 15 to 40
    if (!validateStudentAge(normalizedDob, 15, 40)) {
      await recordFailure(lockKey);
      return res.json({
        success: true,
        status: 'NO_MATCH'
      });
    }

    // Query whitelist
    const [whitelistRows] = await pool.query(
      'SELECT id, is_claimed, claimed_student_id FROM student_whitelist WHERE register_no = ? AND dob = ?',
      [cleanReg, normalizedDob]
    );

    // Also check students table
    const [studentRows] = await pool.query(
      'SELECT id FROM students WHERE register_no = ?',
      [cleanReg]
    );

    if (whitelistRows.length > 0) {
      const entry = whitelistRows[0];

      // Self-heal orphan claimed state: If the account was deleted from students table,
      // reset whitelist claimed state so the student can re-register!
      if (studentRows.length === 0 && (entry.is_claimed === 1 || entry.claimed_student_id !== null)) {
        await pool.query(
          'UPDATE student_whitelist SET is_claimed = 0, claimed_student_id = NULL WHERE id = ?',
          [entry.id]
        );
        entry.is_claimed = 0;
        entry.claimed_student_id = null;
      }

      // If active account exists in students table, notify user
      if (studentRows.length > 0 || entry.is_claimed === 1 || entry.claimed_student_id !== null) {
        await recordFailure(lockKey);
        return res.json({
          success: true,
          status: 'ALREADY_REGISTERED',
          message: 'An account is already registered for this Register Number. Please log in.'
        });
      }

      // Valid unclaimed match
      await clearFailures(lockKey);
      return res.json({
        success: true,
        status: 'MATCH'
      });
    }

    // No match: Record failure toward persistent lockout
    const failureRes = await recordFailure(lockKey);
    if (failureRes && failureRes.locked) {
      return res.status(429).json({
        success: false,
        status: 'RATE_LIMITED',
        message: 'Too many verification attempts for this Register Number. Please try again after 15 minutes.'
      });
    }
    return res.json({
      success: true,
      status: 'NO_MATCH'
    });
  } catch (error) {
    console.error('[verifyStudentEligibility Error]:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to verify student eligibility. Please try again.'
    });
  }
};

/**
 * Student Self-Registration
 * POST /api/auth/student/register
 * Body: { name, registerNo, dob, email, password, claimCode }
 */
const registerStudent = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const { name, registerNo, dob, email, password, claimCode } = req.body;

    const trimmedName = String(name || '').trim();
    const cleanReg = cleanRegisterNo(registerNo);
    const normalizedDob = normalizeDob(dob);
    const cleanEmail = String(email || '').trim().toLowerCase();
    const rawPassword = String(password || '');

    // S3 fix: Enforce per-register-number lockout check on registration
    const lockKey = `verify:${cleanReg}`;
    if (await isLocked(lockKey)) {
      return res.status(429).json({
        success: false,
        message: 'Too many registration attempts for this Register Number. Please try again after 15 minutes.'
      });
    }

    // Validate inputs
    if (!trimmedName || trimmedName.length > 100) {
      return res.status(400).json({ success: false, message: 'Full Name is required (up to 100 characters).' });
    }
    if (!cleanReg || !validateRegisterNo(cleanReg)) {
      return res.status(400).json({ success: false, message: 'Invalid Register Number format.' });
    }
    if (!normalizedDob) {
      return res.status(400).json({ success: false, message: 'Invalid Date of Birth format.' });
    }
    if (!validateStudentAge(normalizedDob, 15, 40)) {
      return res.status(400).json({ success: false, message: 'Date of Birth must represent a student age between 15 and 40.' });
    }
    if (!cleanEmail || !validateEmail(cleanEmail) || cleanEmail.length > 100) {
      return res.status(400).json({ success: false, message: 'A valid email address is required.' });
    }

    // S7 fix: Strict institutional password policy
    const pwError = checkPassword(rawPassword, { registerNo: cleanReg, dob: normalizedDob, minLength: 8 });
    if (pwError) {
      return res.status(400).json({ success: false, message: pwError });
    }

    // Begin atomic transaction
    await conn.beginTransaction();

    // 1. Re-verify whitelist record with row lock FOR UPDATE (SEC-HIGH-01)
    const [whitelistRows] = await conn.query(
      'SELECT id, is_claimed, claimed_student_id, claim_code_hash, email FROM student_whitelist WHERE register_no = ? AND dob = ? FOR UPDATE',
      [cleanReg, normalizedDob]
    );

    if (whitelistRows.length === 0) {
      await conn.rollback();
      await recordFailure(lockKey);
      return res.status(400).json({
        success: false,
        message: 'Registration details could not be verified with department records.'
      });
    }

    const whitelistEntry = whitelistRows[0];
    if (whitelistEntry.is_claimed === 1 || whitelistEntry.claimed_student_id !== null) {
      // Check if student actually exists in students table
      const [realStudent] = await conn.query(
        'SELECT id FROM students WHERE LOWER(register_no) = LOWER(?)',
        [cleanReg]
      );
      if (realStudent.length > 0) {
        await conn.rollback();
        return res.status(409).json({
          success: false,
          message: 'An account has already been registered for this student. Please log in.'
        });
      } else {
        // Orphaned claim state from previously deleted student: reset whitelist entry
        await conn.query(
          'UPDATE student_whitelist SET is_claimed = 0, claimed_student_id = NULL WHERE id = ?',
          [whitelistEntry.id]
        );
        whitelistEntry.is_claimed = 0;
        whitelistEntry.claimed_student_id = null;
      }
    }

    // Register number + DOB alone is not proof of identity
    if (!String(whitelistEntry.email || '').trim() && !whitelistEntry.claim_code_hash) {
      await conn.rollback();
      return res.status(403).json({
        success: false,
        message: 'Your record has no registered email yet. Please contact the department.'
      });
    }

    // SEC-HIGH-01: Enforce pre-registered whitelist email binding if defined
    if (whitelistEntry.email && String(whitelistEntry.email).trim()) {
      const authorizedEmail = String(whitelistEntry.email).trim().toLowerCase();
      if (cleanEmail !== authorizedEmail) {
        await conn.rollback();
        await recordFailure(lockKey);
        return res.status(400).json({
          success: false,
          message: `Registration email must match the pre-registered email on file (${maskEmail(authorizedEmail)}). Please contact the department if your email has changed.`
        });
      }
    }

    // Optional institutional domain enforcement via env
    if (process.env.REQUIRE_INSTITUTIONAL_EMAIL === 'true' && !cleanEmail.endsWith('@aamec.edu.in')) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'Registration requires an official institutional email address (@aamec.edu.in).'
      });
    }

    // S3 fix (Option 1): If whitelist record requires claim code, verify it
    if (whitelistEntry.claim_code_hash) {
      const userCode = String(claimCode || '').trim().toUpperCase();
      const isClaimValid = await bcrypt.compare(userCode, whitelistEntry.claim_code_hash);
      if (!isClaimValid) {
        await conn.rollback();
        await recordFailure(lockKey);
        return res.status(400).json({
          success: false,
          message: 'Invalid department one-time claim code. Please check with your department coordinator.'
        });
      }
    }

    // 2. Double-check students table for register number
    const [existingStudent] = await conn.query(
      'SELECT id FROM students WHERE register_no = ? FOR UPDATE',
      [cleanReg]
    );
    if (existingStudent.length > 0) {
      await conn.rollback();
      return res.status(409).json({
        success: false,
        message: 'An account has already been registered for this student. Please log in.'
      });
    }

    // 3. Check email uniqueness across students
    const [existingEmail] = await conn.query(
      'SELECT id FROM students WHERE LOWER(email) = LOWER(?)',
      [cleanEmail]
    );
    if (existingEmail.length > 0) {
      await conn.rollback();
      return res.status(409).json({
        success: false,
        message: 'This email address is already in use by another student account.'
      });
    }

    // 4. Hash password with bcrypt cost 12
    const hashedPassword = await bcrypt.hash(rawPassword, 12);

    const needVerify = process.env.REQUIRE_EMAIL_VERIFICATION !== 'false';
    if (needVerify && !mailEnabled()) {
      await conn.rollback();
      return res.status(503).json({
        success: false,
        message: 'Email verification service is temporarily unavailable. Please try again later or contact the administrator.'
      });
    }

    // 5. Insert new student account
    const [insertResult] = await conn.query(
      `INSERT INTO students (register_no, name, dob, email, password, status, is_locked, token_version, must_change_password, email_verified)
       VALUES (?, ?, ?, ?, ?, 'DRAFT', 0, 1, 0, ?)`,
      [cleanReg, trimmedName, normalizedDob, cleanEmail, hashedPassword, needVerify ? 0 : 1]
    );
    const newStudentId = insertResult.insertId;

    // 6. Mark whitelist entry as claimed (preserve department-entered email)
    await conn.query(
      'UPDATE student_whitelist SET is_claimed = 1, claimed_student_id = ? WHERE id = ?',
      [newStudentId, whitelistEntry.id]
    );

    await conn.commit();

    // S3 fix: Clear failures on successful registration
    await clearFailures(lockKey);

    // 7. Audit log (Never log password!)
    await logAdminAction({
      adminUsername: 'SYSTEM',
      action: 'STUDENT_SELF_REGISTER',
      studentId: newStudentId,
      studentRegNo: cleanReg,
      details: `Student ${trimmedName} (${cleanReg}) self-registered successfully. Verification required: ${needVerify}`,
      ipAddress: req.ip
    });

    if (needVerify) {
      // Issue 6-digit code and send E1 synchronously
      const issueRes = await issueCode(newStudentId, cleanEmail);
      let emailSent = false;
      if (issueRes.code) {
        const tpl = verificationCode({ name: trimmedName, code: issueRes.code, validMinutes: 10 });
        const emailRes = await sendNow({
          toEmail: cleanEmail,
          toName: trimmedName,
          subject: tpl.subject,
          htmlContent: tpl.html,
          studentId: newStudentId,
          template: 'verificationCode'
        });
        emailSent = Boolean(emailRes.success);
      }

      const pendingToken = createPendingToken(newStudentId);

      return res.status(201).json({
        success: true,
        requiresVerification: true,
        message: 'Registration successful! A 6-digit verification code has been sent to your email address.',
        pendingToken,
        studentId: newStudentId,
        emailMasked: maskEmail(cleanEmail),
        emailSent
      });
    }

    // 8. Generate JWT session and set httpOnly cookie (when verification is skipped)
    const token = jwt.sign(
      {
        id: newStudentId,
        role: 'STUDENT',
        registerNo: cleanReg,
        name: trimmedName,
        year: null,
        section: null,
        tokenVersion: 1
      },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.cookie('token', token, COOKIE_OPTIONS);

    // Return token in payload for cross-domain Bearer auth fallback
    return res.status(201).json({
      success: true,
      message: 'Account created successfully. Welcome to the Student Portal!',
      token,
      user: {
        id: newStudentId,
        role: 'STUDENT',
        registerNo: cleanReg,
        name: trimmedName,
        email: cleanEmail,
        year: null,
        section: null,
        status: 'DRAFT',
        isLocked: false,
        mustChangePassword: false
      }
    });
  } catch (error) {
    try {
      await conn.rollback();
    } catch (rbErr) {}
    console.error('[registerStudent Error]:', error);
    if (error && (error.code === 'ER_DUP_ENTRY' || error.errno === 1062 || String(error.message).includes('UNIQUE constraint failed: students.email'))) {
      return res.status(409).json({
        success: false,
        message: 'That email address is already used by another account.'
      });
    }
    return res.status(500).json({
      success: false,
      message: 'An unexpected error occurred during account creation. Please try again.'
    });
  } finally {
    try {
      conn.release();
    } catch (relErr) {}
  }
};

/**
 * Student Login
 * Username: Register Number
 * Password: User-chosen password
 */
const loginStudent = async (req, res) => {
  try {
    const { registerNo, password } = req.body;

    if (!registerNo || !password) {
      return res.status(400).json({
        success: false,
        message: 'Register Number and Password are required.'
      });
    }

    const cleanReg = cleanRegisterNo(registerNo);
    if (!cleanReg || !validateRegisterNo(cleanReg)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid Register Number format.'
      });
    }

    // M1 fix: Composite IP + account lockout to prevent public denial-of-service
    const clientIp = String(req.ip || 'ip').replace(/[^a-zA-Z0-9_.-]/g, '_');
    const lockKey = `login:student:${cleanReg}:${clientIp}`;
    if (await isLocked(lockKey)) {
      return res.status(429).json({
        success: false,
        message: 'Too many failed login attempts for this account. Please try again after 15 minutes.'
      });
    }

    const [rows] = await pool.query(
      'SELECT id, register_no, name, dob, email, password, year, section, status, is_locked, token_version, must_change_password, email_verified FROM students WHERE register_no = ?',
      [cleanReg]
    );

    // S7 fix: Timing leak prevention using dummy bcrypt hash
    if (rows.length === 0) {
      await bcrypt.compare(String(password), DUMMY_HASH);
      await recordFailure(lockKey);
      // Low 2 fix: Don't flood audit_logs for non-existent student accounts
      return res.status(401).json({ success: false, message: 'Invalid Register Number or Password.' });
    }

    const student = rows[0];
    if (Buffer.byteLength(String(password), 'utf8') > 72) return res.status(401).json({ success: false, message: 'Invalid Register Number or Password.' });
    const isMatch = await verifyPassword(password, student.password);

    if (!isMatch) {
      await recordFailure(lockKey);
    await logAdminAction({ adminUsername: 'SYSTEM', action: 'STUDENT_LOGIN_FAILED', studentRegNo: cleanReg, details: 'Failed student login attempt', ipAddress: req.ip });
    return res.status(401).json({ success: false, message: 'Invalid Register Number or Password.' });
    }

    // S7 fix: Clear login failures on valid authentication
    await clearFailures(lockKey);

    // Require email verification if account is not yet verified
    if (process.env.REQUIRE_EMAIL_VERIFICATION !== 'false' && student.email_verified === 0) {
      const pendingPass = createPendingToken(student.id);
      return res.status(403).json({
        success: false,
        code: 'EMAIL_NOT_VERIFIED',
        message: 'Your email address has not been verified yet. Please enter the verification code sent to your email.',
        pendingToken: pendingPass,
        studentId: student.id,
        emailMasked: maskEmail(student.email)
      });
    }

    // Generate JWT
    const token = jwt.sign(
      {
        id: student.id,
        role: 'STUDENT',
        registerNo: student.register_no,
        name: student.name,
        year: student.year !== null && student.year !== undefined ? student.year : null,
        section: student.section || null,
        tokenVersion: student.token_version || 1
      },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    // Set secure httpOnly cookie
    res.cookie('token', token, COOKIE_OPTIONS);

    // B2 fix: Log successful student login
    await logAdminAction({
      adminUsername: 'SYSTEM',
      action: 'STUDENT_LOGIN',
      studentId: student.id,
      studentRegNo: student.register_no,
      details: 'Student login successful',
      ipAddress: req.ip
    });

    // Return token in payload for cross-domain Bearer auth fallback
    return res.json({
      success: true,
      message: 'Login successful.',
      mustChangePassword: Boolean(student.must_change_password),
      user: {
        id: student.id,
        role: 'STUDENT',
        registerNo: student.register_no,
        name: student.name,
        email: student.email || null,
        year: student.year !== null && student.year !== undefined ? student.year : null,
        section: student.section || null,
        status: student.status,
        isLocked: Boolean(student.is_locked),
        mustChangePassword: Boolean(student.must_change_password)
      }
    });
  } catch (error) {
    console.error('[loginStudent Error]:', error);
    // S11 fix: Mask database credentials and server internal details
    return res.status(500).json({
      success: false,
      message: 'An unexpected error occurred during login. Please try again.'
    });
  }
};

/**
 * Admin / Faculty Login
 */
const loginAdmin = async (req, res) => {
  try {
    const { username, password } = req.body;

    if (!username || !password) {
      return res.status(400).json({
        success: false,
        message: 'Username and Password are required.'
      });
    }

    const cleanUsername = String(username).trim().toLowerCase();

    // M1 fix: Composite IP + account lockout to prevent denial-of-service on admin accounts
    const clientIp = String(req.ip || 'ip').replace(/[^a-zA-Z0-9_.-]/g, '_');
    const lockKey = `login:admin:${cleanUsername}:${clientIp}`;
    if (await isLocked(lockKey)) {
      return res.status(429).json({
        success: false,
        message: 'Too many failed login attempts for this administrative account. Please try again after 15 minutes.'
      });
    }

    const [rows] = await pool.query(
      'SELECT id, username, password, name, email, department, token_version FROM admins WHERE LOWER(username) = ?',
      [cleanUsername]
    );

    // S7 fix: Timing leak prevention using dummy bcrypt hash
    if (rows.length === 0) {
      await bcrypt.compare(String(password), DUMMY_HASH);
      await recordFailure(lockKey);
      // Low 2 fix: Don't flood audit_logs for non-existent admin usernames
      return res.status(401).json({
        success: false,
        message: 'Invalid Admin username or password.'
      });
    }

    const admin = rows[0];
    if (Buffer.byteLength(String(password), 'utf8') > 72) return res.status(401).json({ success: false, message: 'Invalid administrative username or password.' });
    const isMatch = await verifyPassword(password, admin.password);

    if (!isMatch) {
      await recordFailure(lockKey);
      await logAdminAction({
        adminId: admin.id,
        adminUsername: admin.username,
        action: 'ADMIN_LOGIN_FAILED',
        details: 'Failed admin login attempt (invalid password)',
        ipAddress: req.ip
      });
      return res.status(401).json({
        success: false,
        message: 'Invalid Admin username or password.'
      });
    }

    // Clear failures on success
    await clearFailures(lockKey);

    // S13 fix: Admin token TTL restricted to 12 hours
    const token = jwt.sign(
      {
        id: admin.id,
        role: 'ADMIN',
        username: admin.username,
        name: admin.name,
        department: admin.department,
        tokenVersion: admin.token_version || 1
      },
      JWT_SECRET,
      { expiresIn: '12h' }
    );

    res.cookie('token', token, ADMIN_COOKIE_OPTIONS);

    // B2 fix: Log successful admin login
    await logAdminAction({
      adminId: admin.id,
      adminUsername: admin.username,
      action: 'ADMIN_LOGIN',
      details: `Admin ${admin.username} logged in successfully`,
      ipAddress: req.ip
    });

    // Return token in payload for cross-domain Bearer auth fallback
    return res.json({
      success: true,
      message: 'Admin login successful.',
      user: {
        id: admin.id,
        role: 'ADMIN',
        username: admin.username,
        name: admin.name,
        email: admin.email,
        department: admin.department
      }
    });
  } catch (error) {
    console.error('[loginAdmin Error]:', error);
    // S11 fix: Mask database credentials and server internal details
    return res.status(500).json({
      success: false,
      message: 'An unexpected error occurred during admin login. Please try again.'
    });
  }
};

/**
 * Logout
 * Clears cookie and increments token_version to invalidate existing JWT sessions
 */
const logout = async (req, res) => {
  try {
    let token = req.cookies?.token;
    if (!token && req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
      token = req.headers.authorization.split(' ')[1];
    }
    if (token) {
      try {
        const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
        if (decoded?.id && decoded?.role && ['ADMIN', 'STUDENT'].includes(decoded.role)) {
          const table = decoded.role === 'ADMIN' ? 'admins' : 'students';
          await pool.query(
            `UPDATE ${table} SET token_version = COALESCE(token_version, 1) + 1 WHERE id = ?`,
            [decoded.id]
          ).catch(() => {});
          invalidateTokenCache(decoded.role, decoded.id);
        }
      } catch (jwtErr) {
        // Token was invalid or expired, continue to clear cookie
      }
    }
  } catch (e) {
    // ignore
  }

  res.clearCookie('token', COOKIE_OPTIONS);
  return res.json({
    success: true,
    message: 'Logged out successfully.'
  });
};

/**
 * Get current authenticated user profile
 */
const getCurrentUser = async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Not authenticated' });
    }

    if (req.user.role === 'ADMIN') {
      const [rows] = await pool.query(
        'SELECT id, username, name, email, department FROM admins WHERE id = ?',
        [req.user.id]
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, message: 'Admin account not found' });
      }
      return res.json({
        success: true,
        user: { ...rows[0], role: 'ADMIN' }
      });
    }

    if (req.user.role === 'STUDENT') {
      const [rows] = await pool.query(
        `SELECT id, register_no, name, dob, year, section, status, is_locked, 
                submission_date, rejection_reason, declaration_accepted, photo_path 
         FROM students WHERE id = ?`,
        [req.user.id]
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, message: 'Student account not found' });
      }
      const s = rows[0];
      return res.json({
        success: true,
        user: {
          id: s.id,
          role: 'STUDENT',
          registerNo: s.register_no,
          name: s.name,
          dob: s.dob,
          year: s.year !== null && s.year !== undefined ? s.year : null,
          section: s.section || null,
          status: s.status,
          isLocked: Boolean(s.is_locked),
          submissionDate: s.submission_date,
          rejectionReason: s.rejection_reason,
          declarationAccepted: Boolean(s.declaration_accepted),
          photoPath: s.photo_path
        }
      });
    }

    return res.status(400).json({ success: false, message: 'Unknown role' });
  } catch (error) {
    console.error('[getCurrentUser Error]:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch user state.' });
  }
};

/**
 * Self-service password change for authenticated users (Faculty/Admin or Student)
 */
const changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        message: 'Current password and new password are required.'
      });
    }

    const { id, role } = req.user;

    // S7 fix: Strict institutional password policy validation
    const pwPolicyErr = checkPassword(newPassword, { minLength: role === 'ADMIN' ? 12 : 8 });
    if (pwPolicyErr) {
      return res.status(400).json({ success: false, message: pwPolicyErr });
    }

    if (role === 'ADMIN') {
      const [admins] = await pool.query('SELECT password FROM admins WHERE id = ?', [id]);
      if (admins.length === 0) {
        return res.status(404).json({ success: false, message: 'Admin account not found.' });
      }
      const isMatch = await verifyPassword(currentPassword, admins[0].password);
      if (!isMatch) {
        return res.status(401).json({ success: false, message: 'Current password is incorrect.' });
      }
      const hashed = await bcrypt.hash(String(newPassword), 12);
      await pool.query(
        'UPDATE admins SET password = ?, token_version = COALESCE(token_version, 1) + 1 WHERE id = ?',
        [hashed, id]
      );
      invalidateTokenCache('ADMIN', id);
      return res.json({ success: true, message: 'Password updated successfully. Existing sessions have been revoked.' });
    } else if (role === 'STUDENT') {
      const [students] = await pool.query('SELECT password, register_no, dob, name, email FROM students WHERE id = ?', [id]);
      if (students.length === 0) {
        return res.status(404).json({ success: false, message: 'Student account not found.' });
      }
      const isMatch = await verifyPassword(currentPassword, students[0].password);
      if (!isMatch) {
        return res.status(401).json({ success: false, message: 'Current password is incorrect.' });
      }

      // Prevent reusing same password
      const isSame = await verifyPassword(newPassword, students[0].password);
      if (isSame) {
        return res.status(400).json({ success: false, message: 'New password cannot be the same as your current password.' });
      }

      // Check against student register number and dob
      const studentPwErr = checkPassword(newPassword, {
        registerNo: students[0].register_no,
        dob: students[0].dob,
        minLength: 8
      });
      if (studentPwErr) {
        return res.status(400).json({ success: false, message: studentPwErr });
      }

      const hashed = await bcrypt.hash(String(newPassword), 12);
      await pool.query(
        'UPDATE students SET password = ?, token_version = COALESCE(token_version, 1) + 1, must_change_password = 0 WHERE id = ?',
        [hashed, id]
      );
      invalidateTokenCache('STUDENT', id);

      // Send security alert email if student has email
      if (students[0].email) {
        const tpl = passwordChangedNotice({ name: students[0].name, registerNo: students[0].register_no });
        sendNow({
          toEmail: students[0].email,
          toName: students[0].name,
          subject: tpl.subject,
          htmlContent: tpl.html,
          studentId: students[0].id,
          template: 'passwordChangedNotice'
        }).catch(err => console.error('[ChangePassword Email Error]:', err));
      }

      return res.json({ success: true, message: 'Password updated successfully. Existing sessions have been revoked.' });
    }

    return res.status(400).json({ success: false, message: 'Unknown role.' });
  } catch (error) {
    console.error('[changePassword Error]:', error);
    return res.status(500).json({ success: false, message: 'Failed to update password.' });
  }
};


/**
 * Verify Student Email with 6-Digit Code
 * POST /api/auth/student/verify-email
 * Body: { pendingToken, code }
 */
const verifyEmail = async (req, res) => {
  try {
    const studentId = readPendingToken(req);
    if (!studentId) {
      return res.status(401).json({
        success: false,
        code: 'SESSION_EXPIRED',
        message: 'Verification session expired or invalid. Please sign in again.'
      });
    }

    const { code } = req.body;
    if (!code || String(code).trim().length !== 6) {
      return res.status(400).json({ success: false, message: 'Valid 6-digit verification code is required.' });
    }

    // Rate limiting & lockout protection on brute-forcing verification codes
    const verifyLockKey = `verify-email:${studentId}`;
    if (await isLocked(verifyLockKey)) {
      return res.status(429).json({
        success: false,
        code: 'ACCOUNT_LOCKED',
        message: 'Too many incorrect verification attempts. Please wait 15 minutes before trying again.'
      });
    }

    const result = await checkCode(studentId, String(code).trim());
    if (!result.valid) {
      await recordFailure(verifyLockKey);
      return res.status(400).json({
        success: false,
        code: result.error,
        message: result.message,
        remainingAttempts: result.remainingAttempts
      });
    }

    // Clear verification lockout on success
    await clearFailures(verifyLockKey);

    // Code verified! Fetch student to issue session token
    const [rows] = await pool.query(
      'SELECT id, register_no, name, dob, email, year, section, status, is_locked, token_version, must_change_password FROM students WHERE id = ?',
      [studentId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Student record not found.' });
    }
    const student = rows[0];

    // Issue JWT session cookie
    const token = jwt.sign(
      {
        id: student.id,
        role: 'STUDENT',
        registerNo: student.register_no,
        name: student.name,
        year: student.year !== null && student.year !== undefined ? student.year : null,
        section: student.section || null,
        tokenVersion: student.token_version || 1
      },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.cookie('token', token, COOKIE_OPTIONS);

    // Send E2 ("Account Created / Activated") in background
    const tpl = accountCreated({ name: student.name, registerNo: student.register_no });
    sendInBackground({
      toEmail: student.email,
      toName: student.name,
      subject: tpl.subject,
      htmlContent: tpl.html,
      studentId: student.id,
      template: 'accountCreated'
    });

    await logAdminAction({
      adminUsername: 'SYSTEM',
      action: 'STUDENT_EMAIL_VERIFIED',
      studentId: student.id,
      studentRegNo: student.register_no,
      details: 'Student email verified and session activated.',
      ipAddress: req.ip
    });

    return res.json({
      success: true,
      message: 'Email verified successfully! Welcome to the Student Portal.',
      token,
      user: {
        id: student.id,
        role: 'STUDENT',
        registerNo: student.register_no,
        name: student.name,
        email: student.email || null,
        year: student.year !== null && student.year !== undefined ? student.year : null,
        section: student.section || null,
        status: student.status,
        isLocked: Boolean(student.is_locked),
        mustChangePassword: Boolean(student.must_change_password)
      }
    });
  } catch (error) {
    console.error('[verifyEmail Error]:', error);
    return res.status(500).json({ success: false, message: 'Failed to verify code. Please try again.' });
  }
};

/**
 * Resend 6-Digit Email Verification Code
 * POST /api/auth/student/resend-code
 * Body: { pendingToken }
 */
const resendVerificationCode = async (req, res) => {
  try {
    const studentId = readPendingToken(req);
    if (!studentId) {
      return res.status(401).json({
        success: false,
        code: 'SESSION_EXPIRED',
        message: 'Verification session expired or invalid. Please sign in again.'
      });
    }

    const [rows] = await pool.query(
      'SELECT id, name, email, email_verified FROM students WHERE id = ?',
      [studentId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Student record not found.' });
    }
    const student = rows[0];

    if (student.email_verified === 1) {
      return res.status(400).json({ success: false, message: 'This student email is already verified. Please sign in.' });
    }

    const issueRes = await issueCode(student.id, student.email);
    if (issueRes.error) {
      return res.status(429).json({
        success: false,
        code: issueRes.error,
        message: issueRes.message,
        waitSeconds: issueRes.waitSeconds
      });
    }

    // Send email E1 synchronously
    const tpl = verificationCode({ name: student.name, code: issueRes.code, validMinutes: 10 });
    const emailRes = await sendNow({
      toEmail: student.email,
      toName: student.name,
      subject: tpl.subject,
      htmlContent: tpl.html,
      studentId: student.id,
      template: 'verificationCode'
    });

    return res.json({
      success: true,
      message: 'A new 6-digit verification code has been sent to your email.',
      emailMasked: maskEmail(student.email),
      emailSent: Boolean(emailRes.success)
    });
  } catch (error) {
    console.error('[resendVerificationCode Error]:', error);
    return res.status(500).json({ success: false, message: 'Failed to resend verification code. Please try again.' });
  }
};

/**
 * Change Pending Registration Email
 * POST /api/auth/student/change-pending-email
 * Body: { pendingToken, newEmail }
 */
const changePendingEmail = async (req, res) => {
  try {
    const studentId = readPendingToken(req);
    if (!studentId) {
      return res.status(401).json({
        success: false,
        code: 'SESSION_EXPIRED',
        message: 'Verification session expired or invalid. Please sign in again.'
      });
    }

    const { newEmail } = req.body;
    if (!newEmail) {
      return res.status(400).json({ success: false, message: 'New email address is required.' });
    }
    const cleanEmail = String(newEmail).trim().toLowerCase();
    if (!validateEmail(cleanEmail) || cleanEmail.length > 100) {
      return res.status(400).json({ success: false, message: 'A valid email address is required.' });
    }

    const [rows] = await pool.query(
      'SELECT id, name, email, email_verified, register_no FROM students WHERE id = ?',
      [studentId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Student record not found.' });
    }
    const student = rows[0];

    if (student.email_verified === 1) {
      return res.status(400).json({ success: false, message: 'Cannot change email for an already-verified account.' });
    }

    // H1 Fix: Enforce whitelist pre-registered email binding on pending email changes
    const [whitelistRows] = await pool.query(
      'SELECT email FROM student_whitelist WHERE register_no = ?',
      [student.register_no]
    );
    if (whitelistRows.length > 0 && whitelistRows[0].email && String(whitelistRows[0].email).trim()) {
      const authorizedEmail = String(whitelistRows[0].email).trim().toLowerCase();
      if (cleanEmail !== authorizedEmail) {
        return res.status(403).json({
          success: false,
          message: `Pending email must match the pre-registered department whitelist email (${maskEmail(authorizedEmail)}). Please contact the department if your email has changed.`
        });
      }
    }

    // Optional institutional domain enforcement via env
    if (process.env.REQUIRE_INSTITUTIONAL_EMAIL === 'true' && !cleanEmail.endsWith('@aamec.edu.in')) {
      return res.status(400).json({
        success: false,
        message: 'Registration requires an official institutional email address (@aamec.edu.in).'
      });
    }

    // Check if new email is in use
    const [dupRows] = await pool.query(
      'SELECT id FROM students WHERE LOWER(email) = LOWER(?) AND id != ?',
      [cleanEmail, studentId]
    );
    if (dupRows.length > 0) {
      return res.status(409).json({ success: false, message: 'This email address is already in use by another student.' });
    }

    // ATOMIC FIX: Issue new code FIRST before modifying database
    const issueRes = await issueCode(student.id, cleanEmail);
    if (issueRes.error) {
      return res.status(429).json({
        success: false,
        code: issueRes.error,
        message: issueRes.message,
        waitSeconds: issueRes.waitSeconds
      });
    }

    // Update email on student record only after code generation succeeds (preserve department whitelist email)
    await pool.query('UPDATE students SET email = ? WHERE id = ?', [cleanEmail, studentId]);

    // Send email E1 synchronously
    const tpl = verificationCode({ name: student.name, code: issueRes.code, validMinutes: 10 });
    const emailRes = await sendNow({
      toEmail: cleanEmail,
      toName: student.name,
      subject: tpl.subject,
      htmlContent: tpl.html,
      studentId: student.id,
      template: 'verificationCode'
    });

    return res.json({
      success: true,
      message: 'Email updated successfully and a new verification code has been sent.',
      emailMasked: maskEmail(cleanEmail),
      emailSent: Boolean(emailRes.success)
    });
  } catch (error) {
    console.error('[changePendingEmail Error]:', error);
    return res.status(500).json({ success: false, message: 'Failed to update email. Please try again.' });
  }
};


/**
 * -------------------------------------------------------------
 * Student Self-Service Forgot Password & Reset Controller
 * High-security 3-step verification flow:
 * Step 1: Request Reset Code (Validates Reg No & DOB, dispatches 6-digit OTP to verified email)
 * Step 2: Verify Reset Code (Validates 6-digit OTP, returns signed reset authorization token)
 * Step 3: Set New Password (Validates password policy, revokes prior sessions, clears lockouts)
 * -------------------------------------------------------------
 */

/**
 * Step 1: Request Password Reset Code
 * Route: POST /api/auth/forgot-password/request
 * Body: { registerNo, dob }
 */
const requestPasswordReset = async (req, res) => {
  try {
    const { registerNo, dob } = req.body;
    const cleanReg = cleanRegisterNo(registerNo);
    const normalizedDob = normalizeDob(dob);

    if (!cleanReg || !normalizedDob || !validateRegisterNo(cleanReg)) {
      return res.status(400).json({
        success: false,
        message: 'Valid Register Number and Date of Birth (DD/MM/YYYY) are required.'
      });
    }

    // Rate limiting: 5 attempts per 15 minutes per register number
    const lockKey = `forgot:reg:${cleanReg}`;
    if (await isLocked(lockKey)) {
      return res.status(429).json({
        success: false,
        message: 'Too many password reset attempts for this Register Number. Please try again after 15 minutes.'
      });
    }

    // Query student database
    const [students] = await pool.query(
      'SELECT id, name, register_no, dob, email, is_locked, email_verified FROM students WHERE LOWER(register_no) = LOWER(?)',
      [cleanReg]
    );

    if (students.length === 0 || normalizeDob(students[0].dob) !== normalizedDob) {
      await recordFailure(lockKey);
      return res.status(404).json({
        success: false,
        message: 'No registered student account found matching this Register Number and Date of Birth.'
      });
    }

    const student = students[0];

    // Check administrative lock status
    if (student.is_locked === 1) {
      return res.status(403).json({
        success: false,
        message: 'This account has been placed on administrative hold. Please contact the department office (+91 99448 23120).'
      });
    }

    // Require verified institutional email
    if (!student.email || student.email_verified === 0) {
      return res.status(400).json({
        success: false,
        message: 'No verified email address is associated with this account. Please contact the department administrator to verify your email.'
      });
    }

    // Clear failed attempts counter upon successful credential match
    await clearFailures(lockKey);

    // Issue cryptographic 6-digit reset code
    const issueRes = await issueResetCode(student.id, student.email);
    if (issueRes.error) {
      return res.status(429).json({
        success: false,
        code: issueRes.error,
        message: issueRes.message,
        waitSeconds: issueRes.waitSeconds
      });
    }

    // Dispatch executive dual-logo reset email
    const tpl = passwordResetCode({ name: student.name, code: issueRes.code, validMinutes: 10 });
    const emailRes = await sendNow({
      toEmail: student.email,
      toName: student.name,
      subject: tpl.subject,
      htmlContent: tpl.html,
      studentId: student.id,
      template: 'passwordResetCode'
    });

    // Generate signed pending reset session token (15-minute validity)
    const pendingResetToken = jwt.sign(
      { studentId: student.id, registerNo: student.register_no, purpose: 'PASSWORD_RESET_PENDING' },
      JWT_SECRET,
      { expiresIn: '15m' }
    );

    return res.json({
      success: true,
      message: `A 6-digit security code has been sent to your registered email address (${maskEmail(student.email)}).`,
      emailMasked: maskEmail(student.email),
      pendingResetToken,
      emailSent: Boolean(emailRes.success)
    });
  } catch (error) {
    console.error('[requestPasswordReset Error]:', error);
    return res.status(500).json({ success: false, message: 'Failed to initiate password reset. Please try again.' });
  }
};

/**
 * Step 2: Verify Password Reset Code
 * Route: POST /api/auth/forgot-password/verify-code
 * Body: { pendingResetToken, code }
 */
const verifyPasswordResetCode = async (req, res) => {
  try {
    const { pendingResetToken, code } = req.body;
    if (!pendingResetToken || !code) {
      return res.status(400).json({
        success: false,
        message: 'Pending reset session and 6-digit code are required.'
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(pendingResetToken, JWT_SECRET, { algorithms: ['HS256'] });
    } catch {
      return res.status(401).json({
        success: false,
        message: 'Password reset session has expired or is invalid. Please request a new code.'
      });
    }

    if (decoded.purpose !== 'PASSWORD_RESET_PENDING' || !decoded.studentId) {
      return res.status(403).json({
        success: false,
        message: 'Invalid reset authorization credentials.'
      });
    }

    // Validate 6-digit code against HMAC hash
    const checkRes = await checkResetCode(decoded.studentId, code);
    if (!checkRes.valid) {
      return res.status(400).json({
        success: false,
        code: checkRes.error,
        message: checkRes.message,
        remainingAttempts: checkRes.remainingAttempts
      });
    }

    // Generate authorized reset token (10-minute validity)
    const resetAuthToken = jwt.sign(
      {
        studentId: decoded.studentId,
        registerNo: decoded.registerNo,
        resetToken: checkRes.resetToken,
        purpose: 'PASSWORD_RESET_AUTHORIZED'
      },
      JWT_SECRET,
      { expiresIn: '10m' }
    );

    return res.json({
      success: true,
      message: 'Code verified successfully! You may now create your new password.',
      resetAuthToken
    });
  } catch (error) {
    console.error('[verifyPasswordResetCode Error]:', error);
    return res.status(500).json({ success: false, message: 'Failed to verify reset code. Please try again.' });
  }
};

/**
 * Step 3: Set New Password
 * Route: POST /api/auth/forgot-password/reset
 * Body: { resetAuthToken, newPassword, confirmPassword }
 */
const resetPasswordWithToken = async (req, res) => {
  try {
    const { resetAuthToken, newPassword, confirmPassword } = req.body;

    if (!resetAuthToken || !newPassword) {
      return res.status(400).json({
        success: false,
        message: 'Reset authorization token and new password are required.'
      });
    }

    if (newPassword !== confirmPassword) {
      return res.status(400).json({
        success: false,
        message: 'New password and confirmation password do not match.'
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(resetAuthToken, JWT_SECRET, { algorithms: ['HS256'] });
    } catch {
      return res.status(401).json({
        success: false,
        message: 'Password reset authorization has expired. Please start again.'
      });
    }

    if (decoded.purpose !== 'PASSWORD_RESET_AUTHORIZED' || !decoded.studentId || !decoded.resetToken) {
      return res.status(403).json({
        success: false,
        message: 'Unauthorized password reset request.'
      });
    }

    // Fetch student particulars for password policy checks
    const [students] = await pool.query(
      'SELECT id, name, register_no, dob, email, password FROM students WHERE id = ?',
      [decoded.studentId]
    );

    if (students.length === 0) {
      return res.status(404).json({ success: false, message: 'Student account not found.' });
    }

    const student = students[0];

    // Enforce strict institutional password policy
    const pwPolicyErr = checkPassword(newPassword, {
      registerNo: student.register_no,
      dob: student.dob,
      minLength: 8
    });
    if (pwPolicyErr) {
      return res.status(400).json({ success: false, message: pwPolicyErr });
    }

    // Prevent re-using the identical existing password
    const isSamePassword = await bcrypt.compare(String(newPassword), student.password);
    if (isSamePassword) {
      return res.status(400).json({
        success: false,
        message: 'New password cannot be the same as your previous password.'
      });
    }

    // Verify and consume one-time reset token from database
    const tokenValid = await verifyResetToken(decoded.studentId, decoded.resetToken);
    if (!tokenValid.valid) {
      return res.status(401).json({
        success: false,
        message: tokenValid.message || 'Password reset authorization has already been used or has expired.'
      });
    }

    // Hash with bcrypt 12 rounds
    const hashedPassword = await bcrypt.hash(String(newPassword), 12);

    // Update password, increment token_version (invalidating any old sessions on other devices), clear must_change_password
    await pool.query(
      `UPDATE students 
       SET password = ?, 
           token_version = COALESCE(token_version, 1) + 1, 
           must_change_password = 0, 
           updated_at = NOW() 
       WHERE id = ?`,
      [hashedPassword, student.id]
    );

    // Clear login and verification lockout counters
    await clearFailures(`verify:${student.register_no}`);
    await clearFailures(`login:student:${student.register_no}`);
    invalidateTokenCache('STUDENT', student.id);

    // Dispatch security notice email
    const tpl = passwordChangedNotice({ name: student.name, registerNo: student.register_no });
    sendNow({
      toEmail: student.email,
      toName: student.name,
      subject: tpl.subject,
      htmlContent: tpl.html,
      studentId: student.id,
      template: 'passwordChangedNotice'
    }).catch(err => console.error('[PasswordChangeNotice Email Error]:', err));

    return res.json({
      success: true,
      message: 'Password reset successfully! You can now log in securely with your new password.'
    });
  } catch (error) {
    console.error('[resetPasswordWithToken Error]:', error);
    return res.status(500).json({ success: false, message: 'Failed to reset password. Please try again.' });
  }
};

module.exports = {
  verifyEmail,
  resendVerificationCode,
  changePendingEmail,
  loginStudent,
  loginAdmin,
  logout,
  getCurrentUser,
  changePassword,
  verifyStudentEligibility,
  registerStudent,
  requestPasswordReset,
  verifyPasswordResetCode,
  resetPasswordWithToken
};
