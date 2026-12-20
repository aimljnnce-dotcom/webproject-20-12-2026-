const crypto = require("node:crypto");
const { httpError } = require("../utils/http");
const { nextSequentialCode } = require("../utils/codes");
const {
  normalizeEmail,
  normalizePhone,
  text,
  validEmail,
  validIndianMobile,
  validOtpCode,
  validatePoliceId,
  validateStrongPassword
} = require("../utils/validation");
const {
  createSession,
  enforceLimit,
  hashPassword,
  isLawEnforcementRole,
  isSuspiciousLogin,
  listUserSessions,
  maybeUpgradePasswordHash,
  publicUser,
  recordFailedLogin,
  resetLoginFailures,
  revokeOtherSessions,
  revokeSessionById,
  revokeSessions,
  verifyPassword
} = require("../utils/auth");
const { maskDestination } = require("./notifications");
const { createPoliceNotification } = require("./alertCenter");
const { isDemoMode, issueOtpChallenge, verifyOtpChallenge } = require("./otp");
const { writeAudit } = require("./audit");

const SP_DOC_MAX_BYTES = 3 * 1024 * 1024;
const SP_DOC_MIMES = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf"
};

function tableForRole(role) {
  if (role === "sp") return "sp_accounts";
  if (role === "police") return "police_officers";
  return "citizens";
}

function normalizeAuthRole(rawRole) {
  const lower = String(rawRole || "").trim().toLowerCase();
  if (lower === "sp") return "sp";
  if (lower === "police") return "police";
  return "citizen";
}

function validateSpVerificationDocument(docData, docName) {
  const cleanName = text(docName, "Verification document file name", 140, true).replace(/[^a-zA-Z0-9._ -]/g, "_");
  if (typeof docData !== "string" || !docData) {
    throw httpError(400, "Upload an official ID card or appointment verification document (JPG, PNG, WebP, or PDF).");
  }
  const match = docData.match(/^data:([a-zA-Z0-9.+/-]+);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) {
    throw httpError(400, "Verification document must be a valid JPEG, PNG, WebP, or PDF upload.");
  }
  const mimeType = match[1].toLowerCase();
  if (!SP_DOC_MIMES[mimeType]) {
    throw httpError(400, "Unsupported document format. Upload JPEG, PNG, WebP, or PDF.");
  }
  const buf = Buffer.from(match[2], "base64");
  if (buf.length === 0 || buf.length > SP_DOC_MAX_BYTES) {
    throw httpError(400, "Verification document must be non-empty and smaller than 3 MB.");
  }
  const validMagic = mimeType === "image/png"
    ? buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : mimeType === "image/jpeg"
      ? buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
      : mimeType === "image/webp"
        ? buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP"
        : buf.subarray(0, 5).toString("ascii") === "%PDF-";
  if (!validMagic) {
    throw httpError(400, "The uploaded verification document signature does not match its declared type.");
  }
  return { filename: cleanName, mimeType, dataUri: docData };
}

async function dispatchOptionalNotification(promise, label) {
  try {
    const res = await promise;
    if (res && !res.ok && res.reason && !res.reason.includes("not_configured")) {
      console.warn(`[FindHope Notification] ${label} delivery warning: ${res.reason}`);
    }
  } catch (error) {
    console.warn(`[FindHope Notification] ${label} error: ${error.message}`);
  }
}

async function registerCitizen(db, messaging, rateLimits, body, ip = "unknown", options = {}) {
  enforceLimit(rateLimits, `reg:citizen:${ip}`, 10, 15 * 60 * 1000, "Too many registration attempts. Try again later.");
  const name = text(body.name, "Full name", 80, true);
  const email = normalizeEmail(body.email);
  const phone = normalizePhone(body.phone);
  if (!validEmail(email)) {
    throw httpError(400, "Enter a valid email address (for example, user@gmail.com).");
  }
  if (!validIndianMobile(phone)) {
    throw httpError(400, "Enter a valid 10-digit Indian mobile number (for example, +919876543210 or 9876543210).");
  }
  validateStrongPassword(body.password, "Password");
  if (typeof body.confirmPassword !== "string" || body.confirmPassword !== body.password) {
    throw httpError(400, "Confirm Password must match Password.");
  }
  if (body.acceptTerms !== true) {
    throw httpError(400, "You must accept the privacy policy and terms to register.");
  }

  const existingByEmail = db.prepare("SELECT * FROM citizens WHERE email = ?").get(email);
  const existingByPhone = db.prepare("SELECT * FROM citizens WHERE phone = ?").get(phone);
  let citizenId = "";

  if (existingByEmail || existingByPhone) {
    const canResumeUnverified = existingByEmail && existingByPhone &&
      existingByEmail.id === existingByPhone.id &&
      !existingByEmail.email_verified && !existingByEmail.phone_verified;
    if (!canResumeUnverified) {
      throw httpError(409, "An account already exists with this email or mobile number.");
    }
    citizenId = existingByEmail.id;
  }

  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = await hashPassword(body.password, salt);
  const nowIso = new Date().toISOString();

  if (citizenId) {
    db.prepare(`
      UPDATE citizens
      SET name = ?, password_salt = ?, password_hash = ?, terms_accepted_at = ?
      WHERE id = ?
    `).run(name, salt, passwordHash, nowIso, citizenId);
  } else {
    citizenId = crypto.randomUUID();
    try {
      db.prepare(`
        INSERT INTO citizens
          (id, name, email, phone, password_salt, password_hash,
           email_verified, phone_verified, terms_accepted_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
      `).run(citizenId, name, email, phone, salt, passwordHash, nowIso, nowIso);
    } catch (error) {
      if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
        throw httpError(409, "An account already exists with this email or mobile number.");
      }
      throw error;
    }
  }

  // Issue Email & Mobile OTP challenges (uses Demo OTP in DEMO_MODE=true; production requires configured transport)
  const emailChallenge = await issueOtpChallenge(db, messaging, rateLimits, {
    userId: citizenId,
    role: "citizen",
    purpose: "verify_email",
    channel: "email",
    destination: email,
    fallbackPhone: phone,
    name,
    ip,
    demoMode: options.demoMode
  });
  const smsChallenge = await issueOtpChallenge(db, messaging, rateLimits, {
    userId: citizenId,
    role: "citizen",
    purpose: "verify_phone",
    channel: "sms",
    destination: phone,
    name,
    ip,
    demoMode: options.demoMode
  });

  writeAudit(db, "citizen", citizenId, "citizen.registered_pending_verification", "citizen", citizenId, {
    email,
    phone: maskDestination("sms", phone)
  }, nowIso);

  const out = {
    ok: true,
    verificationRequired: true,
    role: "citizen",
    name,
    email,
    phone,
    maskedEmail: maskDestination("email", email),
    maskedPhone: maskDestination("sms", phone),
    emailChallengeId: emailChallenge.challengeId,
    smsChallengeId: smsChallenge.challengeId,
    emailVerified: false,
    phoneVerified: false,
    expiresInSeconds: emailChallenge.expiresInSeconds,
    resendAfterSeconds: emailChallenge.resendAfterSeconds,
    demoMode: Boolean(emailChallenge.demoMode)
  };
  if (emailChallenge.demoMode) {
    out.demoEmailOtp = emailChallenge.demoOtp;
    out.demoSmsOtp = smsChallenge.demoOtp;
    out.demoLabel = emailChallenge.demoLabel;
  }
  return out;
}

async function registerPolice(db, messaging, rateLimits, body, ip = "unknown") {
  enforceLimit(rateLimits, `reg:police:${ip}`, 20, 15 * 60 * 1000, "Too many police registration attempts. Try again later.");
  const name = text(body.name, "Full name", 80, true);
  const policeId = validatePoliceId(body.policeId);
  const designation = text(body.designation || "Police Officer", "Designation", 80, true);
  const station = text(body.station, "Police station", 120, true);
  const email = normalizeEmail(body.email);
  const phone = normalizePhone(body.phone);

  if (!validEmail(email)) {
    throw httpError(400, "Enter a valid official email address.");
  }
  if (!validIndianMobile(phone)) {
    throw httpError(400, "Enter a valid 10-digit Indian mobile number.");
  }
  validateStrongPassword(body.password, "Password");
  if (typeof body.confirmPassword !== "string" || body.confirmPassword !== body.password) {
    throw httpError(400, "Confirm Password must match Password.");
  }
  if (body.acceptTerms !== true) {
    throw httpError(400, "You must accept the police declaration and terms.");
  }

  const spCollision = db.prepare("SELECT id FROM sp_accounts WHERE email = ? OR sp_id = ? OR (phone = ? AND phone != '')").get(email, policeId, phone);
  const spReqCollision = db.prepare("SELECT id FROM sp_registration_requests WHERE status IN ('pending_approval', 'approved') AND (email = ? OR sp_id = ? OR (phone = ? AND phone != ''))").get(email, policeId, phone);
  if (spCollision || spReqCollision) {
    throw httpError(409, "That official email, badge ID, or mobile number belongs to a Superintendent of Police account.");
  }

  const dupPoliceId = db.prepare("SELECT id FROM police_officers WHERE police_id = ? AND account_approval_status != 'removed'").get(policeId);
  if (dupPoliceId) {
    throw httpError(409, "A police account already exists with this official Police ID.");
  }
  const deactivatedIdRecord = db.prepare(`
    SELECT id FROM police_officers
    WHERE police_id = ? AND police_id_status = 'deactivated' AND account_approval_status != 'removed'
    LIMIT 1
  `).get(policeId);
  if (deactivatedIdRecord) {
    throw httpError(409, "This Official Police ID has been deactivated by the Superintendent of Police and cannot be reused.");
  }
  const idHistoryConflict = db.prepare(`
    SELECT id, officer_email AS officerEmail, status
    FROM police_id_history
    WHERE police_id = ?
      AND (
        status = 'deactivated'
        OR (lower(officer_email) != lower(?) AND status IN ('pending', 'active', 'superseded', 'removed'))
      )
    LIMIT 1
  `).get(policeId, email);
  if (idHistoryConflict) {
    throw httpError(
      409,
      idHistoryConflict.status === "deactivated"
        ? "This Official Police ID has been deactivated and removed from active service. Enter a newly issued Police ID."
        : "This Official Police ID belongs to another officer or historical assignment and cannot be transferred."
    );
  }
  const dupEmail = db.prepare("SELECT id FROM police_officers WHERE email = ? AND account_approval_status != 'removed'").get(email);
  if (dupEmail) {
    throw httpError(409, "A police account already exists with this official email address.");
  }
  const dupPhone = db.prepare("SELECT id FROM police_officers WHERE phone = ? AND phone != '' AND account_approval_status != 'removed'").get(phone);
  if (dupPhone) {
    throw httpError(409, "A police account already exists with this mobile number.");
  }

  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = await hashPassword(body.password, salt);
  const nowIso = new Date().toISOString();
  const officerId = crypto.randomUUID();

  try {
    db.transaction(() => {
      db.prepare(`
        INSERT INTO police_officers
          (id, police_id, name, designation, email, phone, station, password_salt, password_hash,
           active, email_verified, phone_verified, email_verified_at, phone_verified_at,
           two_factor_enabled, two_factor_channel, account_approval_status, police_id_status,
           terms_accepted_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 1, ?, ?, 1, 'email', 'pending_approval', 'active', ?, ?, ?)
      `).run(officerId, policeId, name, designation, email, phone, station, salt, passwordHash, nowIso, nowIso, nowIso, nowIso, nowIso);
      db.prepare(`
        INSERT INTO police_id_history
          (officer_id, police_id, officer_name, officer_email, station, designation, status,
           assigned_by_sp_id, reason, assigned_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', '', 'Officer registration submitted', ?, ?)
      `).run(officerId, policeId, name, email, station, designation, nowIso, nowIso);
    })();
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      throw httpError(409, "A police account already exists with this Police ID, email, or mobile number.");
    }
    throw error;
  }

  createPoliceNotification(db, {
    officerId: null,
    station: "__SP_ONLY__",
    caseCode: policeId,
    category: "police_registration_request",
    message: `New Police Registration Request: ${name} (${policeId} · ${designation} · ${station}) is awaiting SP approval.`,
    createdAt: nowIso
  });

  writeAudit(db, "police", officerId, "police.registration_submitted", "police", officerId, {
    policeId,
    designation,
    station
  }, nowIso);

  dispatchOptionalNotification(
    messaging.sendEmail({
      to: email,
      type: "registration",
      payload: { name, role: "police", policeId, station, designation }
    }),
    "police registration acknowledgement"
  );

  return {
    ok: true,
    role: "police",
    name,
    policeId,
    designation,
    station,
    email,
    phone,
    accountApprovalStatus: "pending_approval",
    statusLabel: "Pending Approval",
    awaitingAdminApproval: true,
    awaitingSpApproval: true,
    officer: {
      id: officerId,
      policeId,
      name,
      designation,
      station,
      email,
      phone,
      accountApprovalStatus: "pending_approval",
      statusLabel: "Pending Approval",
      active: false,
      createdAt: nowIso
    },
    message: "Your police account registration has been submitted successfully. Please wait for approval from the Superintendent of Police."
  };
}

