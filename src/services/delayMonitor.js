const crypto = require("node:crypto");
const { httpError } = require("../utils/http");
const { requireSupervisor } = require("../utils/auth");
const { text } = require("../utils/validation");
const { assertPoliceCaseAccess, policeScopeClause } = require("./cases");
const { listPoliceTasks } = require("./tasks");
const { createPoliceNotification } = require("./alertCenter");
const { writeAudit } = require("./audit");

function getDelayMonitoringSummary(db, officer, options = {}) {
  const staleHours = Math.max(12, Math.min(720, Number(options.staleHours) || 48));
  const thresholdIso = new Date(Date.now() - staleHours * 3600 * 1000).toISOString();

  const caseValues = [];
  const scope = policeScopeClause(officer, caseValues);
  const staleRows = db.prepare(`
    SELECT cases.case_id AS caseId, cases.current_status AS currentStatus, cases.verified,
      cases.assigned_station AS assignedStation, cases.assigned_officer_name AS assignedOfficerName,
      cases.created_at AS createdAt, cases.updated_at AS updatedAt,
      missing_persons.name AS personName, missing_persons.district, missing_persons.location
    FROM cases
    JOIN missing_persons ON missing_persons.id = cases.missing_person_id
    WHERE cases.current_status != 'Case Closed'
      AND cases.updated_at <= ?
      AND ${scope}
    ORDER BY cases.updated_at ASC
  `).all(thresholdIso, ...caseValues);

  const tasks = listPoliceTasks(db, officer).filter(t => !["Completed", "Reviewed"].includes(t.status));
  const overdueTasks = tasks.filter(t => t.deadlineState === "overdue");
  const dueSoonTasks = tasks.filter(t => t.deadlineState === "due_soon");

  const reviews = db.prepare(`
    SELECT dr.alert_key, dr.status, dr.notes, dr.reviewed_at,
      COALESCE(po.name, sp.name, '') AS reviewer_name,
      COALESCE(po.police_id, sp.sp_id, '') AS reviewer_police_id
    FROM delay_alert_reviews AS dr
    LEFT JOIN police_officers AS po ON po.id = dr.reviewed_by_officer_id
    LEFT JOIN sp_accounts AS sp ON sp.id = dr.reviewed_by_officer_id
  `).all();
  const reviewMap = new Map(reviews.map(r => [r.alert_key, r]));

  const nowMs = Date.now();
  const staleCases = staleRows.map(row => {
    const alertKey = `stale_case:${row.caseId}`;
    const rev = reviewMap.get(alertKey);
    const updatedMs = Date.parse(row.updatedAt || row.createdAt || "");
    const hoursWithoutUpdate = Number.isFinite(updatedMs) ? Math.round(((nowMs - updatedMs) / 3600000) * 10) / 10 : staleHours;
    return {
      alertKey,
      alertType: "stale_case",
      caseId: row.caseId,
      personName: row.personName,
      currentStatus: row.currentStatus,
      verified: Boolean(row.verified),
      assignedOfficer: row.assignedOfficerName || "Unassigned",
      station: row.assignedStation || officer.station,
      updatedAt: row.updatedAt,
      hoursWithoutUpdate,
      pendingAction: row.verified
        ? `Log investigation update or field follow-up (${hoursWithoutUpdate}h without update).`
        : `Complete initial report verification (${hoursWithoutUpdate}h pending).`,
      reviewed: Boolean(rev),
      reviewStatus: rev?.status || "unreviewed",
      reviewNotes: rev?.notes || "",
      reviewedBy: rev?.reviewer_name ? `${rev.reviewer_name} (${rev.reviewer_police_id || ""})` : "",
      reviewedAt: rev?.reviewed_at || ""
    };
  });

  const overdueTaskAlerts = overdueTasks.map(t => {
    const alertKey = `overdue_task:${t.taskId}`;
    const rev = reviewMap.get(alertKey);
    return {
      alertKey,
      alertType: "overdue_task",
      taskId: t.taskId,
      caseId: t.caseId,
      personName: t.personName,
      title: t.title,
      priority: t.priority,
      dueAt: t.dueAt,
      hoursOverdue: t.hoursRemaining !== null ? Math.abs(t.hoursRemaining) : 0,
      assignedTo: `${t.assignedTo.name} (${t.assignedTo.policeId})`,
      station: t.station,
      pendingAction: `Complete or reassign overdue ${t.priority} task "${t.title}".`,
      reviewed: Boolean(rev),
      reviewStatus: rev?.status || "unreviewed",
      reviewNotes: rev?.notes || "",
      reviewedBy: rev?.reviewer_name ? `${rev.reviewer_name} (${rev.reviewer_police_id || ""})` : "",
      reviewedAt: rev?.reviewed_at || ""
    };
  });

  const unreviewedCount = staleCases.filter(s => !s.reviewed).length + overdueTaskAlerts.filter(t => !t.reviewed).length;
  const periodicSummary = [
    `Station: ${officer.station || "Authorized Scope"} | Delay threshold: ${staleHours}h`,
    `- Cases with no recent updates: ${staleCases.length} (${staleCases.filter(s => !s.reviewed).length} unreviewed)`,
    `- Overdue investigation tasks: ${overdueTaskAlerts.length} (${overdueTaskAlerts.filter(t => !t.reviewed).length} unreviewed)`,
    `- Tasks due within 24h: ${dueSoonTasks.length}`,
    "- Safeguard: Missing-person cases remain high priority regardless of age or delay flags and are never auto-deprioritized."
  ].join("\n");

  return {
    staleHoursThreshold: staleHours,
    staleCaseCount: staleCases.length,
    overdueTaskCount: overdueTaskAlerts.length,
    dueSoonTaskCount: dueSoonTasks.length,
    unreviewedAlertCount: unreviewedCount,
    staleCases,
    overdueTasks: overdueTaskAlerts,
    dueSoonTasks,
    periodicSummary,
    safeguardNotice: "Investigation delay monitoring assists human supervisor oversight only and never automatically deprioritizes or closes any case."
  };
}

