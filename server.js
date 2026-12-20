const http = require("node:http");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { openDatabase } = require("./database");
const {
  clearSessionCookie,
  enforceSameOrigin,
  httpError,
  readJson,
  sendJson
} = require("./src/utils/http");
const {
  normalizeEmail,
  normalizePhone,
  safeEqual,
  text,
  validEmail,
  validPhone
} = require("./src/utils/validation");
const {
  cleanupExpiredState,
  createSession,
  deleteSession,
  enforceLimit,
  getSessionTokenHash,
  getSessionUser,
  hashPassword,
  isLawEnforcementRole,
  isSpUser,
  maybeUpgradePasswordHash,
  requireRole,
  revokeSessions,
  seedPasswordRecord,
  verifyPassword
} = require("./src/utils/auth");
const { listAuditLogs, writeAudit } = require("./src/services/audit");
const { createMessagingService } = require("./src/services/notifications");
const {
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
} = require("./src/services/accountSecurity");
const { validateStrongPassword } = require("./src/utils/validation");
const {
  CASE_STATUSES,
  archiveCase,
  assertPoliceCaseAccess,
  canPoliceAccessCaseRow,
  createMissingCase,
  findCases,
  getCaseById,
  getCaseRow,
  getPoliceMetrics,
  getPublicCaseById,
  listPublicCases,
  restoreArchivedCase,
  updateCaseOfficer,
  updateCaseStatus,
  verifyCase
} = require("./src/services/cases");
const {
  FOUND_STATUSES,
  createFoundReport,
  getFoundRow,
  linkFoundReportToCase,
  listFoundReports,
  listPublicFoundReports,
  updateFoundReportStatus
} = require("./src/services/foundReports");
const {
  TIP_STATUSES,
  createCaseTip,
  listCaseTips,
  updateTipStatus
} = require("./src/services/tips");
const { listAllCandidateMatches, scorePair } = require("./src/services/matching");
const { analyzePhotosWithAi, reviewCandidateMatch } = require("./src/services/photoMatcher");
const {
  createPoliceNotification,
  dispatchSmartAlerts,
  getNotificationPreferences,
  listUserNotifications,
  markUserNotificationsRead,
  updateNotificationPreferences
} = require("./src/services/alertCenter");
const { getPoliceAnalytics } = require("./src/services/analytics");
const {
  downloadCaseEvidence,
  listCaseActivity,
  listCaseEvidence,
  reviewCaseEvidence,
  uploadCaseEvidence
} = require("./src/services/evidence");
const { listPotentialDuplicates, reviewDuplicatePair } = require("./src/services/duplicates");
const {
  buildInvestigationBrief,
  generateInvestigationAssistant,
  generateStructuredCaseReport,
  getOrComputeCaseRisk,
  overrideCaseRisk
} = require("./src/services/investigationAi");
const { scanDocumentForFields } = require("./src/services/documentScanner");
const { translateContent } = require("./src/services/translation");
const {
  createPoliceTask,
  getInvestigationReminders,
  listPoliceTasks,
  listStationOfficers,
  updatePoliceTaskStatus
} = require("./src/services/tasks");
const { createCaseReferral, decideCaseReferral, listCaseReferrals } = require("./src/services/referrals");
const {
  createDisasterIncident,
  listDisasterSummary,
  smartSearchReports,
  updateDisasterStatus
} = require("./src/services/communityIntel");
const { analyzeCasePatterns } = require("./src/services/patternAnalysis");
const { checkExistingCaseQuality, evaluateDraftQuality } = require("./src/services/caseQuality");
const { analyzeCaseSightings } = require("./src/services/sightingAnalysis");
const {
  getDelayMonitoringSummary,
  notifySupervisorsOnDelays,
  reviewDelayAlert
} = require("./src/services/delayMonitor");
const {
  approvePoliceReport,
  editPoliceReport,
  exportPoliceReportPdf,
  generatePoliceReport,
  getPoliceReport,
  listPoliceReports
} = require("./src/services/reportGenerator");
const {
  clearChatHistory,
  generateChatReply,
  getChatConfig,
  listChatHistory
} = require("./src/services/chatbot");

function loadEnvFile() {
  try {
    const raw = fs.readFileSync(path.join(__dirname, ".env"), "utf8").replace(/^\uFEFF/, "");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!match) continue;
      let val = match[2].trim();
      if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      } else {
        val = val.replace(/\s+#.*$/, "").trim();
      }
      if (!Object.hasOwn(process.env, match[1])) {
        process.env[match[1]] = val;
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

loadEnvFile();

const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, "data");
const USERS_FILE = path.join(DATA_DIR, "citizens.json");
const DATABASE_FILE = process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : path.join(DATA_DIR, "findhope.sqlite");

const STATIC_FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/script.js": ["script.js", "text/javascript; charset=utf-8"],
  "/js/api.js": ["js/api.js", "text/javascript; charset=utf-8"],
  "/js/validation.js": ["js/validation.js", "text/javascript; charset=utf-8"],
  "/js/auth-ui.js": ["js/auth-ui.js", "text/javascript; charset=utf-8"],
  "/js/datetime-picker.js": ["js/datetime-picker.js", "text/javascript; charset=utf-8"],
  "/js/poster.js": ["js/poster.js", "text/javascript; charset=utf-8"],
  "/js/map.js": ["js/map.js", "text/javascript; charset=utf-8"],
  "/js/pwa.js": ["js/pwa.js", "text/javascript; charset=utf-8"],
  "/js/community.js": ["js/community.js", "text/javascript; charset=utf-8"],
  "/js/citizen.js": ["js/citizen.js", "text/javascript; charset=utf-8"],
  "/js/police.js": ["js/police.js", "text/javascript; charset=utf-8"],
  "/js/intelligence.js": ["js/intelligence.js", "text/javascript; charset=utf-8"],
  "/js/chatbot.js": ["js/chatbot.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/case-status.css": ["case-status.css", "text/css; charset=utf-8"],
  "/chatbot.css": ["chatbot.css", "text/css; charset=utf-8"],
  "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json; charset=utf-8"],
  "/sw.js": ["sw.js", "text/javascript; charset=utf-8"],
  "/icons/icon-192.svg": ["icons/icon-192.svg", "image/svg+xml; charset=utf-8"],
  "/icons/icon-512.svg": ["icons/icon-512.svg", "image/svg+xml; charset=utf-8"]
};

const DEMO_POLICE_ACCOUNTS = [
  { policeId: "FH-POLICE-01", email: "police01@example.com", phone: "+919000000101", password: "police01", station: "Demo Police Station 01" },
  { policeId: "FH-POLICE-02", email: "police02@example.com", phone: "+919000000102", password: "police02", station: "Demo Police Station 02" },
  { policeId: "FH-POLICE-03", email: "police03@example.com", phone: "+919000000103", password: "police03", station: "Demo Police Station 03" },
  { policeId: "FH-POLICE-04", email: "police04@example.com", phone: "+919000000104", password: "police04", station: "Demo Police Station 04" },
  { policeId: "FH-POLICE-05", email: "police05@example.com", phone: "+919000000105", password: "police05", station: "Demo Police Station 05" },
  { policeId: "FH-POLICE-06", email: "police06@example.com", phone: "+919000000106", password: "police06", station: "Demo Police Station 06" },
  { policeId: "FH-POLICE-07", email: "police07@example.com", phone: "+919000000107", password: "police07", station: "Demo Police Station 07" },
  { policeId: "FH-POLICE-08", email: "police08@example.com", phone: "+919000000108", password: "police08", station: "Demo Police Station 08" },
  { policeId: "FH-POLICE-09", email: "police09@example.com", phone: "+919000000109", password: "police09", station: "Demo Police Station 09" },
  { policeId: "FH-POLICE-10", email: "police10@example.com", phone: "+919000000110", password: "police10", station: "Demo Police Station 10" }
];