async function verifyRegistrationOtp(db, messaging, rateLimits, body, ip = "unknown") {
  const role = body.role === "police" ? "police" : "citizen";
  const email = normalizeEmail(body.email);
  const purpose = body.purpose === "verify_phone" ? "verify_phone" : "verify_email";
  const code = typeof body.code === "string" ? body.code.trim() : "";
  const challengeId = typeof body.challengeId === "string" ? body.challengeId.trim() : "";

  if (!validEmail(email)) throw httpError(400, "Enter a valid email address.");
  if (!validOtpCode(code)) throw httpError(400, "Enter a valid 6-digit verification code.");

  const table = role === "police" ? "police_officers" : "citizens";
  const user = db.prepare(`SELECT * FROM ${table} WHERE email = ?`).get(email);
  if (!user) throw httpError(401, "Account or verification code is invalid.");

  const { verifiedAt } = verifyOtpChallenge(db, rateLimits, {
    challengeId,
    userId: user.id,
    role,
    purpose,
    code,
    ip
  });

  if (purpose === "verify_email") {
    db.prepare(`UPDATE ${table} SET email_verified = 1, email_verified_at = ? WHERE id = ?`).run(verifiedAt, user.id);
  } else {
    db.prepare(`UPDATE ${table} SET phone_verified = 1, phone_verified_at = ? WHERE id = ?`).run(verifiedAt, user.id);
  }

  const updated = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(user.id);
  const emailVerified = Boolean(updated.email_verified);
  const phoneVerified = Boolean(updated.phone_verified);

  if (purpose === "verify_phone") {
    dispatchOptionalNotification(
      messaging.sendEmail({
        to: updated.email,
        type: "phone_verified",
        payload: { name: updated.name, maskedPhone: maskDestination("sms", updated.phone) }
      }),
      "phone verified confirmation"
    );
  }

  if (emailVerified && phoneVerified) {
    if (role === "police") {
      if (updated.account_approval_status === "pending_verification") {
        db.prepare("UPDATE police_officers SET account_approval_status = 'pending_approval' WHERE id = ?").run(updated.id);
      }
      writeAudit(db, "police", updated.id, "police.registration_submitted", "police", updated.id, {
        policeId: updated.police_id,
        station: updated.station
      }, verifiedAt);
      dispatchOptionalNotification(
        messaging.sendEmail({
          to: updated.email,
          type: "registration",
          payload: { name: updated.name, role: "police" }
        }),
        "police verification complete"
      );
      return {
        ok: true,
        role: "police",
        emailVerified: true,
        phoneVerified: true,
        accountApprovalStatus: updated.account_approval_status === "pending_verification" ? "pending_approval" : updated.account_approval_status,
        awaitingAdminApproval: updated.account_approval_status !== "approved"
      };
    }

    writeAudit(db, "citizen", updated.id, "citizen.account_activated", "citizen", updated.id, {
      email: updated.email
    }, verifiedAt);
    dispatchOptionalNotification(
      messaging.sendEmail({
        to: updated.email,
        type: "registration",
        payload: { name: updated.name, role: "citizen" }
      }),
      "citizen registration complete"
    );
    return {
      ok: true,
      role: "citizen",
      emailVerified: true,
      phoneVerified: true,
      accountActivated: true
    };
  }

  return {
    ok: true,
    role,
    emailVerified,
    phoneVerified,
    accountActivated: false,
    awaitingAdminApproval: role === "police"
  };
}

async function resendOtp(db, messaging, rateLimits, body, ip = "unknown") {
  const purpose = text(body.purpose, "Verification purpose", 40, true);
  if (!["verify_email", "verify_phone", "login_2fa"].includes(purpose)) {
    throw httpError(400, "Unsupported verification code purpose.");
  }

  if (purpose === "login_2fa") {
    const challengeId = text(body.challengeId, "Challenge ID", 80, true);
    const prev = db.prepare(`
      SELECT * FROM otp_challenges
      WHERE id = ? AND purpose = 'login_2fa' AND used_at IS NULL
      LIMIT 1
    `).get(challengeId);
    if (!prev) throw httpError(401, "Sign-in challenge has expired. Sign in again with your password.");

    const table = tableForRole(prev.role);
    const user = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(prev.user_id);
    if (!user) throw httpError(401, "Sign-in challenge is invalid.");

    return await issueOtpChallenge(db, messaging, rateLimits, {
      userId: user.id,
      role: prev.role,
      purpose: "login_2fa",
      channel: prev.channel,
      destination: prev.destination,
      name: user.name,
      ip,
      enforceCooldown: true
    });
  }

  const role = body.role === "police" ? "police" : "citizen";
  const email = normalizeEmail(body.email);
  if (!validEmail(email)) throw httpError(400, "Enter a valid email address.");

  const table = role === "police" ? "police_officers" : "citizens";
  const user = db.prepare(`SELECT * FROM ${table} WHERE email = ?`).get(email);
  if (!user) throw httpError(404, "No pending verification account matches that email.");

  const channel = purpose === "verify_phone" ? "sms" : "email";
  const destination = channel === "sms" ? user.phone : user.email;
  if (!destination) throw httpError(400, "No mobile number is registered for this account.");

  return await issueOtpChallenge(db, messaging, rateLimits, {
    userId: user.id,
    role,
    purpose,
    channel,
    destination,
    name: user.name,
    ip,
    enforceCooldown: true
  });
}

async function loginCitizen(db, response, messaging, rateLimits, body, meta = {}) {
  const email = normalizeEmail(body.email);
  const ip = meta.ip || "unknown";
  const userAgent = meta.userAgent || "";
  enforceLimit(rateLimits, `${ip}:${email}:citizen-login`, 10, 15 * 60 * 1000, "Too many login attempts. Try again later.");
  enforceLimit(rateLimits, `${ip}:citizen-login`, 30, 15 * 60 * 1000, "Too many login attempts from this connection. Try again later.");

  if (!validEmail(email) || typeof body.password !== "string" || !body.password) {
    throw httpError(400, "Enter a valid email and password.");
  }

  const user = db.prepare("SELECT * FROM citizens WHERE email = ?").get(email);
  if (user && Number(user.locked_until || 0) > Date.now()) {
    const mins = Math.ceil((Number(user.locked_until) - Date.now()) / 60000);
    throw httpError(429, `Account temporarily locked due to repeated failed sign-in attempts. Try again in ${mins} minute(s).`);
  }

  const valid = user ? await verifyPassword(body.password, user.password_salt, user.password_hash) : false;
  if (!valid) {
    if (user) {
      const state = recordFailedLogin(db, "citizens", user);
      writeAudit(db, "citizen", user.id, "auth.login_failed", "citizen", user.id, { email, attempts: state.attempts });
      if (state.locked) {
        dispatchOptionalNotification(messaging.sendEmail({
          to: user.email,
          type: "login_notification",
          payload: { name: user.name, timestamp: new Date().toISOString(), ip, suspicious: true }
        }), "lockout email");
        if (user.phone) {
          dispatchOptionalNotification(messaging.sendSms({
            to: user.phone,
            type: "security_alert",
            payload: { summary: "FindHope account temporarily locked after 5 failed sign-in attempts." }
          }), "lockout sms");
        }
        throw httpError(429, "Account temporarily locked for 15 minutes after 5 failed attempts.");
      }
    }
    throw httpError(401, "Email or password is incorrect.");
  }

  await maybeUpgradePasswordHash(db, "citizens", user.id, body.password, user.password_hash);

  if (!user.email_verified || !user.phone_verified) {
    const err = httpError(403, "Verify both your email and mobile number before signing in.");
    err.meta = {
      reason: "verification_required",
      role: "citizen",
      email: user.email,
      maskedEmail: maskDestination("email", user.email),
      maskedPhone: maskDestination("sms", user.phone),
      emailVerified: Boolean(user.email_verified),
      phoneVerified: Boolean(user.phone_verified)
    };
    throw err;
  }

  if (user.two_factor_enabled) {
    const channel = user.two_factor_channel === "sms" && user.phone_verified ? "sms" : "email";
    const destination = channel === "sms" ? user.phone : user.email;
    const challenge = await issueOtpChallenge(db, messaging, rateLimits, {
      userId: user.id,
      role: "citizen",
      purpose: "login_2fa",
      channel,
      destination,
      name: user.name,
      ip,
      metadata: { ip, userAgent }
    });
    return {
      ok: true,
      requiresTwoFactor: true,
      role: "citizen",
      ...challenge
    };
  }

  const nowIso = new Date().toISOString();
  const suspicious = isSuspiciousLogin(user, ip, userAgent);
  resetLoginFailures(db, "citizens", user.id, { ip, userAgent, timestamp: nowIso });
  const freshUser = db.prepare("SELECT * FROM citizens WHERE id = ?").get(user.id);
  const result = publicUser(freshUser, "citizen");
  createSession(db, response, result, meta);

  writeAudit(db, "citizen", user.id, suspicious ? "auth.suspicious_login_detected" : "auth.login_success", "citizen", user.id, { ip }, nowIso);
  dispatchOptionalNotification(messaging.sendEmail({
    to: user.email,
    type: "login_notification",
    payload: { name: user.name, timestamp: nowIso, ip, suspicious }
  }), "citizen login notification");
  if (suspicious && user.phone_verified && user.phone) {
    dispatchOptionalNotification(messaging.sendSms({
      to: user.phone,
      type: "security_alert",
      payload: { summary: "Unusual sign-in detected on your FindHope account." }
    }), "suspicious login sms");
  }

  return { ok: true, user: result };
}

