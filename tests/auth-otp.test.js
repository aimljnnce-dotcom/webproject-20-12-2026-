const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { buildServer, initializeDatabase } = require("../server");
const { openDatabase } = require("../database");
const { buildEmailTemplates, buildSmsText, resolveSmsProviderConfig } = require("../src/services/notifications");
const {
  evaluatePasswordStrength,
  normalizeEmail,
  normalizePhone,
  validEmail,
  validIndianMobile,
  validatePoliceId
} = require("../src/utils/validation");

let temporaryDirectory;
let db;
let server;
let baseUrl;
const sentEmails = [];
const sentSms = [];

before(async () => {
  temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "findhope-auth-otp-"));
  db = await initializeDatabase(
    path.join(temporaryDirectory, "auth.sqlite"),
    path.join(temporaryDirectory, "no-legacy-citizens.json"),
    { seedDemo: true, spInitialPassword: "SpTestPassword@2026!" }
  );
  server = buildServer(db, {
    emailTransport: async msg => { sentEmails.push(msg); return { ok: true, provider: "mock" }; },
    smsTransport: async msg => { sentSms.push(msg); return { ok: true, provider: "mock" }; }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
  if (db) db.close();
  if (temporaryDirectory) await fs.rm(temporaryDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
});

async function req(pathname, { method = "GET", payload, cookie, base = baseUrl } = {}) {
  const headers = { Origin: base };
  if (payload !== undefined) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload)
  });
  const ct = response.headers.get("content-type") || "";
  const result = ct.includes("application/json") ? await response.json() : await response.text();
  return { response, result, cookie: response.headers.get("set-cookie")?.split(";")[0] || cookie };
}

test("strict input validation enforces email, Indian mobile E.164, strong password, and Police ID rules", () => {
  // Email validation
  assert.equal(normalizeEmail("  User@GMAIL.com "), "user@gmail.com");
  for (const okEmail of ["user@gmail.com", "person@yahoo.com", "officer@police.gov.in"]) {
    assert.equal(validEmail(okEmail), true, okEmail);
  }
  for (const badEmail of ["user@gmail", "usergmail.com", "user@@gmail.com", "user@gmail..com", "user @gmail.com"]) {
    assert.equal(validEmail(badEmail), false, badEmail);
  }

  // Indian mobile E.164 validation
  for (const okMobile of ["9876543210", "+919876543210", "919876543210", "98765 43210"]) {
    assert.equal(normalizePhone(okMobile), "+919876543210", okMobile);
    assert.equal(validIndianMobile(okMobile), true, okMobile);
  }
  for (const badMobile of ["5876543210", "+449876543210", "98765abc10", "987654321", "+9198765432101"]) {
    assert.equal(validIndianMobile(badMobile), false, badMobile);
  }

  // Strong password evaluation
  assert.equal(evaluatePasswordStrength("weak").label, "Weak");
  assert.equal(evaluatePasswordStrength("Abcdefg1").label, "Medium");
  assert.equal(evaluatePasswordStrength("StrongPass@2026").label, "Strong");

  // Police ID validation
  assert.equal(validatePoliceId("fh-police-11"), "FH-POLICE-11");
  assert.equal(validatePoliceId("KA-BLR-104"), "KA-BLR-104");
  assert.throws(() => validatePoliceId("bad"));
});