function notifySupervisorsOnDelays(db, officer, options = {}) {
  requireSupervisor(officer);
  const summary = getDelayMonitoringSummary(db, officer, options);
  const now = new Date().toISOString();
  let createdCount = 0;

  const existingUnread = db.prepare(`
    SELECT case_code, message FROM police_notifications
    WHERE read_at IS NULL AND category = 'delay_monitor' AND lower(trim(station)) = lower(trim(?))
  `).all(officer.station || "");

  for (const s of summary.staleCases) {
    if (s.reviewed) continue;
    const alreadySent = existingUnread.some(n => n.case_code === s.caseId && n.message.includes("no update"));
    if (alreadySent) continue;
    createPoliceNotification(db, {
      station: s.station || officer.station,
      caseCode: s.caseId,
      category: "delay_monitor",
      message: `Supervisor Delay Alert: Case ${s.caseId} (${s.personName}) has had no update for ${s.hoursWithoutUpdate}h.`,
      createdAt: now
    });
    createdCount += 1;
  }

  for (const t of summary.overdueTasks) {
    if (t.reviewed) continue;
    const alreadySent = existingUnread.some(n => n.case_code === t.caseId && n.message.includes(t.taskId));
    if (alreadySent) continue;
    createPoliceNotification(db, {
      station: t.station || officer.station,
      caseCode: t.caseId,
      category: "delay_monitor",
      message: `Overdue Investigation Task ${t.taskId} (${t.caseId}): "${t.title}" assigned to ${t.assignedTo} is overdue by ${t.hoursOverdue}h.`,
      createdAt: now
    });
    createdCount += 1;
  }

  writeAudit(db, officer.role || "police", officer.id, "delays.supervisor_notified", "police_station", officer.station || "station", {
    createdCount,
    staleCaseCount: summary.staleCaseCount,
    overdueTaskCount: summary.overdueTaskCount
  }, now);

  return { ok: true, notificationsSent: createdCount, summary };
}

function reviewDelayAlert(db, supervisor, body = {}) {
  requireSupervisor(supervisor);
  const alertKey = text(body.alertKey, "Alert key", 80, true);
  const status = body.status === "dismissed" ? "dismissed" : "reviewed";
  const notes = text(body.notes ?? body.reviewNotes, "Supervisor review notes", 1000, true);

  let alertType = "";
  let entityCode = "";
  let station = supervisor.station || "";

  if (alertKey.startsWith("stale_case:")) {
    alertType = "stale_case";
    entityCode = alertKey.slice("stale_case:".length).trim().toUpperCase();
    const row = assertPoliceCaseAccess(db, supervisor, entityCode);
    station = row.assigned_station || station;
  } else if (alertKey.startsWith("overdue_task:")) {
    alertType = "overdue_task";
    entityCode = alertKey.slice("overdue_task:".length).trim().toUpperCase();
    const taskRow = db.prepare(`
      SELECT t.id, t.station, c.case_id AS case_code
      FROM police_tasks AS t
      JOIN cases AS c ON c.id = t.case_id
      WHERE t.task_id = ?
    `).get(entityCode);
    if (!taskRow) throw httpError(404, "Target investigation task not found.");
    assertPoliceCaseAccess(db, supervisor, taskRow.case_code);
    station = taskRow.station || station;
  } else {
    throw httpError(400, "Invalid alertKey (must start with stale_case: or overdue_task:).");
  }

  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO delay_alert_reviews (id, alert_key, alert_type, entity_code, station, status, notes, reviewed_by_officer_id, reviewed_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(alert_key) DO UPDATE SET
      status = excluded.status,
      notes = excluded.notes,
      reviewed_by_officer_id = excluded.reviewed_by_officer_id,
      reviewed_at = excluded.reviewed_at,
      updated_at = excluded.updated_at
  `).run(crypto.randomUUID(), alertKey, alertType, entityCode, station, status, notes, supervisor.id, now, now, now);

  writeAudit(db, supervisor.role || "police", supervisor.id, "delays.alert_reviewed", "delay_alert", alertKey, {
    alertType,
    entityCode,
    status,
    notes
  }, now);

  return { ok: true, alertKey, status, notes, reviewedBy: `${supervisor.name} (${supervisor.policeId})`, reviewedAt: now };
}

module.exports = {
  getDelayMonitoringSummary,
  notifySupervisorsOnDelays,
  reviewDelayAlert
};
