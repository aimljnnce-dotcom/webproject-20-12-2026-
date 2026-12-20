function writeAudit(db, actorType, actorId, action, entityType, entityId, details, timestamp = new Date().toISOString()) {
  db.prepare(`
    INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, details, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(actorType, actorId, action, entityType, entityId, JSON.stringify(details || {}), timestamp);
}

function safeParseJson(value) {
  try {
    return JSON.parse(value || "{}");
  } catch {
    return {};
  }
}

function listAuditLogs(db, { action = "", search = "", limit = 100, policeUser = null, stationScoped = false } = {}) {
  const where = [];
  const values = [];
  const isSp = policeUser?.role === "sp";
  if (stationScoped && policeUser && !isSp) {
    where.push(`(
      (audit.actor_type = 'police' AND (audit.actor_id = ? OR lower(trim(COALESCE(officers.station, ''))) = lower(trim(?))))
      OR (audit.entity_type IN ('case', 'case_evidence', 'case_tip') AND EXISTS (
        SELECT 1 FROM cases c
        WHERE c.id = audit.entity_id
          AND c.is_archived = 0
          AND (c.assigned_officer_id = ? OR lower(trim(c.assigned_station)) = lower(trim(?)) OR (c.verified = 0 AND trim(c.assigned_station) = '' AND c.assigned_officer_id IS NULL))
      ))
      OR (audit.entity_type = 'found_report' AND EXISTS (
        SELECT 1 FROM found_reports fr
        LEFT JOIN police_officers fo ON fo.id = fr.assigned_officer_id
        WHERE fr.id = audit.entity_id
          AND (fr.assigned_officer_id IS NULL OR fr.assigned_officer_id = ? OR lower(trim(COALESCE(fo.station, ''))) = lower(trim(?)))
      ))
    )`);
    values.push(
      policeUser.id || "", policeUser.station || "",
      policeUser.id || "", policeUser.station || "",
      policeUser.id || "", policeUser.station || ""
    );
  }
  if (action) {
    where.push("audit.action = ?");
    values.push(action);
  }
  if (search) {
    where.push("(instr(lower(audit.action), lower(?)) > 0 OR instr(lower(audit.details), lower(?)) > 0 OR instr(lower(audit.entity_type), lower(?)) > 0 OR instr(lower(COALESCE(sp.sp_id, officers.police_id, citizens.email, audit.actor_id)), lower(?)) > 0)");
    values.push(search, search, search, search);
  }
  const cappedLimit = Math.max(1, Math.min(200, Number(limit) || 100));
  values.push(cappedLimit);

  return db.prepare(`
    SELECT audit.id, audit.actor_type, audit.actor_id, audit.action, audit.entity_type,
      audit.entity_id, audit.details, audit.created_at,
      officers.name AS officer_name, officers.police_id AS officer_police_id,
      sp.name AS sp_name, sp.sp_id AS sp_code,
      citizens.name AS citizen_name, citizens.email AS citizen_email
    FROM audit_log AS audit
    LEFT JOIN police_officers AS officers ON audit.actor_type = 'police' AND officers.id = audit.actor_id
    LEFT JOIN sp_accounts AS sp ON audit.actor_type = 'sp' AND sp.id = audit.actor_id
    LEFT JOIN citizens AS citizens ON audit.actor_type = 'citizen' AND citizens.id = audit.actor_id
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY audit.created_at DESC, audit.id DESC
    LIMIT ?
  `).all(...values).map(row => ({
    id: row.id,
    actorType: row.actor_type,
    actorId: row.actor_id,
    actorLabel: row.actor_type === "sp"
      ? `${row.sp_name || "Superintendent of Police"} (${row.sp_code || row.actor_id} · SP)`
      : row.actor_type === "police"
        ? `${row.officer_name || "Police"} (${row.officer_police_id || row.actor_id})`
        : row.actor_type === "citizen"
          ? `${row.citizen_name || "Citizen"} (${row.citizen_email || row.actor_id})`
          : row.actor_type === "public"
            ? `Public visitor (${row.actor_id})`
            : `System (${row.actor_id})`,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    details: safeParseJson(row.details),
    createdAt: row.created_at
  }));
}

module.exports = {
  listAuditLogs,
  writeAudit
};