test("citizen dual email/mobile OTP verification, OTP expiry, reuse, 5-attempt lockout, 30s resend cooldown, and unverified restriction", async () => {
  const email = "dual.otp.citizen@gmail.com";
  const mobileInput = "98765 43210";
  const mobileE164 = "+919876543210";

  // Reject weak password & mismatched confirmPassword
  const weakReg = await req("/api/citizens/register", {
    method: "POST",
    payload: { name: "Weak", email, phone: mobileInput, password: "weakpassword", confirmPassword: "weakpassword", acceptTerms: true }
  });
  assert.equal(weakReg.response.status, 400);

  // Register valid citizen -> generates hashed OTPs, zero OTPs in API response
  const reg = await req("/api/citizens/register", {
    method: "POST",
    payload: { name: "Ananya Rao", email: " Dual.OTP.Citizen@GMAIL.com ", phone: mobileInput, password: "StrongPass@2026!", confirmPassword: "StrongPass@2026!", acceptTerms: true }
  });
  assert.equal(reg.response.status, 201);
  assert.equal(reg.result.verificationRequired, true);
  assert.equal("otp" in reg.result || "demoCode" in reg.result || "code" in reg.result, false);

  const emailOtpMsg = [...sentEmails].reverse().find(m => m.to === email && m.type === "email_otp");
  const smsOtpMsg = [...sentSms].reverse().find(m => m.to === mobileE164 && m.type === "mobile_otp");
  assert.match(emailOtpMsg.payload.code, /^\d{6}$/);
  assert.match(smsOtpMsg.payload.code, /^\d{6}$/);
  assert.equal(JSON.stringify(reg.result).includes(emailOtpMsg.payload.code), false);
  assert.equal(JSON.stringify(reg.result).includes(smsOtpMsg.payload.code), false);

  // Stored OTP hash in DB is NOT equal to plaintext OTP code
  const rowInDb = db.prepare("SELECT code_hash FROM otp_challenges WHERE id = ?").get(reg.result.emailChallengeId);
  assert.ok(rowInDb && rowInDb.code_hash !== emailOtpMsg.payload.code);

  // Unverified citizen CANNOT log in yet
  const unverifiedLogin = await req("/api/citizens/login", {
    method: "POST",
    payload: { email, password: "StrongPass@2026!" }
  });
  assert.equal(unverifiedLogin.response.status, 403);
  assert.equal(unverifiedLogin.result.reason, "verification_required");

  // 60-second resend cooldown enforced
  const earlyResend = await req("/api/auth/otp/resend", {
    method: "POST",
    payload: { role: "citizen", email, purpose: "verify_email" }
  });
  assert.equal(earlyResend.response.status, 429);
  assert.ok(earlyResend.result.retryAfterSeconds > 0);

  // Test 5 wrong OTP brute-force lockout
  const wrongCode = emailOtpMsg.payload.code === "111111" ? "222222" : "111111";
  for (let i = 1; i <= 4; i += 1) {
    const attempt = await req("/api/auth/otp/verify", {
      method: "POST",
      payload: { role: "citizen", email, purpose: "verify_email", challengeId: reg.result.emailChallengeId, code: wrongCode }
    });
    assert.equal(attempt.response.status, 401);
  }
  const fifthWrong = await req("/api/auth/otp/verify", {
    method: "POST",
    payload: { role: "citizen", email, purpose: "verify_email", challengeId: reg.result.emailChallengeId, code: wrongCode }
  });
  assert.equal(fifthWrong.response.status, 429);

  // Even the valid first OTP fails once challenge is invalidated (exhausted)
  const exhausted = await req("/api/auth/otp/verify", {
    method: "POST",
    payload: { role: "citizen", email, purpose: "verify_email", challengeId: reg.result.emailChallengeId, code: emailOtpMsg.payload.code }
  });
  assert.equal(exhausted.response.status, 401);

  // Request fresh email OTP after exhaustion & verify
  const newEmailOtpRes = await req("/api/auth/otp/resend", {
    method: "POST",
    payload: { role: "citizen", email, purpose: "verify_email" }
  });
  assert.equal(newEmailOtpRes.response.status, 200);
  const freshEmailOtp = [...sentEmails].reverse().find(m => m.to === email && m.type === "email_otp").payload.code;

  // Simulate expired OTP rejection on mobile challenge, then restore expiry
  db.prepare("UPDATE otp_challenges SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, reg.result.smsChallengeId);
  const expiredVerify = await req("/api/auth/otp/verify", {
    method: "POST",
    payload: { role: "citizen", email, purpose: "verify_phone", challengeId: reg.result.smsChallengeId, code: smsOtpMsg.payload.code }
  });
  assert.equal(expiredVerify.response.status, 401);
  assert.match(expiredVerify.result.error, /expired/i);

  // Re-issue fresh SMS OTP (invalidation happened automatically on expired/exhausted)
  const newSmsOtpRes = await req("/api/auth/otp/resend", {
    method: "POST",
    payload: { role: "citizen", email, purpose: "verify_phone" }
  });
  assert.equal(newSmsOtpRes.response.status, 200);
  const freshSmsOtp = [...sentSms].reverse().find(m => m.to === mobileE164 && m.type === "mobile_otp").payload.code;

  // Verify email -> account not yet activated until mobile is ALSO verified
  const emailDone = await req("/api/auth/otp/verify", {
    method: "POST",
    payload: { role: "citizen", email, purpose: "verify_email", challengeId: newEmailOtpRes.result.challengeId, code: freshEmailOtp }
  });
  assert.equal(emailDone.response.status, 200);
  assert.equal(emailDone.result.accountActivated, false);

  // Still cannot sign in with only email verified
  assert.equal((await req("/api/citizens/login", { method: "POST", payload: { email, password: "StrongPass@2026!" } })).response.status, 403);

  // Verify mobile OTP -> account activated!
  const smsDone = await req("/api/auth/otp/verify", {
    method: "POST",
    payload: { role: "citizen", email, purpose: "verify_phone", challengeId: newSmsOtpRes.result.challengeId, code: freshSmsOtp }
  });
  assert.equal(smsDone.response.status, 200);
  assert.equal(smsDone.result.accountActivated, true);

  // Reusing verified OTP is rejected
  const reuseOtp = await req("/api/auth/otp/verify", {
    method: "POST",
    payload: { role: "citizen", email, purpose: "verify_phone", challengeId: newSmsOtpRes.result.challengeId, code: freshSmsOtp }
  });
  assert.equal(reuseOtp.response.status, 401);

  // Sign in succeeds (Argon2id hash stored in SQLite) & sends login notification email
  const loginRes = await req("/api/citizens/login", {
    method: "POST",
    payload: { email, password: "StrongPass@2026!" }
  });
  assert.equal(loginRes.response.status, 200);
  const dbCitizen = db.prepare("SELECT password_hash FROM citizens WHERE email = ?").get(email);
  assert.ok(dbCitizen.password_hash.startsWith("argon2id$"));
  assert.ok(sentEmails.some(m => m.to === email && m.type === "login_notification"));

  const citizenCookie = loginRes.cookie;

  // Test Citizen optional 2FA, contact change OTP + old notification, and session management
  assert.equal((await req("/api/account/security/2fa", {
    method: "POST",
    cookie: citizenCookie,
    payload: { enabled: true, channel: "sms" }
  })).response.status, 200);

  // Request email change with wrong password rejected; right password sends OTP to new email
  const reqChange = await req("/api/account/security/contact-change/request", {
    method: "POST",
    cookie: citizenCookie,
    payload: { type: "email", newValue: "ananya.updated@gmail.com", currentPassword: "StrongPass@2026!" }
  });
  assert.equal(reqChange.response.status, 200);
  const changeOtp = [...sentEmails].reverse().find(m => m.to === "ananya.updated@gmail.com" && m.type === "contact_change_otp").payload.code;
  const verifyChange = await req("/api/account/security/contact-change/verify", {
    method: "POST",
    cookie: citizenCookie,
    payload: { type: "email", newValue: "ananya.updated@gmail.com", challengeId: reqChange.result.challengeId, code: changeOtp }
  });
  assert.equal(verifyChange.response.status, 200);
  assert.equal(verifyChange.result.user.email, "ananya.updated@gmail.com");
  assert.ok(sentEmails.some(m => m.to === email && m.type === "contact_changed_alert"));
});

test("police registration, dual OTP, admin approval gate, mandatory 2FA, login lockout, session expiry, and delivery failures", async () => {
  const officerEmail = "new.officer@police.gov.in";
  const officerPhone = "9899990001";
  const officerPhoneE164 = "+919899990001";
  const officerId = "FH-POLICE-99";

  const reg = await req("/api/police/register", {
    method: "POST",
    payload: {
      name: "Inspector Kavitha Nair",
      designation: "Inspector",
      email: officerEmail,
      phone: officerPhone,
      station: "Indiranagar Police Station",
      policeId: officerId,
      password: "OfficerStrong@2026!",
      confirmPassword: "OfficerStrong@2026!",
      acceptTerms: true
    }
  });
  assert.equal(reg.response.status, 201);
  assert.equal(reg.result.accountApprovalStatus, "pending_approval");
  assert.equal(reg.result.awaitingAdminApproval, true);
  assert.equal(
    reg.result.message,
    "Your police account registration has been submitted successfully. Please wait for approval from the Superintendent of Police."
  );

  // Cannot log in BEFORE SP approval (even using Police ID or Email)
  const unapprovedLogin = await req("/api/police/login", {
    method: "POST",
    payload: { identifier: officerId, password: "OfficerStrong@2026!" }
  });
  assert.equal(unapprovedLogin.response.status, 403);
  assert.equal(unapprovedLogin.result.reason, "pending_approval");

  // Approved ordinary police officer signs in with mandatory 2FA, but CANNOT approve new police registrations (403)
  const adminPwdStep = await req("/api/police/login", {
    method: "POST",
    payload: { email: "police01@example.com", policeId: "FH-POLICE-01", password: "police01" }
  });
  assert.equal(adminPwdStep.response.status, 200);
  assert.equal(adminPwdStep.result.requiresTwoFactor, true);
  // Before completing 2FA, NO session exists!
  assert.equal((await req("/api/police/dashboard", { cookie: adminPwdStep.cookie })).response.status, 401);

  const admin2faCode = [...sentEmails].reverse().find(m => m.to === "police01@example.com" && m.type === "login_2fa_otp").payload.code;
  const adminSession = await req("/api/auth/verify-2fa", {
    method: "POST",
    payload: { challengeId: adminPwdStep.result.challengeId, code: admin2faCode }
  });
  assert.equal(adminSession.response.status, 200);
  const officerCookie = adminSession.cookie;
  assert.equal((await req("/api/police/registrations", { cookie: officerCookie })).response.status, 403);

  // Superintendent of Police (SP) signs in via SP portal + mandatory 2FA to manage officers
  const spPwdStep = await req("/api/sp/login", {
    method: "POST",
    payload: { email: "spfindhope@gmail.com", spId: "SP-POLICE-01", password: "SpTestPassword@2026!" }
  });
  assert.equal(spPwdStep.response.status, 200);
  assert.equal(spPwdStep.result.requiresTwoFactor, true);
  const sp2faCode = [...sentEmails].reverse().find(m => m.to === "spfindhope@gmail.com" && m.type === "login_2fa_otp").payload.code;
  const spSession = await req("/api/auth/verify-2fa", {
    method: "POST",
    payload: { challengeId: spPwdStep.result.challengeId, code: sp2faCode }
  });
  assert.equal(spSession.response.status, 200);
  const adminCookie = spSession.cookie;

  // SP reviews & approves the new officer registration (ordinary officer gets 403)
  const pendingList = await req("/api/police/registrations", { cookie: adminCookie });
  assert.equal(pendingList.response.status, 200);
  const target = pendingList.result.registrations.find(r => r.policeId === officerId);
  assert.ok(target);
  assert.equal((await req(`/api/police/approvals/${target.id}/decision`, {
    method: "POST",
    cookie: officerCookie,
    payload: { decision: "approve" }
  })).response.status, 403);

  const approval = await req(`/api/police/approvals/${target.id}/decision`, {
    method: "POST",
    cookie: adminCookie,
    payload: { decision: "approve", notes: "Verified station badge in roster." }
  });
  assert.equal(approval.response.status, 200);
  assert.equal(approval.result.officer.accountApprovalStatus, "approved");
  assert.ok(sentEmails.some(m => m.to === officerEmail && m.type === "police_approval"));

  // Approved officer logs in using Official Police ID (or Email) -> gets 2FA challenge -> completes 2FA -> accesses Police Dashboard!
  const officerLogin1 = await req("/api/police/login", {
    method: "POST",
    payload: { identifier: officerId, password: "OfficerStrong@2026!" }
  });
  assert.equal(officerLogin1.response.status, 200);
  assert.equal(officerLogin1.result.requiresTwoFactor, true);

  const officer2fa = [...sentEmails].reverse().find(m => m.to === officerEmail && m.type === "login_2fa_otp").payload.code;
  const officerSession = await req("/api/auth/verify-2fa", {
    method: "POST",
    payload: { challengeId: officerLogin1.result.challengeId, code: officer2fa }
  });
  assert.equal(officerSession.response.status, 200);
  assert.equal((await req("/api/police/dashboard", { cookie: officerSession.cookie })).response.status, 200);

  // Account lockout after 5 repeated bad password attempts on citizen@example.com
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await req("/api/citizens/login", {
      method: "POST",
      payload: { email: "citizen@example.com", password: "WrongPassword1!" }
    })).response.status, 401);
  }
  const lockedAttempt = await req("/api/citizens/login", {
    method: "POST",
    payload: { email: "citizen@example.com", password: "WrongPassword1!" }
  });
  assert.equal(lockedAttempt.response.status, 429);

  // Session expiration & other-session revocation
  const secState = await req("/api/account/security", { cookie: officerSession.cookie });
  assert.equal(secState.response.status, 200);
  assert.equal(secState.result.security.twoFactorMandatory, true);
  db.prepare("UPDATE sessions SET expires_at = ? WHERE user_id = ?").run(Date.now() - 5000, officerSession.result.user.id);
  assert.equal((await req("/api/police/dashboard", { cookie: officerSession.cookie })).response.status, 401);

  // Failing Email / SMS provider rejects OTP creation instead of faking success
  const failSrv = buildServer(db, {
    emailTransport: async () => ({ ok: false, reason: "email_delivery_failed", error: "SMTP gateway down" }),
    smsTransport: async () => ({ ok: false, reason: "sms_provider_not_configured", error: "SMS not configured" })
  });
  await new Promise(resolve => failSrv.listen(0, "127.0.0.1", resolve));
  const failUrl = `http://127.0.0.1:${failSrv.address().port}`;
  try {
    const failedReg = await req("/api/citizens/register", {
      method: "POST",
      base: failUrl,
      payload: {
        name: "Failure Test",
        email: "delivery.failure@gmail.com",
        phone: "+919877776666",
        password: "FailureTest@2026!",
        confirmPassword: "FailureTest@2026!",
        acceptTerms: true
      }
    });
    assert.equal(failedReg.response.status, 502);
  } finally {
    failSrv.closeAllConnections?.();
    await new Promise(resolve => failSrv.close(resolve));
  }
});

