const crypto = require("node:crypto");
const { httpError } = require("../utils/http");
const { safeEqual, validOtpCode } = require("../utils/validation");
const { enforceLimit } = require("../utils/auth");
const { writeAudit } = require("./audit");
const { maskDestination } = require("./notifications");

const OTP_EXPIRY_MS = 5 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 30 * 1000;
const OTP_MAX_ATTEMPTS = 5;

function isDemoMode(options = {}, messaging = null) {
  if (typeof options.demoMode === "boolean") return options.demoMode;
  if (messaging && typeof messaging.getStatus === "function") {
    const st = messaging.getStatus();
    if (typeof st.demoMode === "boolean") return st.demoMode;
  }
  return String(process.env.DEMO_MODE || "").trim().toLowerCase() === "true";
}

function resolveOtpSecret() {
  return process.env.OTP_HASH_SECRET || process.env.SESSION_SECRET || "findhope-hmac-otp-salt-2026";
}

function hashOtpCode(challengeId, role, purpose, destination, code) {
  return crypto
    .createHmac("sha256", resolveOtpSecret())
    .update(`${challengeId}:${role}:${purpose}:${destination}:${code}`)
    .digest("hex");
}

function generateNumericOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

async function issueOtpChallenge(db, messaging, rateLimits, options) {
  const {
    userId,
    role,
    purpose,
    channel,
    destination,
    name = "User",
    ip = "unknown",
    metadata = {},
    enforceCooldown = false
  } = options;

  enforceLimit(rateLimits, `otp:ip:${ip}:${purpose}`, 20, 15 * 60 * 1000, "Too many verification code requests from your network. Try again later.");
  enforceLimit(rateLimits, `otp:acct:${role}:${userId}:${purpose}`, 6, 15 * 60 * 1000, "Too many verification code requests for this account. Try again in a few minutes.");

  const now = Date.now();
  const activeLatest = db.prepare(`
    SELECT id, resend_available_at
    FROM otp_challenges
    WHERE user_id = ? AND role = ? AND purpose = ?
      AND used_at IS NULL AND invalidated_at IS NULL AND expires_at > ?
    ORDER BY created_at DESC
    LIMIT 1
  `).get(userId, role, purpose, now);

  if (enforceCooldown && activeLatest && activeLatest.resend_available_at > now) {
    const retryAfterSeconds = Math.ceil((activeLatest.resend_available_at - now) / 1000);
    const err = httpError(429, `Please wait ${retryAfterSeconds} seconds before requesting another verification code.`);
    err.meta = { retryAfterSeconds };
    throw err;
  }

  const challengeId = crypto.randomUUID();
  const code = generateNumericOtp();
  const codeHash = hashOtpCode(challengeId, role, purpose, destination, code);
  const nowIso = new Date(now).toISOString();
  const expiresAt = now + OTP_EXPIRY_MS;
  const resendAvailableAt = now + OTP_RESEND_COOLDOWN_MS;

  // Invalidate any previous unused OTPs for the same user & purpose immediately
  db.transaction(() => {
    db.prepare(`
      UPDATE otp_challenges
      SET invalidated_at = ?
      WHERE user_id = ? AND role = ? AND purpose = ? AND used_at IS NULL AND invalidated_at IS NULL
    `).run(nowIso, userId, role, purpose);

    db.prepare(`
      INSERT INTO otp_challenges
        (id, user_id, role, purpose, channel, destination, code_hash, metadata,
         attempts, max_attempts, expires_at, resend_available_at, created_ip, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
    `).run(
      challengeId,
      userId,
      role,
      purpose,
      channel,
      destination,
      codeHash,
      JSON.stringify(metadata || {}),
      OTP_MAX_ATTEMPTS,
      expiresAt,
      resendAvailableAt,
      String(ip).slice(0, 80),
      nowIso
    );
  })();

  const templateType = purpose === "verify_email"
    ? "email_otp"
    : purpose === "verify_phone"
      ? "mobile_otp"
      : purpose === "login_2fa"
        ? "login_2fa_otp"
        : purpose === "password_reset"
          ? "password_reset_otp"
          : "contact_change_otp";

  const demoMode = isDemoMode(options, messaging);
  let delivery = { ok: true, provider: "demo" };

  if (demoMode) {
    // Development Demo Mode: dynamically generate OTP without requiring external Resend/SMTP delivery.
    if (channel === "sms" && typeof options.smsTransport === "function") {
      await messaging.sendSms({ to: destination, type: templateType, payload: { name, code } }).catch(() => {});
    }
  } else {
    delivery = channel === "sms"
      ? await messaging.sendSms({ to: destination, type: templateType, payload: { name, code } })
      : (typeof messaging.getStatus === "function" && messaging.getStatus().emailConfigured)
        ? await messaging.sendEmail({ to: destination, type: templateType, payload: { name, code } })
        : (options.fallbackPhone
          ? await messaging.sendSms({ to: options.fallbackPhone, type: templateType, payload: { name, code } })
          : await messaging.sendEmail({ to: destination, type: templateType, payload: { name, code } }));
  }

  if (!delivery.ok) {
    // Invalidate undelivered challenge so an undelivered OTP can never be brute-forced or retried silently
    db.prepare("UPDATE otp_challenges SET invalidated_at = ? WHERE id = ?").run(new Date().toISOString(), challengeId);
    writeAudit(db, role, userId, "auth.otp_delivery_failed", "otp_challenge", challengeId, {
      purpose,
      channel,
      reason: delivery.reason || "delivery_failed"
    });
    const status = delivery.reason?.includes("not_configured") ? 503 : 502;
    const err = httpError(status, delivery.error || "Verification code could not be delivered right now.");
    err.meta = { reason: delivery.reason || "delivery_failed", channel };
    throw err;
  }

  writeAudit(db, role, userId, "auth.otp_issued", "otp_challenge", challengeId, {
    purpose,
    channel,
    demoMode,
    destination: maskDestination(channel, destination)
  }, nowIso);

  const responsePayload = {
    challengeId,
    channel,
    maskedDestination: maskDestination(channel, destination),
    expiresInSeconds: Math.floor(OTP_EXPIRY_MS / 1000),
    resendAfterSeconds: Math.floor(OTP_RESEND_COOLDOWN_MS / 1000),
    demoMode
  };
  if (demoMode) {
    responsePayload.demoOtp = code;
    responsePayload.demoLabel = "DEMO OTP – Development Mode";
  }
  return responsePayload;
}

