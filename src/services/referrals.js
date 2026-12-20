const crypto = require("node:crypto");
const { isLawEnforcementUser, isSpUser, officerFkId } = require("../utils/auth");
const { httpError } = require("../utils/http");
const { nextSequentialCode } = require("../utils/codes");
const { text } = require("../utils/validation");
const { assertPoliceCaseAccess } = require("./cases");
const { writeAudit } = require("./audit");
const { createPoliceNotification } = require("./alertCenter");

const REFERRAL_TYPES = ["assistance", "transfer"];
const SHARED_SCOPES = ["summary", "full_authorized"];
const REFERRAL_DECISIONS = ["Approved", "Declined", "Completed"];

function serializeReferral(row, viewerOfficer) {
  const isRecipient = viewerOfficer && row.to_station.trim().toLowerCase() === (viewerOfficer.station || "").trim().toLowerCase();
  const isSender = viewerOfficer && row.from_station.trim().toLowerCase() === (viewerOfficer.station || "").trim().toLowerCase();
  const fullUnlocked = isSpUser(viewerOfficer) || isSender || (row.status === "Approved" && row.shared_scope === "full_authorized");

  return {
    referralId: row.referral_id,
    caseId: row.case_code,
    personName: row.person_name || "",
    lastSeenLocation: row.location || "",
    lastSeenDate: row.last_seen_date || "",
    currentStatus: row.current_status || "",
    fromStation: row.from_station,
    toStation: row.to_station,
    referralType: row.referral_type,
    sharedScope: row.shared_scope,
    notes: row.notes,
    status: row.status,
    decisionNotes: row.decision_notes || "",
    decidedAt: row.decided_at || "",
    requestedBy: row.requester_name ? `${row.requester_name} (${row.requester_police_id})` : "",
    approvedBy: row.approver_name ? `${row.approver_name} (${row.approver_police_id})` : "",
    // Controlled sharing: recipients only see sensitive complainant details when approved for full_authorized sharing
    approvedCaseSummary: {
      caseId: row.case_code,
      personName: row.person_name,
      age: row.age,
      gender: row.gender,
      location: row.location,
      district: row.district || "",
      lastSeenDate: row.last_seen_date,
      clothing: row.clothing || "",
      circumstances: fullUnlocked ? (row.circumstances || "") : "[Shared upon full authorization approval]",
      reporterPhone: fullUnlocked ? (row.reporter_phone || "") : "[Restricted to home station unless full transfer approved]"
    },
    isIncoming: isRecipient,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function createCaseReferral(db, officer, body) {
  const caseId = text(body.caseId, "Case ID", 40, true).toUpperCase();
  const caseRow = assertPoliceCaseAccess(db, officer, caseId);
  const fromStation = (caseRow.assigned_station || officer.station || "").trim();
  const toStation = text(body.toStation, "Receiving police station", 120, true);
  if (fromStation && toStation.toLowerCase() === fromStation.toLowerCase()) {
    throw httpError(400, "Select a different destination police station for coordination.");
  }

  const referralType = text(body.referralType || "assistance", "Referral type", 30, true).toLowerCase();
  if (!REFERRAL_TYPES.includes(referralType)) {
    throw httpError(400, "Referral type must be 'assistance' or 'transfer'.");
  }
  const sharedScope = text(body.sharedScope || "summary", "Sharing scope", 30, true).toLowerCase();
  if (!SHARED_SCOPES.includes(sharedScope)) {
    throw httpError(400, "Shared scope must be 'summary' or 'full_authorized'.");
  }
  const notes = text(body.notes, "Coordination notes", 1200, true);

  const id = crypto.randomUUID();
  const referralId = nextSequentialCode(db, "case_referrals", "referral_id", "REF");
  const now = new Date().toISOString();

  db.transaction(() => {
    db.prepare(`
      INSERT INTO case_referrals
        (id, referral_id, case_id, from_station, to_station, requested_by_officer_id,
         referral_type, shared_scope, notes, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?, ?)
    `).run(id, referralId, caseRow.internal_id, fromStation || officer.station, toStation, officer.id, referralType, sharedScope, notes, now, now);

    db.prepare(`
      INSERT INTO case_activity (case_id, event_type, actor_type, actor_id, actor_label, summary, metadata, is_public, created_at)
      VALUES (?, 'referral.requested', ?, ?, ?, ?, ?, 0, ?)
    `).run(
      caseRow.internal_id,
      officer.role || "police",
      officer.id,
      `${officer.name} (${officer.policeId})`,
      `Initiated ${referralType} coordination (${referralId}) to ${toStation} (${sharedScope}).`,
      JSON.stringify({ referralId, toStation, referralType, sharedScope }),
      now
    );

    createPoliceNotification(db, {
      station: toStation,
      caseCode: caseRow.case_id,
      category: "station_referral",
      message: `Station referral ${referralId} (${referralType}) from ${fromStation || officer.station} for case ${caseRow.case_id}. Approval required.`,
      createdAt: now
    });

    writeAudit(db, officer.role || "police", officer.id, "referral.requested", "case", caseRow.internal_id, {
      referralId,
      caseId: caseRow.case_id,
      fromStation: fromStation || officer.station,
      toStation,
      referralType,
      sharedScope
    }, now);
  })();

  const created = db.prepare(`
    SELECT cr.*, c.case_id AS case_code, c.current_status, mp.name AS person_name,
      mp.age, mp.gender, mp.location, mp.district, mp.last_seen_date, mp.clothing, mp.circumstances, mp.reporter_phone,
      COALESCE(req.name, req_sp.name, 'Officer') AS requester_name,
      COALESCE(req.police_id, req_sp.sp_id, '') AS requester_police_id,
      COALESCE(app.name, app_sp.name, '') AS approver_name,
      COALESCE(app.police_id, app_sp.sp_id, '') AS approver_police_id
    FROM case_referrals AS cr
    JOIN cases AS c ON c.id = cr.case_id
    JOIN missing_persons AS mp ON mp.id = c.missing_person_id
    LEFT JOIN police_officers AS req ON req.id = cr.requested_by_officer_id
    LEFT JOIN sp_accounts AS req_sp ON req_sp.id = cr.requested_by_officer_id
    LEFT JOIN police_officers AS app ON app.id = cr.approved_by_officer_id
    LEFT JOIN sp_accounts AS app_sp ON app_sp.id = cr.approved_by_officer_id
    WHERE cr.referral_id = ?
  `).get(referralId);
  return serializeReferral(created, officer);
}

function listCaseReferrals(db, officer) {
  const station = officer.station || "";
  const whereClause = isSpUser(officer)
    ? "1 = 1"
    : "(lower(trim(cr.from_station)) = lower(trim(?)) OR lower(trim(cr.to_station)) = lower(trim(?)))";
  const params = isSpUser(officer) ? [] : [station, station];
  const rows = db.prepare(`
    SELECT cr.*, c.case_id AS case_code, c.current_status, mp.name AS person_name,
      mp.age, mp.gender, mp.location, mp.district, mp.last_seen_date, mp.clothing, mp.circumstances, mp.reporter_phone,
      COALESCE(req.name, req_sp.name, 'Officer') AS requester_name,
      COALESCE(req.police_id, req_sp.sp_id, '') AS requester_police_id,
      COALESCE(app.name, app_sp.name, '') AS approver_name,
      COALESCE(app.police_id, app_sp.sp_id, '') AS approver_police_id
    FROM case_referrals AS cr
    JOIN cases AS c ON c.id = cr.case_id
    JOIN missing_persons AS mp ON mp.id = c.missing_person_id
    LEFT JOIN police_officers AS req ON req.id = cr.requested_by_officer_id
    LEFT JOIN sp_accounts AS req_sp ON req_sp.id = cr.requested_by_officer_id
    LEFT JOIN police_officers AS app ON app.id = cr.approved_by_officer_id
    LEFT JOIN sp_accounts AS app_sp ON app_sp.id = cr.approved_by_officer_id
    WHERE ${whereClause}
    ORDER BY cr.created_at DESC
  `).all(...params);

  return rows.map(row => serializeReferral(row, officer));
}

function decideCaseReferral(db, officer, referralId, body) {
  const decision = text(body.decision, "Decision", 30, true);
  if (!REFERRAL_DECISIONS.includes(decision)) {
    throw httpError(400, "Decision must be Approved, Declined, or Completed.");
  }
  const decisionNotes = text(body.decisionNotes ?? body.notes, "Decision notes", 1000);

  const existing = db.prepare(`
    SELECT cr.*, c.case_id AS case_code, c.id AS case_internal_id
    FROM case_referrals AS cr
    JOIN cases AS c ON c.id = cr.case_id
    WHERE cr.referral_id = ?
  `).get(referralId);
  if (!existing) throw httpError(404, "Station referral record not found.");

  const isTargetStation = existing.to_station.trim().toLowerCase() === (officer.station || "").trim().toLowerCase();
  if (!isSpUser(officer) && !isTargetStation) {
    writeAudit(db, officer.role || "police", officer.id, "auth.failed_access", "case_referral", existing.id, { referralId });
    throw httpError(403, "Only an authorized officer at the receiving police station may approve or decline this referral.");
  }

  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(`
      UPDATE case_referrals
      SET status = ?, approved_by_officer_id = ?, decision_notes = ?, decided_at = ?, updated_at = ?
      WHERE id = ?
    `).run(decision, officerFkId(officer), decisionNotes, now, now, existing.id);

    // Explicit approval required before transferring official case responsibility
    if (decision === "Approved" && existing.referral_type === "transfer") {
      db.prepare(`
        UPDATE cases
        SET assigned_station = ?, assigned_officer_id = ?, assigned_officer_name = ?, updated_at = ?
        WHERE id = ?
      `).run(existing.to_station, officerFkId(officer), officer.name, now, existing.case_internal_id);
    }

    db.prepare(`
      INSERT INTO case_activity (case_id, event_type, actor_type, actor_id, actor_label, summary, metadata, is_public, created_at)
      VALUES (?, 'referral.decided', ?, ?, ?, ?, ?, 0, ?)
    `).run(
      existing.case_internal_id,
      officer.role || "police",
      officer.id,
      `${officer.name} (${officer.policeId})`,
      `Station ${existing.to_station} marked ${existing.referral_type} referral ${existing.referral_id} as ${decision}.`,
      JSON.stringify({ referralId: existing.referral_id, decision, transferApplied: decision === "Approved" && existing.referral_type === "transfer" }),
      now
    );

    createPoliceNotification(db, {
      station: existing.from_station,
      caseCode: existing.case_code,
      category: "station_referral",
      message: `${existing.to_station} ${decision.toLowerCase()} ${existing.referral_type} referral ${existing.referral_id} for case ${existing.case_code}.`,
      createdAt: now
    });

    writeAudit(db, officer.role || "police", officer.id, "referral.decided", "case", existing.case_internal_id, {
      referralId: existing.referral_id,
      caseId: existing.case_code,
      decision,
      referralType: existing.referral_type,
      decisionNotes
    }, now);
  })();

  const updated = db.prepare(`
    SELECT cr.*, c.case_id AS case_code, c.current_status, mp.name AS person_name,
      mp.age, mp.gender, mp.location, mp.district, mp.last_seen_date, mp.clothing, mp.circumstances, mp.reporter_phone,
      COALESCE(req.name, req_sp.name, 'Officer') AS requester_name,
      COALESCE(req.police_id, req_sp.sp_id, '') AS requester_police_id,
      COALESCE(app.name, app_sp.name, '') AS approver_name,
      COALESCE(app.police_id, app_sp.sp_id, '') AS approver_police_id
    FROM case_referrals AS cr
    JOIN cases AS c ON c.id = cr.case_id
    JOIN missing_persons AS mp ON mp.id = c.missing_person_id
    LEFT JOIN police_officers AS req ON req.id = cr.requested_by_officer_id
    LEFT JOIN sp_accounts AS req_sp ON req_sp.id = cr.requested_by_officer_id
    LEFT JOIN police_officers AS app ON app.id = cr.approved_by_officer_id
    LEFT JOIN sp_accounts AS app_sp ON app_sp.id = cr.approved_by_officer_id
    WHERE cr.referral_id = ?
  `).get(referralId);
  return serializeReferral(updated, officer);
}

module.exports = {
  REFERRAL_DECISIONS,
  REFERRAL_TYPES,
  SHARED_SCOPES,
  createCaseReferral,
  decideCaseReferral,
  listCaseReferrals
};
