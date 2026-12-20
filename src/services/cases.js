const crypto = require("node:crypto");
const { httpError } = require("../utils/http");
const { isLawEnforcementRole, isLawEnforcementUser, officerFkId } = require("../utils/auth");
const { nextSequentialCode } = require("../utils/codes");
const { boundedInteger, obfuscateCoordinate, parseGeoLocation, text, validDate, validateGender, validatePhoto } = require("../utils/validation");
const { writeAudit } = require("./audit");

const CASE_STATUSES = [
  "Report Submitted",
  "Under Verification",
  "FIR Registered",
  "Investigation Started",
  "Person Found",
  "Case Closed"
];

const ALLOWED_TRANSITIONS = {
  "Under Verification": ["Under Verification", "FIR Registered", "Investigation Started", "Person Found"],
  "FIR Registered": ["FIR Registered", "Investigation Started", "Person Found"],
  "Investigation Started": ["Investigation Started", "Person Found"],
  "Person Found": ["Person Found", "Investigation Started", "Case Closed"],
  "Case Closed": []
};

const CASE_SELECT = `
  SELECT cases.id AS internal_id, cases.case_id, cases.missing_person_id,
    cases.citizen_id, cases.assigned_officer_id, cases.assigned_officer_name, cases.assigned_station,
    cases.current_status, cases.current_remarks, cases.verified, cases.closed_at,
    cases.is_archived, cases.archived_at, cases.archived_by_sp_id, cases.archived_by_sp_name, cases.archive_remarks,
    cases.disaster_mode, cases.disaster_event, cases.data_quality_score, cases.data_quality_warnings,
    cases.created_at, cases.updated_at,
    missing_persons.name, missing_persons.age, missing_persons.gender,
    missing_persons.height, missing_persons.weight, missing_persons.build,
    missing_persons.identification_marks, missing_persons.languages, missing_persons.photo,
    missing_persons.last_seen_date, missing_persons.last_seen_time, missing_persons.location,
    missing_persons.district, missing_persons.city, missing_persons.latitude, missing_persons.longitude,
    missing_persons.clothing, missing_persons.belongings, missing_persons.circumstances,
    missing_persons.reporter_name, missing_persons.reporter_relation,
    missing_persons.reporter_phone, missing_persons.reporter_email,
    missing_persons.police_station_contacted, missing_persons.complaint_reference,
    missing_persons.police_notes, citizens.name AS citizen_name,
    police_officers.name AS assigned_officer_name_join,
    police_officers.police_id AS assigned_police_id
  FROM cases
  JOIN missing_persons ON missing_persons.id = cases.missing_person_id
  JOIN citizens ON citizens.id = cases.citizen_id
  LEFT JOIN police_officers ON police_officers.id = cases.assigned_officer_id
`;

function writeHistory(db, options) {
  db.prepare(`
    INSERT INTO case_status_history
      (case_id, status, remarks, actor_type, actor_id, officer_id, citizen_id,
       officer_name, officer_police_id, police_station, created_at)
    VALUES
      (@caseId, @status, @remarks, @actorType, @actorId, @officerId, @citizenId,
       @officerName, @officerPoliceId, @policeStation, @createdAt)
  `).run(options);
}

