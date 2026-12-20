const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { buildServer, initializeDatabase } = require("../server");

let db;
let server;
let baseUrl;
let temporaryDirectory;
const sentEmails = [];
const sentSms = [];

before(async () => {
  temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "findhope-case-test-"));
  db = await initializeDatabase(
    path.join(temporaryDirectory, "cases.sqlite"),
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
  if (server) await new Promise(resolve => server.close(resolve));
  if (db) db.close();
  if (temporaryDirectory) await fs.rm(temporaryDirectory, { recursive: true, force: true });
});

async function request(pathname, { method = "GET", payload, cookie } = {}) {
  const headers = { Origin: baseUrl };
  if (payload !== undefined) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload)
  });
  let result = {};
  if (response.status !== 204) result = await response.json();
  return {
    response,
    result,
    cookie: response.headers.get("set-cookie")?.split(";")[0] || cookie
  };
}

async function login(payload, role = "citizen") {
  const result = await request(`/api/${role === "police" ? "police" : "citizens"}/login`, {
    method: "POST",
    payload
  });
  assert.equal(result.response.status, 200, result.result.error);
  if (result.result.requiresTwoFactor) {
    const mail = [...sentEmails].reverse().find(m => m.to === payload.email && m.payload?.code);
    assert.ok(mail, "Expected 2FA email OTP");
    const verified = await request("/api/auth/verify-2fa", {
      method: "POST",
      payload: { challengeId: result.result.challengeId, code: mail.payload.code }
    });
    assert.equal(verified.response.status, 200);
    assert.ok(verified.cookie);
    return verified.cookie;
  }
  assert.ok(result.cookie);
  return result.cookie;
}

