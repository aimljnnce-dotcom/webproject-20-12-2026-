const crypto = require("node:crypto");
const { COOKIE_NAME, getCookie, httpError, setSessionCookie } = require("./http");
const { safeEqual } = require("./validation");

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const LOCKOUT_MAX_FAILURES = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;

const ARGON2_OPTS = {
  memory: 19456,
  passes: 2,
  parallelism: 1,
  tagLength: 32
};

function hashPassword(password, saltHex) {
  return new Promise((resolve, reject) => {
    const nonce = Buffer.from(saltHex, "hex");
    crypto.argon2("argon2id", {
      message: password,
      nonce,
      ...ARGON2_OPTS
    }, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(`argon2id$m=${ARGON2_OPTS.memory},t=${ARGON2_OPTS.passes},p=${ARGON2_OPTS.parallelism}$${derivedKey.toString("hex")}`);
    });
  });
}

function hashPasswordSync(password, saltHex) {
  const derivedKey = crypto.argon2Sync("argon2id", {
    message: password,
    nonce: Buffer.from(saltHex, "hex"),
    ...ARGON2_OPTS
  });
  return `argon2id$m=${ARGON2_OPTS.memory},t=${ARGON2_OPTS.passes},p=${ARGON2_OPTS.parallelism}$${derivedKey.toString("hex")}`;
}

function verifyPassword(password, saltHex, storedHash) {
  return new Promise((resolve, reject) => {
    if (typeof password !== "string" || !saltHex || !storedHash) {
      return resolve(false);
    }
    if (storedHash.startsWith("argon2id$")) {
      const parts = storedHash.split("$");
      const digestHex = parts[2] || "";
      if (!digestHex) return resolve(false);
      crypto.argon2("argon2id", {
        message: password,
        nonce: Buffer.from(saltHex, "hex"),
        ...ARGON2_OPTS
      }, (error, derivedKey) => {
        if (error) return reject(error);
        const expected = Buffer.from(digestHex, "hex");
        resolve(expected.length === derivedKey.length && safeEqual(derivedKey, expected));
      });
      return;
    }
    // Legacy scrypt backward compatibility for existing persisted accounts
    crypto.scrypt(password, saltHex, 64, (error, derivedKey) => {
      if (error) return reject(error);
      const expected = Buffer.from(storedHash, "hex");
      resolve(expected.length === derivedKey.length && safeEqual(derivedKey, expected));
    });
  });
}

async function maybeUpgradePasswordHash(db, table, userId, password, storedHash) {
  if (!storedHash || storedHash.startsWith("argon2id$")) return;
  const newSalt = crypto.randomBytes(16).toString("hex");
  const newHash = await hashPassword(password, newSalt);
  db.prepare(`UPDATE ${table} SET password_salt = ?, password_hash = ? WHERE id = ?`).run(newSalt, newHash, userId);
}

function seedPasswordRecord(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { salt, passwordHash: hashPasswordSync(password, salt) };
}

function hashSessionToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function isSpUser(user) {
  return user?.role === "sp";
}

function isLawEnforcementRole(role) {
  return role === "police" || role === "sp";
}

function isLawEnforcementUser(user) {
  return isLawEnforcementRole(user?.role);
}

function officerFkId(user) {
  return user?.role === "police" ? user.id : null;
}

function publicUser(user, role) {
  const base = {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone || "",
    role,
    emailVerified: Boolean(user.email_verified),
    phoneVerified: Boolean(user.phone_verified),
    twoFactorEnabled: isLawEnforcementRole(role) ? true : Boolean(user.two_factor_enabled),
    twoFactorChannel: user.two_factor_channel === "sms" ? "sms" : "email",
    lastLoginAt: user.last_login_at || ""
  };
  if (role === "police") {
    base.policeId = user.police_id;
    base.designation = user.designation || "Police Officer";
    base.station = user.station;
    base.officerRole = user.officer_role || "officer";
    base.accountApprovalStatus = user.account_approval_status || "approved";
    base.policeIdStatus = user.police_id_status || "active";
  } else if (role === "sp") {
    base.spId = user.sp_id;
    base.policeId = user.sp_id;
    base.designation = user.designation || "Superintendent of Police";
    base.station = user.station;
    base.isInitialSp = Boolean(user.is_initial_sp);
    base.mustChangePassword = Boolean(user.must_change_password);
    base.accountApprovalStatus = "approved";
  }
  return base;
}

