const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { buildServer, initializeDatabase } = require("../server");
const { purgeExistingPoliceCredentials } = require("../src/services/accountSecurity");

const VALID_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2cAAAAASUVORK5CYII=";
const VALID_PDF = "data:application/pdf;base64," + Buffer.from("%PDF-1.4\n% FindHope SP Verification\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n").toString("base64");

let tempDir;
let db;
let server;
let baseUrl;
let sentEmails = [];
let sentSms = [];

function latestEmailOtp(email) {
  const match = [...sentEmails].reverse().find(m => m.to === email && m.payload?.code);
  return match ? match.payload.code : "";
}

function latestSmsOtp(phone) {
  const match = [...sentSms].reverse().find(m => m.to === phone && m.payload?.code);
  return match ? match.payload.code : "";
}

async function req(route, { method = "GET", cookie = "", payload } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (payload !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: payload !== undefined ? JSON.stringify(payload) : undefined
  });
  const setCookie = response.headers.get("set-cookie");
  const nextCookie = setCookie ? setCookie.split(";")[0] : "";
  const raw = await response.text();
  let result = raw;
  try {
    result = JSON.parse(raw);
  } catch {}
  return { response, result, cookie: nextCookie };
}

async function registerVerifiedCitizen({ name, email, phone, password }) {
  const reg = await req("/api/citizens/register", {
    method: "POST",
    payload: { name, email, phone, password, confirmPassword: password, acceptTerms: true }
  });
  assert.equal(reg.response.status, 201);
  await req("/api/auth/otp/verify", {
    method: "POST",
    payload: { role: "citizen", email, purpose: "verify_email", challengeId: reg.result.emailChallengeId, code: latestEmailOtp(email) }
  });
  await req("/api/auth/otp/verify", {
    method: "POST",
    payload: { role: "citizen", email, purpose: "verify_phone", challengeId: reg.result.smsChallengeId, code: latestSmsOtp(phone) }
  });
  const login = await req("/api/citizens/login", { method: "POST", payload: { email, password } });
  assert.equal(login.response.status, 200);
  return login.cookie;
}

async function registerPendingPolice({ name, designation = "Police Inspector", policeId, email, phone, station, password }) {
  const reg = await req("/api/police/register", {
    method: "POST",
    payload: { name, designation, email, phone, station, policeId, password, confirmPassword: password, acceptTerms: true }
  });
  assert.equal(reg.response.status, 201);
  assert.equal(reg.result.accountApprovalStatus, "pending_approval");
  assert.equal(reg.result.awaitingAdminApproval, true);
  assert.equal(
    reg.result.message,
    "Your police account registration has been submitted successfully. Please wait for approval from the Superintendent of Police."
  );
  return reg.result;
}

async function loginSpWith2fa({ email, spId, password }) {
  const step1 = await req("/api/sp/login", { method: "POST", payload: { email, spId, password } });
  assert.equal(step1.response.status, 200);
  assert.equal(step1.result.requiresTwoFactor, true);
  assert.equal(step1.result.role, "sp");
  const code = latestEmailOtp(email);
  const step2 = await req("/api/auth/verify-2fa", {
    method: "POST",
    payload: { challengeId: step1.result.challengeId, code }
  });
  assert.equal(step2.response.status, 200);
  return { cookie: step2.cookie, user: step2.result.user };
}

async function loginPoliceWith2fa({ identifier, email, policeId, password }) {
  const payload = identifier ? { identifier, password } : { email, policeId, password };
  const step1 = await req("/api/police/login", { method: "POST", payload });
  assert.equal(step1.response.status, 200);
  const code = latestEmailOtp(email);
  const step2 = await req("/api/auth/verify-2fa", {
    method: "POST",
    payload: { challengeId: step1.result.challengeId, code }
  });
  assert.equal(step2.response.status, 200);
  return { cookie: step2.cookie, user: step2.result.user };
}

test.before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "findhope-sp-test-"));
  const dbPath = path.join(tempDir, "findhope-fresh.sqlite");
  const noLegacyJson = path.join(tempDir, "missing.json");
  // Fresh production startup WITHOUT demo seeding
  db = await initializeDatabase(dbPath, noLegacyJson, { spInitialPassword: "InitialSp#2026!Secure" });
  server = buildServer(db, {
    emailTransport: async msg => { sentEmails.push(msg); return { ok: true, provider: "mock" }; },
    smsTransport: async msg => { sentSms.push(msg); return { ok: true, provider: "mock" }; }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
  if (db) db.close();
  if (tempDir) await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
});