function verifyOtpChallenge(db, rateLimits, { challengeId = "", userId = "", role, purpose, code, ip = "unknown" }) {
  if (!validOtpCode(code)) {
    throw httpError(400, "Enter a valid 6-digit numeric verification code.");
  }
  enforceLimit(rateLimits, `otp-verify:ip:${ip}`, 30, 15 * 60 * 1000, "Too many OTP verification attempts from this connection. Wait a moment.");

  const row = challengeId
    ? db.prepare(`
        SELECT * FROM otp_challenges
        WHERE id = ? AND role = ? AND purpose = ?
        LIMIT 1
      `).get(challengeId, role, purpose)
    : db.prepare(`
        SELECT * FROM otp_challenges
        WHERE user_id = ? AND role = ? AND purpose = ?
          AND used_at IS NULL AND invalidated_at IS NULL
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
      `).get(userId, role, purpose);

  if (!row || row.used_at || row.invalidated_at) {
    throw httpError(401, "Verification code is invalid, already used, or superseded. Request a new code.");
  }

  const now = Date.now();
  if (row.expires_at <= now) {
    db.prepare("UPDATE otp_challenges SET invalidated_at = ? WHERE id = ?").run(new Date(now).toISOString(), row.id);
    throw httpError(401, "Verification code has expired (valid for 5 minutes). Request a new code.");
  }

  if (row.attempts >= row.max_attempts) {
    db.prepare("UPDATE otp_challenges SET invalidated_at = ? WHERE id = ?").run(new Date(now).toISOString(), row.id);
    throw httpError(429, "Maximum incorrect attempts reached (5/5). Request a new verification code.");
  }

  const candidateHash = hashOtpCode(row.id, row.role, row.purpose, row.destination, code.trim());
  const valid = safeEqual(Buffer.from(candidateHash, "hex"), Buffer.from(row.code_hash, "hex"));
  if (!valid) {
    const nextAttempts = row.attempts + 1;
    const exhausted = nextAttempts >= row.max_attempts;
    db.prepare("UPDATE otp_challenges SET attempts = ?, invalidated_at = COALESCE(invalidated_at, ?) WHERE id = ?")
      .run(nextAttempts, exhausted ? new Date(now).toISOString() : null, row.id);
    writeAudit(db, row.role, row.user_id, "auth.otp_failed", "otp_challenge", row.id, {
      purpose: row.purpose,
      attempts: nextAttempts
    });
    if (exhausted) {
      throw httpError(429, "Maximum incorrect attempts reached (5/5). Request a new verification code.");
    }
    const err = httpError(401, `Incorrect verification code (${OTP_MAX_ATTEMPTS - nextAttempts} attempts remaining).`);
    err.meta = { remainingAttempts: OTP_MAX_ATTEMPTS - nextAttempts };
    throw err;
  }

  const usedIso = new Date(now).toISOString();
  const markUsed = db.prepare("UPDATE otp_challenges SET used_at = ? WHERE id = ? AND used_at IS NULL AND invalidated_at IS NULL").run(usedIso, row.id);
  if (markUsed.changes !== 1) {
    throw httpError(401, "Verification code has already been used.");
  }

  let metadata = {};
  try {
    metadata = JSON.parse(row.metadata || "{}");
  } catch {}

  writeAudit(db, row.role, row.user_id, "auth.otp_verified", "otp_challenge", row.id, {
    purpose: row.purpose,
    channel: row.channel
  }, usedIso);

  return { challenge: row, metadata, verifiedAt: usedIso };
}

module.exports = {
  OTP_EXPIRY_MS,
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_MS,
  isDemoMode,
  issueOtpChallenge,
  verifyOtpChallenge
};