function enforceLimit(rateLimits, key, limit, windowMs, message) {
  const now = Date.now();
  const attempts = (rateLimits.get(key) || []).filter(time => now - time < windowMs);
  if (attempts.length >= limit) throw httpError(429, message);
  attempts.push(now);
  rateLimits.set(key, attempts);
}

function cleanupExpiredState(db, rateLimits) {
  const now = Date.now();
  db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
  db.prepare("DELETE FROM password_reset_codes WHERE expires_at <= ?").run(now);
  try {
    db.prepare("DELETE FROM otp_challenges WHERE expires_at <= ?").run(now - 60 * 60 * 1000);
  } catch {}
  for (const [key, attempts] of rateLimits) {
    const recent = attempts.filter(time => now - time < 15 * 60 * 1000);
    if (recent.length) rateLimits.set(key, recent);
    else rateLimits.delete(key);
  }
}

function createSession(db, response, user, meta = {}) {
  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashSessionToken(token);
  const sessionId = crypto.randomUUID();
  const now = new Date();
  const nowIso = now.toISOString();
  const ip = String(meta.ip || "").slice(0, 80);
  const ua = String(meta.userAgent || "").slice(0, 220);

  db.prepare(`
    INSERT INTO sessions (token_hash, session_id, user_id, role, ip_address, user_agent, last_seen_at, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(tokenHash, sessionId, user.id, user.role, ip, ua, nowIso, now.getTime() + SESSION_TTL_MS, nowIso);
  setSessionCookie(response, token, SESSION_TTL_MS);
  return { token, tokenHash, sessionId };
}

function getSessionTokenHash(request) {
  const token = getCookie(request, COOKIE_NAME);
  return token ? hashSessionToken(token) : "";
}

function getSessionUser(request, db) {
  const tokenHash = getSessionTokenHash(request);
  if (!tokenHash) return null;
  const session = db.prepare(`
    SELECT token_hash, user_id, role, expires_at, last_seen_at
    FROM sessions
    WHERE token_hash = ?
  `).get(tokenHash);
  if (!session || session.expires_at <= Date.now()) {
    if (session) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  let row = null;
  if (session.role === "police") {
    row = db.prepare(`
      SELECT id, police_id, name, designation, email, phone, station, officer_role, active, email_verified, phone_verified,
             two_factor_enabled, two_factor_channel, account_approval_status, police_id_status, last_login_at
      FROM police_officers
      WHERE id = ? AND active = 1 AND account_approval_status = 'approved'
        AND COALESCE(police_id_status, 'active') = 'active'
        AND email_verified = 1 AND phone_verified = 1
    `).get(session.user_id);
  } else if (session.role === "sp") {
    row = db.prepare(`
      SELECT id, sp_id, name, designation, email, phone, station, active, is_initial_sp, must_change_password,
             email_verified, phone_verified, two_factor_enabled, two_factor_channel, last_login_at
      FROM sp_accounts
      WHERE id = ? AND active = 1 AND email_verified = 1 AND phone_verified = 1
    `).get(session.user_id);
  } else if (session.role === "citizen") {
    row = db.prepare(`
      SELECT id, name, email, phone, email_verified, phone_verified,
             two_factor_enabled, two_factor_channel, last_login_at
      FROM citizens
      WHERE id = ? AND email_verified = 1 AND phone_verified = 1
    `).get(session.user_id);
  }

  if (!row) {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }

  // Throttle session last_seen_at updates cleanly (every 60s)
  const lastSeenMs = session.last_seen_at ? Date.parse(session.last_seen_at) : 0;
  if (!lastSeenMs || Date.now() - lastSeenMs > 60 * 1000) {
    db.prepare("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?").run(new Date().toISOString(), tokenHash);
  }
  return publicUser(row, session.role);
}

function listUserSessions(db, user, currentTokenHash = "") {
  return db.prepare(`
    SELECT session_id AS sessionId, token_hash AS tokenHash, ip_address AS ipAddress,
           user_agent AS userAgent, last_seen_at AS lastSeenAt,
           created_at AS createdAt, expires_at AS expiresAt
    FROM sessions
    WHERE user_id = ? AND role = ? AND expires_at > ?
    ORDER BY created_at DESC
  `).all(user.id, user.role, Date.now()).map(row => ({
    sessionId: row.sessionId || row.tokenHash.slice(0, 12),
    ipAddress: row.ipAddress || "Unknown",
    userAgent: row.userAgent || "Browser session",
    lastSeenAt: row.lastSeenAt || row.createdAt,
    createdAt: row.createdAt,
    expiresAt: new Date(row.expiresAt).toISOString(),
    isCurrent: Boolean(currentTokenHash && row.tokenHash === currentTokenHash)
  }));
}

function deleteSession(request, db) {
  const tokenHash = getSessionTokenHash(request);
  if (!tokenHash) return;
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
}

function revokeSessions(db, userId) {
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
}

function revokeOtherSessions(db, userId, keepTokenHash) {
  const res = db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?").run(userId, keepTokenHash);
  return res.changes;
}

function revokeSessionById(db, userId, sessionId) {
  const res = db.prepare("DELETE FROM sessions WHERE user_id = ? AND session_id = ?").run(userId, sessionId);
  return res.changes;
}

function recordFailedLogin(db, table, userRow) {
  if (!userRow) return { locked: false, attempts: 0 };
  const nextAttempts = Number(userRow.failed_login_attempts || 0) + 1;
  const now = Date.now();
  const lockedUntil = nextAttempts >= LOCKOUT_MAX_FAILURES ? now + LOCKOUT_DURATION_MS : 0;
  db.prepare(`UPDATE ${table} SET failed_login_attempts = ?, locked_until = ? WHERE id = ?`)
    .run(nextAttempts, lockedUntil, userRow.id);
  return { locked: lockedUntil > now, attempts: nextAttempts, lockedUntil };
}

function resetLoginFailures(db, table, userId, { ip = "", userAgent = "", timestamp = new Date().toISOString() } = {}) {
  db.prepare(`
    UPDATE ${table}
    SET failed_login_attempts = 0, locked_until = 0, last_login_at = ?, last_login_ip = ?, last_login_ua = ?
    WHERE id = ?
  `).run(timestamp, String(ip).slice(0, 80), String(userAgent).slice(0, 220), userId);
}

function isSuspiciousLogin(userRow, ip, userAgent) {
  if (!userRow || !userRow.last_login_at) return false;
  if (Number(userRow.failed_login_attempts || 0) >= 3) return true;
  if (userRow.last_login_ip && ip && userRow.last_login_ip !== String(ip).slice(0, 80)) return true;
  if (userRow.last_login_ua && userAgent && userRow.last_login_ua !== String(userAgent).slice(0, 220)) return true;
  return false;
}

function requireRole(user, roles) {
  if (!user) throw httpError(401, "Please sign in to continue.");
  if (!user.emailVerified || !user.phoneVerified) {
    throw httpError(403, "Complete both email and mobile OTP verification before accessing private features.");
  }
  const allowed = Array.isArray(roles) ? roles : [roles];
  if (allowed.includes("police") && user.role === "police" && user.accountApprovalStatus && user.accountApprovalStatus !== "approved") {
    throw httpError(403, "Police dashboard access requires administrator approval.");
  }
  if (!allowed.includes(user.role)) throw httpError(403, "You are not authorized to perform this action.");
  return user;
}

function requireSupervisor(user) {
  requireRole(user, ["police", "sp"]);
  if (user.role !== "sp" && !["supervisor", "admin"].includes(user.officerRole)) {
    throw httpError(403, "Supervisor authorization is required for this command action.");
  }
  return user;
}

module.exports = {
  LOCKOUT_DURATION_MS,
  LOCKOUT_MAX_FAILURES,
  SESSION_TTL_MS,
  cleanupExpiredState,
  createSession,
  deleteSession,
  enforceLimit,
  getSessionTokenHash,
  getSessionUser,
  hashPassword,
  hashPasswordSync,
  hashSessionToken,
  isLawEnforcementRole,
  isLawEnforcementUser,
  isSpUser,
  isSuspiciousLogin,
  listUserSessions,
  maybeUpgradePasswordHash,
  officerFkId,
  publicUser,
  recordFailedLogin,
  requireRole,
  requireSupervisor,
  resetLoginFailures,
  revokeOtherSessions,
  revokeSessionById,
  revokeSessions,
  seedPasswordRecord,
  verifyPassword
};