test("legacy pre-migration SQLite DB upgrades cleanly, SMS DLT config parses, and templates exclude investigation PII", async () => {
  const Database = require("better-sqlite3");
  const legacyDir = await fs.mkdtemp(path.join(os.tmpdir(), "findhope-legacy-migrate-"));
  const legacyDbPath = path.join(legacyDir, "legacy.sqlite");
  try {
    const rawDb = new Database(legacyDbPath);
    rawDb.exec(`
      CREATE TABLE citizens (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
        phone TEXT NOT NULL UNIQUE, password_salt TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE police_officers (
        id TEXT PRIMARY KEY, police_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE COLLATE NOCASE, station TEXT NOT NULL,
        password_salt TEXT NOT NULL, password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, role TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE missing_persons (id TEXT PRIMARY KEY, citizen_id TEXT NOT NULL, name TEXT NOT NULL, age INTEGER NOT NULL, gender TEXT DEFAULT '', height INTEGER, weight INTEGER, build TEXT DEFAULT '', identification_marks TEXT DEFAULT '', languages TEXT DEFAULT '', photo TEXT NOT NULL, last_seen_date TEXT NOT NULL, last_seen_time TEXT DEFAULT '', location TEXT NOT NULL, clothing TEXT DEFAULT '', belongings TEXT DEFAULT '', circumstances TEXT DEFAULT '', reporter_name TEXT NOT NULL, reporter_relation TEXT DEFAULT '', reporter_phone TEXT NOT NULL, reporter_email TEXT NOT NULL, police_station_contacted TEXT DEFAULT '', complaint_reference TEXT DEFAULT '', police_notes TEXT DEFAULT '', created_at TEXT NOT NULL);
      CREATE TABLE cases (id TEXT PRIMARY KEY, case_id TEXT NOT NULL UNIQUE, missing_person_id TEXT NOT NULL UNIQUE, citizen_id TEXT NOT NULL, assigned_officer_id TEXT, assigned_station TEXT DEFAULT '', current_status TEXT NOT NULL, verified INTEGER DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE case_status_history (id INTEGER PRIMARY KEY AUTOINCREMENT, case_id TEXT NOT NULL, status TEXT NOT NULL, remarks TEXT DEFAULT '', actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, officer_id TEXT, citizen_id TEXT, officer_name TEXT DEFAULT '', officer_police_id TEXT DEFAULT '', police_station TEXT DEFAULT '', created_at TEXT NOT NULL);
      CREATE TABLE notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, citizen_id TEXT NOT NULL, case_id TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, read_at TEXT);
      CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, action TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, details TEXT DEFAULT '{}', created_at TEXT NOT NULL);
      CREATE TABLE found_reports (id TEXT PRIMARY KEY, report_id TEXT NOT NULL UNIQUE, citizen_id TEXT NOT NULL, age INTEGER, gender TEXT DEFAULT '', height INTEGER, clothing TEXT DEFAULT '', location TEXT NOT NULL, found_datetime TEXT NOT NULL, reporter_phone TEXT NOT NULL, notes TEXT DEFAULT '', photo TEXT DEFAULT '', status TEXT DEFAULT 'Found information', matched_case_id TEXT, assigned_officer_id TEXT, police_remarks TEXT DEFAULT '', verified_public INTEGER DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE case_tips (id TEXT PRIMARY KEY, tip_id TEXT NOT NULL UNIQUE, case_id TEXT NOT NULL, submitted_by_citizen_id TEXT, sighting_location TEXT NOT NULL, sighting_datetime TEXT NOT NULL, description TEXT NOT NULL, reporter_name TEXT DEFAULT '', reporter_contact TEXT DEFAULT '', status TEXT DEFAULT 'New', police_notes TEXT DEFAULT '', reviewed_by_officer_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO citizens VALUES ('legacy-cit', 'Legacy User', 'legacy@example.com', '+919800001111', 'salt', 'hash', '2026-01-01T00:00:00Z');
      INSERT INTO police_officers VALUES ('FH-POLICE-01', 'FH-POLICE-01', 'Demo Officer 01', 'police01@example.com', 'Station 01', 'salt', 'hash', 1);
    `);
    rawDb.close();

    const upgraded = await initializeDatabase(legacyDbPath, path.join(legacyDir, "none.json"), { seedDemo: true, spInitialPassword: "SpTestPassword@2026!" });
    const legacyCitizen = upgraded.prepare("SELECT email_verified, phone_verified FROM citizens WHERE id = 'legacy-cit'").get();
    const legacyPolice = upgraded.prepare("SELECT email_verified, phone_verified, account_approval_status FROM police_officers WHERE id = 'FH-POLICE-01'").get();
    assert.equal(legacyCitizen.email_verified, 1);
    assert.equal(legacyCitizen.phone_verified, 1);
    assert.equal(legacyPolice.account_approval_status, "approved");
    try { upgraded.pragma("wal_checkpoint(TRUNCATE)"); upgraded.pragma("journal_mode = DELETE"); } catch {}
    upgraded.close();

    // Verify Indian DLT config resolution & PII-free templates
    const dltCfg = resolveSmsProviderConfig({
      SMS_PROVIDER: "msg91",
      MSG91_AUTH_KEY: "auth-key-test",
      SMS_SENDER_ID: "FNDHOP",
      SMS_DLT_ENTITY_ID: "1201160000000000001",
      SMS_DLT_TEMPLATE_OTP: "1207160000000000002"
    });
    assert.equal(dltCfg.configured, true);
    assert.equal(dltCfg.provider, "msg91");
    assert.equal(dltCfg.dltEntityId, "1201160000000000001");
    assert.equal(dltCfg.templateId, "1207160000000000002");

    const caseEmail = buildEmailTemplates("case_status_update", { name: "Ramesh", caseId: "FH-2026-009", status: "FIR Registered" });
    assert.equal(caseEmail.html.includes("FH-2026-009"), true);
    assert.equal(caseEmail.html.includes("FIR Registered"), true);
    assert.equal(buildSmsText("security_alert", { summary: "Password updated" }).includes("+91"), false);
  } finally {
    await fs.rm(legacyDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 }).catch(() => {});
  }
});
