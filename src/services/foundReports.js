const crypto = require("node:crypto");
const { httpError } = require("../utils/http");
const { nextSequentialCode } = require("../utils/codes");
const {
  boundedInteger,
  normalizePhone,
  parseGeoLocation,
  text,
  validDateTime,
  validPhone,
  validateGender,
  validatePhoto
} = require("../utils/validation");
const { isLawEnforcementRole, officerFkId } = require("../utils/auth");
const { writeAudit } = require("./audit");
const { applyCaseStatusTransition, assertPoliceCaseAccess } = require("./cases");

const FOUND_STATUSES = [
  "Found information",
  "Under review",
  "Referred to police",
  "Matched to case",
  "Resolved"
];

const FOUND_SELECT = `
  SELECT found.id AS internal_id, found.report_id, found.citizen_id,
    found.age, found.gender, found.height, found.clothing, found.location,
    found.district, found.city, found.latitude, found.longitude,
    found.found_datetime, found.reporter_phone, found.notes, found.photo,
    found.status, found.matched_case_id, found.assigned_officer_id, found.assigned_officer_name,
    found.police_remarks, found.verified_public, found.created_at, found.updated_at,
    citizens.name AS citizen_name,
    cases.case_id AS matched_case_code, cases.current_status AS matched_case_status,
    officers.name AS officer_name_join, officers.police_id AS officer_police_id, officers.station AS officer_station
  FROM found_reports AS found
  JOIN citizens ON citizens.id = found.citizen_id
  LEFT JOIN cases ON cases.id = found.matched_case_id
  LEFT JOIN police_officers AS officers ON officers.id = found.assigned_officer_id
`;

function serializeFoundReport(row, role) {
  const officerName = row.assigned_officer_name || row.officer_name_join || "";
  const assignedOfficer = (officerName || row.assigned_officer_id) ? {
    name: officerName || "Assigned Officer",
    policeId: row.officer_police_id || "",
    station: row.officer_station || ""
  } : null;

  const result = {
    reportId: row.report_id,
    citizenId: row.citizen_id,
    age: row.age,
    gender: row.gender,
    height: row.height,
    clothing: row.clothing,
    location: row.location,
    district: row.district || "",
    city: row.city || "",
    latitude: typeof row.latitude === "number" ? row.latitude : null,
    longitude: typeof row.longitude === "number" ? row.longitude : null,
    foundDateTime: row.found_datetime,
    notes: row.notes,
    photo: row.photo,
    status: row.status,
    verifiedPublic: Boolean(row.verified_public),
    assignedOfficer,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };

  if (isLawEnforcementRole(role)) {
    result.citizenName = row.citizen_name;
    result.reporterPhone = row.reporter_phone;
    result.policeRemarks = row.police_remarks;
    result.matchedCaseId = row.matched_case_code || "";
  } else {
    // Citizens see their own submitted phone & safe status; never leak police-only matched case closures.
    result.reporterPhone = row.reporter_phone;
  }
  return result;
}