function writeNotification(db, citizenId, caseId, status, message, timestamp) {
  db.prepare(`
    INSERT INTO notifications (citizen_id, case_id, message, status, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(citizenId, caseId, message, status, timestamp);
}

function caseHistory(db, internalId) {
  return db.prepare(`
    SELECT history.status, history.remarks, history.actor_type, history.created_at,
      history.officer_name, history.officer_police_id, history.police_station,
      citizens.name AS citizen_name
    FROM case_status_history AS history
    LEFT JOIN citizens ON citizens.id = history.citizen_id
    WHERE history.case_id = ?
    ORDER BY history.created_at ASC, history.id ASC
  `).all(internalId).map(entry => ({
    status: entry.status,
    remarks: entry.remarks,
    actorType: entry.actor_type,
    actorName: entry.actor_type === "police" ? entry.officer_name : (entry.citizen_name || "Citizen"),
    policeId: entry.officer_police_id,
    policeStation: entry.police_station,
    createdAt: entry.created_at
  }));
}

function allowedNextStatuses(currentStatus, verified) {
  if (!verified) return [];
  return ALLOWED_TRANSITIONS[currentStatus] || [];
}

function serializeCase(db, row, role) {
  const fullHistory = caseHistory(db, row.internal_id);
  const resolvedOfficerName = row.assigned_officer_name || row.assigned_officer_name_join || "";
  const result = {
    caseId: row.case_id,
    missingPersonId: row.missing_person_id,
    citizenId: row.citizen_id,
    personName: row.name,
    age: row.age,
    gender: row.gender,
    height: row.height,
    weight: row.weight,
    build: row.build,
    identificationMarks: row.identification_marks,
    languages: row.languages,
    lastSeenDate: row.last_seen_date,
    lastSeenTime: row.last_seen_time,
    location: row.location,
    district: row.district || "",
    city: row.city || "",
    latitude: typeof row.latitude === "number" ? row.latitude : null,
    longitude: typeof row.longitude === "number" ? row.longitude : null,
    clothing: row.clothing,
    circumstances: row.circumstances,
    reporterName: row.reporter_name,
    reporterRelation: row.reporter_relation,
    currentStatus: row.current_status,
    currentRemarks: row.current_remarks,
    verified: Boolean(row.verified),
    assignedStation: row.assigned_station,
    assignedOfficer: (resolvedOfficerName || row.assigned_officer_id) ? {
      name: resolvedOfficerName || "Assigned Officer",
      policeId: row.assigned_police_id || ""
    } : null,
    closedAt: row.closed_at || (row.current_status === "Case Closed"
      ? ((fullHistory.slice().reverse().find(entry => entry.status === "Case Closed")?.createdAt) || row.updated_at)
      : ""),
    disasterMode: Boolean(row.disaster_mode),
    disasterEvent: row.disaster_event || "",
    dataQualityScore: Number(row.data_quality_score ?? 100),
    dataQualityWarnings: (() => {
      try { return JSON.parse(row.data_quality_warnings || "[]"); } catch { return []; }
    })(),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    history: fullHistory
  };

  if (isLawEnforcementRole(role)) {
    result.citizenName = row.citizen_name;
    result.reporterPhone = row.reporter_phone;
    result.reporterEmail = row.reporter_email;
    result.policeStationContacted = row.police_station_contacted;
    result.complaintReference = row.complaint_reference;
    result.policeNotes = row.police_notes;
    result.assignedOfficerId = row.assigned_officer_id || "";
    result.allowedTransitions = allowedNextStatuses(row.current_status, Boolean(row.verified));
    result.isArchived = Boolean(row.is_archived);
    result.archivedAt = row.archived_at || "";
    result.archivedBySpId = row.archived_by_sp_id || "";
    result.archivedBySpName = row.archived_by_sp_name || "";
    result.archiveRemarks = row.archive_remarks || "";
  }
  return result;
}

function serializePublicCase(row) {
  return {
    caseId: row.case_id,
    personName: row.name,
    age: row.age,
    gender: row.gender,
    height: row.height,
    build: row.build,
    identificationMarks: row.identification_marks,
    languages: row.languages,
    photo: row.photo,
    lastSeenDate: row.last_seen_date,
    lastSeenTime: row.last_seen_time,
    location: row.location,
    district: row.district || "",
    city: row.city || "",
    approxLatitude: obfuscateCoordinate(row.latitude),
    approxLongitude: obfuscateCoordinate(row.longitude),
    clothing: row.clothing,
    disasterMode: Boolean(row.disaster_mode),
    disasterEvent: row.disaster_event || "",
    assignedStation: row.assigned_station,
    currentStatus: row.current_status,
    verified: true,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function getCaseRow(db, caseId) {
  return db.prepare(`${CASE_SELECT} WHERE cases.case_id = ?`).get(caseId);
}

function computeInitialDataQuality(body, geo) {
  const missing = [];
  const checks = [
    [body.height !== null && body.height !== undefined && body.height !== "", "Add approximate height (cm) to aid candidate matching."],
    [Boolean(text(body.build, "Build", 120)), "Add build/complexion details."],
    [Boolean(text(body.marks, "Marks", 250)), "Add identification marks (birthmark, scar, tattoo)."],
    [Boolean(text(body.languages, "Languages", 150)), "List spoken languages."],
    [Boolean(text(body.clothing, "Clothing", 250)), "Describe clothing worn when last seen."],
    [text(body.circumstances, "Circumstances", 2000).length >= 20, "Add fuller last-seen circumstances or medical needs."],
    [geo.latitude !== null && geo.longitude !== null, "Add map/district coordinates for localized alerts."],
    [Boolean(text(body.station, "Station", 120) || text(body.complaint, "Complaint", 100)), "Add local police station contacted or FIR/CSR number."]
  ];
  let passed = 0;
  for (const [ok, msg] of checks) {
    if (ok) passed += 1;
    else missing.push(msg);
  }
  return {
    score: Math.max(20, Math.min(100, Math.round((passed / checks.length) * 100))),
    warnings: missing
  };
}

function createMissingCase(db, citizen, body) {
  const name = text(body.name, "Person's name", 100, true);
  const age = boundedInteger(body.age, "Age", 0, 120, true);
  const height = boundedInteger(body.height, "Height", 30, 250);
  const weight = boundedInteger(body.weight, "Weight", 1, 300);
  const gender = validateGender(body.gender);
  const lastSeenDate = text(body.date, "Last-seen date", 10, true);
  if (!validDate(lastSeenDate)) throw httpError(400, "Enter a valid last-seen date.");
  const lastSeenTime = text(body.time, "Last-seen time", 5);
  if (lastSeenTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(lastSeenTime)) {
    throw httpError(400, "Enter a valid last-seen time.");
  }
  const location = text(body.location, "Last-seen location", 250, true);
  const geo = parseGeoLocation(body, location);
  const reporterRelation = text(body.relation, "Relationship", 80);
  const policeStation = text(body.station, "Police station", 120);
  const complaintReference = text(body.complaint, "Complaint reference", 100);
  const policeNotes = text(body.policeNotes, "Police notes", 2000);
  const disasterMode = Boolean(body.disasterMode) ? 1 : 0;
  const disasterEvent = disasterMode ? (text(body.disasterEvent, "Disaster event / zone", 120) || "Disaster Emergency Response") : "";
  const quality = computeInitialDataQuality(body, geo);
  const image = validatePhoto(body.photo, { required: true });

  const id = crypto.randomUUID();
  const caseId = nextSequentialCode(db, "cases", "case_id", "FH");
  const now = new Date().toISOString();
  const status = "Report Submitted";

  const create = db.transaction(() => {
    db.prepare(`
      INSERT INTO missing_persons
        (id, citizen_id, name, age, gender, height, weight, build, identification_marks,
         languages, photo, last_seen_date, last_seen_time, location, district, city, latitude, longitude,
         clothing, belongings, circumstances, reporter_name, reporter_relation, reporter_phone, reporter_email,
         police_station_contacted, complaint_reference, police_notes, created_at)
      VALUES
        (@id, @citizenId, @name, @age, @gender, @height, @weight, @build, @marks,
         @languages, @photo, @date, @time, @location, @district, @city, @latitude, @longitude,
         @clothing, @belongings, @circumstances, @reporterName, @relation, @reporterPhone, @reporterEmail,
         @station, @complaint, @policeNotes, @createdAt)
    `).run({
      id,
      citizenId: citizen.id,
      name,
      age,
      gender,
      height,
      weight,
      build: text(body.build, "Build", 120),
      marks: text(body.marks, "Identification marks", 250),
      languages: text(body.languages, "Languages", 150),
      photo: image,
      date: lastSeenDate,
      time: lastSeenTime,
      location,
      district: geo.district,
      city: geo.city,
      latitude: geo.latitude,
      longitude: geo.longitude,
      clothing: text(body.clothing, "Clothing", 250),
      belongings: text(body.belongings, "Belongings", 250),
      circumstances: text(body.circumstances, "Circumstances", 2000),
      reporterName: citizen.name,
      relation: reporterRelation,
      reporterPhone: citizen.phone,
      reporterEmail: citizen.email,
      station: policeStation,
      complaint: complaintReference,
      policeNotes,
      createdAt: now
    });

    const caseInternalId = crypto.randomUUID();
    db.prepare(`
      INSERT INTO cases
        (id, case_id, missing_person_id, citizen_id, current_status, current_remarks, verified,
         disaster_mode, disaster_event, data_quality_score, data_quality_warnings, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'Report submitted and awaiting police verification.', 0, ?, ?, ?, ?, ?, ?)
    `).run(
      caseInternalId, caseId, id, citizen.id, status,
      disasterMode, disasterEvent, quality.score, JSON.stringify(quality.warnings),
      now, now
    );

    writeHistory(db, {
      caseId: caseInternalId,
      status,
      remarks: "Report submitted and awaiting police verification.",
      actorType: "citizen",
      actorId: citizen.id,
      officerId: null,
      citizenId: citizen.id,
      officerName: "",
      officerPoliceId: "",
      policeStation: "",
      createdAt: now
    });
    writeNotification(db, citizen.id, caseInternalId, status, `Case ${caseId} was submitted and is awaiting police verification.`, now);
    writeAudit(db, "citizen", citizen.id, "case.created", "case", caseInternalId, {
      caseId,
      personName: name,
      disasterMode: Boolean(disasterMode),
      dataQualityScore: quality.score
    }, now);
  });

  try {
    create();
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_FOREIGNKEY") {
      throw httpError(401, "Your account could not be verified. Please sign in again.");
    }
    throw error;
  }
  return { caseId, dataQuality: quality };
}

function isSystemWidePoliceAdmin(officer) {
  return officer?.role === "sp" || (officer?.role === "police" && ["admin", "sp"].includes(String(officer?.officerRole || "").toLowerCase()));
}

function policeScopeClause(officer, values) {
  if (officer?.role === "sp") {
    return "(1 = 1)";
  }
  values.push(officer?.id || "", officer?.station || "", officer?.station || "");
  return `(cases.is_archived = 0 AND (cases.assigned_officer_id = ? OR lower(trim(cases.assigned_station)) = lower(trim(?)) OR (cases.verified = 0 AND trim(cases.assigned_station) = '' AND cases.assigned_officer_id IS NULL) OR EXISTS (SELECT 1 FROM case_referrals cr WHERE cr.case_id = cases.id AND cr.status = 'Approved' AND lower(trim(cr.to_station)) = lower(trim(?)))))`;
}

function findCases(db, user, query = {}) {
  const where = [];
  const values = [];
  if (user.role === "citizen") {
    where.push("cases.citizen_id = ?");
    values.push(user.id);
    if (query.caseId) {
      where.push("cases.case_id = ?");
      values.push(query.caseId);
    }
  } else {
    if (query.onlyArchived && user.role !== "sp") {
      throw httpError(403, "Archived cases can only be accessed by a Superintendent of Police.");
    }
    if (query.onlyArchived) {
      where.push("cases.is_archived = 1");
    } else if (user.role !== "sp" || !query.includeArchived) {
      where.push("cases.is_archived = 0");
    }
    if (query.stationScoped && user.role !== "sp") {
      where.push(policeScopeClause(user, values));
    }
    if (query.caseId) {
      where.push("cases.case_id = ?");
      values.push(query.caseId);
    }
    if (query.search) {
      where.push("(instr(lower(cases.case_id), lower(?)) > 0 OR instr(lower(missing_persons.name), lower(?)) > 0 OR instr(lower(missing_persons.location), lower(?)) > 0 OR instr(lower(COALESCE(NULLIF(cases.assigned_officer_name, ''), police_officers.name, '')), lower(?)) > 0)");
      values.push(query.search, query.search, query.search, query.search);
    }
    if (query.officer) {
      where.push("instr(lower(COALESCE(NULLIF(cases.assigned_officer_name, ''), police_officers.name, '')), lower(?)) > 0");
      values.push(query.officer);
    }
    if (query.station) {
      where.push("instr(lower(cases.assigned_station), lower(?)) > 0");
      values.push(query.station);
    }
    if (query.onlyArchived) {
      where.push("cases.current_status = 'Case Closed'");
    } else {
      const wantClosedOnly = !query.excludeClosed && (query.onlyClosed || query.status === "Case Closed");
      if (wantClosedOnly) {
        where.push("cases.current_status = 'Case Closed'");
      } else {
        where.push("cases.current_status != 'Case Closed'");
        if (query.status) {
          where.push("cases.current_status = ?");
          values.push(query.status);
        }
      }
    }
  }
  const wantClosedOrder = isLawEnforcementUser(user) && !query.excludeClosed && (query.onlyArchived || query.onlyClosed || query.status === "Case Closed");
  const orderBy = query.onlyArchived
    ? (query.sort === "oldest"
      ? "COALESCE(NULLIF(cases.archived_at, ''), NULLIF(cases.closed_at, ''), cases.updated_at) ASC, cases.id ASC"
      : "COALESCE(NULLIF(cases.archived_at, ''), NULLIF(cases.closed_at, ''), cases.updated_at) DESC, cases.id DESC")
    : wantClosedOrder
      ? (query.sort === "oldest"
        ? "COALESCE(NULLIF(cases.closed_at, ''), cases.updated_at) ASC, cases.id ASC"
        : "COALESCE(NULLIF(cases.closed_at, ''), cases.updated_at) DESC, cases.id DESC")
      : "cases.updated_at DESC";
  const sql = `${CASE_SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ${orderBy}`;
  return db.prepare(sql).all(...values).map(row => serializeCase(db, row, user.role));
}

function canPoliceAccessCaseRow(officer, row, db = null) {
  if (!officer || !row || !isLawEnforcementUser(officer)) return false;
  if (officer.role === "sp") return true;
  if (row.is_archived) return false;
  if (row.assigned_officer_id && row.assigned_officer_id === officer.id) return true;
  if (row.assigned_station && officer.station && row.assigned_station.trim().toLowerCase() === officer.station.trim().toLowerCase()) {
    return true;
  }
  if (!row.verified && !String(row.assigned_station || "").trim() && !row.assigned_officer_id) {
    return true;
  }
  if (db && officer.station) {
    const approvedRef = db.prepare(`
      SELECT shared_scope FROM case_referrals
      WHERE case_id = ? AND status = 'Approved' AND lower(trim(to_station)) = lower(trim(?))
      LIMIT 1
    `).get(row.internal_id, officer.station);
    if (approvedRef) return true;
  }
  return false;
}

function assertPoliceCaseAccess(db, officer, caseId) {
  const row = getCaseRow(db, caseId);
  if (!row) throw httpError(404, "Case not found.");
  if (officer?.role === "police" && row.is_archived) {
    writeAudit(db, "police", officer.id, "auth.failed_access", "case", row.internal_id, {
      caseId: row.case_id,
      reason: "archived_case_restricted_to_sp"
    });
    throw httpError(403, "Archived case records are restricted to the Superintendent of Police.");
  }
  if (!canPoliceAccessCaseRow(officer, row, db)) {
    writeAudit(db, officer?.role || "police", officer?.id || "", "auth.failed_access", "case", row.internal_id, {
      caseId: row.case_id,
      officerStation: officer?.station || "",
      targetStation: row.assigned_station || ""
    });
    throw httpError(403, "Access restricted: this case belongs to another police station or officer.");
  }
  return row;
}

function getCaseById(db, user, caseId, options = {}) {
  if (!user || !caseId) return null;
  const row = getCaseRow(db, caseId);
  if (!row) return null;
  if (user.role === "citizen") {
    if (row.citizen_id !== user.id) {
      writeAudit(db, "citizen", user.id, "auth.failed_access", "case", row.internal_id, {
        caseId: row.case_id,
        reason: "ownership_mismatch"
      });
      return null;
    }
    return serializeCase(db, row, "citizen");
  }
  if (user.role === "police" && row.is_archived) {
    writeAudit(db, "police", user.id, "auth.failed_access", "case", row.internal_id, {
      caseId: row.case_id,
      reason: "archived_case_restricted_to_sp"
    });
    if (options.throwOnForbidden) {
      throw httpError(403, "Archived case records are restricted to the Superintendent of Police.");
    }
    return null;
  }
  if (options.stationScoped && !canPoliceAccessCaseRow(user, row, db)) {
    writeAudit(db, user.role, user.id, "auth.failed_access", "case", row.internal_id, {
      caseId: row.case_id,
      officerStation: user.station || "",
      targetStation: row.assigned_station || ""
    });
    if (options.throwOnForbidden) {
      throw httpError(403, "Access restricted: this case belongs to another police station or officer.");
    }
    return null;
  }
  const serialized = serializeCase(db, row, user.role);
  if (user.role === "police" && user.station && (!row.assigned_station || row.assigned_station.trim().toLowerCase() !== user.station.trim().toLowerCase()) && row.assigned_officer_id !== user.id) {
    const sharedRef = db.prepare(`
      SELECT shared_scope FROM case_referrals
      WHERE case_id = ? AND status = 'Approved' AND lower(trim(to_station)) = lower(trim(?))
      LIMIT 1
    `).get(row.internal_id, user.station);
    if (sharedRef && sharedRef.shared_scope === "summary") {
      serialized.policeNotes = "[Restricted by coordinating station summary-only permission]";
      serialized.reporterEmail = "[Restricted]";
      serialized.reporterPhone = "[Restricted]";
    }
  }
  return serialized;
}

function listPublicCases(db, filters = {}) {
  const where = ["cases.verified = 1", "cases.current_status NOT IN ('Person Found', 'Case Closed')"];
  const values = [];
  if (filters.district) {
    where.push("(instr(lower(missing_persons.district), lower(?)) > 0 OR instr(lower(missing_persons.location), lower(?)) > 0)");
    values.push(filters.district, filters.district);
  }
  if (filters.city) {
    where.push("(instr(lower(missing_persons.city), lower(?)) > 0 OR instr(lower(missing_persons.location), lower(?)) > 0)");
    values.push(filters.city, filters.city);
  }
  if (filters.status) {
    where.push("cases.current_status = ?");
    values.push(filters.status);
  }
  if (filters.dateFrom) {
    where.push("missing_persons.last_seen_date >= ?");
    values.push(filters.dateFrom);
  }
  if (filters.dateTo) {
    where.push("missing_persons.last_seen_date <= ?");
    values.push(filters.dateTo);
  }
  return db.prepare(`
    ${CASE_SELECT}
    WHERE ${where.join(" AND ")}
    ORDER BY cases.updated_at DESC
  `).all(...values).map(serializePublicCase);
}

function getPublicCaseById(db, caseId) {
  const row = db.prepare(`
    ${CASE_SELECT}
    WHERE cases.case_id = ? AND cases.verified = 1 AND cases.current_status NOT IN ('Person Found', 'Case Closed')
  `).get(caseId);
  return row ? serializePublicCase(row) : null;
}

function notifyStatusChange(db, row, status, remarks, officer, timestamp) {
  const message = remarks
    ? `Case ${row.case_id} status changed to ${status}. Police update: ${remarks}`
    : `Case ${row.case_id} status changed to ${status}.`;
  writeNotification(db, row.citizen_id, row.internal_id, status, message, timestamp);
  writeHistory(db, {
    caseId: row.internal_id,
    status,
    remarks,
    actorType: officer.role || "police",
    actorId: officer.id,
    officerId: officerFkId(officer),
    citizenId: null,
    officerName: officer.name,
    officerPoliceId: officer.spId || officer.policeId || "",
    policeStation: officer.station,
    createdAt: timestamp
  });
  writeAudit(db, officer.role || "police", officer.id, "case.status_updated", "case", row.internal_id, {
    caseId: row.case_id,
    status,
    remarks
  }, timestamp);
}

function verifyCase(db, caseId, officer, body = {}) {
  const existing = assertPoliceCaseAccess(db, officer, caseId);
  if (existing.verified) throw httpError(409, "This case has already been verified.");
  const officerName = text(body.officerName, "Handling officer name", 100) || existing.assigned_officer_name || officer.name;
  const station = text(body.station, "Assigned station", 120) || existing.assigned_station || officer.station;
  const assignedOfficerId = existing.assigned_officer_id || officerFkId(officer);
  const timestamp = new Date().toISOString();

  db.transaction(() => {
    db.prepare(`
      UPDATE cases
      SET verified = 1, current_status = 'Under Verification',
        current_remarks = 'Report verified and assigned for investigation.',
        assigned_officer_id = ?, assigned_officer_name = ?, assigned_station = ?, updated_at = ?
      WHERE id = ?
    `).run(assignedOfficerId, officerName, station, timestamp, existing.internal_id);
    const row = getCaseRow(db, caseId);
    notifyStatusChange(db, row, "Under Verification", "Report verified and assigned for investigation.", {
      ...officer,
      name: officerName,
      station
    }, timestamp);
    writeAudit(db, officer.role || "police", officer.id, "case.verified", "case", existing.internal_id, {
      caseId: existing.case_id,
      officerName,
      station
    }, timestamp);
  })();

  return serializeCase(db, getCaseRow(db, caseId), officer.role);
}

function updateCaseOfficer(db, caseId, officer, body) {
  const officerName = text(body.officerName, "Handling officer name", 100, true);
  const stationInput = text(body.station, "Assigned station", 120);
  const existing = assertPoliceCaseAccess(db, officer, caseId);

  const resolvedStation = stationInput || existing.assigned_station || officer.station;
  const resolvedOfficerId = existing.assigned_officer_id || officerFkId(officer);
  const timestamp = new Date().toISOString();

  db.transaction(() => {
    db.prepare(`
      UPDATE cases
      SET assigned_officer_id = ?, assigned_officer_name = ?, assigned_station = ?, updated_at = ?
      WHERE id = ?
    `).run(resolvedOfficerId, officerName, resolvedStation, timestamp, existing.internal_id);

    writeAudit(db, officer.role || "police", officer.id, "case.officer_updated", "case", existing.internal_id, {
      caseId: existing.case_id,
      officerName,
      station: resolvedStation
    }, timestamp);

    const stationSuffix = resolvedStation ? ` (${resolvedStation})` : "";
    writeNotification(
      db,
      existing.citizen_id,
      existing.internal_id,
      existing.current_status,
      `Case ${existing.case_id} handling officer updated to ${officerName}${stationSuffix}.`,
      timestamp
    );
  })();

  return serializeCase(db, getCaseRow(db, caseId), officer.role);
}

function applyCaseStatusTransition(db, existing, officer, status, remarks, timestamp, options = {}) {
  if (!CASE_STATUSES.includes(status)) throw httpError(400, "Choose a valid case status.");
  if (!existing.verified) throw httpError(409, "Verify the report before updating its case status.");
  if (existing.current_status === "Case Closed") throw httpError(409, "This case is already closed.");
  if (status === "Case Closed" && existing.current_status !== "Person Found") {
    throw httpError(409, "Mark the person as found and review the case before closing it.");
  }
  if (status === "Case Closed" && !remarks) {
    throw httpError(400, "Enter the police closure remarks before closing this case.");
  }
  const allowed = allowedNextStatuses(existing.current_status, Boolean(existing.verified));
  if (!allowed.includes(status)) {
    throw httpError(409, `Cannot change case status from "${existing.current_status}" to "${status}".`);
  }

  const customOfficerName = text(options.officerName, "Handling officer name", 100);
  const customStation = text(options.station, "Assigned station", 120);
  const resolvedOfficerName = customOfficerName || existing.assigned_officer_name || officer.name;
  const resolvedStation = customStation || existing.assigned_station || officer.station;
  const resolvedOfficerId = existing.assigned_officer_id || officerFkId(officer);

  const closedAt = status === "Case Closed" ? timestamp : (existing.closed_at || "");
  db.prepare(`
    UPDATE cases
    SET current_status = ?, current_remarks = ?, assigned_officer_id = ?, assigned_officer_name = ?, assigned_station = ?, closed_at = ?, updated_at = ?
    WHERE id = ?
  `).run(status, remarks, resolvedOfficerId, resolvedOfficerName, resolvedStation, closedAt, timestamp, existing.internal_id);
  const row = getCaseRow(db, existing.case_id);
  notifyStatusChange(db, row, status, remarks, {
    ...officer,
    name: resolvedOfficerName,
    station: resolvedStation
  }, timestamp);
  return row;
}

function updateCaseStatus(db, caseId, officer, body) {
  const status = text(body.status, "Status", 40, true);
  if (!CASE_STATUSES.includes(status)) throw httpError(400, "Choose a valid case status.");
  const remarks = text(body.remarks, "Investigation remarks", 2000);
  const officerName = text(body.officerName, "Handling officer name", 100);
  const station = text(body.station, "Assigned station", 120);
  const existing = assertPoliceCaseAccess(db, officer, caseId);
  const timestamp = new Date().toISOString();

  db.transaction(() => {
    applyCaseStatusTransition(db, existing, officer, status, remarks, timestamp, { officerName, station });
  })();

  return serializeCase(db, getCaseRow(db, caseId), officer.role);
}

function archiveCase(db, caseId, spUser, body = {}) {
  if (!spUser || spUser.role !== "sp") {
    throw httpError(403, "Only a Superintendent of Police (SP) can archive closed cases.");
  }
  const existing = getCaseRow(db, caseId);
  if (!existing) throw httpError(404, "Case not found.");
  if (existing.current_status !== "Case Closed") {
    throw httpError(409, "Only officially closed cases can be moved into Archived Cases.");
  }
  if (existing.is_archived) {
    throw httpError(409, "This case has already been archived.");
  }
  const remarks = text(body.remarks, "Archive remarks", 2000) || "Archived by Superintendent of Police.";
  const nowIso = new Date().toISOString();

  db.transaction(() => {
    db.prepare(`
      UPDATE cases
      SET is_archived = 1, archived_at = ?, archived_by_sp_id = ?, archived_by_sp_name = ?, archive_remarks = ?, updated_at = ?
      WHERE id = ?
    `).run(nowIso, spUser.spId || spUser.id, spUser.name, remarks, nowIso, existing.internal_id);

    db.prepare(`
      INSERT INTO case_activity (case_id, event_type, actor_type, actor_id, actor_label, summary, metadata, is_public, created_at)
      VALUES (?, 'case.archived', 'sp', ?, ?, ?, ?, 0, ?)
    `).run(
      existing.internal_id,
      spUser.id,
      `${spUser.name} (${spUser.spId} · SP)`,
      `Case archived by Superintendent of Police: ${remarks}`,
      JSON.stringify({ caseId: existing.case_id, spId: spUser.spId, remarks }),
      nowIso
    );

    writeAudit(db, "sp", spUser.id, "case.archived", "case", existing.internal_id, {
      caseId: existing.case_id,
      spId: spUser.spId,
      remarks
    }, nowIso);
  })();

  return serializeCase(db, getCaseRow(db, caseId), "sp");
}

function restoreArchivedCase(db, caseId, spUser, body = {}) {
  if (!spUser || spUser.role !== "sp") {
    throw httpError(403, "Only a Superintendent of Police (SP) can restore archived cases.");
  }
  const existing = getCaseRow(db, caseId);
  if (!existing) throw httpError(404, "Case not found.");
  if (!existing.is_archived) {
    throw httpError(409, "This case is not currently archived.");
  }
  const remarks = text(body.remarks, "Restore remarks", 1000) || "Retrieved from archive by Superintendent of Police.";
  const nowIso = new Date().toISOString();

  db.transaction(() => {
    db.prepare(`
      UPDATE cases
      SET is_archived = 0, updated_at = ?
      WHERE id = ?
    `).run(nowIso, existing.internal_id);

    db.prepare(`
      INSERT INTO case_activity (case_id, event_type, actor_type, actor_id, actor_label, summary, metadata, is_public, created_at)
      VALUES (?, 'case.unarchived', 'sp', ?, ?, ?, ?, 0, ?)
    `).run(
      existing.internal_id,
      spUser.id,
      `${spUser.name} (${spUser.spId} · SP)`,
      `Case restored from archive by Superintendent of Police: ${remarks}`,
      JSON.stringify({ caseId: existing.case_id, spId: spUser.spId, remarks }),
      nowIso
    );

    writeAudit(db, "sp", spUser.id, "case.unarchived", "case", existing.internal_id, {
      caseId: existing.case_id,
      spId: spUser.spId,
      remarks
    }, nowIso);
  })();

  return serializeCase(db, getCaseRow(db, caseId), "sp");
}

function getPoliceMetrics(db, officer = null) {
  const spAdmin = officer && isSystemWidePoliceAdmin(officer);
  const scopeOfficer = officer && !spAdmin ? officer : null;
  const caseValues = [];
  const caseWhere = scopeOfficer ? `WHERE ${policeScopeClause(scopeOfficer, caseValues)}` : "";
  const caseStats = db.prepare(`
    SELECT
      COUNT(*) AS total_cases,
      SUM(CASE WHEN verified = 0 AND is_archived = 0 THEN 1 ELSE 0 END) AS awaiting_verification,
      SUM(CASE WHEN verified = 1 AND current_status != 'Case Closed' AND is_archived = 0 THEN 1 ELSE 0 END) AS active_cases,
      SUM(CASE WHEN current_status = 'Person Found' AND is_archived = 0 THEN 1 ELSE 0 END) AS person_found,
      SUM(CASE WHEN current_status = 'Case Closed' AND is_archived = 0 THEN 1 ELSE 0 END) AS closed_cases,
      SUM(CASE WHEN is_archived = 1 THEN 1 ELSE 0 END) AS archived_cases
    FROM cases
    ${caseWhere}
  `).get(...caseValues);

  const closedRows = db.prepare(`
    SELECT created_at, COALESCE(NULLIF(closed_at, ''), updated_at) AS end_at
    FROM cases
    ${caseWhere ? `${caseWhere} AND` : "WHERE"} current_status = 'Case Closed'
  `).all(...caseValues);
  const resolutionHours = [];
  for (const row of closedRows) {
    const startMs = Date.parse(row.created_at);
    const endMs = Date.parse(row.end_at);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      resolutionHours.push((endMs - startMs) / (1000 * 60 * 60));
    }
  }
  const avgResolutionHours = resolutionHours.length
    ? Math.round((resolutionHours.reduce((a, b) => a + b, 0) / resolutionHours.length) * 10) / 10
    : 0;
  const avgResolutionDays = Math.round((avgResolutionHours / 24) * 10) / 10;

  const foundValues = [];
  const foundWhere = scopeOfficer
    ? `((found.matched_case_id IS NOT NULL AND (cases.assigned_officer_id = ? OR lower(trim(cases.assigned_station)) = lower(trim(?)))) OR (found.matched_case_id IS NULL AND found.status NOT IN ('Matched to case', 'Resolved')))`
    : "found.status NOT IN ('Matched to case', 'Resolved')";
  if (scopeOfficer) foundValues.push(scopeOfficer.id || "", scopeOfficer.station || "");
  const foundStats = db.prepare(`
    SELECT COUNT(*) AS open_found
    FROM found_reports AS found
    LEFT JOIN cases ON cases.id = found.matched_case_id
    WHERE found.status NOT IN ('Matched to case', 'Resolved') AND ${foundWhere}
  `).get(...foundValues);

  const tipValues = [];
  const tipScope = scopeOfficer ? `AND ${policeScopeClause(scopeOfficer, tipValues)}` : "";
  const tipStats = db.prepare(`
    SELECT COUNT(*) AS new_tips
    FROM case_tips
    JOIN cases ON cases.id = case_tips.case_id
    WHERE case_tips.status IN ('New', 'Follow-up Required') ${tipScope}
  `).get(...tipValues);

  return {
    totalCases: Number(caseStats?.total_cases || 0),
    awaitingVerification: Number(caseStats?.awaiting_verification || 0),
    activeCases: Number(caseStats?.active_cases || 0),
    personFound: Number(caseStats?.person_found || 0),
    closedCases: Number(caseStats?.closed_cases || 0),
    archivedCases: spAdmin ? Number(caseStats?.archived_cases || 0) : 0,
    foundReports: Number(foundStats?.open_found || 0),
    openTips: Number(tipStats?.new_tips || 0),
    avgResolutionHours,
    avgResolutionDays
  };
}

module.exports = {
  ALLOWED_TRANSITIONS,
  CASE_STATUSES,
  allowedNextStatuses,
  applyCaseStatusTransition,
  archiveCase,
  assertPoliceCaseAccess,
  canPoliceAccessCaseRow,
  createMissingCase,
  findCases,
  getCaseById,
  getCaseRow,
  getPoliceMetrics,
  getPublicCaseById,
  isSystemWidePoliceAdmin,
  listPublicCases,
  policeScopeClause,
  restoreArchivedCase,
  serializeCase,
  updateCaseOfficer,
  updateCaseStatus,
  verifyCase
};
