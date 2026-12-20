const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { buildServer, initializeDatabase } = require("../server");

const VALID_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2cAAAAASUVORK5CYII=";
const TINY_PNG = VALID_PNG;

let temporaryDir;
let db;
let server;
let baseUrl;
const sentEmails = [];
const sentSms = [];

before(async () => {
  temporaryDir = await fs.mkdtemp(path.join(os.tmpdir(), "findhope-intel-test-"));
  process.env.EVIDENCE_DIR = path.join(temporaryDir, "evidence");
  db = await initializeDatabase(path.join(temporaryDir, "findhope.sqlite"), path.join(temporaryDir, "none.json"), { seedDemo: true, spInitialPassword: "SpTestPassword@2026!" });
  server = buildServer(db, {
    emailTransport: async msg => { sentEmails.push(msg); return { ok: true, provider: "mock" }; },
    smsTransport: async msg => { sentSms.push(msg); return { ok: true, provider: "mock" }; },
    aiClient: {
      generate: async ({ systemPrompt }) => {
        if (systemPrompt.includes("Verified Investigation Data")) {
          return { text: "VERIFIED FACTS SUMMARY: Chronological timeline intact.\n\nAI SUGGESTIONS: Follow up child vulnerability flags.", provider: "mock-gemini", model: "mock-flash" };
        }
        if (systemPrompt.includes("Sightings JSON")) {
          return { text: "Chronological summary of verified sighting tips prepared for officer review.", provider: "mock-gemini", model: "mock-flash" };
        }
        return { text: "Advisory officer follow-up suggestions based on station database records.", provider: "mock-gemini", model: "mock-flash" };
      },
      scanDocument: async () => ({
        rawText: "Name: Kavya Gowda\nAge: 22\nLocation: Shivamogga",
        suggestedFields: { name: "Kavya Gowda", age: 22, gender: "Female", location: "Shivamogga" }
      }),
      translate: async ({ text, targetLanguage }) => ({
        translatedText: `[${targetLanguage.toUpperCase()}] ${text}`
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

async function req(route, { method = "GET", cookie = "", payload, base = baseUrl } = {}) {
  const headers = { Origin: base };
  if (cookie) headers.Cookie = cookie;
  if (payload !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${route}`, {
    method,
    headers,
    body: payload !== undefined ? JSON.stringify(payload) : undefined
  });
  const ct = response.headers.get("content-type") || "";
  let result;
  if (ct.includes("application/pdf")) {
    const ab = await response.arrayBuffer();
    result = Buffer.from(ab);
  } else {
    const textBody = await response.text();
    try { result = JSON.parse(textBody); } catch { result = { raw: textBody }; }
  }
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
  const target = String(email || "").toLowerCase();
  for (let i = sentEmails.length - 1; i >= 0; i -= 1) {
    if (String(sentEmails[i].to || "").toLowerCase() === target) {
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
  const code = latestEmailOtp(creds.email);
  const p2 = await req("/api/auth/verify-2fa", { method: "POST", payload: { challengeId: p1.result.challengeId, code } });
  assert.equal(p2.response.status, 200);
  return p2.cookie;
}

test("AI Copilot, Pattern Analysis, Case Quality Checker, EN/KN Smart Search, Sighting Analysis, Delay Monitoring & 6-Type PDF Report Generator", async () => {
  const citCookie = await loginCitizen("citizen@example.com", "citizen123");
  const police01Cookie = await loginPolice({ email: "police01@example.com", policeId: "FH-POLICE-01", password: "police01" });
  const police02Cookie = await loginPolice({ email: "police02@example.com", policeId: "FH-POLICE-02", password: "police02" });

  // Register a non-supervisor constable at Demo Police Station 01 (enters Pending Approval immediately)
  const regOfficer = await req("/api/police/register", {
    method: "POST",
    payload: {
      name: "Constable Arjun",
      designation: "Police Constable",
      email: "arjun.station01@police.gov.in",
      phone: "+919855500001",
      station: "Demo Police Station 01",
      policeId: "KA-ST01-55",
      password: "OfficerPass@2026!",
      confirmPassword: "OfficerPass@2026!",
      acceptTerms: true
    }
  });
  assert.equal(regOfficer.response.status, 201);
  assert.equal(regOfficer.result.accountApprovalStatus, "pending_approval");
  const arjunRow = db.prepare("SELECT id FROM police_officers WHERE police_id = 'KA-ST01-55'").get();
  assert.equal((await req(`/api/police/approvals/${arjunRow.id}/decision`, { method: "POST", cookie: police01Cookie, payload: { decision: "approve" } })).response.status, 403);
  const spLogin1 = await req("/api/sp/login", { method: "POST", payload: { email: "spfindhope@gmail.com", spId: "SP-POLICE-01", password: "SpTestPassword@2026!" } });
  assert.equal(spLogin1.response.status, 200);
  const spVerify = await req("/api/auth/verify-2fa", { method: "POST", payload: { challengeId: spLogin1.result.challengeId, code: latestEmailOtp("spfindhope@gmail.com") } });
  assert.equal(spVerify.response.status, 200);
  assert.equal((await req(`/api/police/approvals/${arjunRow.id}/decision`, { method: "POST", cookie: spVerify.cookie, payload: { decision: "approve" } })).response.status, 200);
  const arjunCookie = await loginPolice({ email: "arjun.station01@police.gov.in", policeId: "KA-ST01-55", password: "OfficerPass@2026!" });

  // Citizen Pre-Submit Case Quality Checker: catches missing fields, future date, age inconsistency, small unreadable image, NEVER blocks submission
  const futureYear = new Date(Date.now() + 86400 * 365 * 1000).toISOString().slice(0, 10);
  const badDraftQuality = await req("/api/cases/quality-check", {
    method: "POST",
    cookie: citCookie,
    payload: {
      name: "A",
      age: 7,
      date: futureYear,
      location: "Bus",
      circumstances: "Elderly senior citizen needing dementia check",
      photo: TINY_PNG
    }
  });
  assert.equal(badDraftQuality.response.status, 200);
  assert.equal(badDraftQuality.result.quality.canSubmitDespiteWarnings, true);
  const categories = badDraftQuality.result.quality.issues.map(i => i.category);
  assert.ok(categories.includes("missing_mandatory"));
  assert.ok(categories.includes("invalid_date"));
  assert.ok(categories.includes("inconsistent_age"));
  assert.ok(categories.includes("unreadable_document"));

  // Create verified missing child report in Shivamogga this month
  const todayDate = new Date().toISOString().slice(0, 10);
  const createdCase = await req("/api/cases", {
    method: "POST",
    cookie: citCookie,
    payload: {
      name: "Ananya Shetty",
      age: "10",
      gender: "Female",
      date: todayDate,
      time: "14:20",
      location: "Shivamogga KSRTC Bus Stand",
      district: "Shivamogga",
      city: "Shivamogga",
      clothing: "Green school uniform and blue bag",
      circumstances: "Child needs daily asthma insulin inhaler medication near flood relief checkpoint.",
      disasterMode: true,
      disasterEvent: "Malnad Monsoon Alert 2026",
      photo: VALID_PNG
    }
  });
  assert.equal(createdCase.response.status, 201);
  const caseId = createdCase.result.caseId;

  // Citizen owns caseId quality check; other unauthenticated calls rejected
  assert.equal((await req(`/api/cases/${caseId}/quality`)).response.status, 401);
  const ownQuality = await req(`/api/cases/${caseId}/quality`, { cookie: citCookie });
  assert.equal(ownQuality.response.status, 200);
  assert.equal(ownQuality.result.quality.caseId, caseId);

  // Verify & bind to Demo Police Station 01
  await req(`/api/cases/${caseId}/verify`, { method: "POST", cookie: police01Cookie, payload: {} });

  // Submit 2 sighting tips with close locations & a geographical/time inconsistency for AI Sighting Analysis
  await req(`/api/public/reports/${caseId}/tips`, {
    method: "POST",
    payload: {
      sightingLocation: "Shivamogga Bus Stand Gate 2",
      district: "Shivamogga",
      latitude: 13.9299,
      longitude: 75.5681,
      sightingDateTime: `${todayDate}T15:00`,
      description: "Seen near Shivamogga Bus Stand exit carrying blue backpack around 15:00."
    }
  });
  await req(`/api/public/reports/${caseId}/tips`, {
    method: "POST",
    payload: {
      sightingLocation: "Bengaluru Majestic Station",
      district: "Bengaluru",
      latitude: 12.9767,
      longitude: 77.5713,
      sightingDateTime: `${todayDate}T17:00`,
      description: "Spotted outside platform."
    }
  });

  // AI Investigation Copilot: Chronological timeline, sightings summary, evidence metadata, suggested questions
  const copilot = await req(`/api/police/cases/${caseId}/ai-assistant`, { method: "POST", cookie: police01Cookie, payload: {} });
  assert.equal(copilot.response.status, 200);
  assert.ok(copilot.result.brief.chronologicalEvents.length >= 2);
  assert.equal(copilot.result.brief.sightingsSummary.total, 2);
  assert.ok(Array.isArray(copilot.result.brief.suggestedQuestions));
  assert.ok(copilot.result.brief.risk.riskScore >= 60);

  // AI-Assisted Sighting Analysis: detects 2 sightings, incomplete flags, geographic displacement conflict, NEVER auto-concludes same person
  const sightingAnalysis = await req(`/api/police/cases/${caseId}/sightings/analysis`, { method: "POST", cookie: police01Cookie, payload: {} });
  assert.equal(sightingAnalysis.response.status, 200);
  assert.equal(sightingAnalysis.result.analysis.totalSightings, 2);
  assert.ok(sightingAnalysis.result.analysis.inconsistencies.some(i => i.type === "rapid_geographic_displacement"));
  assert.match(sightingAnalysis.result.analysis.safeguardNotice, /never concludes/i);
  assert.equal((await req(`/api/police/cases/${caseId}/sightings/analysis`, { cookie: police02Cookie })).response.status, 403);

  // Intelligent Case Pattern Analysis: date range, coverage metadata, non-prediction disclaimer, station isolation
  const patternsRes = await req("/api/police/patterns", { cookie: police01Cookie });
  assert.equal(patternsRes.response.status, 200);
  assert.ok(patternsRes.result.patterns.coverage.totalCasesAnalyzed >= 1);
  assert.ok(patternsRes.result.patterns.coverage.dateRange.earliestCaseAt);
  assert.match(patternsRes.result.patterns.coverage.disclaimer, /do NOT predict/i);
  const patternsP2 = await req("/api/police/patterns", { cookie: police02Cookie });
  assert.equal(patternsP2.result.patterns.locationPatterns.some(l => l.location === "Shivamogga"), false);

  // Smart Case Search in English AND Kannada + authorization scope checks
  const enSearch = await req("/api/search/smart", { method: "POST", payload: { query: "Find cases reported in Shivamogga this month" } });
  assert.equal(enSearch.response.status, 200);
  assert.ok(enSearch.result.results.some(r => r.caseId === caseId));

  const knSearch = await req("/api/search/smart", { method: "POST", payload: { query: "ಶಿವಮೊಗ್ಗ ಕೇಸ್‌ಗಳು ಈ ತಿಂಗಳು" } });
  assert.equal(knSearch.response.status, 200);
  assert.ok(knSearch.result.results.some(r => r.caseId === caseId));

  // Public cannot run task filter search
  const taskDeniedPublic = await req("/api/search/smart", { method: "POST", payload: { query: "Find cases with pending investigation tasks" } });
  assert.equal(taskDeniedPublic.response.status, 200);
  assert.equal(taskDeniedPublic.result.results.length, 0);
  assert.equal(taskDeniedPublic.result.scope, "restricted_police_only");

  // Investigation Delay Monitoring: create overdue task + backdate case update to simulate stale case -> Supervisor notify & review
  const pastDue = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
  const taskRes = await req("/api/police/tasks", {
    method: "POST",
    cookie: police01Cookie,
    payload: { caseId, assignedToOfficerId: arjunRow.id, title: "Check Shivamogga CCTV feeds", priority: "Urgent", dueAt: pastDue }
  });
  assert.equal(taskRes.response.status, 201);
  const taskId = taskRes.result.task.taskId;

  // Police task search works for authorized Station 01 police, denied to Station 02
  const p1TaskSearch = await req("/api/search/smart", { method: "POST", cookie: police01Cookie, payload: { query: "Find cases with pending investigation tasks" } });
  assert.ok(p1TaskSearch.result.results.some(r => r.caseId === caseId));
  const p2TaskSearch = await req("/api/search/smart", { method: "POST", cookie: police02Cookie, payload: { query: "Find cases with pending investigation tasks" } });
  assert.equal(p2TaskSearch.result.results.some(r => r.caseId === caseId), false);

  const staleTs = new Date(Date.now() - 72 * 3600 * 1000).toISOString();
  db.prepare("UPDATE cases SET updated_at = ? WHERE case_id = ?").run(staleTs, caseId);

  const delayRes = await req("/api/police/delays?staleHours=48", { cookie: police01Cookie });
  assert.equal(delayRes.response.status, 200);
  assert.ok(delayRes.result.delays.staleCases.some(s => s.caseId === caseId));
  assert.ok(delayRes.result.delays.overdueTasks.some(t => t.taskId === taskId));

  // Non-supervisor officer CANNOT trigger supervisor notify or mark delay alert reviewed (403)
  assert.equal((await req("/api/police/delays/notify", { method: "POST", cookie: arjunCookie, payload: {} })).response.status, 403);
  assert.equal((await req("/api/police/delays/review", { method: "POST", cookie: arjunCookie, payload: { alertKey: `stale_case:${caseId}`, notes: "No" } })).response.status, 403);

  const supNotify = await req("/api/police/delays/notify", { method: "POST", cookie: police01Cookie, payload: {} });
  assert.equal(supNotify.response.status, 200);
  assert.ok(supNotify.result.notificationsSent >= 2);

  const supReview = await req("/api/police/delays/review", {
    method: "POST",
    cookie: police01Cookie,
    payload: { alertKey: `stale_case:${caseId}`, notes: "Officer assigned to verify bus terminal logs." }
  });
  assert.equal(supReview.response.status, 200);
  const afterDelayRes = await req("/api/police/delays?staleHours=48", { cookie: police01Cookie });
  assert.equal(afterDelayRes.result.delays.staleCases.find(s => s.caseId === caseId).reviewed, true);

  // AI Report Generator: generate, edit, approve, export valid %PDF-1.4, and enforce cross-station 403
  for (const reportType of ["case_summary", "investigation_progress", "sighting_report", "evidence_activity", "monthly_station", "investigation_completion"]) {
    const gen = await req("/api/police/reports", {
      method: "POST",
      cookie: police01Cookie,
      payload: { reportType, caseId, month: todayDate.slice(0, 7) }
    });
    assert.equal(gen.response.status, 201, `Expected 201 for ${reportType}`);
    assert.ok(gen.result.report.content.includes("SECTION A: VERIFIED FACTS"));
    assert.ok(gen.result.report.content.includes("SECTION B: AI-GENERATED SUGGESTIONS"));

    if (reportType === "case_summary") {
      const code = gen.result.report.reportCode;
      assert.equal((await req(`/api/police/reports/${code}`, { cookie: police02Cookie })).response.status, 403);

      const edited = await req(`/api/police/reports/${code}/edit`, {
        method: "POST",
        cookie: police01Cookie,
        payload: { content: `${gen.result.report.content}\nOfficer Add-on: Verified guardian interview.` }
      });
      assert.equal(edited.response.status, 200);
      assert.equal(edited.result.report.status, "edited");

      const approved = await req(`/api/police/reports/${code}/approve`, {
        method: "POST",
        cookie: police01Cookie,
        payload: { approvalNotes: "Approved by Station 01 Commander." }
      });
      assert.equal(approved.response.status, 200);
      assert.equal(approved.result.report.status, "approved");

      const pdfRes = await req(`/api/police/reports/${code}/pdf`, { cookie: police01Cookie });
      assert.equal(pdfRes.response.status, 200);
      assert.ok(pdfRes.response.headers.get("content-type").includes("application/pdf"));
      assert.ok(pdfRes.result.subarray(0, 8).toString("latin1").startsWith("%PDF-1.4"));
    }
  }

  // Inline OCR check
  const scanRes = await req("/api/documents/scan", {
    method: "POST",
    cookie: citCookie,
    payload: { rawText: "Name: Kavya Test Age: 24 District: Shivamogga Location: Shivamogga Bus Stand" }
  });
  assert.equal(scanRes.response.status, 200);
  assert.equal(scanRes.result.suggestedFields.name, "Kavya Test");
  assert.equal(scanRes.result.suggestedFields.district, "Shivamogga");
});

test("Demo OTP Verification System (DEMO_MODE=true vs false) & Removal of QR, Family, and Volunteer routes", async () => {
  // Boot dedicated server in DEMO_MODE=true WITHOUT any email or SMS providers!
  const demoServer = buildServer(db, { demoMode: true });
  await new Promise(resolve => demoServer.listen(0, "127.0.0.1", resolve));
  const demoUrl = `http://127.0.0.1:${demoServer.address().port}`;
  try {
    const reg = await req("/api/citizens/register", {
      base: demoUrl,
      method: "POST",
      payload: {
        name: "Demo OTP Citizen",
        email: "demo.otp.user@example.com",
        phone: "9866611122",
        password: "DemoOtp@2026!",
        confirmPassword: "DemoOtp@2026!",
        acceptTerms: true
      }
    });
    assert.equal(reg.response.status, 201);
    assert.equal(reg.result.demoMode, true);
    assert.equal(reg.result.demoLabel, "DEMO OTP – Development Mode");
    assert.match(reg.result.demoEmailOtp, /^\d{6}$/);
    assert.match(reg.result.demoSmsOtp, /^\d{6}$/);
    assert.equal(reg.result.resendAfterSeconds, 30);

    // 30-second cooldown enforced on immediate resend
    const earlyResend = await req("/api/auth/otp/resend", {
      base: demoUrl,
      method: "POST",
      payload: { role: "citizen", email: "demo.otp.user@example.com", purpose: "verify_email" }
    });
    assert.equal(earlyResend.response.status, 429);

    // Verify dynamic Demo OTPs activate account and reject reuse
    assert.equal((await req("/api/auth/otp/verify", {
      base: demoUrl,
      method: "POST",
      payload: { role: "citizen", email: "demo.otp.user@example.com", purpose: "verify_email", challengeId: reg.result.emailChallengeId, code: reg.result.demoEmailOtp }
    })).response.status, 200);

    const activate = await req("/api/auth/otp/verify", {
      base: demoUrl,
      method: "POST",
      payload: { role: "citizen", email: "demo.otp.user@example.com", purpose: "verify_phone", challengeId: reg.result.smsChallengeId, code: reg.result.demoSmsOtp }
    });
    assert.equal(activate.response.status, 200);
    assert.equal(activate.result.accountActivated, true);

    // Stored OTP hash in DB is NOT equal to plaintext Demo OTP
    const hashRow = db.prepare("SELECT code_hash FROM otp_challenges WHERE id = ?").get(reg.result.emailChallengeId);
    assert.ok(hashRow && hashRow.code_hash !== reg.result.demoEmailOtp);

    // Reuse fails
    assert.equal((await req("/api/auth/otp/verify", {
      base: demoUrl,
      method: "POST",
      payload: { role: "citizen", email: "demo.otp.user@example.com", purpose: "verify_phone", challengeId: reg.result.smsChallengeId, code: reg.result.demoSmsOtp }
    })).response.status, 401);

    // Police login -> Demo 2FA OTP works dynamically & differs (not hardcoded 123456)
    const p1 = await req("/api/police/login", {
      base: demoUrl,
      method: "POST",
      payload: { email: "police01@example.com", policeId: "FH-POLICE-01", password: "police01" }
    });
    assert.equal(p1.response.status, 200);
    assert.equal(p1.result.demoMode, true);
    assert.match(p1.result.demoOtp, /^\d{6}$/);
    assert.ok(new Set([reg.result.demoEmailOtp, reg.result.demoSmsOtp, p1.result.demoOtp]).size >= 2);

    // 5 incorrect guesses lock out Demo 2FA OTP
    const badCode = p1.result.demoOtp === "000000" ? "111111" : "000000";
    for (let i = 1; i <= 4; i += 1) {
      assert.equal((await req("/api/auth/verify-2fa", { base: demoUrl, method: "POST", payload: { challengeId: p1.result.challengeId, code: badCode } })).response.status, 401);
    }
    assert.equal((await req("/api/auth/verify-2fa", { base: demoUrl, method: "POST", payload: { challengeId: p1.result.challengeId, code: badCode } })).response.status, 429);

    // Request fresh 2FA Demo OTP cleanly after cooldown or re-login (old locked challenge stays rejected)
    assert.equal((await req("/api/auth/verify-2fa", { base: demoUrl, method: "POST", payload: { challengeId: p1.result.challengeId, code: p1.result.demoOtp } })).response.status, 401);
    const p1Fresh = await req("/api/police/login", {
      base: demoUrl,
      method: "POST",
      payload: { email: "police01@example.com", policeId: "FH-POLICE-01", password: "police01" }
    });
    assert.equal(p1Fresh.response.status, 200);

    const p2 = await req("/api/auth/verify-2fa", {
      base: demoUrl,
      method: "POST",
      payload: { challengeId: p1Fresh.result.challengeId, code: p1Fresh.result.demoOtp }
    });
    assert.equal(p2.response.status, 200);
    assert.equal(p2.result.user.role, "police");
    const policeCookie = p2.cookie;

    // Production mode (`demoMode: false`) NEVER exposes OTP in API response
    const p1Prod = await req("/api/police/login", {
      method: "POST",
      payload: { email: "police01@example.com", policeId: "FH-POLICE-01", password: "police01" }
    });
    assert.equal(p1Prod.response.status, 200);
    assert.equal("demoOtp" in p1Prod.result, false);
    assert.equal(Boolean(p1Prod.result.demoMode), false);

    // Confirm ALL QR, Family, and Volunteer endpoints return 404 when authenticated (and 401/404 unauthenticated)
    for (const removedRoute of [
      ["GET", "/api/cases/FH-2026-001/qr"],
      ["GET", "/api/public/posters/FH-2026-001"],
      ["POST", "/api/volunteers/register"],
      ["POST", "/api/volunteers/login"],
      ["GET", "/api/volunteer/profile"],
      ["GET", "/api/police/volunteers"],
      ["POST", "/api/family/register"],
      ["POST", "/api/family/login"],
      ["GET", "/api/family/cases"]
    ]) {
      const unauth = await req(removedRoute[1], { base: demoUrl, method: removedRoute[0], payload: removedRoute[0] === "POST" ? {} : undefined });
      assert.ok([401, 404].includes(unauth.response.status), `Unauth ${removedRoute[1]} returned ${unauth.response.status}`);
      const authed = await req(removedRoute[1], { base: demoUrl, method: removedRoute[0], cookie: policeCookie, payload: removedRoute[0] === "POST" ? {} : undefined });
      assert.equal(authed.response.status, 404, `Removed route ${removedRoute[1]} must return 404`);
    }
  } finally {
    await new Promise(resolve => demoServer.close(resolve));
  }
});