function serializePublicFoundReport(row) {
  // Never publish reporter phone or photographs of potentially vulnerable found persons publicly.
  return {
    reportId: row.report_id,
    age: row.age,
    gender: row.gender,
    height: row.height,
    clothing: row.clothing,
    location: row.location,
    district: row.district || "",
    city: row.city || "",
    foundDateTime: row.found_datetime,
    notes: row.notes,
    status: row.status,
    verifiedPublic: true,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function getFoundRow(db, reportId) {
  return db.prepare(`${FOUND_SELECT} WHERE found.report_id = ?`).get(reportId);
}

function createFoundReport(db, citizen, body) {
  const age = boundedInteger(body.age, "Approximate age", 0, 120);
  const gender = validateGender(body.gender);
  const height = boundedInteger(body.height, "Approximate height", 30, 250);
  const clothing = text(body.clothing, "Clothing / appearance", 250);
  const location = text(body.location, "Location found", 250, true);
  const geo = parseGeoLocation(body, location);
  const foundDateTime = text(body.dateTime, "Date and time found", 40, true);
  if (!validDateTime(foundDateTime)) throw httpError(400, "Enter a valid date and time found.");

  const rawPhone = body.phone ? normalizePhone(body.phone) : citizen.phone;
  if (!validPhone(rawPhone)) {
    throw httpError(400, "Enter a valid contact phone number in international format (for example, +919876543210).");
  }

  const notes = text(body.notes, "Additional observations", 2000);
  const photo = validatePhoto(body.photo, { required: false });
  const id = crypto.randomUUID();
  const reportId = nextSequentialCode(db, "found_reports", "report_id", "FND");
  const now = new Date().toISOString();

  db.transaction(() => {
    db.prepare(`
      INSERT INTO found_reports
        (id, report_id, citizen_id, age, gender, height, clothing, location, district, city, latitude, longitude,
         found_datetime, reporter_phone, notes, photo, status, verified_public, created_at, updated_at)
      VALUES
        (@id, @reportId, @citizenId, @age, @gender, @height, @clothing, @location, @district, @city, @latitude, @longitude,
         @foundDateTime, @reporterPhone, @notes, @photo, 'Found information', 0, @createdAt, @updatedAt)
    `).run({
      id,
      reportId,
      citizenId: citizen.id,
      age,
      gender,
      height,
      clothing,
      location,
      district: geo.district,
      city: geo.city,
      latitude: geo.latitude,
      longitude: geo.longitude,
      foundDateTime,
      reporterPhone: rawPhone,
      notes,
      photo,
      createdAt: now,
      updatedAt: now
    });

    writeAudit(db, "citizen", citizen.id, "found_report.created", "found_report", id, {
      reportId,
      location
    }, now);
  })();

  return serializeFoundReport(getFoundRow(db, reportId), "citizen");
}

function listFoundReports(db, user, { status = "", search = "", stationScoped = false } = {}) {
  const where = [];
  const values = [];

  if (user.role === "citizen") {
    where.push("found.citizen_id = ?");
    values.push(user.id);
  } else {
    if (stationScoped && user.role !== "sp") {
      where.push("((found.matched_case_id IS NOT NULL AND cases.is_archived = 0 AND (cases.assigned_officer_id = ? OR lower(trim(cases.assigned_station)) = lower(trim(?)))) OR (found.matched_case_id IS NULL AND found.status NOT IN ('Matched to case', 'Resolved')))");
      values.push(user.id || "", user.station || "");
    }
    if (status) {
      if (!FOUND_STATUSES.includes(status)) throw httpError(400, "Choose a valid found-report status.");
      where.push("found.status = ?");
      values.push(status);
    }
    if (search) {
      where.push("(instr(lower(found.report_id), lower(?)) > 0 OR instr(lower(found.location), lower(?)) > 0 OR instr(lower(found.clothing), lower(?)) > 0)");
      values.push(search, search, search);
    }
  }

  const sql = `${FOUND_SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY found.updated_at DESC, found.created_at DESC`;
  return db.prepare(sql).all(...values).map(row => serializeFoundReport(row, user.role));
}

function listPublicFoundReports(db) {
  return db.prepare(`
    ${FOUND_SELECT}
    WHERE found.verified_public = 1 AND found.status NOT IN ('Matched to case', 'Resolved')
    ORDER BY found.updated_at DESC
  `).all().map(serializePublicFoundReport);
}

function updateFoundReportStatus(db, reportId, officer, body) {
  const status = text(body.status, "Status", 40, true);
  if (!FOUND_STATUSES.includes(status)) throw httpError(400, "Choose a valid found-report status.");
  const policeRemarks = text(body.policeRemarks ?? body.remarks, "Police remarks", 2000);
  const existing = getFoundRow(db, reportId);
  if (!existing) throw httpError(404, "Found-person report not found.");
  if (existing.matched_case_code) {
    assertPoliceCaseAccess(db, officer, existing.matched_case_code);
  } else if (officer.role !== "sp" && existing.assigned_officer_id && existing.assigned_officer_id !== officer.id &&
      (!existing.officer_station || existing.officer_station.trim().toLowerCase() !== (officer.station || "").trim().toLowerCase())) {
    writeAudit(db, officer.role || "police", officer.id, "auth.failed_access", "found_report", existing.internal_id, {
      reportId,
      officerStation: officer.station || "",
      targetStation: existing.officer_station || ""
    });
    throw httpError(403, "Access restricted: this found report is assigned to another station.");
  }
  const officerName = text(body.officerName, "Handling officer name", 100) || existing.assigned_officer_name || officer.name;

  const requestedPublic = typeof body.verifiedPublic === "boolean"
    ? body.verifiedPublic
    : Boolean(existing.verified_public);
  const verifiedPublic = ["Matched to case", "Resolved"].includes(status) ? 0 : (requestedPublic ? 1 : 0);
  const now = new Date().toISOString();

  db.transaction(() => {
    db.prepare(`
      UPDATE found_reports
      SET status = ?, police_remarks = ?, verified_public = ?, assigned_officer_id = ?, assigned_officer_name = ?, updated_at = ?
      WHERE id = ?
    `).run(status, policeRemarks, verifiedPublic, existing.assigned_officer_id || officerFkId(officer), officerName, now, existing.internal_id);

    writeAudit(db, officer.role || "police", officer.id, "found_report.status_updated", "found_report", existing.internal_id, {
      reportId,
      status,
      officerName,
      verifiedPublic: Boolean(verifiedPublic),
      policeRemarks
    }, now);
  })();

  return serializeFoundReport(getFoundRow(db, reportId), officer.role);
}

function linkFoundReportToCase(db, reportId, officer, body) {
  const caseId = text(body.caseId, "Case ID", 40, true);
  const remarks = text(body.remarks, "Match remarks", 2000) || `Matched with found-person report ${reportId}.`;
  const markPersonFound = Boolean(body.markPersonFound);

  const existingFound = getFoundRow(db, reportId);
  if (!existingFound) throw httpError(404, "Found-person report not found.");
  const existingCase = assertPoliceCaseAccess(db, officer, caseId);
  if (existingCase.current_status === "Case Closed") {
    throw httpError(409, "Cannot link a found-person report to an already closed case.");
  }

  const now = new Date().toISOString();

  db.transaction(() => {
    db.prepare(`
      UPDATE found_reports
      SET status = 'Matched to case',
        matched_case_id = ?,
        assigned_officer_id = ?,
        police_remarks = ?,
        verified_public = 0,
        updated_at = ?
      WHERE id = ?
    `).run(existingCase.internal_id, existingFound.assigned_officer_id || officerFkId(officer), remarks, now, existingFound.internal_id);

    writeAudit(db, officer.role || "police", officer.id, "found_report.matched", "found_report", existingFound.internal_id, {
      reportId,
      caseId: existingCase.case_id,
      markPersonFound,
      remarks
    }, now);

    if (markPersonFound && existingCase.verified && existingCase.current_status !== "Person Found") {
      applyCaseStatusTransition(db, existingCase, officer, "Person Found", remarks, now);
    }
  })();

  return serializeFoundReport(getFoundRow(db, reportId), officer.role);
}

module.exports = {
  FOUND_STATUSES,
  createFoundReport,
  getFoundRow,
  linkFoundReportToCase,
  listFoundReports,
  listPublicFoundReports,
  updateFoundReportStatus
};