async function initializeDatabase(databasePath = DATABASE_FILE, usersFile = USERS_FILE, options = {}) {
  const db = openDatabase(databasePath);
  const shouldSeedDemo = options.seedDemo === true || process.env.SEED_DEMO_ACCOUNTS === "true";
  const initialSpPassword = String(options.spInitialPassword ?? process.env.SP_INITIAL_PASSWORD ?? "").trim();
  const hasInitialSp = db.prepare("SELECT id FROM sp_accounts WHERE sp_id = 'SP-POLICE-01' LIMIT 1").get();
  const spCredentials = (!hasInitialSp && initialSpPassword)
    ? seedPasswordRecord(initialSpPassword)
    : null;
  const insertCitizen = db.prepare(`
    INSERT OR IGNORE INTO citizens
      (id, name, email, phone, password_salt, password_hash, email_verified, phone_verified, email_verified_at, phone_verified_at, created_at)
    VALUES (@id, @name, @email, @phone, @salt, @passwordHash, 1, 1, @createdAt, @createdAt, @createdAt)
  `);

  let legacyCitizens = [];
  if (shouldSeedDemo) {
    try {
      legacyCitizens = JSON.parse(await fsp.readFile(usersFile, "utf8"));
      if (!Array.isArray(legacyCitizens)) throw new Error("Citizen data must be a JSON array.");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  const initialize = db.transaction(() => {
    for (const user of legacyCitizens) {
      if (!user || !user.id || !user.name || !validEmail(user.email) || !validPhone(user.phone) ||
          !user.salt || !user.passwordHash) continue;
      insertCitizen.run({
        id: user.id,
        name: user.name,
        email: normalizeEmail(user.email),
        phone: normalizePhone(user.phone),
        salt: user.salt,
        passwordHash: user.passwordHash,
        createdAt: user.createdAt || new Date().toISOString()
      });
    }

    if (shouldSeedDemo && !db.prepare("SELECT 1 FROM citizens WHERE email = ?").get("citizen@example.com")) {
      const credentials = seedPasswordRecord("citizen123");
      insertCitizen.run({
        id: "demo-citizen",
        name: "Demo Citizen",
        email: "citizen@example.com",
        phone: "+919000000000",
        salt: credentials.salt,
        passwordHash: credentials.passwordHash,
        createdAt: new Date().toISOString()
      });
    }

    const insertOfficer = db.prepare(`
      INSERT OR IGNORE INTO police_officers
        (id, police_id, name, email, phone, station, officer_role, password_salt, password_hash,
         active, email_verified, phone_verified, email_verified_at, phone_verified_at,
         two_factor_enabled, two_factor_channel, account_approval_status, approved_at, created_at)
      VALUES
        (@id, @policeId, @name, @email, @phone, @station, 'supervisor', @salt, @passwordHash,
         1, 1, 1, @createdAt, @createdAt, 1, 'email', 'approved', @createdAt, @createdAt)
    `);
    const seedTime = new Date().toISOString();
    if (spCredentials && !hasInitialSp) {
      db.prepare(`
        INSERT OR IGNORE INTO sp_accounts
          (id, sp_id, name, designation, email, phone, station, password_salt, password_hash,
           active, email_verified, phone_verified, two_factor_enabled, two_factor_channel,
           must_change_password, is_initial_sp, approved_at, created_at)
        VALUES
          ('SP-POLICE-01', 'SP-POLICE-01', 'Nikhil', 'Superintendent of Police', 'spfindhope@gmail.com', '+919876543210', 'JAYANAGAR',
           @salt, @passwordHash, 1, 1, 1, 1, 'email', 1, 1, @createdAt, @createdAt)
      `).run({
        salt: spCredentials.salt,
        passwordHash: spCredentials.passwordHash,
        createdAt: seedTime
      });
    }

    if (shouldSeedDemo) {
      const findOfficer = db.prepare("SELECT id, phone FROM police_officers WHERE police_id = ?");
      for (const account of DEMO_POLICE_ACCOUNTS) {
        const existing = findOfficer.get(account.policeId);
        if (existing) {
          if (!existing.phone) {
            db.prepare("UPDATE police_officers SET phone = ?, email_verified = 1, phone_verified = 1, two_factor_enabled = 1, account_approval_status = 'approved' WHERE id = ?")
              .run(account.phone, existing.id);
          }
          continue;
        }
        const credentials = seedPasswordRecord(account.password);
        insertOfficer.run({
          id: account.policeId,
          policeId: account.policeId,
          name: `Demo Officer ${account.policeId.slice(-2)}`,
          email: account.email,
          phone: account.phone,
          station: account.station,
          salt: credentials.salt,
          passwordHash: credentials.passwordHash,
          createdAt: seedTime
        });
      }
    }
  });

  initialize();
  return db;
}

function buildServer(db, options = {}) {
  if (!db) throw new Error("A database connection is required.");
  const rateLimits = new Map();
  const aiOptions = {
    aiClient: options.aiClient,
    aiConfig: options.aiConfig,
    fetchImpl: options.fetchImpl
  };
  const messaging = options.messaging || createMessagingService({
    emailTransport: options.emailTransport,
    smsTransport: options.smsTransport,
    emailConfig: options.emailConfig,
    smsConfig: options.smsConfig,
    fetchImpl: options.fetchImpl
  });

  async function handleApi(request, response, pathname, parsedUrl) {
    const method = request.method;
    const ip = request.socket.remoteAddress || "unknown";
    const userAgent = request.headers["user-agent"] || "";

    if (pathname === "/api/session" && method === "GET") {
      const user = getSessionUser(request, db);
      return sendJson(response, 200, { ok: true, user });
    }

    if (pathname === "/api/auth/providers-status" && method === "GET") {
      return sendJson(response, 200, {
        ok: true,
        ...messaging.getStatus(),
        policeIdFormatHint: process.env.POLICE_ID_FORMAT_HINT || "Department code format (e.g. FH-POLICE-11 or KA-BLR-104)"
      });
    }

    if (pathname === "/api/chat/config" && method === "GET") {
      const user = getSessionUser(request, db);
      return sendJson(response, 200, { ok: true, ...getChatConfig(user, aiOptions) });
    }

    if (pathname === "/api/chat" && method === "POST") {
      enforceSameOrigin(request);
      const sessionUser = getSessionUser(request, db);
      enforceLimit(rateLimits, `${ip}:chat`, 30, 5 * 60 * 1000, "Too many chat messages sent. Please wait a moment before sending another.");
      if (sessionUser) {
        enforceLimit(rateLimits, `${sessionUser.id}:chat`, 40, 5 * 60 * 1000, "Too many chat requests from your account. Please wait a moment.");
      }
      const body = await readJson(request);
      const result = await generateChatReply(db, sessionUser, body, aiOptions);
      return sendJson(response, 200, result);
    }

    if (pathname === "/api/public/map-config" && method === "GET") {
      return sendJson(response, 200, {
        ok: true,
        provider: process.env.MAP_PROVIDER || "openstreetmap",
        tileUrl: process.env.MAP_TILE_URL || "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
        attribution: process.env.MAP_ATTRIBUTION || "© OpenStreetMap contributors",
        hasCustomApiKey: Boolean(process.env.MAP_API_KEY),
        defaultCenter: [12.9716, 77.5946]
      });
    }

    if (pathname === "/api/public/reports" && method === "GET") {
      const q = parsedUrl.searchParams;
      const filters = {
        district: text(q.get("district") || "", "District", 100),
        city: text(q.get("city") || "", "City", 100),
        status: text(q.get("status") || "", "Status", 40),
        dateFrom: text(q.get("dateFrom") || "", "Date from", 10),
        dateTo: text(q.get("dateTo") || "", "Date to", 10)
      };
      return sendJson(response, 200, { ok: true, reports: listPublicCases(db, filters) });
    }

    if (pathname === "/api/public/map-cases" && method === "GET") {
      const q = parsedUrl.searchParams;
      const filters = {
        district: text(q.get("district") || "", "District", 100),
        city: text(q.get("city") || "", "City", 100),
        status: text(q.get("status") || "", "Status", 40),
        dateFrom: text(q.get("dateFrom") || "", "Date from", 10),
        dateTo: text(q.get("dateTo") || "", "Date to", 10)
      };
      const markers = listPublicCases(db, filters).map(item => ({
        caseId: item.caseId,
        personName: item.personName,
        age: item.age,
        gender: item.gender,
        location: item.location,
        district: item.district,
        city: item.city,
        approxLatitude: item.approxLatitude,
        approxLongitude: item.approxLongitude,
        lastSeenDate: item.lastSeenDate,
        currentStatus: item.currentStatus,
        assignedStation: item.assignedStation,
        privacyPrecision: "area_approximate"
      }));
      return sendJson(response, 200, { ok: true, markers });
    }

    if (pathname === "/api/public/found-reports" && method === "GET") {
      return sendJson(response, 200, { ok: true, reports: listPublicFoundReports(db) });
    }

    if (pathname === "/api/public/stats" && method === "GET") {
      const caseSummary = db.prepare(`
        SELECT
          COUNT(*) AS total_missing,
          SUM(CASE WHEN verified = 1 AND current_status NOT IN ('Person Found', 'Case Closed') THEN 1 ELSE 0 END) AS active_missing,
          SUM(CASE WHEN verified = 0 THEN 1 ELSE 0 END) AS awaiting_verification,
          SUM(CASE WHEN current_status IN ('Person Found', 'Case Closed') THEN 1 ELSE 0 END) AS resolved_cases
        FROM cases
      `).get();
      const foundSummary = db.prepare(`
        SELECT
          COUNT(*) AS total_found,
          SUM(CASE WHEN verified_public = 1 AND status NOT IN ('Matched to case', 'Resolved') THEN 1 ELSE 0 END) AS public_found
        FROM found_reports
      `).get();
      return sendJson(response, 200, {
        ok: true,
        stats: {
          totalMissing: Number(caseSummary?.total_missing || 0),
          activeMissing: Number(caseSummary?.active_missing || 0),
          awaitingVerification: Number(caseSummary?.awaiting_verification || 0),
          resolvedCases: Number(caseSummary?.resolved_cases || 0),
          totalFound: Number(foundSummary?.total_found || 0),
          publicFound: Number(foundSummary?.public_found || 0)
        }
      });
    }

    const publicReportMatch = pathname.match(/^\/api\/public\/reports\/([^/]+)$/);
    if (publicReportMatch && method === "GET") {
      const caseId = decodeURIComponent(publicReportMatch[1]);
      const report = getPublicCaseById(db, caseId);
      if (!report) throw httpError(404, "This case is not available in the public directory.");
      return sendJson(response, 200, { ok: true, report });
    }

    const publicTipMatch = pathname.match(/^\/api\/public\/reports\/([^/]+)\/tips$/);
    if (publicTipMatch && method === "POST") {
      enforceSameOrigin(request);
      enforceLimit(rateLimits, `${ip}:tips`, 10, 15 * 60 * 1000, "Too many sighting tips submitted. Please wait before submitting another.");
      const body = await readJson(request);
      const caseId = decodeURIComponent(publicTipMatch[1]);
      const sessionUser = getSessionUser(request, db);
      const created = createCaseTip(db, caseId, sessionUser, ip, body);
      const caseRow = getCaseRow(db, caseId);
      if (caseRow) {
        createPoliceNotification(db, {
          officerId: caseRow.assigned_officer_id || null,
          station: caseRow.assigned_station || "",
          caseCode: caseRow.case_id,
          category: "sighting_tip",
          message: `New sighting tip ${created.tipId} submitted for case ${caseRow.case_id}.`
        });
      }
      return sendJson(response, 201, { ok: true, ...created });
    }

    if (pathname === "/api/public/disasters" && method === "GET") {
      return sendJson(response, 200, { ok: true, ...listDisasterSummary(db) });
    }

    if (pathname === "/api/search/smart" && method === "POST") {
      enforceSameOrigin(request);
      enforceLimit(rateLimits, `${ip}:smartsearch`, 40, 5 * 60 * 1000, "Too many search requests.");
      const sessionUser = getSessionUser(request, db);
      const body = await readJson(request);
      return sendJson(response, 200, await smartSearchReports(db, sessionUser, body, aiOptions));
    }

    if (pathname === "/api/translate" && method === "POST") {
      enforceSameOrigin(request);
      enforceLimit(rateLimits, `${ip}:translate`, 30, 5 * 60 * 1000, "Too many translation requests.");
      const body = await readJson(request);
      return sendJson(response, 200, await translateContent(body, aiOptions));
    }

    if (pathname === "/api/citizens/register" && method === "POST") {
      const body = await readJson(request);
      const result = await registerCitizen(db, messaging, rateLimits, body, ip, { demoMode: options.demoMode });
      return sendJson(response, 201, result);
    }

    if (pathname === "/api/police/register" && method === "POST") {
      const body = await readJson(request);
      const result = await registerPolice(db, messaging, rateLimits, body, ip);
      return sendJson(response, 201, result);
    }

    if (pathname === "/api/auth/otp/verify" && method === "POST") {
      const body = await readJson(request);
      const result = await verifyRegistrationOtp(db, messaging, rateLimits, body, ip);
      return sendJson(response, 200, result);
    }

    if (pathname === "/api/auth/otp/resend" && method === "POST") {
      const body = await readJson(request);
      const result = await resendOtp(db, messaging, rateLimits, body, ip);
      return sendJson(response, 200, { ok: true, ...result });
    }

    if (pathname === "/api/citizens/login" && method === "POST") {
      const body = await readJson(request);
      const result = await loginCitizen(db, response, messaging, rateLimits, body, { ip, userAgent });
      return sendJson(response, 200, result);
    }

    if (pathname === "/api/police/login" && method === "POST") {
      const body = await readJson(request);
      const result = await loginPolice(db, messaging, rateLimits, body, { ip, userAgent, demoMode: options.demoMode });
      return sendJson(response, 200, result);
    }

    if (pathname === "/api/sp/login" && method === "POST") {
      const body = await readJson(request);
      const result = await loginSp(db, messaging, rateLimits, body, { ip, userAgent });
      return sendJson(response, 200, result);
    }

    if (pathname === "/api/sp/apply" && method === "POST") {
      const body = await readJson(request);
      const result = await applyForSpAccount(db, messaging, rateLimits, body, ip);
      return sendJson(response, 201, result);
    }

    if (pathname === "/api/auth/verify-2fa" && method === "POST") {
      const body = await readJson(request);
      const result = await completeTwoFactorLogin(db, response, messaging, rateLimits, body, { ip, userAgent });
      return sendJson(response, 200, result);
    }

    if ((pathname === "/api/auth/forgot-password/request" || pathname === "/api/citizens/request-password-reset") && method === "POST") {
      const body = await readJson(request);
      const result = await requestForgotPassword(db, messaging, rateLimits, body, ip);
      return sendJson(response, 200, result);
    }

    if ((pathname === "/api/auth/forgot-password/reset" || pathname === "/api/citizens/reset-password") && method === "POST") {
      const body = await readJson(request);
      const result = await resetForgotPassword(db, messaging, rateLimits, body, ip);
      return sendJson(response, 200, result);
    }

    if ((pathname === "/api/citizens/change-password" || pathname === "/api/police/change-password") && method === "POST") {
      const body = await readJson(request);
      const email = normalizeEmail(body.email);
      enforceLimit(rateLimits, `${ip}:${email}:password-change`, 10, 15 * 60 * 1000, "Too many password-change attempts. Try again later.");
      enforceLimit(rateLimits, ip, 30, 15 * 60 * 1000, "Too many requests from this connection. Try again later.");
      validateStrongPassword(body.newPassword, "New password");
      if (typeof body.confirmPassword === "string" && body.confirmPassword !== body.newPassword) {
        throw httpError(400, "Confirm password must match new password.");
      }
      const isCitizen = pathname === "/api/citizens/change-password";
      let userRow;
      if (isCitizen) {
        userRow = db.prepare("SELECT * FROM citizens WHERE email = ?").get(email);
      } else {
        const policeId = typeof body.policeId === "string" ? body.policeId.trim().toUpperCase() : "";
        userRow = db.prepare(`
          SELECT * FROM police_officers
          WHERE email = ? AND police_id = ? AND active = 1 AND account_approval_status = 'approved'
            AND COALESCE(police_id_status, 'active') = 'active'
          ORDER BY created_at DESC LIMIT 1
        `).get(email, policeId);
      }
      const valid = userRow && typeof body.currentPassword === "string" &&
        await verifyPassword(body.currentPassword, userRow.password_salt, userRow.password_hash);
      if (!valid) throw httpError(401, "Account details or current password are incorrect.");
      const salt = crypto.randomBytes(16).toString("hex");
      const passwordHash = await hashPassword(body.newPassword, salt);
      const table = isCitizen ? "citizens" : "police_officers";
      const role = isCitizen ? "citizen" : "police";
      const nowIso = new Date().toISOString();
      db.transaction(() => {
        db.prepare(`UPDATE ${table} SET password_salt = ?, password_hash = ? WHERE id = ?`).run(salt, passwordHash, userRow.id);
        revokeSessions(db, userRow.id);
        writeAudit(db, role, userRow.id, "auth.password_changed", role, userRow.id, { email }, nowIso);
      })();
      messaging.sendEmail({
        to: userRow.email,
        type: "password_changed",
        payload: { name: userRow.name, timestamp: nowIso }
      }).catch(() => {});
      return sendJson(response, 200, { ok: true });
    }

    if (pathname.startsWith("/api/") && !["GET", "POST"].includes(method)) {
      return sendJson(response, 405, { error: "Method not allowed." });
    }

    const user = getSessionUser(request, db);
    if (!user) throw httpError(401, "Please sign in to continue.");
    enforceSameOrigin(request);

    const tokenHash = getSessionTokenHash(request);

    function guardRole(role) {
      try {
        return requireRole(user, role);
      } catch (error) {
        if (error && error.status === 403) {
          writeAudit(db, user.role || "unknown", user.id || "", "auth.failed_access", "endpoint", pathname, {
            requiredRole: role,
            pathname,
            method
          });
        }
        throw error;
      }
    }

    function guardLawEnforcement() {
      return guardRole(["police", "sp"]);
    }

    if (pathname === "/api/account/security" && method === "GET") {
      return sendJson(response, 200, { ok: true, security: getAccountSecurityState(db, user, tokenHash) });
    }

    if (pathname === "/api/account/security/2fa" && method === "POST") {
      const body = await readJson(request);
      return sendJson(response, 200, { ok: true, ...updateTwoFactorSettings(db, user, body) });
    }

    if (pathname === "/api/account/security/change-password" && method === "POST") {
      const body = await readJson(request);
      const result = await changeAuthenticatedPassword(db, messaging, user, tokenHash, body);
      if (!body.keepCurrentSession) clearSessionCookie(response);
      return sendJson(response, 200, result);
    }

    if (pathname === "/api/account/security/contact-change/request" && method === "POST") {
      const body = await readJson(request);
      if (user.role === "police" && (body.policeId !== undefined || body.role !== undefined || body.officerRole !== undefined || body.type === "policeId")) {
        throw httpError(403, "Official Police ID and officer roles cannot be modified by ordinary police officers.");
      }
      const result = await requestContactChange(db, messaging, rateLimits, user, body, ip);
      return sendJson(response, 200, { ok: true, ...result });
    }

    if (pathname === "/api/account/security/contact-change/verify" && method === "POST") {
      const body = await readJson(request);
      const result = await verifyContactChange(db, messaging, rateLimits, user, body, ip);
      return sendJson(response, 200, result);
    }

    if (pathname === "/api/account/security/sessions/revoke" && method === "POST") {
      const body = await readJson(request);
      return sendJson(response, 200, revokeUserSessionAction(db, user, tokenHash, body));
    }

    if (pathname === "/api/public/closed-reports") {
      guardLawEnforcement();
      return sendJson(response, 404, { error: "Use GET /api/cases?status=Case%20Closed to access closed cases." });
    }

    if (pathname === "/api/chat/case-status" && method === "POST") {
      guardRole("citizen");
      enforceLimit(rateLimits, `${user.id}:chat`, 40, 5 * 60 * 1000, "Too many chat requests from your account. Please wait a moment.");
      const body = await readJson(request);
      const result = await generateChatReply(db, user, body, { ...aiOptions, assistantType: "case_status" });
      return sendJson(response, 200, result);
    }

    if (pathname === "/api/chat/police-assistant" && method === "POST") {
      guardLawEnforcement();
      enforceLimit(rateLimits, `${user.id}:chat`, 50, 5 * 60 * 1000, "Too many police assistant requests. Please wait a moment.");
      const body = await readJson(request);
      const result = await generateChatReply(db, user, body, { ...aiOptions, assistantType: "police_assistant" });
      return sendJson(response, 200, result);
    }

    if (pathname === "/api/chat/history" && method === "GET") {
      const conversationId = text(parsedUrl.searchParams.get("conversationId") || "", "Conversation ID", 80);
      return sendJson(response, 200, { ok: true, ...listChatHistory(db, user, conversationId) });
    }

    if (pathname === "/api/chat/clear" && method === "POST") {
      const body = await readJson(request);
      const conversationId = text(body.conversationId || "", "Conversation ID", 80);
      return sendJson(response, 200, { ok: true, ...clearChatHistory(db, user, conversationId) });
    }

    if (pathname === "/api/logout" && method === "POST") {
      await readJson(request);
      deleteSession(request, db);
      clearSessionCookie(response);
      return sendJson(response, 200, { ok: true });
    }

    if (pathname === "/api/cases/quality-check" && method === "POST") {
      guardRole(["citizen", "police", "sp"]);
      enforceLimit(rateLimits, `${user.id}:quality`, 40, 5 * 60 * 1000, "Too many quality checks.");
      const body = await readJson(request);
      return sendJson(response, 200, { ok: true, quality: evaluateDraftQuality(db, user, body) });
    }

    if (pathname === "/api/cases" && method === "POST") {
      guardRole("citizen");
      const body = await readJson(request);
      const created = createMissingCase(db, user, body);
      return sendJson(response, 201, { ok: true, ...created });
    }

    if (pathname === "/api/cases" && method === "GET") {
      guardRole(["citizen", "police", "sp"]);
      const query = parsedUrl.searchParams;
      const caseId = text(query.get("caseId") || "", "Case ID", 40);
      const search = text(query.get("q") || "", "Search", 120);
      const status = text(query.get("status") || "", "Status", 40);
      const officer = text(query.get("officer") || "", "Assigned officer", 100);
      const onlyArchived = query.get("onlyArchived") === "1";
      const includeArchived = query.get("includeArchived") === "1";
      if (onlyArchived || includeArchived) {
        guardRole("sp");
      }
      const excludeClosed = isLawEnforcementRole(user.role) && query.get("excludeClosed") === "1";
      const sort = query.get("sort") === "oldest" ? "oldest" : "newest";
      if (status && !CASE_STATUSES.includes(status)) throw httpError(400, "Choose a valid case status.");
      if (status === "Case Closed" || query.get("includeClosed") === "1") {
        guardLawEnforcement();
      }
      const cases = findCases(db, user, {
        caseId,
        search,
        status,
        officer,
        excludeClosed,
        onlyArchived,
        includeArchived,
        sort,
        stationScoped: isLawEnforcementRole(user.role)
      });
      return sendJson(response, 200, { ok: true, cases });
    }

    const singleCaseMatch = pathname.match(/^\/api\/cases\/([^/]+)$/);
    if (singleCaseMatch && method === "GET") {
      guardRole(["citizen", "police", "sp"]);
      const caseId = decodeURIComponent(singleCaseMatch[1]);
      const record = getCaseById(db, user, caseId, {
        stationScoped: isLawEnforcementRole(user.role),
        throwOnForbidden: isLawEnforcementRole(user.role)
      });
      if (!record) throw httpError(404, "Case not found.");
      if (isLawEnforcementRole(user.role)) {
        const rawRow = getCaseRow(db, caseId);
        if (rawRow) {
          writeAudit(db, user.role, user.id, "case.viewed", "case", rawRow.internal_id, { caseId: record.caseId });
        }
        record.tips = listCaseTips(db, { caseId, policeUser: user, stationScoped: true });
        record.candidateMatches = record.currentStatus === "Case Closed"
          ? []
          : listAllCandidateMatches(db, { caseId, limit: 10, policeUser: user, stationScoped: true });
      }
      record.evidence = listCaseEvidence(db, user, caseId);
      record.activity = listCaseActivity(db, user, caseId);
      return sendJson(response, 200, { ok: true, case: record });
    }

    const caseQualityMatch = pathname.match(/^\/api\/cases\/([^/]+)\/quality$/);
    if (caseQualityMatch && method === "GET") {
      guardRole(["citizen", "police", "sp"]);
      const caseId = decodeURIComponent(caseQualityMatch[1]);
      return sendJson(response, 200, { ok: true, quality: checkExistingCaseQuality(db, user, caseId) });
    }

    const evidenceDownloadMatch = pathname.match(/^\/api\/cases\/([^/]+)\/evidence\/([^/]+)$/);
    if (evidenceDownloadMatch && method === "GET") {
      const caseId = decodeURIComponent(evidenceDownloadMatch[1]);
      const evidenceId = decodeURIComponent(evidenceDownloadMatch[2]);
      const file = await downloadCaseEvidence(db, user, caseId, evidenceId);
      response.writeHead(200, {
        "Content-Type": file.mimeType,
        "Content-Disposition": `attachment; filename="${file.originalFilename.replace(/"/g, "")}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      return response.end(file.buffer);
    }

    const evidenceReviewMatch = pathname.match(/^\/api\/cases\/([^/]+)\/evidence\/([^/]+)\/review$/);
    if (evidenceReviewMatch && method === "POST") {
      guardLawEnforcement();
      const caseId = decodeURIComponent(evidenceReviewMatch[1]);
      const evidenceId = decodeURIComponent(evidenceReviewMatch[2]);
      const body = await readJson(request);
      return sendJson(response, 200, { ok: true, evidence: reviewCaseEvidence(db, user, caseId, evidenceId, body) });
    }

    const evidenceCollectionMatch = pathname.match(/^\/api\/cases\/([^/]+)\/evidence$/);
    if (evidenceCollectionMatch && method === "GET") {
      const caseId = decodeURIComponent(evidenceCollectionMatch[1]);
      return sendJson(response, 200, { ok: true, evidence: listCaseEvidence(db, user, caseId) });
    }
    if (evidenceCollectionMatch && method === "POST") {
      const caseId = decodeURIComponent(evidenceCollectionMatch[1]);
      const body = await readJson(request);
      const saved = await uploadCaseEvidence(db, user, caseId, body);
      return sendJson(response, 201, { ok: true, evidence: saved });
    }

    const activityMatch = pathname.match(/^\/api\/cases\/([^/]+)\/activity$/);
    if (activityMatch && method === "GET") {
      const caseId = decodeURIComponent(activityMatch[1]);
      return sendJson(response, 200, { ok: true, activity: listCaseActivity(db, user, caseId) });
    }

    if (pathname === "/api/notifications/preferences" && method === "GET") {
      return sendJson(response, 200, { ok: true, preferences: getNotificationPreferences(db, user) });
    }

    if (pathname === "/api/notifications/preferences" && method === "POST") {
      const body = await readJson(request);
      return sendJson(response, 200, { ok: true, preferences: updateNotificationPreferences(db, user, body) });
    }

    if (pathname === "/api/notifications" && method === "GET") {
      return sendJson(response, 200, { ok: true, notifications: listUserNotifications(db, user) });
    }

    if (pathname === "/api/notifications/read" && method === "POST") {
      await readJson(request);
      markUserNotificationsRead(db, user);
      return sendJson(response, 200, { ok: true });
    }

    const verifyMatch = pathname.match(/^\/api\/cases\/([^/]+)\/verify$/);
    if (verifyMatch && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      const caseId = decodeURIComponent(verifyMatch[1]);
      const updatedCase = verifyCase(db, caseId, user, body);
      dispatchSmartAlerts(db, messaging, rateLimits, {
        userId: updatedCase.citizenId,
        role: "citizen",
        email: updatedCase.reporterEmail,
        phone: updatedCase.reporterPhone,
        name: updatedCase.reporterName,
        caseId: updatedCase.caseId,
        status: updatedCase.currentStatus,
        category: "case_updates"
      }).catch(() => {});
      return sendJson(response, 200, { ok: true, case: updatedCase });
    }

    const officerMatch = pathname.match(/^\/api\/cases\/([^/]+)\/officer$/);
    if (officerMatch && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      const caseId = decodeURIComponent(officerMatch[1]);
      return sendJson(response, 200, { ok: true, case: updateCaseOfficer(db, caseId, user, body) });
    }

    const statusMatch = pathname.match(/^\/api\/cases\/([^/]+)\/status$/);
    if (statusMatch && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      const caseId = decodeURIComponent(statusMatch[1]);
      const updatedCase = updateCaseStatus(db, caseId, user, body);
      dispatchSmartAlerts(db, messaging, rateLimits, {
        userId: updatedCase.citizenId,
        role: "citizen",
        email: updatedCase.reporterEmail,
        phone: updatedCase.reporterPhone,
        name: updatedCase.reporterName,
        caseId: updatedCase.caseId,
        status: updatedCase.currentStatus,
        category: "case_updates"
      }).catch(() => {});
      return sendJson(response, 200, { ok: true, case: updatedCase });
    }

    const closeMatch = pathname.match(/^\/api\/cases\/([^/]+)\/close$/);
    if (closeMatch && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      const caseId = decodeURIComponent(closeMatch[1]);
      const closedCase = updateCaseStatus(db, caseId, user, { ...body, status: "Case Closed" });
      dispatchSmartAlerts(db, messaging, rateLimits, {
        userId: closedCase.citizenId,
        role: "citizen",
        email: closedCase.reporterEmail,
        phone: closedCase.reporterPhone,
        name: closedCase.reporterName,
        caseId: closedCase.caseId,
        status: closedCase.currentStatus,
        category: "case_updates"
      }).catch(() => {});
      return sendJson(response, 200, { ok: true, case: closedCase });
    }

    if (pathname === "/api/found-reports" && method === "POST") {
      guardRole("citizen");
      const body = await readJson(request);
      const report = createFoundReport(db, user, body);
      const topMatches = listAllCandidateMatches(db, { reportId: report.reportId, limit: 3 });
      for (const match of topMatches) {
        if (match.score >= 55) {
          const targetRow = getCaseRow(db, match.caseId);
          createPoliceNotification(db, {
            officerId: targetRow?.assigned_officer_id || null,
            station: targetRow?.assigned_station || "",
            caseCode: match.caseId,
            category: "match_candidate",
            message: `Candidate found-report match (${match.score}% signal): ${report.reportId} resembles case ${match.caseId}. Officer review required.`
          });
        }
      }
      return sendJson(response, 201, { ok: true, report });
    }

    if (pathname === "/api/found-reports" && method === "GET") {
      guardRole(["citizen", "police", "sp"]);
      const query = parsedUrl.searchParams;
      const status = text(query.get("status") || "", "Status", 40);
      const search = text(query.get("q") || "", "Search", 120);
      if (status && !FOUND_STATUSES.includes(status)) throw httpError(400, "Choose a valid found-report status.");
      const reports = listFoundReports(db, user, {
        status,
        search,
        stationScoped: isLawEnforcementRole(user.role)
      });
      return sendJson(response, 200, { ok: true, reports });
    }

    const foundStatusMatch = pathname.match(/^\/api\/found-reports\/([^/]+)\/status$/);
    if (foundStatusMatch && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      const reportId = decodeURIComponent(foundStatusMatch[1]);
      return sendJson(response, 200, { ok: true, report: updateFoundReportStatus(db, reportId, user, body) });
    }

    const foundLinkMatch = pathname.match(/^\/api\/found-reports\/([^/]+)\/link$/);
    if (foundLinkMatch && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      const reportId = decodeURIComponent(foundLinkMatch[1]);
      return sendJson(response, 200, { ok: true, report: linkFoundReportToCase(db, reportId, user, body) });
    }

    if (pathname === "/api/police/dashboard" && method === "GET") {
      guardLawEnforcement();
      return sendJson(response, 200, { ok: true, metrics: getPoliceMetrics(db, user) });
    }

    if (pathname === "/api/police/closed-cases" && method === "GET") {
      guardLawEnforcement();
      const query = parsedUrl.searchParams;
      const search = text(query.get("q") || "", "Search", 120);
      const officer = text(query.get("officer") || "", "Assigned officer", 100);
      const sort = query.get("sort") === "oldest" ? "oldest" : "newest";
      const cases = findCases(db, user, { search, officer, sort, onlyClosed: true, stationScoped: true });
      return sendJson(response, 200, { ok: true, cases });
    }

    // Superintendent of Police (SP) exclusively approves/rejects/edits/deactivates/removes Police Officers
    if (pathname === "/api/police/registrations" && method === "GET") {
      guardRole("sp");
      const query = parsedUrl.searchParams;
      const result = listPoliceRegistrations(db, {
        status: text(query.get("status") || "", "Status filter", 40),
        q: text(query.get("q") || "", "Search query", 120)
      });
      return sendJson(response, 200, { ok: true, ...result });
    }

    const policeDecisionMatch = pathname.match(/^\/api\/police\/approvals\/([^/]+)\/decision$/);
    if (policeDecisionMatch && method === "POST") {
      guardRole("sp");
      const body = await readJson(request);
      const targetOfficerId = decodeURIComponent(policeDecisionMatch[1]);
      const result = await decidePoliceRegistration(db, messaging, user, targetOfficerId, body);
      return sendJson(response, 200, result);
    }

    if (pathname === "/api/sp/officers" && method === "GET") {
      guardRole("sp");
      const query = parsedUrl.searchParams;
      const result = listManagedPoliceOfficers(db, {
        status: text(query.get("status") || "", "Status filter", 40),
        q: text(query.get("q") || "", "Search query", 120)
      });
      return sendJson(response, 200, { ok: true, ...result });
    }

    const spOfficerDetailMatch = pathname.match(/^\/api\/sp\/officers\/([^/]+)$/);
    if (spOfficerDetailMatch && method === "GET") {
      guardRole("sp");
      const result = getOfficerManagementDetail(db, decodeURIComponent(spOfficerDetailMatch[1]));
      return sendJson(response, 200, { ok: true, ...result });
    }

    const spOfficerUpdateMatch = pathname.match(/^\/api\/sp\/officers\/([^/]+)\/update$/);
    if (spOfficerUpdateMatch && method === "POST") {
      guardRole("sp");
      const body = await readJson(request);
      const result = await updatePoliceOfficerBySp(db, messaging, user, decodeURIComponent(spOfficerUpdateMatch[1]), body);
      return sendJson(response, 200, result);
    }

    const spOfficerDeactivateIdMatch = pathname.match(/^\/api\/sp\/officers\/([^/]+)\/deactivate-id$/);
    if (spOfficerDeactivateIdMatch && method === "POST") {
      guardRole("sp");
      const body = await readJson(request);
      const result = await deactivatePoliceIdBySp(db, messaging, user, decodeURIComponent(spOfficerDeactivateIdMatch[1]), body);
      return sendJson(response, 200, result);
    }

    const spOfficerRemoveMatch = pathname.match(/^\/api\/sp\/officers\/([^/]+)\/remove$/);
    if (spOfficerRemoveMatch && method === "POST") {
      guardRole("sp");
      const body = await readJson(request);
      const result = await removePoliceAccountBySp(db, messaging, user, decodeURIComponent(spOfficerRemoveMatch[1]), body);
      return sendJson(response, 200, result);
    }

    // SP Request Review, Approval History, Document Access & Case Archiving
    if (pathname === "/api/sp/requests" && method === "GET") {
      guardRole("sp");
      return sendJson(response, 200, { ok: true, ...listSpRequestsAndHistory(db) });
    }

    const spDocMatch = pathname.match(/^\/api\/sp\/requests\/([^/]+)\/document$/);
    if (spDocMatch && method === "GET") {
      guardRole("sp");
      const doc = getSpRequestDocument(db, decodeURIComponent(spDocMatch[1]));
      response.writeHead(200, {
        "Content-Type": doc.mimeType,
        "Content-Disposition": `inline; filename="${doc.filename.replace(/"/g, "")}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      return response.end(doc.buffer);
    }

    const spDecisionMatch = pathname.match(/^\/api\/sp\/requests\/([^/]+)\/decision$/);
    if (spDecisionMatch && method === "POST") {
      guardRole("sp");
      const body = await readJson(request);
      const result = await decideSpRequest(db, messaging, user, decodeURIComponent(spDecisionMatch[1]), body);
      return sendJson(response, 200, result);
    }

    if (pathname === "/api/sp/archived-cases" && method === "GET") {
      guardRole("sp");
      const query = parsedUrl.searchParams;
      const search = text(query.get("q") || "", "Search", 120);
      const officer = text(query.get("officer") || "", "Assigned officer", 100);
      const sort = query.get("sort") === "oldest" ? "oldest" : "newest";
      const cases = findCases(db, user, { search, officer, sort, onlyArchived: true, stationScoped: true });
      return sendJson(response, 200, { ok: true, cases });
    }

    const spArchiveMatch = pathname.match(/^\/api\/sp\/cases\/([^/]+)\/archive$/);
    if (spArchiveMatch && method === "POST") {
      guardRole("sp");
      const body = await readJson(request);
      const archivedCase = archiveCase(db, decodeURIComponent(spArchiveMatch[1]), user, body);
      return sendJson(response, 200, { ok: true, case: archivedCase });
    }

    const spRestoreMatch = pathname.match(/^\/api\/sp\/cases\/([^/]+)\/restore$/);
    if (spRestoreMatch && method === "POST") {
      guardRole("sp");
      const body = await readJson(request);
      const restoredCase = restoreArchivedCase(db, decodeURIComponent(spRestoreMatch[1]), user, body);
      return sendJson(response, 200, { ok: true, case: restoredCase });
    }

    if (pathname === "/api/police/export" && method === "GET") {
      guardLawEnforcement();
      const query = parsedUrl.searchParams;
      const includeClosed = query.get("includeClosed") === "1";
      const cases = includeClosed
        ? [...findCases(db, user, { excludeClosed: true, stationScoped: true }), ...findCases(db, user, { onlyClosed: true, stationScoped: true })]
        : findCases(db, user, { excludeClosed: true, stationScoped: true });
      const csvEscape = val => `"${String(val ?? "").replace(/"/g, '""')}"`;
      const header = ["Case ID", "Person Name", "Age", "Gender", "Last Seen Date", "Location", "Status", "Verified", "Assigned Station", "Assigned Officer", "Created At", "Updated At", "Closed At"].map(csvEscape).join(",");
      const rows = cases.map(c => [
        c.caseId, c.personName, c.age, c.gender, c.lastSeenDate, c.location,
        c.currentStatus, c.verified ? "Yes" : "No", c.assignedStation,
        c.assignedOfficer?.name || "", c.createdAt, c.updatedAt, c.closedAt
      ].map(csvEscape).join(","));
      response.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": "attachment; filename=\"findhope-cases-export.csv\"",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      return response.end([header, ...rows].join("\n"));
    }

    if (pathname === "/api/police/matches" && method === "GET") {
      guardLawEnforcement();
      const query = parsedUrl.searchParams;
      const caseId = text(query.get("caseId") || "", "Case ID", 40);
      const reportId = text(query.get("reportId") || "", "Report ID", 40);
      return sendJson(response, 200, {
        ok: true,
        matches: listAllCandidateMatches(db, { caseId, reportId, policeUser: user, stationScoped: true })
      });
    }

    if (pathname === "/api/police/matches/analyze" && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      const caseId = text(body.caseId, "Case ID", 40, true);
      const reportId = text(body.reportId, "Found report ID", 40, true);
      const caseRow = assertPoliceCaseAccess(db, user, caseId);
      const foundRow = getFoundRow(db, reportId);
      if (!foundRow) throw httpError(404, "Found-person report not found.");
      const analysis = await analyzePhotosWithAi(caseRow, foundRow, aiOptions);
      writeAudit(db, user.role || "police", user.id, "match.analyzed", "case", caseRow.internal_id, {
        caseId: caseRow.case_id,
        reportId: foundRow.report_id,
        visualScore: analysis.visualScore,
        aiUsed: analysis.aiUsed
      });
      return sendJson(response, 200, { ok: true, analysis });
    }

    if (pathname === "/api/police/matches/review" && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      const review = reviewCandidateMatch(db, user, body, scorePair);
      return sendJson(response, 200, { ok: true, review });
    }

    if (pathname === "/api/police/analytics" && method === "GET") {
      guardLawEnforcement();
      const q = parsedUrl.searchParams;
      const analytics = getPoliceAnalytics(db, user, {
        dateFrom: text(q.get("dateFrom") || "", "Date from", 10),
        dateTo: text(q.get("dateTo") || "", "Date to", 10),
        district: text(q.get("district") || "", "District", 100)
      });
      return sendJson(response, 200, { ok: true, analytics });
    }

    if (pathname === "/api/police/duplicates" && method === "GET") {
      guardLawEnforcement();
      return sendJson(response, 200, { ok: true, duplicates: listPotentialDuplicates(db, user) });
    }

    if (pathname === "/api/police/duplicates/review" && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      return sendJson(response, 200, { ok: true, review: reviewDuplicatePair(db, user, body) });
    }

    if (pathname === "/api/police/map-sightings" && method === "GET") {
      guardLawEnforcement();
      const q = parsedUrl.searchParams;
      const district = text(q.get("district") || "", "District", 100).toLowerCase();
      const city = text(q.get("city") || "", "City", 100).toLowerCase();
      const status = text(q.get("status") || "", "Status", 40);
      const matchesGeo = item => {
        if (district && !`${item.district || ""} ${item.location || ""}`.toLowerCase().includes(district)) return false;
        if (city && !`${item.city || ""} ${item.location || ""}`.toLowerCase().includes(city)) return false;
        return true;
      };
      const cases = findCases(db, user, { status, stationScoped: true }).filter(matchesGeo);
      const foundReports = listFoundReports(db, user, { stationScoped: true }).filter(matchesGeo);
      const tips = listCaseTips(db, { policeUser: user, stationScoped: true }).filter(t => {
        if (district && !`${t.district || ""} ${t.sightingLocation || ""}`.toLowerCase().includes(district)) return false;
        if (city && !`${t.city || ""} ${t.sightingLocation || ""}`.toLowerCase().includes(city)) return false;
        return true;
      });
      return sendJson(response, 200, { ok: true, cases, foundReports, tips });
    }

    if (pathname === "/api/tips" && method === "GET") {
      guardLawEnforcement();
      const query = parsedUrl.searchParams;
      const caseId = text(query.get("caseId") || "", "Case ID", 40);
      const status = text(query.get("status") || "", "Tip status", 40);
      if (status && !TIP_STATUSES.includes(status)) throw httpError(400, "Choose a valid tip status.");
      return sendJson(response, 200, {
        ok: true,
        tips: listCaseTips(db, { caseId, status, policeUser: user, stationScoped: true })
      });
    }

    const tipStatusMatch = pathname.match(/^\/api\/tips\/([^/]+)\/status$/);
    if (tipStatusMatch && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      const tipId = decodeURIComponent(tipStatusMatch[1]);
      return sendJson(response, 200, { ok: true, tip: updateTipStatus(db, tipId, user, body) });
    }

    if (pathname === "/api/audit-log" && method === "GET") {
      guardLawEnforcement();
      const query = parsedUrl.searchParams;
      const action = text(query.get("action") || "", "Action", 80);
      const search = text(query.get("q") || "", "Search", 120);
      const limit = Number(query.get("limit")) || 100;
      return sendJson(response, 200, {
        ok: true,
        entries: listAuditLogs(db, { action, search, limit, policeUser: user, stationScoped: true })
      });
    }

    // OCR Document Scanner
    if (pathname === "/api/documents/scan" && method === "POST") {
      guardRole(["citizen", "police", "sp"]);
      enforceLimit(rateLimits, `${user.id}:ocr`, 20, 15 * 60 * 1000, "Too many document scans.");
      const body = await readJson(request);
      return sendJson(response, 200, await scanDocumentForFields(db, user, body, aiOptions));
    }

    // Police Investigation Assistant, Risk Assessment, Structured Report, Tasks, Referrals & Disaster Mode
    const briefMatch = pathname.match(/^\/api\/police\/cases\/([^/]+)\/brief$/);
    if (briefMatch && method === "GET") {
      guardLawEnforcement();
      return sendJson(response, 200, { ok: true, brief: buildInvestigationBrief(db, user, decodeURIComponent(briefMatch[1])) });
    }
    const invAiMatch = pathname.match(/^\/api\/police\/cases\/([^/]+)\/ai-assistant$/);
    if (invAiMatch && method === "POST") {
      guardLawEnforcement();
      enforceLimit(rateLimits, `${user.id}:invai`, 30, 5 * 60 * 1000, "AI assistant rate limit reached.");
      const body = await readJson(request);
      return sendJson(response, 200, await generateInvestigationAssistant(db, user, decodeURIComponent(invAiMatch[1]), body, aiOptions));
    }
    const reportMatch = pathname.match(/^\/api\/police\/cases\/([^/]+)\/report$/);
    if (reportMatch && method === "GET") {
      guardLawEnforcement();
      return sendJson(response, 200, { ok: true, report: generateStructuredCaseReport(db, user, decodeURIComponent(reportMatch[1])) });
    }
    const riskMatch = pathname.match(/^\/api\/police\/cases\/([^/]+)\/risk$/);
    if (riskMatch && method === "GET") {
      guardLawEnforcement();
      return sendJson(response, 200, { ok: true, risk: getOrComputeCaseRisk(db, user, decodeURIComponent(riskMatch[1])) });
    }
    const riskOverrideMatch = pathname.match(/^\/api\/police\/cases\/([^/]+)\/risk\/override$/);
    if (riskOverrideMatch && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      return sendJson(response, 200, { ok: true, risk: overrideCaseRisk(db, user, decodeURIComponent(riskOverrideMatch[1]), body) });
    }
    if (pathname === "/api/police/officers" && method === "GET") {
      guardLawEnforcement();
      return sendJson(response, 200, { ok: true, officers: listStationOfficers(db, user) });
    }
    if (pathname === "/api/police/tasks" && method === "GET") {
      guardLawEnforcement();
      const q = parsedUrl.searchParams;
      return sendJson(response, 200, {
        ok: true,
        tasks: listPoliceTasks(db, user, { status: q.get("status") || "", caseId: q.get("caseId") || "" })
      });
    }
    if (pathname === "/api/police/tasks" && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      return sendJson(response, 201, { ok: true, task: createPoliceTask(db, user, body) });
    }
    const taskStatusMatch = pathname.match(/^\/api\/police\/tasks\/([^/]+)\/status$/);
    if (taskStatusMatch && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      return sendJson(response, 200, { ok: true, task: updatePoliceTaskStatus(db, user, decodeURIComponent(taskStatusMatch[1]), body) });
    }
    if (pathname === "/api/police/reminders" && method === "GET") {
      guardLawEnforcement();
      return sendJson(response, 200, { ok: true, ...getInvestigationReminders(db, user) });
    }
    if (pathname === "/api/police/referrals" && method === "GET") {
      guardLawEnforcement();
      return sendJson(response, 200, { ok: true, referrals: listCaseReferrals(db, user) });
    }
    if (pathname === "/api/police/referrals" && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      return sendJson(response, 201, { ok: true, referral: createCaseReferral(db, user, body) });
    }
    const referralDecMatch = pathname.match(/^\/api\/police\/referrals\/([^/]+)\/decision$/);
    if (referralDecMatch && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      return sendJson(response, 200, { ok: true, referral: decideCaseReferral(db, user, decodeURIComponent(referralDecMatch[1]), body) });
    }
    if (pathname === "/api/police/disasters" && method === "GET") {
      guardLawEnforcement();
      return sendJson(response, 200, { ok: true, ...listDisasterSummary(db, user) });
    }
    if (pathname === "/api/police/disasters" && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      return sendJson(response, 201, { ok: true, incident: createDisasterIncident(db, user, body) });
    }
    const disasterStatMatch = pathname.match(/^\/api\/police\/disasters\/([^/]+)\/status$/);
    if (disasterStatMatch && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      return sendJson(response, 200, { ok: true, incident: updateDisasterStatus(db, user, decodeURIComponent(disasterStatMatch[1]), body) });
    }

    // Intelligent Case Pattern Analysis (station-scoped)
    if (pathname === "/api/police/patterns" && method === "GET") {
      guardLawEnforcement();
      const q = parsedUrl.searchParams;
      return sendJson(response, 200, {
        ok: true,
        patterns: analyzeCasePatterns(db, user, {
          dateFrom: text(q.get("dateFrom") || "", "Date from", 10),
          dateTo: text(q.get("dateTo") || "", "Date to", 10),
          district: text(q.get("district") || "", "District", 100)
        })
      });
    }

    // AI-Assisted Sighting Analysis (case-authorized)
    const sightingAnalysisMatch = pathname.match(/^\/api\/police\/cases\/([^/]+)\/sightings\/analysis$/);
    if (sightingAnalysisMatch && (method === "GET" || method === "POST")) {
      guardLawEnforcement();
      const caseId = decodeURIComponent(sightingAnalysisMatch[1]);
      const body = method === "POST" ? await readJson(request) : {};
      return sendJson(response, 200, {
        ok: true,
        analysis: await analyzeCaseSightings(db, user, caseId, { ...aiOptions, useAi: Boolean(body.useAi || method === "POST") })
      });
    }

    // Investigation Delay Monitoring & Supervisor Alert Review
    if (pathname === "/api/police/delays" && method === "GET") {
      guardLawEnforcement();
      const staleHours = Number(parsedUrl.searchParams.get("staleHours")) || 48;
      return sendJson(response, 200, { ok: true, delays: getDelayMonitoringSummary(db, user, { staleHours }) });
    }
    if (pathname === "/api/police/delays/notify" && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      return sendJson(response, 200, notifySupervisorsOnDelays(db, user, { staleHours: Number(body.staleHours) || 48 }));
    }
    if (pathname === "/api/police/delays/review" && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      return sendJson(response, 200, reviewDelayAlert(db, user, body));
    }

    // AI Report Generator (6 types, editable approval, genuine PDF download)
    if (pathname === "/api/police/reports" && method === "GET") {
      guardLawEnforcement();
      const q = parsedUrl.searchParams;
      return sendJson(response, 200, {
        ok: true,
        reports: listPoliceReports(db, user, {
          caseId: text(q.get("caseId") || "", "Case ID", 40),
          reportType: text(q.get("reportType") || "", "Report type", 50)
        })
      });
    }
    if (pathname === "/api/police/reports" && method === "POST") {
      guardLawEnforcement();
      enforceLimit(rateLimits, `${user.id}:reports`, 30, 15 * 60 * 1000, "Report generation limit reached.");
      const body = await readJson(request);
      return sendJson(response, 201, { ok: true, report: await generatePoliceReport(db, user, body, aiOptions) });
    }
    const reportPdfMatch = pathname.match(/^\/api\/police\/reports\/([^/]+)\/pdf$/);
    if (reportPdfMatch && method === "GET") {
      guardLawEnforcement();
      const exported = exportPoliceReportPdf(db, user, decodeURIComponent(reportPdfMatch[1]));
      response.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${exported.filename.replace(/"/g, "")}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      return response.end(exported.buffer);
    }
    const reportEditMatch = pathname.match(/^\/api\/police\/reports\/([^/]+)\/edit$/);
    if (reportEditMatch && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      return sendJson(response, 200, { ok: true, report: editPoliceReport(db, user, decodeURIComponent(reportEditMatch[1]), body) });
    }
    const reportApproveMatch = pathname.match(/^\/api\/police\/reports\/([^/]+)\/approve$/);
    if (reportApproveMatch && method === "POST") {
      guardLawEnforcement();
      const body = await readJson(request);
      return sendJson(response, 200, { ok: true, report: approvePoliceReport(db, user, decodeURIComponent(reportApproveMatch[1]), body) });
    }
    const singleReportMatch = pathname.match(/^\/api\/police\/reports\/([^/]+)$/);
    if (singleReportMatch && method === "GET") {
      guardLawEnforcement();
      return sendJson(response, 200, { ok: true, report: getPoliceReport(db, user, decodeURIComponent(singleReportMatch[1])) });
    }

    return sendJson(response, 404, { error: "Endpoint not found." });
  }

  return http.createServer(async (request, response) => {
    try {
      cleanupExpiredState(db, rateLimits);
      const parsedUrl = new URL(request.url, "http://localhost");
      const pathname = parsedUrl.pathname;
      if (pathname.startsWith("/api/")) return await handleApi(request, response, pathname, parsedUrl);
      const asset = STATIC_FILES[pathname];
      if (!asset || (request.method !== "GET" && request.method !== "HEAD")) {
        response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return response.end("Not found");
      }
      const contents = await fsp.readFile(path.join(ROOT, asset[0]));
      response.writeHead(200, {
        "Content-Type": asset[1],
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "strict-origin-when-cross-origin"
      });
      response.end(request.method === "HEAD" ? undefined : contents);
    } catch (error) {
      if (error.status) {
        return sendJson(response, error.status, {
          error: error.message,
          ...(error.meta || {})
        });
      }
      console.error("Request failed:", error.message);
      if (!response.headersSent) sendJson(response, 500, { error: "The server could not complete the request." });
      else response.destroy();
    }
  });
}

async function startServer() {
  const db = await initializeDatabase();
  const server = buildServer(db);
  const port = Number(process.env.PORT) || 3000;
  server.listen(port, () => console.log(`FindHope is running at http://localhost:${port}`));
  return server;
}

if (require.main === module) {
  startServer().catch(error => {
    console.error("Unable to start FindHope:", error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  buildServer,
  initializeDatabase,
  startServer
};