test("Fresh start has 0 demo users/cases & only SP-POLICE-01; strict login isolation, SP approval, archiving & restore", async () => {
  // 1. Fresh-start database verification
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM citizens").get().c, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM police_officers").get().c, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM cases").get().c, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM found_reports").get().c, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log").get().c, 0);
  const spRows = db.prepare("SELECT * FROM sp_accounts").all();
  assert.equal(spRows.length, 1);
  assert.equal(spRows[0].sp_id, "SP-POLICE-01");
  assert.equal(spRows[0].name, "Nikhil");
  assert.equal(spRows[0].designation, "Superintendent of Police");
  assert.equal(spRows[0].email, "spfindhope@gmail.com");
  assert.equal(spRows[0].phone, "+919876543210");
  assert.equal(spRows[0].station, "JAYANAGAR");
  assert.equal(spRows[0].must_change_password, 1);

  const pubStats = await req("/api/public/stats");
  assert.equal(pubStats.response.status, 200);
  assert.equal(pubStats.result.stats.totalMissing, 0);
  assert.equal(pubStats.result.stats.activeMissing, 0);

  // 2. SP cannot accidentally log in via Police Officer Login; public registration cannot create SP
  const spWrongPortal = await req("/api/police/login", {
    method: "POST",
    payload: { email: "spfindhope@gmail.com", policeId: "SP-POLICE-01", password: "InitialSp#2026!Secure" }
  });
  assert.equal(spWrongPortal.response.status, 403);

  const badRegRole = await req("/api/citizens/register", {
    method: "POST",
    payload: {
      name: "Fake SP",
      email: "fakesp@example.com",
      phone: "9876500001",
      password: "FakeSpPassword@1!",
      confirmPassword: "FakeSpPassword@1!",
      role: "sp",
      acceptTerms: true
    }
  });
  // Citizen registration always creates citizen role only; never SP
  assert.equal(badRegRole.response.status, 201);
  assert.equal(badRegRole.result.role, "citizen");
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sp_accounts").get().c, 1);

  // 3. Initial SP logs in via /api/sp/login + mandatory 2FA, sees mustChangePassword, and updates initial password
  const spInitial = await loginSpWith2fa({
    email: "spfindhope@gmail.com",
    spId: "SP-POLICE-01",
    password: "InitialSp#2026!Secure"
  });
  assert.equal(spInitial.user.role, "sp");
  assert.equal(spInitial.user.spId, "SP-POLICE-01");
  assert.equal(spInitial.user.mustChangePassword, true);

  const pwdUpdate = await req("/api/account/security/change-password", {
    method: "POST",
    cookie: spInitial.cookie,
    payload: {
      currentPassword: "InitialSp#2026!Secure",
      newPassword: "NikhilSp#New2026!",
      confirmPassword: "NikhilSp#New2026!",
      keepCurrentSession: true
    }
  });
  assert.equal(pwdUpdate.response.status, 200);
  const spSession = await req("/api/session", { cookie: spInitial.cookie });
  assert.equal(spSession.result.user.mustChangePassword, false);

  // 4. Register new Police Officers -> remains Pending Approval -> duplicate prevention -> SP filters/rejects/approves -> officer logs in with Email or Police ID
  await registerPendingPolice({
    name: "Inspector Kavya",
    designation: "Police Inspector",
    policeId: "KA-JYN-101",
    email: "kavya.jyn@police.in",
    phone: "+919845000101",
    station: "JAYANAGAR",
    password: "KavyaPolice@2026!"
  });
  // Duplicate Police ID, Email, or Mobile is rejected (409)
  assert.equal((await req("/api/police/register", {
    method: "POST",
    payload: { name: "Dup ID", designation: "SI", email: "dup1@police.in", phone: "+919845000191", station: "JAYANAGAR", policeId: "KA-JYN-101", password: "KavyaPolice@2026!", confirmPassword: "KavyaPolice@2026!", acceptTerms: true }
  })).response.status, 409);
  assert.equal((await req("/api/police/register", {
    method: "POST",
    payload: { name: "Dup Email", designation: "SI", email: "kavya.jyn@police.in", phone: "+919845000192", station: "JAYANAGAR", policeId: "KA-JYN-192", password: "KavyaPolice@2026!", confirmPassword: "KavyaPolice@2026!", acceptTerms: true }
  })).response.status, 409);
  assert.equal((await req("/api/police/register", {
    method: "POST",
    payload: { name: "Dup Phone", designation: "SI", email: "dup3@police.in", phone: "+919845000101", station: "JAYANAGAR", policeId: "KA-JYN-193", password: "KavyaPolice@2026!", confirmPassword: "KavyaPolice@2026!", acceptTerms: true }
  })).response.status, 409);

  await registerPendingPolice({
    name: "Sub-Inspector Rohan",
    designation: "Sub-Inspector",
    policeId: "KA-BLR-202",
    email: "rohan.blr@police.in",
    phone: "+919845000102",
    station: "MALLESHWARAM",
    password: "RohanPolice@2026!"
  });

  const pendingOfficerRow = db.prepare("SELECT id FROM police_officers WHERE police_id = 'KA-JYN-101'").get();
  const rejectOfficerRow = db.prepare("SELECT id FROM police_officers WHERE police_id = 'KA-BLR-202'").get();
  assert.ok(pendingOfficerRow);
  assert.ok(rejectOfficerRow);

  // Pending officer cannot log in (blocked by Police ID or Email)
  const pendingLogin = await req("/api/police/login", {
    method: "POST",
    payload: { identifier: "KA-JYN-101", password: "KavyaPolice@2026!" }
  });
  assert.equal(pendingLogin.response.status, 403);
  assert.equal(pendingLogin.result.reason, "pending_approval");

  // SP filters and searches Police Registration Requests, then rejects Rohan with a reason
  const spFilteredPending = await req("/api/police/registrations?status=pending_approval&q=Rohan", { cookie: spInitial.cookie });
  assert.equal(spFilteredPending.response.status, 200);
  assert.equal(spFilteredPending.result.registrations.length, 1);
  assert.equal(spFilteredPending.result.registrations[0].designation, "Sub-Inspector");

  const spRejectRohan = await req(`/api/police/approvals/${rejectOfficerRow.id}/decision`, {
    method: "POST",
    cookie: spInitial.cookie,
    payload: { decision: "reject", rejectionReason: "Badge ID did not match district roster" }
  });
  assert.equal(spRejectRohan.response.status, 200);
  assert.equal(spRejectRohan.result.officer.rejectionReason, "Badge ID did not match district roster");

  // Rejected officer cannot log in and receives rejection reason
  const rejectedOfficerLogin = await req("/api/police/login", {
    method: "POST",
    payload: { identifier: "rohan.blr@police.in", password: "RohanPolice@2026!" }
  });
  assert.equal(rejectedOfficerLogin.response.status, 403);
  assert.equal(rejectedOfficerLogin.result.reason, "approval_rejected");
  assert.equal(rejectedOfficerLogin.result.rejectionReason, "Badge ID did not match district roster");

  // SP approves Inspector Kavya
  const spApproveOfficer = await req(`/api/police/approvals/${pendingOfficerRow.id}/decision`, {
    method: "POST",
    cookie: spInitial.cookie,
    payload: { decision: "approve", notes: "Confirmed Jayanagar station posting" }
  });
  assert.equal(spApproveOfficer.response.status, 200);
  assert.equal(spApproveOfficer.result.officer.approvedBySpId, "SP-POLICE-01");

  // Verify SP status filter counts
  const spApprovedList = await req("/api/police/registrations?status=approved", { cookie: spInitial.cookie });
  assert.equal(spApprovedList.response.status, 200);
  assert.ok(spApprovedList.result.counts.approved >= 1);
  assert.ok(spApprovedList.result.counts.rejected >= 1);
  assert.ok(spApprovedList.result.registrations.some(r => r.policeId === "KA-JYN-101" && r.statusLabel === "Approved"));

  // Approved officer can sign in via Official Police ID ONLY (plus 2FA) AND via Official Email ONLY (plus 2FA)
  const kavyaById = await loginPoliceWith2fa({
    identifier: "KA-JYN-101",
    email: "kavya.jyn@police.in",
    password: "KavyaPolice@2026!"
  });
  const kavyaNotifs = await req("/api/notifications", { cookie: kavyaById.cookie });
  assert.equal(kavyaNotifs.response.status, 200);
  assert.ok(kavyaNotifs.result.notifications.some(n => n.category === "account_approval"));

  const kavya = await loginPoliceWith2fa({
    identifier: "kavya.jyn@police.in",
    email: "kavya.jyn@police.in",
    password: "KavyaPolice@2026!"
  });

  // Ordinary Police CANNOT use SP Login, CANNOT list officer approvals, CANNOT approve other officers
  const policeOnSpPortal = await req("/api/sp/login", {
    method: "POST",
    payload: { email: "kavya.jyn@police.in", spId: "KA-JYN-101", password: "KavyaPolice@2026!" }
  });
  assert.equal(policeOnSpPortal.response.status, 403);
  assert.equal((await req("/api/police/registrations", { cookie: kavya.cookie })).response.status, 403);
  assert.equal((await req(`/api/police/approvals/${pendingOfficerRow.id}/decision`, {
    method: "POST",
    cookie: kavya.cookie,
    payload: { decision: "reject" }
  })).response.status, 403);

  // 5. Case workflow: Citizen reports -> Kavya verifies & closes -> SP archives -> hidden from Kavya -> SP restores
  const citCookie = await registerVerifiedCitizen({
    name: "Asha Reporter",
    email: "asha.cit@example.com",
    phone: "+919845000202",
    password: "CitizenPass@2026!"
  });
  const createdCase = await req("/api/cases", {
    method: "POST",
    cookie: citCookie,
    payload: {
      name: "Kiran Missing",
      age: "29",
      gender: "Male",
      date: "2026-12-18",
      time: "14:15",
      location: "Jayanagar 4th Block, Bengaluru",
      district: "Bengaluru Urban",
      city: "Bengaluru",
      circumstances: "Last seen near Jayanagar metro exit.",
      photo: VALID_PNG
    }
  });
  assert.equal(createdCase.response.status, 201);
  const caseId = createdCase.result.caseId;

  assert.equal((await req(`/api/cases/${caseId}/verify`, {
    method: "POST",
    cookie: kavya.cookie,
    payload: { officerName: "Inspector Kavya", station: "JAYANAGAR" }
  })).response.status, 200);
  assert.equal((await req(`/api/cases/${caseId}/status`, {
    method: "POST",
    cookie: kavya.cookie,
    payload: { status: "Person Found", remarks: "Person located safely at shelter." }
  })).response.status, 200);
  assert.equal((await req(`/api/cases/${caseId}/close`, {
    method: "POST",
    cookie: kavya.cookie,
    payload: { remarks: "Reunited with family after ID verification." }
  })).response.status, 200);

  // Closed case visible in Closed Cases for both Kavya and SP
  const kavyaClosedBefore = await req("/api/police/closed-cases", { cookie: kavya.cookie });
  assert.equal(kavyaClosedBefore.result.cases.some(c => c.caseId === caseId), true);

  // Ordinary police CANNOT archive, list archived, or restore archived cases
  assert.equal((await req(`/api/sp/cases/${caseId}/archive`, { method: "POST", cookie: kavya.cookie, payload: {} })).response.status, 403);
  assert.equal((await req("/api/sp/archived-cases", { cookie: kavya.cookie })).response.status, 403);
  assert.equal((await req("/api/cases?onlyArchived=1", { cookie: kavya.cookie })).response.status, 403);

  // SP archives the closed case
  const archiveRes = await req(`/api/sp/cases/${caseId}/archive`, {
    method: "POST",
    cookie: spInitial.cookie,
    payload: { remarks: "Moving finalized dossier to SP archive" }
  });
  assert.equal(archiveRes.response.status, 200);
  assert.equal(archiveRes.result.case.isArchived, true);

  // Archived case disappears from ordinary officer Closed Cases, direct lookup, and Police metrics
  const kavyaClosedAfter = await req("/api/police/closed-cases", { cookie: kavya.cookie });
  assert.equal(kavyaClosedAfter.result.cases.some(c => c.caseId === caseId), false);
  const kavyaDirectLookup = await req(`/api/cases/${caseId}`, { cookie: kavya.cookie });
  assert.equal(kavyaDirectLookup.response.status, 403);
  const kavyaCasesSearch = await req(`/api/cases?includeClosed=1&caseId=${caseId}`, { cookie: kavya.cookie });
  assert.equal(kavyaCasesSearch.result.cases.length, 0);

  // SP can view and retrieve archived cases
  const spArchivedList = await req("/api/sp/archived-cases", { cookie: spInitial.cookie });
  assert.equal(spArchivedList.response.status, 200);
  assert.equal(spArchivedList.result.cases.some(c => c.caseId === caseId), true);
  assert.equal((await req(`/api/cases/${caseId}`, { cookie: spInitial.cookie })).response.status, 200);

  // SP restores case -> reappears in Closed Cases
  const restoreRes = await req(`/api/sp/cases/${caseId}/restore`, {
    method: "POST",
    cookie: spInitial.cookie,
    payload: { remarks: "Re-opened for follow-up administrative check" }
  });
  assert.equal(restoreRes.response.status, 200);
  assert.equal(restoreRes.result.case.isArchived, false);
  const kavyaClosedRestored = await req("/api/police/closed-cases", { cookie: kavya.cookie });
  assert.equal(kavyaClosedRestored.result.cases.some(c => c.caseId === caseId), true);

  // 6. Apply for New SP Account workflow: validation, duplicate check, pending block, document inspection, approval + rejection
  const dupSpApply = await req("/api/sp/apply", {
    method: "POST",
    payload: {
      name: "Duplicate SP",
      spId: "SP-POLICE-01",
      email: "new.sp.applicant@police.in",
      phone: "9845000303",
      station: "MYSURU",
      verificationDocument: VALID_PDF,
      documentFilename: "appointment.pdf",
      password: "NewSpPassword@2026!",
      confirmPassword: "NewSpPassword@2026!",
      acceptTerms: true
    }
  });
  assert.equal(dupSpApply.response.status, 409);

  const validSpApply = await req("/api/sp/apply", {
    method: "POST",
    payload: {
      name: "Vikram Deshmukh",
      spId: "SP-POLICE-02",
      email: "vikram.sp@police.in",
      phone: "9845000303",
      station: "SHIVAMOGGA",
      designation: "Superintendent of Police",
      notes: "District SP appointment order attached",
      verificationDocument: VALID_PDF,
      documentFilename: "sp-warrant.pdf",
      password: "VikramSp#2026!Secure",
      confirmPassword: "VikramSp#2026!Secure",
      acceptTerms: true
    }
  });
  assert.equal(validSpApply.response.status, 201);
  const reqId = validSpApply.result.request.id;

  // Pending SP applicant cannot log in
  const pendingSpLogin = await req("/api/sp/login", {
    method: "POST",
    payload: { email: "vikram.sp@police.in", spId: "SP-POLICE-02", password: "VikramSp#2026!Secure" }
  });
  assert.equal(pendingSpLogin.response.status, 403);
  assert.equal(pendingSpLogin.result.reason, "pending_approval");

  // Ordinary police cannot access SP requests or documents
  assert.equal((await req("/api/sp/requests", { cookie: kavya.cookie })).response.status, 403);
  assert.equal((await req(`/api/sp/requests/${reqId}/document`, { cookie: kavya.cookie })).response.status, 403);
  assert.equal((await req(`/api/sp/requests/${reqId}/decision`, { method: "POST", cookie: kavya.cookie, payload: { decision: "approve" } })).response.status, 403);

  // SP views requests & downloads verification PDF
  const spReqList = await req("/api/sp/requests", { cookie: spInitial.cookie });
  assert.equal(spReqList.response.status, 200);
  assert.equal(spReqList.result.requests.some(r => r.spId === "SP-POLICE-02" && r.hasDocument), true);

  const spDocFetch = await fetch(`${baseUrl}/api/sp/requests/${reqId}/document`, { headers: { Cookie: spInitial.cookie } });
  assert.equal(spDocFetch.status, 200);
  assert.equal(spDocFetch.headers.get("content-type"), "application/pdf");

  // SP approves Vikram -> account activated -> logs in via SP Login + 2FA!
  const approveSp = await req(`/api/sp/requests/${reqId}/decision`, {
    method: "POST",
    cookie: spInitial.cookie,
    payload: { decision: "approve", remarks: "Appointment warrant verified." }
  });
  assert.equal(approveSp.response.status, 200);
  assert.equal(approveSp.result.status, "approved");

  const vikram = await loginSpWith2fa({
    email: "vikram.sp@police.in",
    spId: "SP-POLICE-02",
    password: "VikramSp#2026!Secure"
  });
  assert.equal(vikram.user.role, "sp");
  assert.equal(vikram.user.spId, "SP-POLICE-02");
  assert.equal(vikram.user.mustChangePassword, false);

  // Submit another SP application and verify SP rejection + history audit
  const rejectedApply = await req("/api/sp/apply", {
    method: "POST",
    payload: {
      name: "Rejected Applicant",
      spId: "SP-POLICE-03",
      email: "rejected.sp@police.in",
      phone: "9845000404",
      station: "UDUPI",
      verificationDocument: VALID_PNG,
      documentFilename: "badge.png",
      password: "RejectSp#2026!Secure",
      confirmPassword: "RejectSp#2026!Secure",
      acceptTerms: true
    }
  });
  assert.equal(rejectedApply.response.status, 201);
  const rejId = rejectedApply.result.request.id;
  const rejectDecision = await req(`/api/sp/requests/${rejId}/decision`, {
    method: "POST",
    cookie: spInitial.cookie,
    payload: { decision: "reject", remarks: "Incomplete appointment signature." }
  });
  assert.equal(rejectDecision.response.status, 200);
  assert.equal(rejectDecision.result.status, "rejected");

  const rejectedLogin = await req("/api/sp/login", {
    method: "POST",
    payload: { email: "rejected.sp@police.in", spId: "SP-POLICE-03", password: "RejectSp#2026!Secure" }
  });
  assert.equal(rejectedLogin.response.status, 403);
  assert.equal(rejectedLogin.result.reason, "approval_rejected");

  const historyRes = await req("/api/sp/requests", { cookie: vikram.cookie });
  assert.equal(historyRes.result.history.length >= 2, true);

  // 7. SP Police Officer Management: view, filter/search, edit officer/ID, Police ID non-transfer, deactivate ID, remove account & immediate session revocation, case preservation, re-registration
  const officerListAll = await req("/api/sp/officers", { cookie: spInitial.cookie });
  assert.equal(officerListAll.response.status, 200);
  assert.ok(officerListAll.result.counts.active >= 1);
  assert.ok(officerListAll.result.counts.rejected >= 1);

  // Search by station and Police ID
  const searchStation = await req("/api/sp/officers?q=JAYANAGAR", { cookie: spInitial.cookie });
  assert.equal(searchStation.response.status, 200);
  assert.ok(searchStation.result.officers.some(o => o.id === pendingOfficerRow.id));

  // Ordinary police CANNOT access SP Police Officer Management or modify their own Police ID
  assert.equal((await req("/api/sp/officers", { cookie: kavya.cookie })).response.status, 403);
  assert.equal((await req(`/api/sp/officers/${pendingOfficerRow.id}`, { cookie: kavya.cookie })).response.status, 403);
  assert.equal((await req(`/api/sp/officers/${pendingOfficerRow.id}/update`, {
    method: "POST", cookie: kavya.cookie, payload: { name: "Self Escalate" }
  })).response.status, 403);
  assert.equal((await req(`/api/sp/officers/${pendingOfficerRow.id}/deactivate-id`, {
    method: "POST", cookie: kavya.cookie, payload: { reason: "Tamper" }
  })).response.status, 403);
  assert.equal((await req(`/api/sp/officers/${pendingOfficerRow.id}/remove`, {
    method: "POST", cookie: kavya.cookie, payload: { reason: "Self delete" }
  })).response.status, 403);
  assert.equal((await req("/api/account/security/contact-change/request", {
    method: "POST", cookie: kavya.cookie, payload: { currentPassword: "KavyaPolice@2026!", policeId: "SP-HACK-99" }
  })).response.status, 403);

  // SP edits Inspector Kavya: updates designation, station, email, phone, and replaces Official Police ID KA-JYN-101 -> KA-JYN-105
  const editKavya = await req(`/api/sp/officers/${pendingOfficerRow.id}/update`, {
    method: "POST",
    cookie: spInitial.cookie,
    payload: {
      name: "Inspector Kavya M",
      designation: "Circle Inspector",
      station: "JP NAGAR",
      email: "kavya.jpn@police.in",
      phone: "9845000199",
      policeId: "KA-JYN-105"
    }
  });
  assert.equal(editKavya.response.status, 200);
  assert.equal(editKavya.result.officer.designation, "Circle Inspector");
  assert.equal(editKavya.result.officer.station, "JP NAGAR");
  assert.equal(editKavya.result.officer.policeId, "KA-JYN-105");
  assert.ok(editKavya.result.idHistory.some(h => h.policeId === "KA-JYN-101" && h.status === "superseded"));
  assert.ok(editKavya.result.idHistory.some(h => h.policeId === "KA-JYN-105" && h.status === "active"));

  // Historical Police ID KA-JYN-101 CANNOT be transferred/registered to another officer
  const hijackAttempt = await req("/api/police/register", {
    method: "POST",
    payload: {
      name: "Impostor Officer",
      designation: "Inspector",
      email: "impostor@police.in",
      phone: "9845000991",
      station: "JAYANAGAR",
      policeId: "KA-JYN-101",
      password: "ImpostorPass@2026!",
      confirmPassword: "ImpostorPass@2026!",
      acceptTerms: true
    }
  });
  assert.equal(hijackAttempt.response.status, 409);

  // Register & approve a temporary officer, test Deactivate Police ID
  await registerPendingPolice({
    name: "SI Mahesh",
    designation: "Sub-Inspector",
    policeId: "KA-MALL-301",
    email: "mahesh.mall@police.in",
    phone: "+919845000301",
    station: "MALLESHWARAM",
    password: "MaheshPolice@2026!"
  });
  const maheshRow = db.prepare("SELECT id FROM police_officers WHERE police_id = 'KA-MALL-301'").get();
  assert.equal((await req(`/api/police/approvals/${maheshRow.id}/decision`, {
    method: "POST", cookie: spInitial.cookie, payload: { decision: "approve" }
  })).response.status, 200);
  const maheshSession = await loginPoliceWith2fa({
    identifier: "KA-MALL-301", email: "mahesh.mall@police.in", password: "MaheshPolice@2026!"
  });
  assert.equal((await req("/api/police/dashboard", { cookie: maheshSession.cookie })).response.status, 200);

  const deactMahesh = await req(`/api/sp/officers/${maheshRow.id}/deactivate-id`, {
    method: "POST",
    cookie: spInitial.cookie,
    payload: { reason: "Officer transferred out; badge retired." }
  });
  assert.equal(deactMahesh.response.status, 200);
  assert.equal(deactMahesh.result.officer.policeIdStatus, "deactivated");
  assert.equal((await req("/api/police/dashboard", { cookie: maheshSession.cookie })).response.status, 401);
  const deactLogin = await req("/api/police/login", {
    method: "POST",
    payload: { identifier: "KA-MALL-301", password: "MaheshPolice@2026!" }
  });
  assert.equal(deactLogin.response.status, 403);
  assert.equal(deactLogin.result.reason, "police_id_deactivated");

  // Deactivated Police ID cannot be reused even in a new registration
  assert.equal((await req("/api/police/register", {
    method: "POST",
    payload: {
      name: "Mahesh Retry",
      designation: "Sub-Inspector",
      email: "mahesh.mall@police.in",
      phone: "+919845000301",
      station: "MALLESHWARAM",
      policeId: "KA-MALL-301",
      password: "MaheshPolice@2026!",
      confirmPassword: "MaheshPolice@2026!",
      acceptTerms: true
    }
  })).response.status, 409);

  // SP assigns a case to Kavya (under her current account) and then REMOVES Kavya's account
  const cit2Cookie = await registerVerifiedCitizen({
    name: "Neha Citizen",
    email: "neha.cit@example.com",
    phone: "+919845000299",
    password: "CitizenPass@2026!"
  });
  const histCaseRes = await req("/api/cases", {
    method: "POST",
    cookie: cit2Cookie,
    payload: {
      name: "Ramesh Historical",
      age: "45",
      gender: "Male",
      date: "2026-12-19",
      time: "10:30",
      location: "JP Nagar Metro",
      relation: "Brother",
      photo: VALID_PNG
    }
  });
  assert.equal(histCaseRes.response.status, 201);
  const histCaseId = histCaseRes.result.caseId;
  // Refresh Kavya login (with her updated Police ID KA-JYN-105) so we verify live session revocation
  const kavyaActiveSession = await loginPoliceWith2fa({
    identifier: "KA-JYN-105",
    email: "kavya.jpn@police.in",
    password: "KavyaPolice@2026!"
  });
  assert.equal((await req(`/api/cases/${histCaseId}/verify`, {
    method: "POST",
    cookie: kavyaActiveSession.cookie,
    payload: { officerName: "Inspector Kavya M", policeId: "KA-JYN-105", station: "JP NAGAR", remarks: "Verified report before removal." }
  })).response.status, 200);

  const removeKavya = await req(`/api/sp/officers/${pendingOfficerRow.id}/remove`, {
    method: "POST",
    cookie: spInitial.cookie,
    payload: { reason: "Credential rotation completed by SP." }
  });
  assert.equal(removeKavya.response.status, 200);
  assert.equal(removeKavya.result.officer.accountApprovalStatus, "removed");
  assert.equal(removeKavya.result.officer.removedBySpId, "SP-POLICE-01");
  assert.ok(sentEmails.some(m => m.to === "kavya.jpn@police.in" && m.type === "police_access_revoked"));

  // Immediate session revocation & prevention of login with removed credentials
  assert.equal((await req("/api/police/dashboard", { cookie: kavyaActiveSession.cookie })).response.status, 401);
  const removedLogin = await req("/api/police/login", {
    method: "POST",
    payload: { identifier: "KA-JYN-105", password: "KavyaPolice@2026!" }
  });
  assert.equal(removedLogin.response.status, 403);
  assert.equal(removedLogin.result.reason, "account_removed");

  // Removed list & Audit Log & Historical case records remain 100% intact
  const removedList = await req("/api/sp/officers?status=removed", { cookie: spInitial.cookie });
  assert.equal(removedList.response.status, 200);
  assert.ok(removedList.result.officers.some(o => o.id === pendingOfficerRow.id && o.statusLabel === "Removed"));
  const preservedCase = await req(`/api/cases/${histCaseId}`, { cookie: spInitial.cookie });
  assert.equal(preservedCase.response.status, 200);
  assert.equal(preservedCase.result.case.assignedOfficer.name, "Inspector Kavya M");
  const spAudit = db.prepare("SELECT * FROM audit_log WHERE action = 'sp.officer_removed' AND entity_id = ?").get(pendingOfficerRow.id);
  assert.ok(spAudit);

  // Removed officer MUST submit a new registration request + get SP approval to regain access (never via old credentials)
  const reregisterKavya = await registerPendingPolice({
    name: "Inspector Kavya M",
    designation: "Circle Inspector",
    policeId: "KA-JYN-106",
    email: "kavya.jpn@police.in",
    phone: "+919845000199",
    station: "JP NAGAR",
    password: "KavyaNewPass@2026!"
  });
  // Before SP approval -> denied (pending_approval)
  assert.equal((await req("/api/police/login", {
    method: "POST", payload: { identifier: "KA-JYN-106", password: "KavyaNewPass@2026!" }
  })).response.status, 403);
  // SP approves new registration -> officer regains access!
  assert.equal((await req(`/api/police/approvals/${reregisterKavya.officer.id}/decision`, {
    method: "POST", cookie: spInitial.cookie, payload: { decision: "approve" }
  })).response.status, 200);
  const kavyaRegained = await loginPoliceWith2fa({
    identifier: "KA-JYN-106", email: "kavya.jpn@police.in", password: "KavyaNewPass@2026!"
  });
  assert.equal((await req("/api/police/dashboard", { cookie: kavyaRegained.cookie })).response.status, 200);

  // 8. Frontend assets contain SP portal, Create Police Account, Police Officer Management, Police Registration Requests, modals, and zero hardcoded old demo creds
  const html = (await req("/index.html")).result;
  assert.ok(html.includes('id="spRoleBtn"'));
  assert.ok(html.includes('id="createPoliceAccountBtn"'));
  assert.ok(html.includes('id="regDesignation"'));
  assert.ok(html.includes('id="officerDetailsModal"'));
  assert.ok(html.includes('id="rejectOfficerModal"'));
  assert.ok(html.includes('id="editOfficerModal"'));
  assert.ok(html.includes('id="deactivatePoliceIdModal"'));
  assert.ok(html.includes('id="removeOfficerModal"'));
  assert.ok(html.includes("Police Officer Management"));
  assert.ok(html.includes("Superintendent of Police (SP)"));
  assert.ok(html.includes('id="applySpPage"'));
  assert.ok(html.includes("Police Registration Requests"));
  assert.ok(html.includes("SP Requests &amp; History"));
  assert.ok(html.includes("Archived Cases"));
  assert.equal(html.includes("citizen@example.com"), false);
  assert.equal(html.includes("citizen123"), false);
});

test("Initial police credential purge removes old police logins while preserving SP, citizens, and historical cases", async () => {
  const purgeSummary = purgeExistingPoliceCredentials(db, { reason: "Test credential purge verification" });
  assert.ok(purgeSummary.ok);
  assert.ok(purgeSummary.deletedCount + purgeSummary.revokedCount >= 1);

  // Old police officer login no longer succeeds
  const oldOfficerAttempt = await req("/api/police/login", {
    method: "POST",
    payload: { identifier: "KA-JYN-106", password: "KavyaNewPass@2026!" }
  });
  assert.notEqual(oldOfficerAttempt.response.status, 200);

  // SP account, Citizen accounts, and Historical Cases remain completely intact
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sp_accounts").get().c >= 1, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM citizens").get().c >= 1, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM cases").get().c >= 1, true);

  const spStillLogsIn = await loginSpWith2fa({
    email: "spfindhope@gmail.com",
    spId: "SP-POLICE-01",
    password: "NikhilSp#New2026!"
  });
  assert.equal(spStillLogsIn.user.spId, "SP-POLICE-01");
});