async function loginPolice(db, messaging, rateLimits, body, meta = {}) {
  const rawIdentifier = typeof body.identifier === "string" ? body.identifier.trim() : "";
  const rawEmail = typeof body.email === "string" ? body.email.trim() : "";
  const rawPoliceId = typeof body.policeId === "string" ? body.policeId.trim() : "";
  const singleInput = rawIdentifier || (rawEmail && !rawPoliceId ? rawEmail : "") || (rawPoliceId && !rawEmail ? rawPoliceId : "");
  const hasExplicitPair = Boolean(rawEmail && rawPoliceId);

  const email = hasExplicitPair
    ? normalizeEmail(rawEmail)
    : (validEmail(normalizeEmail(singleInput)) ? normalizeEmail(singleInput) : "");
  const policeId = hasExplicitPair
    ? rawPoliceId.toUpperCase()
    : (!email && singleInput ? singleInput.toUpperCase() : "");

  const ip = meta.ip || "unknown";
  const userAgent = meta.userAgent || "";
  const rateKey = email || policeId || "unknown";
  enforceLimit(rateLimits, `${ip}:${rateKey}:police-login`, 10, 15 * 60 * 1000, "Too many police login attempts. Try again later.");
  enforceLimit(rateLimits, `${ip}:police-login`, 30, 15 * 60 * 1000, "Too many login attempts from this connection. Try again later.");

  if ((!email && !policeId) || (hasExplicitPair && (!validEmail(email) || !policeId)) || typeof body.password !== "string" || !body.password) {
    throw httpError(400, "Enter your Official Email or Police ID and password.");
  }

  const orderClause = `
    ORDER BY CASE account_approval_status
      WHEN 'approved' THEN 1
      WHEN 'pending_approval' THEN 2
      WHEN 'pending_verification' THEN 3
      WHEN 'rejected' THEN 4
      ELSE 5
    END, created_at DESC LIMIT 1
  `;
  const user = hasExplicitPair
    ? db.prepare(`SELECT * FROM police_officers WHERE email = ? AND police_id = ? ${orderClause}`).get(email, policeId)
    : email
      ? db.prepare(`SELECT * FROM police_officers WHERE email = ? ${orderClause}`).get(email)
      : db.prepare(`SELECT * FROM police_officers WHERE police_id = ? ${orderClause}`).get(policeId);

  if (user && (user.account_approval_status === "removed" || !user.password_hash)) {
    const removalReason = user.removal_reason || user.police_id_deactivation_reason || "";
    const msg = removalReason
      ? `Your police account login access was removed by the Superintendent of Police (${removalReason}). Submit a new police registration request and await SP approval to regain access.`
      : "Your police account login access was removed by the Superintendent of Police. Submit a new police registration request and await SP approval to regain access.";
    const err = httpError(403, msg);
    err.meta = {
      reason: "account_removed",
      role: "police",
      accountApprovalStatus: "removed",
      statusLabel: "Removed",
      removalReason,
      removedAt: user.removed_at || ""
    };
    throw err;
  }

  if (user && Number(user.locked_until || 0) > Date.now()) {
    const mins = Math.ceil((Number(user.locked_until) - Date.now()) / 60000);
    throw httpError(429, `Police account temporarily locked due to repeated failed attempts. Try again in ${mins} minute(s).`);
  }

  const valid = user ? await verifyPassword(body.password, user.password_salt, user.password_hash) : false;
  if (!valid) {
    // Reject cleanly if an SP accidentally uses SP credentials on the ordinary officer login portal
    const spMatch = hasExplicitPair
      ? db.prepare("SELECT * FROM sp_accounts WHERE email = ? AND sp_id = ?").get(email, policeId)
      : email
        ? db.prepare("SELECT * FROM sp_accounts WHERE email = ?").get(email)
        : db.prepare("SELECT * FROM sp_accounts WHERE sp_id = ?").get(policeId);
    if (spMatch && await verifyPassword(body.password, spMatch.password_salt, spMatch.password_hash)) {
      throw httpError(403, "Superintendent of Police (SP) accounts must sign in using Superintendent of Police (SP) Login.");
    }
    if (user) {
      const state = recordFailedLogin(db, "police_officers", user);
      writeAudit(db, "police", user.id, "auth.login_failed", "police", user.id, { policeId: user.police_id, attempts: state.attempts });
      if (state.locked) {
        dispatchOptionalNotification(messaging.sendEmail({
          to: user.email,
          type: "login_notification",
          payload: { name: user.name, timestamp: new Date().toISOString(), ip, suspicious: true }
        }), "police lockout email");
        throw httpError(429, "Police account temporarily locked for 15 minutes after 5 failed attempts.");
      }
    }
    throw httpError(401, "Police email/ID or password is incorrect.");
  }

  await maybeUpgradePasswordHash(db, "police_officers", user.id, body.password, user.password_hash);

  if (user.account_approval_status === "pending_approval" || user.account_approval_status === "pending_verification") {
    const err = httpError(403, "Your police account registration is Pending Approval from the Superintendent of Police. Please wait until your account is approved.");
    err.meta = {
      reason: "pending_approval",
      role: "police",
      accountApprovalStatus: "pending_approval",
      statusLabel: "Pending Approval"
    };
    throw err;
  }

  if (user.police_id_status === "deactivated") {
    const deactivationReason = user.police_id_deactivation_reason || user.removal_reason || "";
    const msg = deactivationReason
      ? `Your Official Police ID (${user.police_id}) has been deactivated by the Superintendent of Police. Reason: ${deactivationReason}`
      : `Your Official Police ID (${user.police_id}) has been deactivated by the Superintendent of Police. Submit a new registration or contact SP.`;
    const err = httpError(403, msg);
    err.meta = {
      reason: "police_id_deactivated",
      role: "police",
      accountApprovalStatus: user.account_approval_status,
      policeIdStatus: "deactivated",
      statusLabel: "Police ID Deactivated",
      removalReason: deactivationReason,
      removedAt: user.police_id_deactivated_at || ""
    };
    throw err;
  }

  if (user.account_approval_status === "rejected" || !user.active) {
    const rejectionReason = user.rejection_reason || user.approval_notes || "";
    const msg = rejectionReason
      ? `Your police officer registration status is Rejected. Reason: ${rejectionReason}`
      : "Your police officer registration was rejected or deactivated by the Superintendent of Police.";
    const err = httpError(403, msg);
    err.meta = {
      reason: "approval_rejected",
      role: "police",
      accountApprovalStatus: "rejected",
      statusLabel: "Rejected",
      rejectionReason,
      rejectedAt: user.rejected_at || ""
    };
    throw err;
  }

  if (!user.email_verified || !user.phone_verified) {
    db.prepare("UPDATE police_officers SET email_verified = 1, phone_verified = 1 WHERE id = ?").run(user.id);
  }

  // Police accounts require mandatory Two-Factor Authentication before issuing a session cookie
  const channel = user.two_factor_channel === "sms" && user.phone_verified && user.phone ? "sms" : "email";
  const destination = channel === "sms" ? user.phone : user.email;
  const challenge = await issueOtpChallenge(db, messaging, rateLimits, {
    userId: user.id,
    role: "police",
    purpose: "login_2fa",
    channel,
    destination,
    name: user.name,
    ip,
    demoMode: meta.demoMode,
    metadata: { ip, userAgent }
  });

  return {
    ok: true,
    requiresTwoFactor: true,
    role: "police",
    ...challenge
  };
}

async function loginSp(db, messaging, rateLimits, body, meta = {}) {
  const email = normalizeEmail(body.email);
  const spId = typeof (body.spId ?? body.policeId) === "string"
    ? String(body.spId ?? body.policeId).trim().toUpperCase()
    : "";
  const ip = meta.ip || "unknown";
  const userAgent = meta.userAgent || "";
  enforceLimit(rateLimits, `${ip}:${email}:sp-login`, 10, 15 * 60 * 1000, "Too many SP login attempts. Try again later.");
  enforceLimit(rateLimits, `${ip}:sp-login`, 30, 15 * 60 * 1000, "Too many login attempts from this connection. Try again later.");

  if (!validEmail(email) || !spId || typeof body.password !== "string" || !body.password) {
    throw httpError(400, "Enter your official SP email, SP ID, and password.");
  }

  const spAccount = db.prepare("SELECT * FROM sp_accounts WHERE email = ? AND sp_id = ?").get(email, spId);
  if (spAccount && Number(spAccount.locked_until || 0) > Date.now()) {
    const mins = Math.ceil((Number(spAccount.locked_until) - Date.now()) / 60000);
    throw httpError(429, `SP account temporarily locked due to repeated failed attempts. Try again in ${mins} minute(s).`);
  }

  const validSp = spAccount ? await verifyPassword(body.password, spAccount.password_salt, spAccount.password_hash) : false;
  if (!validSp) {
    if (spAccount) {
      const state = recordFailedLogin(db, "sp_accounts", spAccount);
      writeAudit(db, "sp", spAccount.id, "auth.login_failed", "sp", spAccount.id, { spId, attempts: state.attempts });
      if (state.locked) {
        dispatchOptionalNotification(messaging.sendEmail({
          to: spAccount.email,
          type: "login_notification",
          payload: { name: spAccount.name, timestamp: new Date().toISOString(), ip, suspicious: true }
        }), "sp lockout email");
        throw httpError(429, "SP account temporarily locked for 15 minutes after 5 failed attempts.");
      }
    } else {
      // Strictly prevent ordinary police officers from signing in via SP Login
      const officerRow = db.prepare("SELECT * FROM police_officers WHERE email = ? AND police_id = ?").get(email, spId);
      if (officerRow && await verifyPassword(body.password, officerRow.password_salt, officerRow.password_hash)) {
        writeAudit(db, "police", officerRow.id, "auth.sp_portal_rejected_officer", "sp", spId, { policeId: officerRow.police_id, ip });
        throw httpError(403, "Ordinary police officers cannot sign in through Superintendent of Police (SP) Login. Please use Police Officer Login.");
      }
      // Strictly block pending or rejected SP registration applicants
      const reqRow = db.prepare("SELECT * FROM sp_registration_requests WHERE email = ? AND sp_id = ?").get(email, spId);
      if (reqRow && await verifyPassword(body.password, reqRow.password_salt, reqRow.password_hash)) {
        if (reqRow.status === "rejected") {
          const err = httpError(403, "This SP registration application was declined.");
          err.meta = { reason: "approval_rejected", accountApprovalStatus: "rejected" };
          throw err;
        }
        const err = httpError(403, "Your SP account application is awaiting approval by an active Superintendent of Police.");
        err.meta = { reason: "pending_approval", accountApprovalStatus: reqRow.status };
        throw err;
      }
    }
    throw httpError(401, "SP email, SP ID, or password is incorrect.");
  }

  await maybeUpgradePasswordHash(db, "sp_accounts", spAccount.id, body.password, spAccount.password_hash);

  if (!spAccount.active) {
    throw httpError(403, "This Superintendent of Police account has been deactivated.");
  }

  const channel = spAccount.two_factor_channel === "sms" && spAccount.phone_verified && spAccount.phone ? "sms" : "email";
  const destination = channel === "sms" ? spAccount.phone : spAccount.email;
  const challenge = await issueOtpChallenge(db, messaging, rateLimits, {
    userId: spAccount.id,
    role: "sp",
    purpose: "login_2fa",
    channel,
    destination,
    name: spAccount.name,
    ip,
    metadata: { ip, userAgent }
  });

  return {
    ok: true,
    requiresTwoFactor: true,
    role: "sp",
    designation: spAccount.designation || "Superintendent of Police",
    mustChangePassword: Boolean(spAccount.must_change_password),
    ...challenge
  };
}

async function applyForSpAccount(db, messaging, rateLimits, body, ip = "unknown") {
  enforceLimit(rateLimits, `reg:sp:${ip}`, 6, 15 * 60 * 1000, "Too many SP application submissions. Try again later.");
  const name = text(body.name, "Full name", 80, true);
  const spId = validatePoliceId(body.spId ?? body.policeId);
  const email = normalizeEmail(body.email);
  const phone = normalizePhone(body.phone);
  const station = text(body.station, "Police station", 120, true);
  const designation = text(body.designation, "Designation", 100) || "Superintendent of Police";
  const verificationNotes = text(body.verificationNotes ?? body.notes, "Verification notes", 1000);

  if (!validEmail(email)) throw httpError(400, "Enter a valid official email address.");
  if (!validIndianMobile(phone)) throw httpError(400, "Enter a valid 10-digit Indian mobile number.");
  validateStrongPassword(body.password, "Password");
  if (typeof body.confirmPassword !== "string" || body.confirmPassword !== body.password) {
    throw httpError(400, "Confirm Password must match Password.");
  }
  if (body.acceptTerms !== true) {
    throw httpError(400, "Accept the Superintendent of Police declaration and terms.");
  }

  const doc = validateSpVerificationDocument(
    body.verificationDocData ?? body.verificationDocument,
    body.verificationDocName ?? body.documentFilename
  );

  const dupSpAcc = db.prepare("SELECT id FROM sp_accounts WHERE sp_id = ? OR email = ? OR phone = ?").get(spId, email, phone);
  const dupSpReq = db.prepare("SELECT id FROM sp_registration_requests WHERE sp_id = ? OR email = ? OR phone = ?").get(spId, email, phone);
  const dupPolice = db.prepare("SELECT id FROM police_officers WHERE police_id = ? OR email = ? OR (phone = ? AND phone != '')").get(spId, email, phone);
  if (dupSpAcc || dupSpReq || dupPolice) {
    throw httpError(409, "An SP or law-enforcement account/application already exists with this SP ID, email, or mobile number.");
  }

  const id = crypto.randomUUID();
  const requestCode = nextSequentialCode(db, "sp_registration_requests", "request_code", "SPREQ");
  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = await hashPassword(body.password, salt);
  const nowIso = new Date().toISOString();

  try {
    db.prepare(`
      INSERT INTO sp_registration_requests
        (id, request_code, sp_id, name, designation, email, phone, station,
         verification_doc_name, verification_doc_mime, verification_doc_data, verification_notes,
         password_salt, password_hash, email_verified, phone_verified, status, terms_accepted_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'pending_approval', ?, ?, ?)
    `).run(
      id,
      requestCode,
      spId,
      name,
      designation,
      email,
      phone,
      station,
      doc.filename,
      doc.mimeType,
      doc.dataUri,
      verificationNotes,
      salt,
      passwordHash,
      nowIso,
      nowIso,
      nowIso
    );
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      throw httpError(409, "Duplicate SP ID, email, or mobile number is not allowed.");
    }
    throw error;
  }

  writeAudit(db, "public", id, "sp.application_submitted", "sp_request", id, {
    requestCode,
    spId,
    station,
    designation,
    email
  }, nowIso);

  return {
    ok: true,
    id,
    requestCode,
    spId,
    name,
    designation,
    station,
    status: "pending_approval",
    awaitingSpApproval: true,
    request: {
      id,
      requestCode,
      spId,
      name,
      designation,
      email,
      phone,
      station,
      status: "pending_approval",
      createdAt: nowIso
    },
    message: `Application ${requestCode} submitted. It remains pending until reviewed and approved by an active Superintendent of Police.`
  };
}

