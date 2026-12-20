const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { buildServer, initializeDatabase } = require("../server");
const { detectLanguage, isUrgentMissingScenario } = require("../src/services/chatbot");
const { hashPasswordSync } = require("../src/utils/auth");

const VALID_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2cAAAAASUVORK5CYII=";
const VALID_PDF = `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF").toString("base64")}`;

let temporaryDir;
let dbPath;
let evidenceDir;
let db;
let server;
let baseUrl;
const sentEmails = [];
const sentSms = [];

before(async () => {
  temporaryDir = await fs.mkdtemp(path.join(os.tmpdir(), "findhope-adv-test-"));
  dbPath = path.join(temporaryDir, "findhope.sqlite");
  evidenceDir = path.join(temporaryDir, "evidence");
  process.env.EVIDENCE_DIR = evidenceDir;
  db = await initializeDatabase(dbPath, path.join(temporaryDir, "none.json"), { seedDemo: true, spInitialPassword: "SpTestPassword@2026!" });
  server = buildServer(db, {
    emailTransport: async msg => { sentEmails.push(msg); return { ok: true, provider: "mock" }; },
    smsTransport: async msg => { sentSms.push(msg); return { ok: true, provider: "mock" }; },
    aiClient: {
      generate: async ({ systemPrompt, userMessage }) => {
        if (/in hindi|लापता|हिन्दी/i.test(systemPrompt + userMessage)) {
          return { text: "आप Report Missing पेज से रिपोर्ट दर्ज कर सकते हैं।", provider: "mock-gemini", model: "mock-flash" };
        }
        return { text: "FindHope assistant verified response.", provider: "mock-gemini", model: "mock-flash" };
      },
      comparePhotos: async () => ({
        similarityPercent: 78,
        summary: "Similar age bracket and shirt palette observed. Manual police confirmation required."
      })
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (db) db.close();
  delete process.env.EVIDENCE_DIR;
  if (temporaryDir) await fs.rm(temporaryDir, { recursive: true, force: true });
});

async function req(route, { method = "GET", cookie = "", payload } = {}) {
  const headers = { Origin: baseUrl };
  if (cookie) headers.Cookie = cookie;
  if (payload !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: payload !== undefined ? JSON.stringify(payload) : undefined
  });
  const textBody = await response.text();
  let result = {};
  try { result = JSON.parse(textBody); } catch { result = { raw: textBody }; }
  return { response, result, cookie: response.headers.get("set-cookie")?.split(";")[0] || "" };
}

function latestSmsOtp(phone) {
  for (let i = sentSms.length - 1; i >= 0; i -= 1) {
    if (sentSms[i].to === phone) {
      const m = sentSms[i].message.match(/\b(\d{6})\b/);
      if (m) return m[1];
    }
  }
  return "";
}

function latestEmailOtp(email) {
  for (let i = sentEmails.length - 1; i >= 0; i -= 1) {
    if (sentEmails[i].to === email) {
      const m = String(sentEmails[i].text || "").match(/\b(\d{6})\b/);
      if (m) return m[1];
    }
  }
  return "";
}

async function loginCitizen(email, password) {
  const res = await req("/api/citizens/login", { method: "POST", payload: { email, password } });
  assert.equal(res.response.status, 200);
  return res.cookie;
}

async function loginPolice(creds) {
  const p1 = await req("/api/police/login", { method: "POST", payload: creds });
  assert.equal(p1.response.status, 200);
  const code = creds.phone ? latestSmsOtp(creds.phone) : latestEmailOtp(creds.email);
  const p2 = await req("/api/auth/verify-2fa", {
    method: "POST",
    payload: { challengeId: p1.result.challengeId, code }
  });
  assert.equal(p2.response.status, 200);
  return p2.cookie;
}

test("Stages 1-7: Station RBAC, Live Map, AI Photo Matching, Smart Alerts, Analytics, Evidence, Duplicates, Tip Photo & QR", async () => {
  // Register Citizen B isolated
  const regB = await req("/api/citizens/register", {
    method: "POST",
    payload: {
      name: "StageTester B",
      email: "stageb@example.com",
      phone: "+919844400002",
      password: "StageB@2026!",
      confirmPassword: "StageB@2026!",
      acceptTerms: true
    }
  });
  assert.equal(regB.response.status, 201);
  await req("/api/auth/otp/verify", {
    method: "POST",
    payload: { role: "citizen", email: "stageb@example.com", purpose: "verify_email", challengeId: regB.result.emailChallengeId, code: latestEmailOtp("stageb@example.com") }
  });
  await req("/api/auth/otp/verify", {
    method: "POST",
    payload: { role: "citizen", email: "stageb@example.com", purpose: "verify_phone", challengeId: regB.result.smsChallengeId, code: latestSmsOtp("+919844400002") }
  });

  const citizenACookie = await loginCitizen("citizen@example.com", "citizen123");
  const citizenBCookie = await loginCitizen("stageb@example.com", "StageB@2026!");
  const police01Cookie = await loginPolice({ email: "police01@example.com", policeId: "FH-POLICE-01", password: "police01" });
  const police02Cookie = await loginPolice({ email: "police02@example.com", policeId: "FH-POLICE-02", password: "police02" });

  // Create Case 1 (exact coordinates + district)
  const c1 = await req("/api/cases", {
    method: "POST",
    cookie: citizenACookie,
    payload: {
      name: "Rohan Sharma",
      age: "29",
      gender: "Male",
      height: "172",
      clothing: "Blue jacket and grey shoes",
      date: "2026-10-12",
      time: "14:20",
      location: "Indiranagar 100ft Rd, Bengaluru",
      district: "Bengaluru Urban",
      city: "Bengaluru",
      latitude: 12.978369,
      longitude: 77.640835,
      photo: VALID_PNG
    }
  });
  assert.equal(c1.response.status, 201);
  const caseId1 = c1.result.caseId;

  // Create Case 2 near-duplicate for Duplicate Checks test
  const c2 = await req("/api/cases", {
    method: "POST",
    cookie: citizenACookie,
    payload: {
      name: "Rohan Shrma",
      age: "29",
      gender: "Male",
      height: "172",
      date: "2026-10-13",
      time: "10:00",
      location: "Indiranagar Metro, Bengaluru Urban",
      district: "Bengaluru Urban",
      city: "Bengaluru",
      photo: VALID_PNG
    }
  });
  assert.equal(c2.response.status, 201);
  const caseId2 = c2.result.caseId;

  // Before verification: QR & Map exclude unverified caseId1 (QR endpoint itself removed)
  assert.equal((await req(`/api/cases/${caseId1}/qr`, { cookie: police01Cookie })).response.status, 404);
  const publicMapBefore = await req("/api/public/map-cases");
  assert.equal(publicMapBefore.result.markers.some(m => m.caseId === caseId1), false);

  // Police 01 verifies Case 1 and Case 2 (assigns Demo Police Station 01)
  assert.equal((await req(`/api/cases/${caseId1}/verify`, { method: "POST", cookie: police01Cookie, payload: {} })).response.status, 200);
  assert.equal((await req(`/api/cases/${caseId2}/verify`, { method: "POST", cookie: police01Cookie, payload: {} })).response.status, 200);

  // Stage 1: Police 02 CANNOT access or mutate Police 01's station caseId1 -> 403 + auth.failed_access audit log
  const p2ReadC1 = await req(`/api/cases/${caseId1}`, { cookie: police02Cookie });
  assert.equal(p2ReadC1.response.status, 403);
  const p2StatusC1 = await req(`/api/cases/${caseId1}/status`, {
    method: "POST",
    cookie: police02Cookie,
    payload: { status: "FIR Registered", remarks: "Unauthorized cross-station update" }
  });
  assert.equal(p2StatusC1.response.status, 403);

  const p1ReadC1 = await req(`/api/cases/${caseId1}`, { cookie: police01Cookie });
  assert.equal(p1ReadC1.response.status, 200);

  const p2Audit = await req(`/api/audit-log?q=${encodeURIComponent(caseId1)}`, { cookie: police02Cookie });
  assert.equal(p2Audit.result.entries.some(e => e.action === "case.verified"), false);
  const p1Audit = await req(`/api/audit-log?q=${encodeURIComponent(caseId1)}`, { cookie: police01Cookie });
  assert.ok(p1Audit.result.entries.some(e => e.action === "case.viewed"));
  assert.ok(p2Audit.result.entries.some(e => e.action === "auth.failed_access"));

  // Stage 2: Public map uses rounded area coordinates (~1.1 km) while Police 01 sees exact coords
  const mapPublic = await req("/api/public/map-cases?district=Bengaluru");
  const m1Public = mapPublic.result.markers.find(m => m.caseId === caseId1);
  assert.ok(m1Public);
  assert.equal(m1Public.approxLatitude, 12.98);
  assert.equal(m1Public.approxLongitude, 77.64);
  assert.equal("reporterPhone" in m1Public, false);
  assert.equal((await req("/api/public/map-config")).result.provider, "openstreetmap");

  const mapPolice = await req("/api/police/map-sightings?district=Bengaluru", { cookie: police01Cookie });
  const m1Police = mapPolice.result.cases.find(c => c.caseId === caseId1);
  assert.equal(m1Police.latitude, 12.978369);
  assert.equal(m1Police.longitude, 77.640835);

  // Stage 7: Public Tip with photo + anti-spam honeypot rejection
  const spamTip = await req(`/api/public/reports/${caseId1}/tips`, {
    method: "POST",
    payload: {
      sightingLocation: "Domlur",
      sightingDateTime: "2026-10-14T11:30",
      description: "Spam bot payload",
      website: "https://spam.example.com"
    }
  });
  assert.equal(spamTip.response.status, 400);

  const validTip = await req(`/api/public/reports/${caseId1}/tips`, {
    method: "POST",
    payload: {
      sightingLocation: "Indiranagar Metro Gate B",
      district: "Bengaluru Urban",
      sightingDateTime: "2026-10-14T11:30",
      description: "Spotted wearing blue jacket near gate.",
      photo: VALID_PNG
    }
  });
  assert.equal(validTip.response.status, 201);

  // Stage 4: Police Alerts Center received tip notification; notifications preferences toggle works
  const policeNotifs = await req("/api/notifications", { cookie: police01Cookie });
  assert.equal(policeNotifs.response.status, 200);
  assert.ok(policeNotifs.result.notifications.some(n => n.caseId === caseId1 && n.category === "sighting_tip"));
  await req("/api/notifications/read", { method: "POST", cookie: police01Cookie, payload: {} });
  const prefsUpdated = await req("/api/notifications/preferences", {
    method: "POST",
    cookie: citizenACookie,
    payload: { emailEnabled: true, smsEnabled: true, caseUpdates: true, matchAlerts: false }
  });
  assert.equal(prefsUpdated.response.status, 200);
  assert.equal(prefsUpdated.result.preferences.matchAlerts, false);

  // Stage 3 & Stage 4: Found report submission triggers AI candidate match & police match_candidate alert
  const foundRes = await req("/api/found-reports", {
    method: "POST",
    cookie: citizenBCookie,
    payload: {
      age: "29",
      gender: "Male",
      height: "171",
      clothing: "Blue jacket",
      location: "Indiranagar, Bengaluru",
      district: "Bengaluru Urban",
      latitude: 12.979,
      longitude: 77.641,
      dateTime: "2026-10-15T10:00",
      phone: "+919844400002",
      notes: "Adult male resting near metro exit",
      photo: VALID_PNG
    }
  });
  assert.equal(foundRes.response.status, 201);
  const foundReportId = foundRes.result.report.reportId;

  const aiAnalyze = await req("/api/police/matches/analyze", {
    method: "POST",
    cookie: police01Cookie,
    payload: { caseId: caseId1, reportId: foundReportId }
  });
  assert.equal(aiAnalyze.response.status, 200);
  assert.equal(aiAnalyze.result.analysis.visualScore, 78);
  assert.match(aiAnalyze.result.analysis.limitations, /never change official case status/i);

  const matchReview = await req("/api/police/matches/review", {
    method: "POST",
    cookie: police01Cookie,
    payload: { caseId: caseId1, reportId: foundReportId, decision: "accepted", notes: "Clothing & likeness match visually; verify with family." }
  });
  assert.equal(matchReview.response.status, 200);
  assert.equal(matchReview.result.review.decision, "accepted");
  // Critical rule: AI review NEVER changes case status automatically
  const caseAfterMatchReview = await req(`/api/cases/${caseId1}`, { cookie: police01Cookie });
  assert.equal(caseAfterMatchReview.result.case.currentStatus, "Under Verification");

  // Stage 6: Secure Evidence Management (magic byte check, authorized upload/download, Citizen B blocked, Police 02 blocked)
  const badMagic = await req(`/api/cases/${caseId1}/evidence`, {
    method: "POST",
    cookie: citizenACookie,
    payload: { filename: "fake.pdf", fileData: VALID_PNG.replace("image/png", "application/pdf"), category: "id_proof" }
  });
  assert.equal(badMagic.response.status, 400);

  const evUpload = await req(`/api/cases/${caseId1}/evidence`, {
    method: "POST",
    cookie: citizenACookie,
    payload: { filename: "school_id.pdf", fileData: VALID_PDF, category: "id_proof", notes: "ID card scan" }
  });
  assert.equal(evUpload.response.status, 201);
  const evidenceId = evUpload.result.evidence.evidenceId;

  // Citizen B & Police 02 are rejected from downloading Case 1's evidence
  assert.equal((await req(`/api/cases/${caseId1}/evidence/${evidenceId}`, { cookie: citizenBCookie })).response.status, 404);
  assert.equal((await req(`/api/cases/${caseId1}/evidence/${evidenceId}`, { cookie: police02Cookie })).response.status, 403);
  assert.equal((await req(`/api/cases/${caseId1}/evidence/${evidenceId}`)).response.status, 401);

  // Authorized Police 01 downloads evidence & reviews it
  const evDownload = await req(`/api/cases/${caseId1}/evidence/${evidenceId}`, { cookie: police01Cookie });
  assert.equal(evDownload.response.status, 200);
  assert.ok(evDownload.result.raw.startsWith("%PDF-1.4"));

  const evReview = await req(`/api/cases/${caseId1}/evidence/${evidenceId}/review`, {
    method: "POST",
    cookie: police01Cookie,
    payload: { reviewNotes: "ID document signature authentic." }
  });
  assert.equal(evReview.response.status, 200);

  // Stage 6 Timeline shows full activity for police vs privacy-filtered activity for citizen
  const polActivity = await req(`/api/cases/${caseId1}/activity`, { cookie: police01Cookie });
  assert.ok(polActivity.result.activity.some(ev => ev.eventType === "match.reviewed"));
  assert.ok(polActivity.result.activity.some(ev => ev.eventType === "evidence.uploaded"));
  const citActivity = await req(`/api/cases/${caseId1}/activity`, { cookie: citizenACookie });
  assert.equal(citActivity.result.activity.some(ev => ev.eventType === "match.reviewed"), false);
  assert.ok(citActivity.result.activity.some(ev => ev.eventType === "evidence.uploaded"));

  // Stage 7: Duplicate detection & non-destructive review
  const dupList = await req("/api/police/duplicates", { cookie: police01Cookie });
  assert.equal(dupList.response.status, 200);
  assert.ok(dupList.result.duplicates.some(d =>
    (d.primaryCaseId === caseId1 && d.candidateCaseId === caseId2) ||
    (d.primaryCaseId === caseId2 && d.candidateCaseId === caseId1)
  ));
  const dupReview = await req("/api/police/duplicates/review", {
    method: "POST",
    cookie: police01Cookie,
    payload: { primaryCaseId: caseId1, candidateCaseId: caseId2, decision: "confirmed_duplicate", notes: "Keep separate pending family check." }
  });
  assert.equal(dupReview.response.status, 200);
  // Both cases remain preserved (never auto-merged or deleted)
  assert.equal((await req(`/api/cases/${caseId1}`, { cookie: police01Cookie })).response.status, 200);
  assert.equal((await req(`/api/cases/${caseId2}`, { cookie: police01Cookie })).response.status, 200);

  // Stage 7: QR code endpoint was removed per simplified Citizen/Police architecture
  const qrRes = await req(`/api/cases/${caseId1}/qr`, { cookie: police01Cookie });
  assert.equal(qrRes.response.status, 404);

  // Stage 5: Real SQL Analytics matches Police 01's station records cleanly
  const analyticsRes = await req("/api/police/analytics?district=Bengaluru", { cookie: police01Cookie });
  assert.equal(analyticsRes.response.status, 200);
  assert.ok(analyticsRes.result.analytics.summary.totalCases >= 2);
  assert.ok(analyticsRes.result.analytics.districtStats.length >= 1);
  assert.ok(analyticsRes.result.analytics.monthlyStats.length >= 1);
  const police02Analytics = await req("/api/police/analytics", { cookie: police02Cookie });
  assert.equal(police02Analytics.result.analytics.matchingCases.some(c => c.caseId === caseId1), false);
});

test("Stages 8-9: Hindi, Kannada, and English AI chatbot + PWA Manifest, Icons & Static Shell", async () => {
  assert.equal(detectLanguage("लापता व्यक्ति की रिपोर्ट कैसे दर्ज करें?"), "hi");
  assert.equal(detectLanguage("Mera bhai lapata ho gaya hai, report kaise submit karein?"), "mixed");
  assert.equal(detectLanguage("ಕಾಣೆಯಾದ ವ್ಯಕ್ತಿಯ ದೂರು ನೀಡುವುದು ಹೇಗೆ?"), "kn");
  assert.equal(detectLanguage("How can I report a missing person?"), "en");
  assert.equal(isUrgentMissingScenario("मेरा बच्चा अभी लापता हो गया है तुरंत मदद करें"), true);

  const hiChat = await req("/api/chat", {
    method: "POST",
    payload: { message: "मेरा बच्चा अभी लापता हो गया है, रिपोर्ट कैसे करें?", language: "hi" }
  });
  assert.equal(hiChat.response.status, 200);
  assert.equal(hiChat.result.language, "hi");
  assert.equal(hiChat.result.urgent, true);
  assert.match(hiChat.result.reply, /112/);

  for (const staticPath of [
    "/manifest.webmanifest",
    "/sw.js",
    "/icons/icon-192.svg",
    "/icons/icon-512.svg",
    "/js/map.js",
    "/js/pwa.js"
  ]) {
    const res = await req(staticPath);
    assert.equal(res.response.status, 200, `Expected 200 for ${staticPath}`);
  }
  const swText = (await req("/sw.js")).result.raw;
  assert.ok(swText.includes('url.pathname.startsWith("/api/")'));
});

test("Investigation Analytics Tab: station isolation, SP system-wide command scope, and tab markup", async () => {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = hashPasswordSync("SpAdmin@2026!", salt);
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO police_officers
      (id, police_id, name, email, phone, station, officer_role, password_salt, password_hash,
       active, email_verified, phone_verified, email_verified_at, phone_verified_at,
       two_factor_enabled, two_factor_channel, account_approval_status, approved_at, created_at)
    VALUES
      ('sp-admin-1', 'KA-SP-001', 'Superintendent Rao', 'sp.admin@example.com', '+919000000999',
       'District SP Command', 'admin', ?, ?, 1, 1, 1, ?, ?, 1, 'email', 'approved', ?, ?)
  `).run(salt, hash, now, now, now, now);

  const citizenCookie = await loginCitizen("stageb@example.com", "StageB@2026!");
  const police02Cookie = await loginPolice({ policeId: "FH-POLICE-02", email: "police02@example.com", password: "police02" });
  const spCookie = await loginPolice({ policeId: "KA-SP-001", email: "sp.admin@example.com", password: "SpAdmin@2026!" });

  const station2Case = await req("/api/cases", {
    method: "POST",
    cookie: citizenCookie,
    payload: {
      name: "Shivamogga Case Person",
      age: "34",
      gender: "Male",
      date: "2026-12-10",
      time: "09:30",
      location: "Kuvempu Nagar, Shivamogga",
      district: "Shivamogga",
      city: "Shivamogga",
      circumstances: "Disappeared after morning bus stop.",
      photo: VALID_PNG
    }
  });
  assert.equal(station2Case.response.status, 201);
  const st2CaseId = station2Case.result.caseId;
  assert.equal((await req(`/api/cases/${st2CaseId}/verify`, { method: "POST", cookie: police02Cookie, payload: {} })).response.status, 200);

  // Ordinary officer sees strictly their authorized station scope (never Station 01)
  const station02Analytics = await req("/api/police/analytics", { cookie: police02Cookie });
  assert.equal(station02Analytics.response.status, 200);
  assert.equal(station02Analytics.result.analytics.scope, "station_scoped");
  const st2Names = station02Analytics.result.analytics.stationStats.map(s => s.station);
  assert.ok(st2Names.includes("Demo Police Station 02"));
  assert.equal(st2Names.includes("Demo Police Station 01"), false);

  // SP administrator views system-wide command analytics comparing multiple stations
  const spAnalytics = await req("/api/police/analytics", { cookie: spCookie });
  assert.equal(spAnalytics.response.status, 200);
  assert.equal(spAnalytics.result.analytics.scope, "system_wide");
  const spStationNames = spAnalytics.result.analytics.stationStats.map(s => s.station);
  assert.ok(spStationNames.includes("Demo Police Station 01"));
  assert.ok(spStationNames.includes("Demo Police Station 02"));
  assert.ok(spAnalytics.result.analytics.summary.totalCases >= 3);

  // Unauthorized roles remain blocked
  assert.equal((await req("/api/police/analytics", { cookie: citizenCookie })).response.status, 403);
  assert.equal((await req("/api/police/analytics")).response.status, 401);

  // Frontend shells dedicate heading, all 8 stats & analytics strictly inside Investigation Analytics tab
  const html = (await req("/index.html")).result.raw;
  const policeJs = (await req("/js/police.js")).result.raw;
  assert.ok(html.includes('data-tab="analytics"'));
  assert.ok(html.includes("openPoliceTabFromManage('analytics')"));
  assert.equal(html.includes("Police Administration Dashboard"), false);
  assert.equal(html.includes('id="policeMetrics"'), false);
  assert.equal(html.includes('id="policeAnalyticsHeader"'), false);
  assert.equal(html.includes('<div id="policeAnalytics"'), false);
  assert.equal((policeJs.match(/Police Administration Dashboard/g) || []).length, 1);
  assert.equal((policeJs.match(/id="policeMetrics"/g) || []).length, 1);
  assert.equal((policeJs.match(/id="policeAnalytics"/g) || []).length, 1);
  for (const label of [
    "Total Cases",
    "Active Cases",
    "Pending Verification",
    "Person Found",
    "Closed Cases",
    "Open Found Reports",
    "Open Sighting Tips",
    "Average Close Time",
    "INVESTIGATION ANALYTICS",
    "STATION BREAKDOWN &amp; COMMAND"
  ]) {
    assert.ok(policeJs.includes(`>${label}<`), `Expected "${label}" inside analytics tab`);
  }
  assert.ok(policeJs.includes('targetTab === "analytics"'));
  assert.ok(policeJs.includes("renderPoliceAnalyticsTab"));

  const statusCss = (await req("/case-status.css")).result.raw;
  assert.ok(statusCss.includes("overflow-y: auto;"));
  assert.ok(statusCss.includes("overflow-x: hidden;"));
  assert.ok(statusCss.includes("overscroll-behavior: contain;"));
  assert.ok(statusCss.includes("scrollbar-width: thin;"));
});