test("citizen cases are private; police status updates create history and notifications", { timeout: 30000 }, async () => {
  const citizenCookie = await login({ email: "citizen@example.com", password: "citizen123" });
  const unauthenticated = await request("/api/cases");
  assert.equal(unauthenticated.response.status, 401);

  const unauthenticatedSubmission = await request("/api/cases", {
    method: "POST",
    payload: { name: "Unauthenticated", age: "30" }
  });
  assert.equal(unauthenticatedSubmission.response.status, 401);

  const invalidAge = await request("/api/cases", {
    method: "POST",
    cookie: citizenCookie,
    payload: { name: "Invalid Age", age: "121" }
  });
  assert.equal(invalidAge.response.status, 400);

  const submitted = await request("/api/cases", {
    method: "POST",
    cookie: citizenCookie,
    payload: {
      name: "Test Missing Person",
      age: "27",
      gender: "Female",
      height: "165",
      weight: "55",
      build: "Medium",
      marks: "None",
      languages: "English",
      photo: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2cAAAAASUVORK5CYII=",
      date: "2026-11-24",
      time: "09:30",
      location: "Test location",
      clothing: "Blue jacket",
      belongings: "",
      circumstances: "",
      relation: "Family member",
      station: "",
      complaint: "",
      policeNotes: "Private test note"
    }
  });
  assert.equal(submitted.response.status, 201, submitted.result.error);
  const caseId = submitted.result.caseId;
  assert.match(caseId, /^FH-\d{4}-\d{3}$/);

  const citizenCases = await request(`/api/cases?caseId=${caseId}`, { cookie: citizenCookie });
  assert.equal(citizenCases.result.cases.length, 1);
  assert.equal(citizenCases.result.cases[0].currentStatus, "Report Submitted");
  assert.equal(citizenCases.result.cases[0].history.length, 1);

  const publicBeforeVerification = await request("/api/public/reports");
  assert.equal(publicBeforeVerification.result.reports.length, 0);

  const secondCitizenRegistration = await request("/api/citizens/register", {
    method: "POST",
    payload: {
      name: "Second Test Citizen",
      email: "second-case-test@example.com",
      phone: "+919876543210",
      password: "SecondTest@123!",
      confirmPassword: "SecondTest@123!",
      acceptTerms: true
    }
  });
  assert.equal(secondCitizenRegistration.response.status, 201);
  const regEmailOtp = [...sentEmails].reverse().find(m => m.to === "second-case-test@example.com" && m.type === "email_otp").payload.code;
  const regSmsOtp = [...sentSms].reverse().find(m => m.to === "+919876543210" && m.type === "mobile_otp").payload.code;
  assert.equal((await request("/api/auth/otp/verify", {
    method: "POST",
    payload: { role: "citizen", email: "second-case-test@example.com", purpose: "verify_email", code: regEmailOtp }
  })).response.status, 200);
  assert.equal((await request("/api/auth/otp/verify", {
    method: "POST",
    payload: { role: "citizen", email: "second-case-test@example.com", purpose: "verify_phone", code: regSmsOtp }
  })).response.status, 200);

  const secondCitizenCookie = await login({ email: "second-case-test@example.com", password: "SecondTest@123!" });
  const otherCitizenCases = await request("/api/cases", { cookie: secondCitizenCookie });
  assert.equal(otherCitizenCases.result.cases.length, 0);

  const citizenCannotUpdate = await request(`/api/cases/${caseId}/status`, {
    method: "POST",
    cookie: citizenCookie,
    payload: { status: "FIR Registered", remarks: "Should not be accepted" }
  });
  assert.equal(citizenCannotUpdate.response.status, 403);

  const policeCookie = await login({
    email: "police01@example.com",
    policeId: "FH-POLICE-01",
    password: "police01"
  }, "police");
  const policeSearch = await request("/api/cases?q=Test%20Missing", { cookie: policeCookie });
  assert.equal(policeSearch.result.cases[0].caseId, caseId);

  const verified = await request(`/api/cases/${caseId}/verify`, {
    method: "POST",
    cookie: policeCookie,
    payload: {}
  });
  assert.equal(verified.response.status, 200);
  assert.equal(verified.result.case.currentStatus, "Under Verification");
  assert.equal(verified.result.case.assignedOfficer.policeId, "FH-POLICE-01");

  const publicAfterVerification = await request("/api/public/reports");
  assert.equal(publicAfterVerification.result.reports.length, 1);
  assert.equal(publicAfterVerification.result.reports[0].caseId, caseId);
  assert.equal("reporterEmail" in publicAfterVerification.result.reports[0], false);

  const update = await request(`/api/cases/${caseId}/status`, {
    method: "POST",
    cookie: policeCookie,
    payload: { status: "FIR Registered", remarks: "FIR recorded at the assigned station." }
  });
  assert.equal(update.response.status, 200);
  assert.equal(update.result.case.currentStatus, "FIR Registered");

  const tracked = await request(`/api/cases?caseId=${caseId}`, { cookie: citizenCookie });
  assert.deepEqual(tracked.result.cases[0].history.map(entry => entry.status), [
    "Report Submitted",
    "Under Verification",
    "FIR Registered"
  ]);
  assert.equal(tracked.result.cases[0].history[2].remarks, "FIR recorded at the assigned station.");
  assert.equal(tracked.result.cases[0].currentRemarks, "FIR recorded at the assigned station.");
  assert.equal(tracked.result.cases[0].assignedStation, "Demo Police Station 01");

  const notifications = await request("/api/notifications", { cookie: citizenCookie });
  assert.equal(notifications.result.notifications.length, 3);
  assert.match(notifications.result.notifications[0].message, /FIR Registered/);

  const invalidStatus = await request(`/api/cases/${caseId}/status`, {
    method: "POST",
    cookie: policeCookie,
    payload: { status: "Not a valid status", remarks: "" }
  });
  assert.equal(invalidStatus.response.status, 400);

  const prematureClosure = await request(`/api/cases/${caseId}/status`, {
    method: "POST",
    cookie: policeCookie,
    payload: { status: "Case Closed", remarks: "Premature closure" }
  });
  assert.equal(prematureClosure.response.status, 409);

  const found = await request(`/api/cases/${caseId}/status`, {
    method: "POST",
    cookie: policeCookie,
    payload: { status: "Person Found", remarks: "Internal police review only." }
  });
  assert.equal(found.response.status, 200);
  assert.equal(found.result.case.currentStatus, "Person Found");

  const citizenAfterFound = await request(`/api/cases?caseId=${caseId}`, { cookie: citizenCookie });
  assert.equal(citizenAfterFound.result.cases[0].currentStatus, "Person Found");
  assert.equal(citizenAfterFound.result.cases[0].history.some(entry => entry.status === "Person Found"), true);
  const publicAfterFound = await request("/api/public/reports");
  assert.equal(publicAfterFound.result.reports.length, 0);

  const foundClosureWithoutRemarks = await request(`/api/cases/${caseId}/status`, {
    method: "POST",
    cookie: policeCookie,
    payload: { status: "Case Closed", remarks: "" }
  });
  assert.equal(foundClosureWithoutRemarks.response.status, 400);

  const closed = await request(`/api/cases/${caseId}/status`, {
    method: "POST",
    cookie: policeCookie,
    payload: { status: "Case Closed", remarks: "Closure approved after police review." }
  });
  assert.equal(closed.response.status, 200);
  assert.equal(closed.result.case.currentStatus, "Case Closed");

  const citizenAfterClosure = await request(`/api/cases?caseId=${caseId}`, { cookie: citizenCookie });
  assert.equal(citizenAfterClosure.result.cases[0].currentStatus, "Case Closed");
  assert.equal(citizenAfterClosure.result.cases[0].history.some(entry => entry.status === "Case Closed"), true);
  assert.equal(citizenAfterClosure.result.cases[0].currentRemarks, "Closure approved after police review.");
  const otherCitizenAfterClosure = await request(`/api/cases/${caseId}`, { cookie: secondCitizenCookie });
  assert.equal(otherCitizenAfterClosure.response.status, 404);
  const publicAfterClosure = await request("/api/public/reports");
  assert.equal(publicAfterClosure.result.reports.length, 0);
  const publicClosedArchive = await request("/api/public/closed-reports");
  assert.equal(publicClosedArchive.response.status, 401);
  const closedArchive = await request(`/api/cases?status=Case%20Closed`, { cookie: policeCookie });
  assert.equal(closedArchive.result.cases.length, 1);
  assert.equal(closedArchive.result.cases[0].caseId, caseId);
  assert.equal(closedArchive.result.cases[0].currentStatus, "Case Closed");
  assert.equal("reporterPhone" in closedArchive.result.cases[0], true);
  const finalNotifications = await request("/api/notifications", { cookie: citizenCookie });
  assert.equal(finalNotifications.result.notifications.some(item => item.status === "Person Found"), true);
  assert.equal(finalNotifications.result.notifications.some(item => item.status === "Case Closed"), true);

  const policeArchive = await request(`/api/cases?status=Case%20Closed`, { cookie: policeCookie });
  assert.equal(policeArchive.result.cases[0].caseId, caseId);
  assert.equal(policeArchive.result.cases[0].currentStatus, "Case Closed");
  assert.equal(policeArchive.result.cases[0].history.some(entry => entry.status === "Person Found"), true);
});