function listSpRequestsAndHistory(db) {
  const requests = db.prepare(`
    SELECT id, request_code AS requestCode, sp_id AS spId, name, designation, email, phone, station,
      verification_doc_name AS verificationDocName, verification_doc_mime AS verificationDocMime,
      CASE WHEN verification_doc_data != '' THEN 1 ELSE 0 END AS hasDocument,
      verification_notes AS verificationNotes, status,
      reviewed_by_sp_name AS reviewedBySpName, review_notes AS reviewNotes, reviewed_at AS reviewedAt,
      created_at AS createdAt
    FROM sp_registration_requests
    ORDER BY
      CASE status WHEN 'pending_approval' THEN 1 WHEN 'pending_verification' THEN 2 WHEN 'rejected' THEN 3 ELSE 4 END,
      created_at DESC
    LIMIT 100
  `).all().map(r => ({ ...r, hasDocument: Boolean(r.hasDocument) }));

  const history = db.prepare(`
    SELECT id, request_id AS requestId, request_code AS requestCode, applicant_sp_id AS applicantSpId,
      applicant_name AS applicantName, applicant_email AS applicantEmail,
      applicant_station AS applicantStation, applicant_designation AS applicantDesignation,
      decision, notes, approved_by_sp_id AS approvedBySpId, approved_by_sp_code AS approvedBySpCode,
      approved_by_sp_name AS approvedBySpName, created_at AS createdAt
    FROM sp_approval_history
    ORDER BY created_at DESC, id DESC
    LIMIT 100
  `).all();

  return { requests, history };
}

function getSpRequestDocument(db, requestId) {
  const row = db.prepare(`
    SELECT id, request_code, verification_doc_name, verification_doc_mime, verification_doc_data
    FROM sp_registration_requests
    WHERE id = ? OR request_code = ?
    LIMIT 1
  `).get(requestId, String(requestId || "").toUpperCase());
  if (!row || !row.verification_doc_data) {
    throw httpError(404, "Verification document not found.");
  }
  const match = String(row.verification_doc_data).match(/^data:([^;]+);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) throw httpError(500, "Stored verification document could not be decoded.");
  return {
    filename: row.verification_doc_name || `${row.request_code}-verification`,
    mimeType: row.verification_doc_mime || match[1],
    buffer: Buffer.from(match[2], "base64")
  };
}

