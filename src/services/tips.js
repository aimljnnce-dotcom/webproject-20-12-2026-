const crypto = require("node:crypto");
const { officerFkId } = require("../utils/auth");
const { httpError } = require("../utils/http");
const { nextSequentialCode } = require("../utils/codes");
const { parseGeoLocation, text, validDateTime, validatePhoto } = require("../utils/validation");
const { writeAudit } = require("./audit");
const { assertPoliceCaseAccess, getCaseRow, policeScopeClause } = require("./cases");

const TIP_STATUSES = ["New", "Reviewed", "Follow-up Required", "Dismissed"];

const TIP_SELECT = `
  SELECT tips.id AS internal_id, tips.tip_id, tips.case_id AS case_internal_id,
    tips.submitted_by_citizen_id, tips.sighting_location, tips.district, tips.city, tips.latitude, tips.longitude,
    tips.sighting_datetime, tips.description, tips.photo, tips.reporter_name, tips.reporter_contact,
    tips.status, tips.police_notes, tips.reviewed_by_officer_id,
    tips.created_at, tips.updated_at,
    cases.case_id AS case_code,
    missing_persons.name AS person_name,
    officers.name AS officer_name, officers.police_id AS officer_police_id
  FROM case_tips AS tips
  JOIN cases ON cases.id = tips.case_id
  JOIN missing_persons ON missing_persons.id = cases.missing_person_id
  LEFT JOIN police_officers AS officers ON officers.id = tips.reviewed_by_officer_id
`;

function serializeTip(row) {
  return {
    tipId: row.tip_id,
    caseId: row.case_code,
    personName: row.person_name,
    sightingLocation: row.sighting_location,
    district: row.district || "",
    city: row.city || "",
    latitude: typeof row.latitude === "number" ? row.latitude : null,
    longitude: typeof row.longitude === "number" ? row.longitude : null,
    sightingDateTime: row.sighting_datetime,
    description: row.description,
    photo: row.photo || "",
    reporterName: row.reporter_name,
    reporterContact: row.reporter_contact,
    status: row.status,
    policeNotes: row.police_notes,
    reviewedBy: row.reviewed_by_officer_id ? {
      name: row.officer_name,
      policeId: row.officer_police_id
    } : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function createCaseTip(db, caseId, user, clientIp, body) {
  if (typeof body.website === "string" && body.website.trim()) {
    throw httpError(400, "Automated spam submission detected.");
  }
  const existingCase = getCaseRow(db, caseId);
  if (!existingCase || !existingCase.verified || ["Person Found", "Case Closed"].includes(existingCase.current_status)) {
    throw httpError(404, "This missing-person report is not accepting public tips.");
  }

  const sightingLocation = text(body.sightingLocation, "Sighting location", 250, true);
  const geo = parseGeoLocation(body, sightingLocation);
  const sightingDateTime = text(body.sightingDateTime, "Sighting date and time", 40, true);
  if (!validDateTime(sightingDateTime)) {
    throw httpError(400, "Enter a valid sighting date and time.");
  }
  const description = text(body.description, "Sighting details", 2000, true);
  const photo = validatePhoto(body.photo, { required: false });
  const reporterName = text(body.reporterName, "Your name", 80) || (user ? user.name : "");
  const reporterContact = text(body.reporterContact, "Contact information", 120) || (user ? (user.phone || user.email) : "");

  const id = crypto.randomUUID();
  const tipId = nextSequentialCode(db, "case_tips", "tip_id", "TIP");
  const now = new Date().toISOString();

  db.transaction(() => {
    db.prepare(`
      INSERT INTO case_tips
        (id, tip_id, case_id, submitted_by_citizen_id, sighting_location, district, city, latitude, longitude,
         sighting_datetime, description, photo, reporter_name, reporter_contact, status, created_at, updated_at)
      VALUES
        (@id, @tipId, @caseInternalId, @citizenId, @sightingLocation, @district, @city, @latitude, @longitude,
         @sightingDateTime, @description, @photo, @reporterName, @reporterContact, 'New', @createdAt, @updatedAt)
    `).run({
      id,
      tipId,
      caseInternalId: existingCase.internal_id,
      citizenId: user && user.role === "citizen" ? user.id : null,
      sightingLocation,
      district: geo.district,
      city: geo.city,
      latitude: geo.latitude,
      longitude: geo.longitude,
      sightingDateTime,
      description,
      photo,
      reporterName,
      reporterContact,
      createdAt: now,
      updatedAt: now
    });

    const actorType = user ? user.role : "public";
    const actorId = user ? user.id : (clientIp || "anonymous");
    writeAudit(db, actorType, actorId, "case.tip_submitted", "case", existingCase.internal_id, {
      tipId,
      caseId: existingCase.case_id,
      sightingLocation
    }, now);
  })();

  return { tipId, caseId: existingCase.case_id };
}

function listCaseTips(db, { caseId = "", status = "", policeUser = null, stationScoped = false } = {}) {
  const where = [];
  const values = [];
  if (stationScoped && policeUser) {
    where.push(policeScopeClause(policeUser, values));
  }
  if (caseId) {
    where.push("cases.case_id = ?");
    values.push(caseId);
  }
  if (status) {
    if (!TIP_STATUSES.includes(status)) throw httpError(400, "Choose a valid tip status.");
    where.push("tips.status = ?");
    values.push(status);
  }
  const sql = `${TIP_SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY tips.created_at DESC`;
  return db.prepare(sql).all(...values).map(serializeTip);
}

function updateTipStatus(db, tipId, officer, body) {
  const status = text(body.status, "Tip status", 40, true);
  if (!TIP_STATUSES.includes(status)) throw httpError(400, "Choose a valid tip status.");
  const policeNotes = text(body.policeNotes ?? body.notes, "Police review notes", 2000);

  const existing = db.prepare(`${TIP_SELECT} WHERE tips.tip_id = ?`).get(tipId);
  if (!existing) throw httpError(404, "Sighting tip not found.");
  assertPoliceCaseAccess(db, officer, existing.case_code);

  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(`
      UPDATE case_tips
      SET status = ?, police_notes = ?, reviewed_by_officer_id = ?, updated_at = ?
      WHERE id = ?
    `).run(status, policeNotes, officerFkId(officer), now, existing.internal_id);

    writeAudit(db, officer.role || "police", officer.id, "case.tip_updated", "case", existing.case_internal_id, {
      tipId,
      caseId: existing.case_code,
      status,
      policeNotes
    }, now);
  })();

  return serializeTip(db.prepare(`${TIP_SELECT} WHERE tips.tip_id = ?`).get(tipId));
}

module.exports = {
  TIP_STATUSES,
  createCaseTip,
  listCaseTips,
  updateTipStatus
};