async function decideSpRequest(db, messaging, adminSp, requestId, body) {
  if (!adminSp || adminSp.role !== "sp") {
    throw httpError(403, "Only an active Superintendent of Police (SP) can approve or reject SP account requests.");
  }
  const decision = body.decision === "approve" ? "approve" : body.decision === "reject" ? "reject" : "";
  if (!decision) throw httpError(400, "Decision must be 'approve' or 'reject'.");
  const notes = text(body.notes ?? body.remarks, "Approval remarks", 500);

  const reqRow = db.prepare("SELECT * FROM sp_registration_requests WHERE id = ? OR request_code = ? OR sp_id = ? LIMIT 1")
    .get(requestId, String(requestId || "").toUpperCase(), String(requestId || "").toUpperCase());
  if (!reqRow) throw httpError(404, "SP registration request not found.");

  if (reqRow.sp_id === adminSp.spId || reqRow.email.toLowerCase() === String(adminSp.email || "").toLowerCase()) {
    throw httpError(400, "Self-approval of an SP account application is not permitted.");
  }
  if (reqRow.status !== "pending_approval") {
    throw httpError(409, `This SP request has already been ${reqRow.status}.`);
  }

  const nextStatus = decision === "approve" ? "approved" : "rejected";
  const nowIso = new Date().toISOString();
  let createdSpId = "";

  db.transaction(() => {
    if (decision === "approve") {
      const collision = db.prepare("SELECT id FROM sp_accounts WHERE sp_id = ? OR email = ? OR phone = ?")
        .get(reqRow.sp_id, reqRow.email, reqRow.phone);
      if (collision) {
        throw httpError(409, "An active SP account already exists with this SP ID, email, or phone number.");
      }
      createdSpId = crypto.randomUUID();
      db.prepare(`
        INSERT INTO sp_accounts
          (id, sp_id, name, designation, email, phone, station, active, is_initial_sp, must_change_password,
           email_verified, phone_verified, email_verified_at, phone_verified_at, two_factor_enabled, two_factor_channel,
           approved_by_sp_id, approved_at, password_salt, password_hash, terms_accepted_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 0, 1, 1, ?, ?, 1, 'email', ?, ?, ?, ?, ?, ?)
      `).run(
        createdSpId,
        reqRow.sp_id,
        reqRow.name,
        reqRow.designation || "Superintendent of Police",
        reqRow.email,
        reqRow.phone,
        reqRow.station,
        nowIso,
        nowIso,
        adminSp.id,
        nowIso,
        reqRow.password_salt,
        reqRow.password_hash,
        reqRow.terms_accepted_at || nowIso,
        nowIso
      );
    }

    db.prepare(`
      UPDATE sp_registration_requests
      SET status = ?, reviewed_by_sp_id = ?, reviewed_by_sp_name = ?, review_notes = ?, reviewed_at = ?, updated_at = ?
      WHERE id = ?
    `).run(nextStatus, adminSp.id, adminSp.name, notes, nowIso, nowIso, reqRow.id);

    db.prepare(`
      INSERT INTO sp_approval_history
        (request_id, request_code, applicant_sp_id, applicant_name, applicant_email, applicant_station,
         applicant_designation, decision, notes, approved_by_sp_id, approved_by_sp_code, approved_by_sp_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      reqRow.id,
      reqRow.request_code,
      reqRow.sp_id,
      reqRow.name,
      reqRow.email,
      reqRow.station,
      reqRow.designation || "Superintendent of Police",
      nextStatus,
      notes,
      adminSp.id,
      adminSp.spId,
      adminSp.name,
      nowIso
    );

    writeAudit(
      db,
      "sp",
      adminSp.id,
      decision === "approve" ? "sp.account_approved" : "sp.account_rejected",
      "sp_request",
      reqRow.id,
      {
        requestCode: reqRow.request_code,
        applicantSpId: reqRow.sp_id,
        applicantName: reqRow.name,
        station: reqRow.station,
        notes
      },
      nowIso
    );
  })();

  dispatchOptionalNotification(messaging.sendEmail({
    to: reqRow.email,
    type: "police_approval",
    payload: {
      name: reqRow.name,
      policeId: reqRow.sp_id,
      station: reqRow.station,
      approved: decision === "approve",
      notes
    }
  }), "sp application decision email");

  return {
    ok: true,
    status: nextStatus,
    request: {
      id: reqRow.id,
      requestCode: reqRow.request_code,
      spId: reqRow.sp_id,
      name: reqRow.name,
      designation: reqRow.designation,
      station: reqRow.station,
      status: nextStatus,
      approvedBySpId: adminSp.spId,
      approvedBySpName: adminSp.name,
      reviewedAt: nowIso
    }
  };
}

async function completeTwoFactorLogin(db, response, messaging, rateLimits, body, meta = {}) {
  const challengeId = text(body.challengeId, "Challenge ID", 80, true);
  const code = typeof body.code === "string" ? body.code.trim() : "";
  const ip = meta.ip || "unknown";
  const userAgent = meta.userAgent || "";

  const pendingRow = db.prepare("SELECT role FROM otp_challenges WHERE id = ? AND purpose = 'login_2fa' LIMIT 1").get(challengeId);
  if (!pendingRow) throw httpError(401, "Two-factor verification challenge is invalid or expired.");

  const { challenge } = verifyOtpChallenge(db, rateLimits, {
    challengeId,
    role: pendingRow.role,
    purpose: "login_2fa",
    code,
    ip
  });

  const table = tableForRole(challenge.role);
  const user = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(challenge.user_id);
  if (!user || !user.email_verified || !user.phone_verified) {
    throw httpError(403, "Account verification status could not be confirmed.");
  }
  if (challenge.role === "police" && (user.account_approval_status !== "approved" || !user.active || user.police_id_status === "deactivated")) {
    throw httpError(403, "Police account is not active or approved.");
  }
  if (challenge.role === "sp" && !user.active) {
    throw httpError(403, "Superintendent of Police account is inactive.");
  }

  const nowIso = new Date().toISOString();
  const suspicious = isSuspiciousLogin(user, ip, userAgent);
  resetLoginFailures(db, table, user.id, { ip, userAgent, timestamp: nowIso });
  const fresh = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(user.id);
  const result = publicUser(fresh, challenge.role);
  createSession(db, response, result, meta);

  writeAudit(
    db,
    challenge.role,
    user.id,
    suspicious ? "auth.suspicious_login_detected" : "auth.login_success",
    challenge.role,
    user.id,
    { ip, twoFactorChannel: challenge.channel },
    nowIso
  );

  dispatchOptionalNotification(messaging.sendEmail({
    to: user.email,
    type: "login_notification",
    payload: { name: user.name, timestamp: nowIso, ip, suspicious }
  }), "2fa login notification");

  if (suspicious && user.phone_verified && user.phone) {
    dispatchOptionalNotification(messaging.sendSms({
      to: user.phone,
      type: "security_alert",
      payload: { summary: "Unusual sign-in detected on your FindHope account." }
    }), "2fa suspicious sms");
  }

  return { ok: true, user: result };
}

async function requestForgotPassword(db, messaging, rateLimits, body, ip = "unknown") {
  const role = normalizeAuthRole(body.role);
  const channel = body.channel === "sms" ? "sms" : "email";
  const rawIdentifier = typeof body.identifier === "string"
    ? body.identifier
    : (channel === "sms" ? body.phone : body.email);

  const identifier = channel === "sms" ? normalizePhone(rawIdentifier) : normalizeEmail(rawIdentifier);
  if (channel === "sms" && !validIndianMobile(identifier)) {
    throw httpError(400, "Enter a valid 10-digit Indian mobile number.");
  }
  if (channel === "email" && !validEmail(identifier)) {
    throw httpError(400, "Enter a valid email address.");
  }

  enforceLimit(rateLimits, `${ip}:${identifier}:forgot-req`, 5, 15 * 60 * 1000, "Too many password recovery requests. Try again later.");
  enforceLimit(rateLimits, `${ip}:forgot-req`, 20, 15 * 60 * 1000, "Too many requests from this network. Try again later.");

  const status = messaging.getStatus();
  const demoMode = Boolean(status.demoMode);
  if (!demoMode) {
    if (channel === "email" && !status.emailConfigured) {
      throw httpError(503, "Verification delivery mechanism is unavailable. Use SMS verification or enable DEMO_MODE=true for development testing.");
    }
    if (channel === "sms" && !status.smsConfigured) {
      throw httpError(503, "SMS delivery service is not configured on the server.");
    }
  }

  const table = tableForRole(role);
  const col = channel === "sms" ? "phone" : "email";
  const user = role === "police"
    ? db.prepare(`SELECT * FROM ${table} WHERE ${col} = ? AND account_approval_status = 'approved' AND active = 1 AND COALESCE(police_id_status, 'active') = 'active' ORDER BY created_at DESC LIMIT 1`).get(identifier)
    : db.prepare(`SELECT * FROM ${table} WHERE ${col} = ?`).get(identifier);

  // Never disclose whether the email/mobile belongs to a registered account
  let issuedChallenge = null;
  const eligible = Boolean(user) && (
    role === "citizen"
    || (role === "police" && user.active && user.account_approval_status === "approved" && user.police_id_status !== "deactivated")
    || (role === "sp" && user.active)
  );
  if (eligible) {
    const destination = channel === "sms" ? user.phone : user.email;
    issuedChallenge = await issueOtpChallenge(db, messaging, rateLimits, {
      userId: user.id,
      role,
      purpose: "password_reset",
      channel,
      destination,
      fallbackPhone: user.phone,
      name: user.name,
      ip
    });
  }

  const res = {
    ok: true,
    message: "If an account matches those details, a 6-digit verification code has been generated.",
    expiresInSeconds: 300,
    demoMode
  };
  if (demoMode && issuedChallenge?.demoOtp) {
    res.demoOtp = issuedChallenge.demoOtp;
    res.demoLabel = issuedChallenge.demoLabel;
  }
  return res;
}

async function resetForgotPassword(db, messaging, rateLimits, body, ip = "unknown") {
  const role = normalizeAuthRole(body.role);
  const channel = body.channel === "sms" ? "sms" : "email";
  const rawIdentifier = typeof body.identifier === "string"
    ? body.identifier
    : (channel === "sms" ? body.phone : body.email);
  const identifier = channel === "sms" ? normalizePhone(rawIdentifier) : normalizeEmail(rawIdentifier);
  const code = typeof body.code === "string" ? body.code.trim() : "";

  if (channel === "sms" && !validIndianMobile(identifier)) {
    throw httpError(400, "Enter a valid 10-digit Indian mobile number.");
  }
  if (channel === "email" && !validEmail(identifier)) {
    throw httpError(400, "Enter a valid email address.");
  }
  if (!validOtpCode(code)) {
    throw httpError(400, "Enter a valid 6-digit verification code.");
  }
  validateStrongPassword(body.newPassword, "New password");
  if (body.confirmPassword !== undefined && body.confirmPassword !== body.newPassword) {
    throw httpError(400, "Confirm password must match the new password.");
  }

  enforceLimit(rateLimits, `${ip}:${identifier}:forgot-verify`, 10, 15 * 60 * 1000, "Too many reset verification attempts. Try again later.");

  const table = tableForRole(role);
  const col = channel === "sms" ? "phone" : "email";
  const user = role === "police"
    ? db.prepare(`SELECT * FROM ${table} WHERE ${col} = ? AND account_approval_status = 'approved' AND active = 1 AND COALESCE(police_id_status, 'active') = 'active' ORDER BY created_at DESC LIMIT 1`).get(identifier)
    : db.prepare(`SELECT * FROM ${table} WHERE ${col} = ?`).get(identifier);
  if (!user) {
    throw httpError(401, "Verification code is invalid or expired.");
  }

  verifyOtpChallenge(db, rateLimits, {
    userId: user.id,
    role,
    purpose: "password_reset",
    code,
    ip
  });

  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = await hashPassword(body.newPassword, salt);
  const nowIso = new Date().toISOString();

  db.transaction(() => {
    const clearInitPwd = role === "sp" ? ", must_change_password = 0" : "";
    db.prepare(`UPDATE ${table} SET password_salt = ?, password_hash = ?, failed_login_attempts = 0, locked_until = 0${clearInitPwd} WHERE id = ?`)
      .run(salt, passwordHash, user.id);
    revokeSessions(db, user.id);
    writeAudit(db, role, user.id, "auth.password_reset", role, user.id, { channel }, nowIso);
  })();

  dispatchOptionalNotification(messaging.sendEmail({
    to: user.email,
    type: "password_changed",
    payload: { name: user.name, timestamp: nowIso }
  }), "password reset email alert");

  if (user.phone && validIndianMobile(user.phone)) {
    dispatchOptionalNotification(messaging.sendSms({
      to: user.phone,
      type: "security_alert",
      payload: { summary: "Your FindHope password was changed and active sessions were signed out." }
    }), "password reset sms alert");
  }

  return { ok: true, message: "Password updated and existing sessions signed out." };
}

function getAccountSecurityState(db, user, currentTokenHash) {
  const table = tableForRole(user.role);
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(user.id);
  if (!row) throw httpError(404, "Account not found.");
  const mandatory2fa = isLawEnforcementRole(user.role);
  return {
    email: row.email,
    maskedEmail: maskDestination("email", row.email),
    emailVerified: Boolean(row.email_verified),
    emailVerifiedAt: row.email_verified_at || "",
    phone: row.phone || "",
    maskedPhone: row.phone ? maskDestination("sms", row.phone) : "",
    phoneVerified: Boolean(row.phone_verified),
    phoneVerifiedAt: row.phone_verified_at || "",
    twoFactorEnabled: mandatory2fa ? true : Boolean(row.two_factor_enabled),
    twoFactorMandatory: mandatory2fa,
    twoFactorChannel: row.two_factor_channel === "sms" ? "sms" : "email",
    accountApprovalStatus: user.role === "police" ? (row.account_approval_status || "approved") : user.role === "sp" ? "approved" : "active",
    designation: user.role === "sp" ? (row.designation || "Superintendent of Police") : "",
    mustChangePassword: user.role === "sp" ? Boolean(row.must_change_password) : false,
    lastLoginAt: row.last_login_at || "",
    lastLoginIp: row.last_login_ip || "",
    lastLoginUa: row.last_login_ua || "",
    activeSessions: listUserSessions(db, user, currentTokenHash)
  };
}

function updateTwoFactorSettings(db, user, body) {
  const table = tableForRole(user.role);
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(user.id);
  if (!row) throw httpError(404, "Account not found.");

  const mandatory2fa = isLawEnforcementRole(user.role);
  const enabled = mandatory2fa ? true : Boolean(body.enabled);
  const channel = body.channel === "sms" ? "sms" : "email";
  if (enabled && channel === "sms" && (!row.phone || !row.phone_verified)) {
    throw httpError(400, "Verify a valid Indian mobile number before selecting SMS 2FA.");
  }

  db.prepare(`UPDATE ${table} SET two_factor_enabled = ?, two_factor_channel = ? WHERE id = ?`)
    .run(enabled ? 1 : 0, channel, user.id);

  writeAudit(db, user.role, user.id, "auth.two_factor_updated", user.role, user.id, { enabled, channel });
  return { twoFactorEnabled: enabled, twoFactorChannel: channel, twoFactorMandatory: mandatory2fa };
}

async function changeAuthenticatedPassword(db, messaging, user, currentTokenHash, body) {
  const table = tableForRole(user.role);
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(user.id);
  if (!row) throw httpError(404, "Account not found.");

  const valid = typeof body.currentPassword === "string" &&
    await verifyPassword(body.currentPassword, row.password_salt, row.password_hash);
  if (!valid) throw httpError(401, "Current password is incorrect.");

  validateStrongPassword(body.newPassword, "New password");
  if (typeof body.confirmPassword === "string" && body.confirmPassword !== body.newPassword) {
    throw httpError(400, "Confirm password must match the new password.");
  }

  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = await hashPassword(body.newPassword, salt);
  const nowIso = new Date().toISOString();
  const wasInitialSp = user.role === "sp" && Boolean(row.must_change_password);

  db.transaction(() => {
    const clearInitPwd = user.role === "sp" ? ", must_change_password = 0" : "";
    db.prepare(`UPDATE ${table} SET password_salt = ?, password_hash = ?${clearInitPwd} WHERE id = ?`).run(salt, passwordHash, user.id);
    if (body.keepCurrentSession && currentTokenHash) {
      revokeOtherSessions(db, user.id, currentTokenHash);
    } else {
      revokeSessions(db, user.id);
    }
    writeAudit(
      db,
      user.role,
      user.id,
      wasInitialSp ? "sp.initial_password_changed" : "auth.password_changed",
      user.role,
      user.id,
      { email: row.email },
      nowIso
    );
  })();

  dispatchOptionalNotification(messaging.sendEmail({
    to: row.email,
    type: "password_changed",
    payload: { name: row.name, timestamp: nowIso }
  }), "password change email");

  if (row.phone && validIndianMobile(row.phone)) {
    dispatchOptionalNotification(messaging.sendSms({
      to: row.phone,
      type: "security_alert",
      payload: { summary: "Your FindHope password was updated." }
    }), "password change sms");
  }

  return { ok: true };
}

async function requestContactChange(db, messaging, rateLimits, user, body, ip = "unknown") {
  const type = body.type === "phone" ? "phone" : "email";
  const table = tableForRole(user.role);
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(user.id);
  if (!row) throw httpError(404, "Account not found.");

  const validPwd = typeof body.currentPassword === "string" &&
    await verifyPassword(body.currentPassword, row.password_salt, row.password_hash);
  if (!validPwd) throw httpError(401, "Current password is required to change your contact details.");

  const newValue = type === "phone" ? normalizePhone(body.newValue) : normalizeEmail(body.newValue);
  if (type === "email" && !validEmail(newValue)) {
    throw httpError(400, "Enter a valid new email address.");
  }
  if (type === "phone" && !validIndianMobile(newValue)) {
    throw httpError(400, "Enter a valid 10-digit Indian mobile number.");
  }
  if (newValue === (type === "phone" ? row.phone : row.email)) {
    throw httpError(400, `Enter a different ${type === "phone" ? "mobile number" : "email address"} than your current one.`);
  }

  const col = type === "phone" ? "phone" : "email";
  const conflict = user.role === "police"
    ? db.prepare(`SELECT id FROM police_officers WHERE ${col} = ? AND id != ? AND account_approval_status != 'removed'`).get(newValue, user.id)
    : db.prepare(`SELECT id FROM ${table} WHERE ${col} = ? AND id != ?`).get(newValue, user.id);
  const spContactConflict = user.role !== "sp"
    ? db.prepare(`SELECT id FROM sp_accounts WHERE ${col} = ?`).get(newValue)
    : null;
  if (conflict || spContactConflict) throw httpError(409, `That ${type === "phone" ? "mobile number" : "email address"} is already registered to another account.`);

  const purpose = type === "phone" ? "change_phone" : "change_email";
  const channel = type === "phone" ? "sms" : "email";

  return await issueOtpChallenge(db, messaging, rateLimits, {
    userId: user.id,
    role: user.role,
    purpose,
    channel,
    destination: newValue,
    name: row.name,
    ip,
    metadata: { newValue, previousValue: type === "phone" ? row.phone : row.email }
  });
}

async function verifyContactChange(db, messaging, rateLimits, user, body, ip = "unknown") {
  const type = body.type === "phone" ? "phone" : "email";
  const table = tableForRole(user.role);
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(user.id);
  if (!row) throw httpError(404, "Account not found.");

  const purpose = type === "phone" ? "change_phone" : "change_email";
  const challengeId = typeof body.challengeId === "string" ? body.challengeId.trim() : "";
  const code = typeof body.code === "string" ? body.code.trim() : "";

  const { challenge, metadata, verifiedAt } = verifyOtpChallenge(db, rateLimits, {
    challengeId,
    userId: user.id,
    role: user.role,
    purpose,
    code,
    ip
  });

  const newValue = metadata.newValue || challenge.destination;
  const previousValue = metadata.previousValue || (type === "phone" ? row.phone : row.email);

  try {
    if (type === "email") {
      db.prepare(`UPDATE ${table} SET email = ?, email_verified = 1, email_verified_at = ? WHERE id = ?`)
        .run(newValue, verifiedAt, user.id);
    } else {
      db.prepare(`UPDATE ${table} SET phone = ?, phone_verified = 1, phone_verified_at = ? WHERE id = ?`)
        .run(newValue, verifiedAt, user.id);
    }
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      throw httpError(409, "That contact detail is already associated with another account.");
    }
    throw error;
  }

  writeAudit(db, user.role, user.id, `auth.${type}_updated`, user.role, user.id, {
    previous: maskDestination(type === "phone" ? "sms" : "email", previousValue),
    next: maskDestination(type === "phone" ? "sms" : "email", newValue)
  }, verifiedAt);

  // Notify previous contact method about the update
  if (previousValue && type === "email") {
    dispatchOptionalNotification(messaging.sendEmail({
      to: previousValue,
      type: "contact_changed_alert",
      payload: { name: row.name, contactType: "email", timestamp: verifiedAt }
    }), "old email contact change notice");
  } else if (previousValue && type === "phone" && validIndianMobile(previousValue)) {
    dispatchOptionalNotification(messaging.sendSms({
      to: previousValue,
      type: "security_alert",
      payload: { summary: "The mobile number on your FindHope account was changed." }
    }), "old phone contact change notice");
  }

  // Also email account holder confirming contact update
  const targetEmail = type === "email" ? newValue : row.email;
  dispatchOptionalNotification(messaging.sendEmail({
    to: targetEmail,
    type: "contact_changed_alert",
    payload: { name: row.name, contactType: type, timestamp: verifiedAt }
  }), "new email contact change notice");

  const fresh = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(user.id);
  return { ok: true, user: publicUser(fresh, user.role) };
}

function revokeUserSessionAction(db, user, currentTokenHash, body) {
  if (body.sessionId) {
    const changes = revokeSessionById(db, user.id, String(body.sessionId));
    writeAudit(db, user.role, user.id, "auth.session_revoked", user.role, user.id, { sessionId: body.sessionId });
    return { ok: true, revokedCount: changes };
  }
  const changes = revokeOtherSessions(db, user.id, currentTokenHash);
  writeAudit(db, user.role, user.id, "auth.other_sessions_revoked", user.role, user.id, { revokedCount: changes });
  return { ok: true, revokedCount: changes };
}

function formatPoliceApprovalStatusLabel(status, policeIdStatus = "active") {
  if (status === "removed") return "Removed";
  if (status === "approved" && policeIdStatus === "deactivated") return "Police ID Deactivated";
  if (status === "approved") return "Approved";
  if (status === "rejected") return "Rejected";
  return "Pending Approval";
}

function classifyOfficerManagementCategory(row) {
  if (row.accountApprovalStatus === "removed") return "removed";
  if (row.accountApprovalStatus === "rejected") return "rejected";
  if (row.accountApprovalStatus === "pending_approval" || row.accountApprovalStatus === "pending_verification") return "pending";
  if (!row.active || (row.policeIdStatus || "active") === "deactivated") return "removed";
  return "active";
}

function invalidatePoliceOtpChallenges(db, userId, nowIso) {
  db.prepare(`
    UPDATE otp_challenges
    SET invalidated_at = COALESCE(invalidated_at, ?)
    WHERE user_id = ? AND role = 'police' AND used_at IS NULL AND invalidated_at IS NULL
  `).run(nowIso, userId);
}

function recordPoliceIdHistoryEvent(db, {
  officerId,
  policeId,
  officerName,
  officerEmail,
  station,
  designation,
  status,
  assignedBySpId = "",
  deactivatedBySpId = "",
  reason = "",
  assignedAt,
  endedAt = ""
}) {
  db.prepare(`
    INSERT INTO police_id_history
      (officer_id, police_id, officer_name, officer_email, station, designation, status,
       assigned_by_sp_id, deactivated_by_sp_id, reason, assigned_at, ended_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    officerId,
    policeId,
    officerName || "",
    officerEmail || "",
    station || "",
    designation || "Police Officer",
    status,
    assignedBySpId || "",
    deactivatedBySpId || "",
    reason || "",
    assignedAt,
    endedAt || "",
    endedAt || assignedAt
  );
}

function closeOpenPoliceIdHistory(db, officerId, policeId, nextStatus, spId, reason, nowIso) {
  const updated = db.prepare(`
    UPDATE police_id_history
    SET status = ?, deactivated_by_sp_id = ?, reason = ?, ended_at = ?
    WHERE officer_id = ? AND police_id = ? AND ended_at = ''
  `).run(nextStatus, spId || "", reason || "", nowIso, officerId, policeId);
  return updated.changes;
}

function listPoliceRegistrations(db, filters = {}) {
  const rows = db.prepare(`
    SELECT id, police_id AS policeId, name, designation, email, phone, station,
           active, email_verified AS emailVerified, phone_verified AS phoneVerified,
           account_approval_status AS accountApprovalStatus,
           COALESCE(police_id_status, 'active') AS policeIdStatus,
           approved_by_officer_id AS approvedByOfficerId,
           approved_by_sp_id AS approvedBySpId,
           approved_at AS approvedAt,
           rejected_at AS rejectedAt,
           rejection_reason AS rejectionReason,
           approval_notes AS approvalNotes,
           created_at AS createdAt
    FROM police_officers
    WHERE account_approval_status != 'removed'
    ORDER BY
      CASE account_approval_status
        WHEN 'pending_approval' THEN 1
        WHEN 'pending_verification' THEN 2
        WHEN 'rejected' THEN 3
        ELSE 4
      END,
      created_at DESC
    LIMIT 200
  `).all().map(row => ({
    ...row,
    designation: row.designation || "Police Officer",
    approvedBySpId: row.approvedBySpId || row.approvedByOfficerId || "",
    rejectionReason: row.rejectionReason || (row.accountApprovalStatus === "rejected" ? (row.approvalNotes || "") : ""),
    statusLabel: formatPoliceApprovalStatusLabel(row.accountApprovalStatus, row.policeIdStatus),
    active: Boolean(row.active),
    emailVerified: Boolean(row.emailVerified),
    phoneVerified: Boolean(row.phoneVerified)
  }));

  const counts = {
    all: rows.length,
    pendingApproval: rows.filter(r => r.accountApprovalStatus === "pending_approval" || r.accountApprovalStatus === "pending_verification").length,
    approved: rows.filter(r => r.accountApprovalStatus === "approved").length,
    rejected: rows.filter(r => r.accountApprovalStatus === "rejected").length
  };

  const statusFilter = String(filters.status || "").trim().toLowerCase();
  const query = String(filters.q || "").trim().toLowerCase();
  const filtered = rows.filter(row => {
    if (statusFilter && statusFilter !== "all") {
      if (statusFilter === "pending" || statusFilter === "pending_approval") {
        if (row.accountApprovalStatus !== "pending_approval" && row.accountApprovalStatus !== "pending_verification") return false;
      } else if (row.accountApprovalStatus !== statusFilter) {
        return false;
      }
    }
    if (query) {
      const hay = `${row.name} ${row.policeId} ${row.designation} ${row.station} ${row.email} ${row.phone}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  return { registrations: filtered, counts };
}

async function decidePoliceRegistration(db, messaging, adminUser, targetOfficerId, body) {
  if (!adminUser || adminUser.role !== "sp") {
    throw httpError(403, "Only an authorized Superintendent of Police (SP) can approve or reject police officers.");
  }
  const decision = body.decision === "approve" ? "approve" : body.decision === "reject" ? "reject" : "";
  if (!decision) throw httpError(400, "Decision must be 'approve' or 'reject'.");
  const rawReason = body.rejectionReason ?? body.reason ?? body.notes ?? "";
  const notes = text(rawReason, decision === "reject" ? "Rejection reason" : "Approval notes", 500);
  const effectiveRejectionReason = decision === "reject" ? (notes || "Declined by Superintendent of Police.") : "";

  const target = db.prepare(`
    SELECT * FROM police_officers
    WHERE id = ? OR police_id = ?
    ORDER BY CASE WHEN account_approval_status != 'removed' THEN 0 ELSE 1 END, created_at DESC
    LIMIT 1
  `).get(targetOfficerId, String(targetOfficerId || "").toUpperCase());
  if (!target) throw httpError(404, "Police registration record not found.");
  if (target.id === adminUser.id) throw httpError(400, "Administrators cannot approve or reject their own account.");
  if (target.account_approval_status === "removed") {
    throw httpError(400, "Removed police accounts cannot be directly approved; the officer must submit a new registration request.");
  }

  const nextStatus = decision === "approve" ? "approved" : "rejected";
  const nextActive = decision === "approve" ? 1 : 0;
  const nowIso = new Date().toISOString();
  const spIdentifier = adminUser.spId || adminUser.id;
  const designation = target.designation || "Police Officer";

  db.transaction(() => {
    if (decision === "approve") {
      db.prepare(`
        UPDATE police_officers
        SET active = 1, email_verified = 1, phone_verified = 1,
            email_verified_at = CASE WHEN email_verified_at = '' THEN ? ELSE email_verified_at END,
            phone_verified_at = CASE WHEN phone_verified_at = '' THEN ? ELSE phone_verified_at END,
            account_approval_status = 'approved',
            police_id_status = 'active',
            police_id_deactivated_at = '', police_id_deactivated_by_sp_id = '', police_id_deactivation_reason = '',
            removed_at = '', removed_by_sp_id = '', removal_reason = '',
            approved_by_officer_id = ?, approved_by_sp_id = ?, approved_at = ?,
            rejected_at = '', rejection_reason = '', approval_notes = ?, updated_at = ?
        WHERE id = ?
      `).run(nowIso, nowIso, spIdentifier, spIdentifier, nowIso, notes, nowIso, target.id);

      const updatedHist = db.prepare(`
        UPDATE police_id_history
        SET status = 'active', assigned_by_sp_id = ?, reason = ?, assigned_at = ?
        WHERE officer_id = ? AND police_id = ? AND ended_at = ''
      `).run(spIdentifier, notes || "Approved by Superintendent of Police", nowIso, target.id, target.police_id);
      if (!updatedHist.changes) {
        recordPoliceIdHistoryEvent(db, {
          officerId: target.id,
          policeId: target.police_id,
          officerName: target.name,
          officerEmail: target.email,
          station: target.station,
          designation,
          status: "active",
          assignedBySpId: spIdentifier,
          reason: notes || "Approved by Superintendent of Police",
          assignedAt: nowIso
        });
      }

      createPoliceNotification(db, {
        officerId: target.id,
        station: target.station,
        caseCode: target.police_id,
        category: "account_approval",
        message: `Account Approved: Your police officer registration (${target.police_id} · ${designation} · ${target.station}) was approved by Superintendent of Police ${spIdentifier}. You may now access the Police Dashboard.`,
        createdAt: nowIso
      });
    } else {
      db.prepare(`
        UPDATE police_officers
        SET active = 0, account_approval_status = 'rejected',
            approved_by_officer_id = ?, approved_by_sp_id = ?,
            rejected_at = ?, rejection_reason = ?, approval_notes = ?, updated_at = ?
        WHERE id = ?
      `).run(spIdentifier, spIdentifier, nowIso, effectiveRejectionReason, effectiveRejectionReason, nowIso, target.id);
      const closed = closeOpenPoliceIdHistory(db, target.id, target.police_id, "deactivated", spIdentifier, effectiveRejectionReason, nowIso);
      if (!closed) {
        recordPoliceIdHistoryEvent(db, {
          officerId: target.id,
          policeId: target.police_id,
          officerName: target.name,
          officerEmail: target.email,
          station: target.station,
          designation,
          status: "deactivated",
          deactivatedBySpId: spIdentifier,
          reason: effectiveRejectionReason,
          assignedAt: target.created_at || nowIso,
          endedAt: nowIso
        });
      }
      revokeSessions(db, target.id);
      invalidatePoliceOtpChallenges(db, target.id, nowIso);
    }

    writeAudit(
      db,
      "sp",
      adminUser.id,
      decision === "approve" ? "police.account_approved" : "police.account_rejected",
      "police",
      target.id,
      {
        policeId: target.police_id,
        designation,
        station: target.station,
        approvedBySp: spIdentifier,
        rejectionReason: effectiveRejectionReason,
        notes
      },
      nowIso
    );
  })();

  dispatchOptionalNotification(messaging.sendEmail({
    to: target.email,
    type: "police_approval",
    payload: {
      name: target.name,
      policeId: target.police_id,
      designation,
      station: target.station,
      approved: decision === "approve",
      notes: decision === "reject" ? effectiveRejectionReason : notes
    }
  }), "police approval decision email");

  return {
    ok: true,
    officer: {
      id: target.id,
      policeId: target.police_id,
      name: target.name,
      designation,
      station: target.station,
      email: target.email,
      phone: target.phone,
      accountApprovalStatus: nextStatus,
      policeIdStatus: decision === "approve" ? "active" : (target.police_id_status || "active"),
      statusLabel: formatPoliceApprovalStatusLabel(nextStatus),
      active: Boolean(nextActive),
      approvedBySpId: spIdentifier,
      approvedAt: decision === "approve" ? nowIso : target.approved_at || "",
      rejectedAt: decision === "reject" ? nowIso : "",
      rejectionReason: effectiveRejectionReason,
      approvalNotes: decision === "reject" ? effectiveRejectionReason : notes
    }
  };
}

function serializeManagedOfficer(row) {
  const category = classifyOfficerManagementCategory(row);
  const statusLabel = category === "active"
    ? "Active"
    : row.accountApprovalStatus === "removed"
      ? "Removed"
      : (row.policeIdStatus === "deactivated" && row.accountApprovalStatus === "approved")
        ? "Police ID Deactivated"
        : formatPoliceApprovalStatusLabel(row.accountApprovalStatus, row.policeIdStatus);
  return {
    id: row.id,
    policeId: row.policeId,
    name: row.name,
    designation: row.designation || "Police Officer",
    station: row.station,
    email: row.email,
    phone: row.phone || "",
    active: Boolean(row.active),
    accountApprovalStatus: row.accountApprovalStatus,
    policeIdStatus: row.policeIdStatus || "active",
    managementCategory: category,
    statusLabel,
    approvedBySpId: row.approvedBySpId || row.approvedByOfficerId || "",
    approvedAt: row.approvedAt || "",
    rejectedAt: row.rejectedAt || "",
    rejectionReason: row.rejectionReason || (row.accountApprovalStatus === "rejected" ? (row.approvalNotes || "") : ""),
    policeIdDeactivatedAt: row.policeIdDeactivatedAt || "",
    policeIdDeactivatedBySpId: row.policeIdDeactivatedBySpId || "",
    policeIdDeactivationReason: row.policeIdDeactivationReason || "",
    removedAt: row.removedAt || "",
    removedBySpId: row.removedBySpId || "",
    removalReason: row.removalReason || "",
    lastLoginAt: row.lastLoginAt || "",
    createdAt: row.createdAt || "",
    updatedAt: row.updatedAt || "",
    handledCasesCount: Number(row.handledCasesCount || 0),
    activeSessionsCount: Number(row.activeSessionsCount || 0)
  };
}

function listManagedPoliceOfficers(db, filters = {}) {
  const rawRows = db.prepare(`
    SELECT po.id, po.police_id AS policeId, po.name, po.designation, po.email, po.phone, po.station,
           po.active, po.account_approval_status AS accountApprovalStatus,
           COALESCE(po.police_id_status, 'active') AS policeIdStatus,
           po.approved_by_officer_id AS approvedByOfficerId,
           po.approved_by_sp_id AS approvedBySpId,
           po.approved_at AS approvedAt,
           po.rejected_at AS rejectedAt,
           po.rejection_reason AS rejectionReason,
           po.approval_notes AS approvalNotes,
           po.police_id_deactivated_at AS policeIdDeactivatedAt,
           po.police_id_deactivated_by_sp_id AS policeIdDeactivatedBySpId,
           po.police_id_deactivation_reason AS policeIdDeactivationReason,
           po.removed_at AS removedAt,
           po.removed_by_sp_id AS removedBySpId,
           po.removal_reason AS removalReason,
           po.last_login_at AS lastLoginAt,
           po.created_at AS createdAt,
           po.updated_at AS updatedAt,
           (SELECT COUNT(*) FROM cases c WHERE c.assigned_officer_id = po.id) AS handledCasesCount,
           (SELECT COUNT(*) FROM sessions s WHERE s.user_id = po.id AND s.role = 'police' AND s.expires_at > ?) AS activeSessionsCount
    FROM police_officers po
    ORDER BY
      CASE po.account_approval_status
        WHEN 'approved' THEN 1
        WHEN 'pending_approval' THEN 2
        WHEN 'pending_verification' THEN 3
        WHEN 'rejected' THEN 4
        ELSE 5
      END,
      po.created_at DESC
    LIMIT 300
  `).all(Date.now()).map(serializeManagedOfficer);

  const counts = {
    all: rawRows.length,
    active: rawRows.filter(r => r.managementCategory === "active").length,
    pending: rawRows.filter(r => r.managementCategory === "pending").length,
    rejected: rawRows.filter(r => r.managementCategory === "rejected").length,
    removed: rawRows.filter(r => r.managementCategory === "removed").length
  };

  const statusFilter = String(filters.status || "").trim().toLowerCase();
  const query = String(filters.q || "").trim().toLowerCase();

  const officers = rawRows.filter(row => {
    if (statusFilter && statusFilter !== "all") {
      if (statusFilter === "approved" || statusFilter === "active") {
        if (row.managementCategory !== "active") return false;
      } else if (statusFilter === "pending" || statusFilter === "pending_approval") {
        if (row.managementCategory !== "pending") return false;
      } else if (row.managementCategory !== statusFilter) {
        return false;
      }
    }
    if (query) {
      const hay = `${row.name} ${row.policeId} ${row.designation} ${row.station} ${row.email} ${row.phone}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  const idHistory = db.prepare(`
    SELECT id, officer_id AS officerId, police_id AS policeId, officer_name AS officerName,
           officer_email AS officerEmail, station, designation, status,
           assigned_by_sp_id AS assignedBySpId, deactivated_by_sp_id AS deactivatedBySpId,
           reason, assigned_at AS assignedAt, ended_at AS endedAt, created_at AS createdAt
    FROM police_id_history
    ORDER BY created_at DESC, id DESC
    LIMIT 100
  `).all();

  return { officers, idHistory, counts };
}

function getOfficerManagementDetail(db, targetOfficerId) {
  const row = db.prepare(`
    SELECT po.id, po.police_id AS policeId, po.name, po.designation, po.email, po.phone, po.station,
           po.active, po.account_approval_status AS accountApprovalStatus,
           COALESCE(po.police_id_status, 'active') AS policeIdStatus,
           po.approved_by_officer_id AS approvedByOfficerId,
           po.approved_by_sp_id AS approvedBySpId,
           po.approved_at AS approvedAt,
           po.rejected_at AS rejectedAt,
           po.rejection_reason AS rejectionReason,
           po.approval_notes AS approvalNotes,
           po.police_id_deactivated_at AS policeIdDeactivatedAt,
           po.police_id_deactivated_by_sp_id AS policeIdDeactivatedBySpId,
           po.police_id_deactivation_reason AS policeIdDeactivationReason,
           po.removed_at AS removedAt,
           po.removed_by_sp_id AS removedBySpId,
           po.removal_reason AS removalReason,
           po.last_login_at AS lastLoginAt,
           po.created_at AS createdAt,
           po.updated_at AS updatedAt,
           (SELECT COUNT(*) FROM cases c WHERE c.assigned_officer_id = po.id) AS handledCasesCount,
           (SELECT COUNT(*) FROM sessions s WHERE s.user_id = po.id AND s.role = 'police' AND s.expires_at > ?) AS activeSessionsCount
    FROM police_officers po
    WHERE po.id = ?
    LIMIT 1
  `).get(Date.now(), targetOfficerId);
  if (!row) throw httpError(404, "Police officer record not found.");

  const history = db.prepare(`
    SELECT id, officer_id AS officerId, police_id AS policeId, officer_name AS officerName,
           officer_email AS officerEmail, station, designation, status,
           assigned_by_sp_id AS assignedBySpId, deactivated_by_sp_id AS deactivatedBySpId,
           reason, assigned_at AS assignedAt, ended_at AS endedAt, created_at AS createdAt
    FROM police_id_history
    WHERE officer_id = ?
    ORDER BY created_at DESC, id DESC
  `).all(targetOfficerId);

  return {
    officer: serializeManagedOfficer(row),
    idHistory: history
  };
}

async function updatePoliceOfficerBySp(db, messaging, adminUser, targetOfficerId, body) {
  if (!adminUser || adminUser.role !== "sp") {
    throw httpError(403, "Only an authorized Superintendent of Police (SP) can edit police officer records.");
  }
  const target = db.prepare("SELECT * FROM police_officers WHERE id = ? LIMIT 1").get(targetOfficerId);
  if (!target) throw httpError(404, "Police officer record not found.");
  if (target.id === adminUser.id) throw httpError(400, "SP accounts must be managed separately from officer records.");
  if (target.account_approval_status === "removed") {
    throw httpError(400, "Removed police officer accounts cannot be edited. The officer must submit a new registration request.");
  }

  const name = text(body.name ?? target.name, "Officer Name", 80, true);
  const designation = text(body.designation ?? target.designation ?? "Police Officer", "Designation", 80, true);
  const station = text(body.station ?? target.station, "Police Station", 120, true);
  const email = normalizeEmail(body.email ?? target.email);
  const phone = normalizePhone(body.phone ?? target.phone);
  const policeId = body.policeId !== undefined && String(body.policeId).trim() !== ""
    ? validatePoliceId(body.policeId)
    : target.police_id;

  if (!validEmail(email)) {
    throw httpError(400, "Enter a valid official email address.");
  }
  if (!validIndianMobile(phone)) {
    throw httpError(400, "Enter a valid 10-digit Indian mobile number.");
  }

  const spCollision = db.prepare("SELECT id FROM sp_accounts WHERE email = ? OR sp_id = ? OR (phone = ? AND phone != '')").get(email, policeId, phone);
  if (spCollision) {
    throw httpError(409, "That official email, ID, or mobile number belongs to a Superintendent of Police account.");
  }
  const dupEmail = db.prepare("SELECT id FROM police_officers WHERE email = ? AND id != ? AND account_approval_status != 'removed'").get(email, target.id);
  if (dupEmail) throw httpError(409, "Another active or pending officer is already using this official email.");
  const dupPhone = db.prepare("SELECT id FROM police_officers WHERE phone = ? AND phone != '' AND id != ? AND account_approval_status != 'removed'").get(phone, target.id);
  if (dupPhone) throw httpError(409, "Another active or pending officer is already using this mobile number.");
  const dupPoliceId = db.prepare("SELECT id FROM police_officers WHERE police_id = ? AND id != ? AND account_approval_status != 'removed'").get(policeId, target.id);
  if (dupPoliceId) throw httpError(409, "Another officer already holds this Official Police ID.");

  const policeIdChanged = policeId !== target.police_id;
  if (policeIdChanged) {
    const historyConflict = db.prepare(`
      SELECT id, status, officer_id AS officerId
      FROM police_id_history
      WHERE police_id = ? AND (officer_id != ? OR status = 'deactivated')
      LIMIT 1
    `).get(policeId, target.id);
    if (historyConflict) {
      throw httpError(409, "This Official Police ID was previously assigned or deactivated and cannot be transferred or reused.");
    }
  }

  const nowIso = new Date().toISOString();
  const spIdentifier = adminUser.spId || adminUser.id;
  const emailChanged = email !== target.email;

  db.transaction(() => {
    db.prepare(`
      UPDATE police_officers
      SET name = ?, designation = ?, station = ?, email = ?, phone = ?, police_id = ?,
          police_id_status = CASE WHEN ? THEN 'active' ELSE COALESCE(police_id_status, 'active') END,
          police_id_deactivated_at = CASE WHEN ? THEN '' ELSE police_id_deactivated_at END,
          police_id_deactivated_by_sp_id = CASE WHEN ? THEN '' ELSE police_id_deactivated_by_sp_id END,
          police_id_deactivation_reason = CASE WHEN ? THEN '' ELSE police_id_deactivation_reason END,
          updated_at = ?
      WHERE id = ?
    `).run(
      name,
      designation,
      station,
      email,
      phone,
      policeId,
      policeIdChanged ? 1 : 0,
      policeIdChanged ? 1 : 0,
      policeIdChanged ? 1 : 0,
      policeIdChanged ? 1 : 0,
      nowIso,
      target.id
    );

    if (policeIdChanged) {
      closeOpenPoliceIdHistory(
        db,
        target.id,
        target.police_id,
        "superseded",
        spIdentifier,
        `Reassigned by SP ${spIdentifier} to ${policeId}`,
        nowIso
      );
      recordPoliceIdHistoryEvent(db, {
        officerId: target.id,
        policeId,
        officerName: name,
        officerEmail: email,
        station,
        designation,
        status: target.account_approval_status === "approved" ? "active" : "pending",
        assignedBySpId: spIdentifier,
        reason: `Issued by SP ${spIdentifier} (replaced ${target.police_id})`,
        assignedAt: nowIso
      });
    } else {
      db.prepare(`
        UPDATE police_id_history
        SET officer_name = ?, officer_email = ?, station = ?, designation = ?
        WHERE officer_id = ? AND police_id = ? AND ended_at = ''
      `).run(name, email, station, designation, target.id, policeId);
    }

    createPoliceNotification(db, {
      officerId: target.id,
      station,
      caseCode: policeId,
      category: "officer_updated",
      message: `Profile Updated: Superintendent of Police ${spIdentifier} updated your officer record (${policeId} · ${designation} · ${station}).`,
      createdAt: nowIso
    });

    writeAudit(db, "sp", adminUser.id, "sp.officer_updated", "police", target.id, {
      spId: spIdentifier,
      previous: {
        name: target.name,
        policeId: target.police_id,
        designation: target.designation,
        station: target.station,
        email: target.email,
        phone: target.phone
      },
      next: { name, policeId, designation, station, email, phone },
      policeIdChanged
    }, nowIso);
  })();

  dispatchOptionalNotification(messaging.sendEmail({
    to: email,
    type: "police_profile_updated",
    payload: { name, policeId, designation, station, spId: spIdentifier, timestamp: nowIso }
  }), "police profile updated email");

  if (emailChanged) {
    dispatchOptionalNotification(messaging.sendEmail({
      to: target.email,
      type: "police_profile_updated",
      payload: { name, policeId, designation, station, spId: spIdentifier, timestamp: nowIso }
    }), "previous police email profile update notice");
  }

  return { ok: true, ...getOfficerManagementDetail(db, target.id) };
}

async function deactivatePoliceIdBySp(db, messaging, adminUser, targetOfficerId, body = {}) {
  if (!adminUser || adminUser.role !== "sp") {
    throw httpError(403, "Only an authorized Superintendent of Police (SP) can deactivate an Official Police ID.");
  }
  const target = db.prepare("SELECT * FROM police_officers WHERE id = ? LIMIT 1").get(targetOfficerId);
  if (!target) throw httpError(404, "Police officer record not found.");
  if (target.id === adminUser.id) throw httpError(400, "SP accounts cannot be deactivated here.");
  if (target.account_approval_status === "removed") {
    throw httpError(400, "This police officer account has already been removed.");
  }
  if (target.police_id_status === "deactivated") {
    throw httpError(400, "This Official Police ID is already deactivated.");
  }

  const reason = text(body.reason ?? "", "Deactivation reason", 500) || "Official Police ID deactivated by Superintendent of Police.";
  const nowIso = new Date().toISOString();
  const spIdentifier = adminUser.spId || adminUser.id;
  let sessionsRevoked = 0;

  db.transaction(() => {
    db.prepare(`
      UPDATE police_officers
      SET active = 0,
          police_id_status = 'deactivated',
          police_id_deactivated_at = ?,
          police_id_deactivated_by_sp_id = ?,
          police_id_deactivation_reason = ?,
          updated_at = ?
      WHERE id = ?
    `).run(nowIso, spIdentifier, reason, nowIso, target.id);

    const closed = closeOpenPoliceIdHistory(db, target.id, target.police_id, "deactivated", spIdentifier, reason, nowIso);
    if (!closed) {
      recordPoliceIdHistoryEvent(db, {
        officerId: target.id,
        policeId: target.police_id,
        officerName: target.name,
        officerEmail: target.email,
        station: target.station,
        designation: target.designation || "Police Officer",
        status: "deactivated",
        assignedBySpId: target.approved_by_sp_id || "",
        deactivatedBySpId: spIdentifier,
        reason,
        assignedAt: target.approved_at || target.created_at || nowIso,
        endedAt: nowIso
      });
    }

    sessionsRevoked = revokeSessions(db, target.id);
    invalidatePoliceOtpChallenges(db, target.id, nowIso);

    createPoliceNotification(db, {
      officerId: target.id,
      station: target.station,
      caseCode: target.police_id,
      category: "account_revoked",
      message: `Official Police ID Deactivated: ${target.police_id} was deactivated by SP ${spIdentifier}. Reason: ${reason}`,
      createdAt: nowIso
    });

    writeAudit(db, "sp", adminUser.id, "sp.police_id_deactivated", "police", target.id, {
      policeId: target.police_id,
      officerName: target.name,
      station: target.station,
      spId: spIdentifier,
      reason,
      sessionsRevoked
    }, nowIso);
  })();

  dispatchOptionalNotification(messaging.sendEmail({
    to: target.email,
    type: "police_access_revoked",
    payload: {
      name: target.name,
      policeId: target.police_id,
      idOnly: true,
      spId: spIdentifier,
      timestamp: nowIso,
      reason
    }
  }), "police ID deactivated email");

  if (target.phone && validIndianMobile(target.phone)) {
    dispatchOptionalNotification(messaging.sendSms({
      to: target.phone,
      type: "security_alert",
      payload: { summary: `FindHope Police ID ${target.police_id} was deactivated by SP ${spIdentifier}.` }
    }), "police ID deactivated sms");
  }

  return { ok: true, sessionsRevoked, ...getOfficerManagementDetail(db, target.id) };
}

async function removePoliceAccountBySp(db, messaging, adminUser, targetOfficerId, body = {}) {
  if (!adminUser || adminUser.role !== "sp") {
    throw httpError(403, "Only an authorized Superintendent of Police (SP) can remove police officer accounts.");
  }
  const target = db.prepare("SELECT * FROM police_officers WHERE id = ? LIMIT 1").get(targetOfficerId);
  if (!target) throw httpError(404, "Police officer record not found.");
  if (target.id === adminUser.id) throw httpError(400, "SP accounts cannot be removed via officer management.");
  if (target.account_approval_status === "removed") {
    throw httpError(400, "This police officer account has already been removed.");
  }

  const reason = text(body.reason ?? "", "Removal reason", 500) || "Police officer login credentials removed by Superintendent of Police.";
  const nowIso = new Date().toISOString();
  const spIdentifier = adminUser.spId || adminUser.id;
  let sessionsRevoked = 0;

  db.transaction(() => {
    db.prepare(`
      UPDATE police_officers
      SET active = 0,
          account_approval_status = 'removed',
          police_id_status = 'deactivated',
          password_salt = '',
          password_hash = '',
          police_id_deactivated_at = CASE WHEN police_id_deactivated_at = '' THEN ? ELSE police_id_deactivated_at END,
          police_id_deactivated_by_sp_id = CASE WHEN police_id_deactivated_by_sp_id = '' THEN ? ELSE police_id_deactivated_by_sp_id END,
          police_id_deactivation_reason = CASE WHEN police_id_deactivation_reason = '' THEN ? ELSE police_id_deactivation_reason END,
          removed_at = ?,
          removed_by_sp_id = ?,
          removal_reason = ?,
          failed_login_attempts = 0,
          locked_until = 0,
          updated_at = ?
      WHERE id = ?
    `).run(nowIso, spIdentifier, reason, nowIso, spIdentifier, reason, nowIso, target.id);

    const closed = closeOpenPoliceIdHistory(db, target.id, target.police_id, "removed", spIdentifier, reason, nowIso);
    if (!closed) {
      recordPoliceIdHistoryEvent(db, {
        officerId: target.id,
        policeId: target.police_id,
        officerName: target.name,
        officerEmail: target.email,
        station: target.station,
        designation: target.designation || "Police Officer",
        status: "removed",
        assignedBySpId: target.approved_by_sp_id || "",
        deactivatedBySpId: spIdentifier,
        reason,
        assignedAt: target.approved_at || target.created_at || nowIso,
        endedAt: nowIso
      });
    }

    sessionsRevoked = revokeSessions(db, target.id);
    invalidatePoliceOtpChallenges(db, target.id, nowIso);

    createPoliceNotification(db, {
      officerId: target.id,
      station: target.station,
      caseCode: target.police_id,
      category: "account_revoked",
      message: `Access Removed: Your police officer account (${target.police_id} · ${target.station}) was removed by SP ${spIdentifier}. Reason: ${reason}`,
      createdAt: nowIso
    });

    writeAudit(db, "sp", adminUser.id, "sp.officer_removed", "police", target.id, {
      policeId: target.police_id,
      officerName: target.name,
      email: target.email,
      station: target.station,
      spId: spIdentifier,
      reason,
      sessionsRevoked
    }, nowIso);
  })();

  dispatchOptionalNotification(messaging.sendEmail({
    to: target.email,
    type: "police_access_revoked",
    payload: {
      name: target.name,
      policeId: target.police_id,
      idOnly: false,
      spId: spIdentifier,
      timestamp: nowIso,
      reason
    }
  }), "police account removed email");

  if (target.phone && validIndianMobile(target.phone)) {
    dispatchOptionalNotification(messaging.sendSms({
      to: target.phone,
      type: "security_alert",
      payload: { summary: `FindHope police access for ${target.police_id} was removed by SP ${spIdentifier}. Submit a new registration to regain access.` }
    }), "police account removed sms");
  }

  return { ok: true, sessionsRevoked, ...getOfficerManagementDetail(db, target.id) };
}

function purgeExistingPoliceCredentials(db, options = {}) {
  const actorId = options.actorId || "SYSTEM-CREDENTIAL-RESET";
  const reason = options.reason || "Existing police credentials purged by SP governance policy.";
  const nowIso = new Date().toISOString();
  const refQueries = [
    ["cases", "assigned_officer_id"],
    ["case_status_history", "officer_id"],
    ["found_reports", "assigned_officer_id"],
    ["case_tips", "reviewed_by_officer_id"],
    ["match_reviews", "reviewed_by_officer_id"],
    ["case_evidence", "reviewed_by_officer_id"],
    ["duplicate_reviews", "reviewed_by_officer_id"],
    ["volunteer_alerts", "published_by_officer_id"],
    ["police_tasks", "assigned_to_officer_id"],
    ["police_tasks", "reviewed_by_officer_id"],
    ["case_referrals", "approved_by_officer_id"],
    ["case_risk_assessments", "reviewed_by_officer_id"],
    ["investigation_reports", "edited_by_officer_id"],
    ["investigation_reports", "approved_by_officer_id"]
  ];

  const hasOfficerReferences = officerId => {
    for (const [table, col] of refQueries) {
      try {
        const hit = db.prepare(`SELECT 1 FROM ${table} WHERE ${col} = ? LIMIT 1`).get(officerId);
        if (hit) return true;
      } catch {}
    }
    return false;
  };

  let deletedCount = 0;
  let revokedCount = 0;
  let sessionsRevoked = 0;

  db.transaction(() => {
    sessionsRevoked = db.prepare("DELETE FROM sessions WHERE role = 'police'").run().changes;
    db.prepare("DELETE FROM otp_challenges WHERE role = 'police'").run();
    try {
      db.prepare("DELETE FROM notification_preferences WHERE role = 'police'").run();
    } catch {}

    const officers = db.prepare("SELECT * FROM police_officers").all();
    for (const officer of officers) {
      if (hasOfficerReferences(officer.id)) {
        if (officer.account_approval_status !== "removed" || officer.password_hash) {
          db.prepare(`
            UPDATE police_officers
            SET active = 0,
                account_approval_status = 'removed',
                police_id_status = 'deactivated',
                password_salt = '',
                password_hash = '',
                police_id_deactivated_at = CASE WHEN police_id_deactivated_at = '' THEN ? ELSE police_id_deactivated_at END,
                police_id_deactivated_by_sp_id = CASE WHEN police_id_deactivated_by_sp_id = '' THEN ? ELSE police_id_deactivated_by_sp_id END,
                police_id_deactivation_reason = CASE WHEN police_id_deactivation_reason = '' THEN ? ELSE police_id_deactivation_reason END,
                removed_at = CASE WHEN removed_at = '' THEN ? ELSE removed_at END,
                removed_by_sp_id = CASE WHEN removed_by_sp_id = '' THEN ? ELSE removed_by_sp_id END,
                removal_reason = CASE WHEN removal_reason = '' THEN ? ELSE removal_reason END,
                updated_at = ?
            WHERE id = ?
          `).run(nowIso, actorId, reason, nowIso, actorId, reason, nowIso, officer.id);
          const closed = closeOpenPoliceIdHistory(db, officer.id, officer.police_id, "removed", actorId, reason, nowIso);
          if (!closed) {
            recordPoliceIdHistoryEvent(db, {
              officerId: officer.id,
              policeId: officer.police_id,
              officerName: officer.name,
              officerEmail: officer.email,
              station: officer.station,
              designation: officer.designation || "Police Officer",
              status: "removed",
              deactivatedBySpId: actorId,
              reason,
              assignedAt: officer.created_at || nowIso,
              endedAt: nowIso
            });
          }
          revokedCount += 1;
        }
      } else {
        db.prepare("DELETE FROM police_notifications WHERE officer_id = ?").run(officer.id);
        db.prepare("DELETE FROM police_id_history WHERE officer_id = ?").run(officer.id);
        db.prepare("DELETE FROM police_officers WHERE id = ?").run(officer.id);
        deletedCount += 1;
      }
    }

    writeAudit(db, "system", actorId, "system.police_credentials_removed", "police_officers", "all", {
      deletedCount,
      revokedCount,
      sessionsRevoked,
      reason
    }, nowIso);
  })();

  return { ok: true, deletedCount, revokedCount, sessionsRevoked };
}

module.exports = {
  applyForSpAccount,
  changeAuthenticatedPassword,
  completeTwoFactorLogin,
  deactivatePoliceIdBySp,
  decidePoliceRegistration,
  decideSpRequest,
  getAccountSecurityState,
  getOfficerManagementDetail,
  getSpRequestDocument,
  listManagedPoliceOfficers,
  listPoliceRegistrations,
  listSpRequestsAndHistory,
  loginCitizen,
  loginPolice,
  loginSp,
  purgeExistingPoliceCredentials,
  registerCitizen,
  registerPolice,
  removePoliceAccountBySp,
  requestContactChange,
  requestForgotPassword,
  resendOtp,
  resetForgotPassword,
  revokeUserSessionAction,
  updatePoliceOfficerBySp,
  updateTwoFactorSettings,
  verifyContactChange,
  verifyRegistrationOtp
};
