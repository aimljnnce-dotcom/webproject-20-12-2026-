const crypto = require("node:crypto");
const { httpError } = require("../utils/http");
const { nextSequentialCode } = require("../utils/codes");
const { isSpUser, officerFkId, requireSupervisor } = require("../utils/auth");
const { text, validDate, validDateTime } = require("../utils/validation");
const { assertPoliceCaseAccess, policeScopeClause } = require("./cases");
const { writeAudit } = require("./audit");
const { createPoliceNotification } = require("./alertCenter");

const TASK_PRIORITIES = ["Low", "Medium", "High", "Urgent"];
const TASK_STATUSES = ["Pending", "In Progress", "Completed", "Reviewed"];

function normalizeDueAt(value) {
  const clean = text(value, "Task deadline", 40, true);
  if (validDateTime(clean)) return new Date(clean).toISOString();
  if (validDate(clean)) return new Date(`${clean}T18:00:00.000Z`).toISOString();
  throw httpError(400, "Enter a valid deadline date or date-time (YYYY-MM-DD or ISO timestamp).");
}

function listStationOfficers(db, officer) {
  if (isSpUser(officer)) {
    return db.prepare(`
      SELECT id, police_id AS policeId, name, station, officer_role AS officerRole
      FROM police_officers
      WHERE active = 1 AND account_approval_status = 'approved'
      ORDER BY station ASC, name ASC
    `).all();
  }
  return db.prepare(`
    SELECT id, police_id AS policeId, name, station, officer_role AS officerRole
    FROM police_officers
    WHERE active = 1 AND account_approval_status = 'approved'
      AND lower(trim(station)) = lower(trim(?))
    ORDER BY name ASC
  `).all(officer.station || "");
}

function serializeTask(row, history = []) {
  const dueMs = Date.parse(row.due_at || "");
  const nowMs = Date.now();
  const isClosed = ["Completed", "Reviewed"].includes(row.status);
  const hoursRemaining = Number.isFinite(dueMs) ? Math.round(((dueMs - nowMs) / 3600000) * 10) / 10 : null;
  const deadlineState = isClosed
    ? "resolved"
    : hoursRemaining !== null && hoursRemaining < 0
      ? "overdue"
      : hoursRemaining !== null && hoursRemaining <= 24
        ? "due_soon"
        : "on_track";

  return {
    taskId: row.task_id,
    caseId: row.case_code,
    personName: row.person_name || "",
    title: row.title,
    description: row.description,
    priority: row.priority,
    status: row.status,
    station: row.station,
    dueAt: row.due_at,
    hoursRemaining,
    deadlineState,
    completedAt: row.completed_at || "",
    supervisorNotes: row.supervisor_notes || "",
    reviewedAt: row.reviewed_at || "",
    assignedTo: {
      id: row.assigned_to_officer_id,
      name: row.assignee_name,
      policeId: row.assignee_police_id
    },
    assignedBy: {
      id: row.assigned_by_officer_id,
      name: row.assigner_name,
      policeId: row.assigner_police_id
    },
    history,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function getTaskRow(db, taskId) {
  return db.prepare(`
    SELECT t.*, c.case_id AS case_code, c.assigned_station, c.assigned_officer_id,
      mp.name AS person_name,
      a.name AS assignee_name, a.police_id AS assignee_police_id,
      COALESCE(b.name, b_sp.name, 'Supervisor') AS assigner_name,
      COALESCE(b.police_id, b_sp.sp_id, '') AS assigner_police_id
    FROM police_tasks AS t
    JOIN cases AS c ON c.id = t.case_id
    JOIN missing_persons AS mp ON mp.id = c.missing_person_id
    JOIN police_officers AS a ON a.id = t.assigned_to_officer_id
    LEFT JOIN police_officers AS b ON b.id = t.assigned_by_officer_id
    LEFT JOIN sp_accounts AS b_sp ON b_sp.id = t.assigned_by_officer_id
    WHERE t.task_id = ?
  `).get(taskId);
}

function createPoliceTask(db, supervisor, body) {
  requireSupervisor(supervisor);
  const caseId = text(body.caseId, "Case ID", 40, true).toUpperCase();
  const caseRow = assertPoliceCaseAccess(db, supervisor, caseId, { allowReferral: true });

  const assigneeId = text(body.assignedToOfficerId, "Assigned officer", 80, true);
  const assignee = db.prepare(`
    SELECT id, police_id, name, station, active, account_approval_status
    FROM police_officers
    WHERE (id = ? OR police_id = ?) AND active = 1 AND account_approval_status = 'approved'
  `).get(assigneeId, assigneeId.toUpperCase());

  if (!assignee) {
    throw httpError(404, "Selected target police officer is not active or approved.");
  }
  if (!isSpUser(supervisor) && assignee.station.trim().toLowerCase() !== (supervisor.station || "").trim().toLowerCase()) {
    throw httpError(403, "Supervisors can assign tasks only to authorized officers within their station.");
  }

  const title = text(body.title, "Task title", 160, true);
  const description = text(body.description, "Task instructions", 1500);
  const priority = text(body.priority || "Medium", "Priority", 20, true);
  if (!TASK_PRIORITIES.includes(priority)) {
    throw httpError(400, "Priority must be Low, Medium, High, or Urgent.");
  }
  const dueAt = normalizeDueAt(body.dueAt);

  const id = crypto.randomUUID();
  const taskId = nextSequentialCode(db, "police_tasks", "task_id", "TSK");
  const now = new Date().toISOString();

  db.transaction(() => {
    db.prepare(`
      INSERT INTO police_tasks
        (id, task_id, case_id, assigned_to_officer_id, assigned_by_officer_id, station,
         title, description, priority, status, due_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?, ?, ?)
    `).run(id, taskId, caseRow.internal_id, assignee.id, supervisor.id, assignee.station || supervisor.station || "", title, description, priority, dueAt, now, now);

    db.prepare(`
      INSERT INTO police_task_history (task_id, actor_officer_id, action, notes, created_at)
      VALUES (?, ?, 'task.created', ?, ?)
    `).run(id, supervisor.id, `Assigned ${priority} priority task to ${assignee.name} (${assignee.police_id}), due ${dueAt}`, now);

    db.prepare(`
      INSERT INTO case_activity (case_id, event_type, actor_type, actor_id, actor_label, summary, metadata, is_public, created_at)
      VALUES (?, 'task.assigned', ?, ?, ?, ?, ?, 0, ?)
    `).run(
      caseRow.internal_id,
      supervisor.role || "police",
      supervisor.id,
      `${supervisor.name} (${supervisor.policeId})`,
      `Assigned ${priority} task ${taskId}: "${title}" to ${assignee.name}.`,
      JSON.stringify({ taskId, priority, dueAt }),
      now
    );

    createPoliceNotification(db, {
      officerId: assignee.id,
      station: assignee.station,
      caseCode: caseRow.case_id,
      category: "task_assigned",
      message: `New ${priority} investigation task ${taskId} (${caseRow.case_id}): ${title} — Due ${dueAt.slice(0, 10)}.`,
      createdAt: now
    });

    writeAudit(db, supervisor.role || "police", supervisor.id, "task.assigned", "police_task", id, {
      taskId,
      caseId: caseRow.case_id,
      assignedTo: assignee.police_id,
      priority,
      dueAt
    }, now);
  })();

  const createdRow = getTaskRow(db, taskId);
  return serializeTask(createdRow, []);
}

function listPoliceTasks(db, officer, filters = {}) {
  const values = [];
  const where = [];
  if (isSpUser(officer)) {
    where.push(policeScopeClause(officer, values).replaceAll("cases.", "c."));
  } else {
    const scope = `(t.assigned_to_officer_id = ? OR lower(trim(t.station)) = lower(trim(?)) OR ${policeScopeClause(officer, values).replaceAll("cases.", "c.")})`;
    where.push(scope);
    values.unshift(officer.id, officer.station || "");
  }

  if (filters.status && TASK_STATUSES.includes(filters.status)) {
    where.push("t.status = ?");
    values.push(filters.status);
  }
  if (filters.caseId) {
    where.push("c.case_id = ?");
    values.push(filters.caseId.toUpperCase());
  }

  const rows = db.prepare(`
    SELECT t.*, c.case_id AS case_code, c.assigned_station, c.assigned_officer_id,
      mp.name AS person_name,
      a.name AS assignee_name, a.police_id AS assignee_police_id,
      b.name AS assigner_name, b.police_id AS assigner_police_id
    FROM police_tasks AS t
    JOIN cases AS c ON c.id = t.case_id
    JOIN missing_persons AS mp ON mp.id = c.missing_person_id
    JOIN police_officers AS a ON a.id = t.assigned_to_officer_id
    LEFT JOIN police_officers AS b ON b.id = t.assigned_by_officer_id
    LEFT JOIN sp_accounts AS b_sp ON b_sp.id = t.assigned_by_officer_id
    WHERE ${where.join(" AND ")}
    ORDER BY
      CASE t.status WHEN 'Reviewed' THEN 2 WHEN 'Completed' THEN 1 ELSE 0 END ASC,
      t.due_at ASC
  `).all(...values);

  const histStmt = db.prepare(`
    SELECT h.action, h.notes, h.created_at AS createdAt,
      COALESCE(po.name, po_sp.name, 'Officer') AS actorName,
      COALESCE(po.police_id, po_sp.sp_id, '') AS actorPoliceId
    FROM police_task_history AS h
    LEFT JOIN police_officers AS po ON po.id = h.actor_officer_id
    LEFT JOIN sp_accounts AS po_sp ON po_sp.id = h.actor_officer_id
    WHERE h.task_id = ?
    ORDER BY h.created_at ASC, h.id ASC
  `);

  return rows.map(row => serializeTask(row, histStmt.all(row.id)));
}

function updatePoliceTaskStatus(db, officer, taskId, body) {
  const existing = getTaskRow(db, taskId);
  if (!existing) throw httpError(404, "Investigation task not found.");
  const sameStation = existing.station.trim().toLowerCase() === (officer.station || "").trim().toLowerCase();
  if (!isSpUser(officer) && existing.assigned_to_officer_id !== officer.id && !(sameStation && ["supervisor", "admin"].includes(officer.officerRole))) {
    writeAudit(db, officer.role || "police", officer.id, "auth.failed_access", "police_task", existing.id, { taskId });
    throw httpError(403, "You are not authorized to update this investigation task.");
  }

  const nextStatus = text(body.status, "Task status", 30, true);
  if (!TASK_STATUSES.includes(nextStatus)) {
    throw httpError(400, "Task status must be Pending, In Progress, Completed, or Reviewed.");
  }
  if (nextStatus === "Reviewed") {
    requireSupervisor(officer);
  }
  const notes = text(body.notes ?? body.supervisorNotes, "Task update notes", 1000);
  const now = new Date().toISOString();
  const completedAt = nextStatus === "Completed" ? now : existing.completed_at;
  const supervisorNotes = nextStatus === "Reviewed" ? (notes || existing.supervisor_notes) : existing.supervisor_notes;
  const reviewedBy = nextStatus === "Reviewed" ? officerFkId(officer) : existing.reviewed_by_officer_id;
  const reviewedAt = nextStatus === "Reviewed" ? now : existing.reviewed_at;

  db.transaction(() => {
    db.prepare(`
      UPDATE police_tasks
      SET status = ?, completed_at = ?, supervisor_notes = ?, reviewed_by_officer_id = ?, reviewed_at = ?, updated_at = ?
      WHERE id = ?
    `).run(nextStatus, completedAt, supervisorNotes, reviewedBy, reviewedAt, now, existing.id);

    db.prepare(`
      INSERT INTO police_task_history (task_id, actor_officer_id, action, notes, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(existing.id, officer.id, nextStatus === "Reviewed" ? "task.reviewed" : "task.status_updated", notes || `Changed status to ${nextStatus}`, now);

    db.prepare(`
      INSERT INTO case_activity (case_id, event_type, actor_type, actor_id, actor_label, summary, metadata, is_public, created_at)
      VALUES (?, 'task.updated', 'police', ?, ?, ?, ?, 0, ?)
    `).run(
      existing.case_id,
      officer.id,
      `${officer.name} (${officer.policeId})`,
      `Task ${existing.task_id} updated to ${nextStatus}${notes ? `: ${notes}` : "."}`,
      JSON.stringify({ taskId: existing.task_id, status: nextStatus }),
      now
    );

    writeAudit(db, officer.role || "police", officer.id, nextStatus === "Reviewed" ? "task.reviewed" : "task.updated", "police_task", existing.id, {
      taskId: existing.task_id,
      caseId: existing.case_code,
      status: nextStatus,
      notes
    }, now);
  })();

  const updatedRow = getTaskRow(db, taskId);
  const history = db.prepare(`
    SELECT h.action, h.notes, h.created_at AS createdAt,
      COALESCE(po.name, po_sp.name, 'Officer') AS actorName,
      COALESCE(po.police_id, po_sp.sp_id, '') AS actorPoliceId
    FROM police_task_history AS h
    LEFT JOIN police_officers AS po ON po.id = h.actor_officer_id
    LEFT JOIN sp_accounts AS po_sp ON po_sp.id = h.actor_officer_id
    WHERE h.task_id = ?
    ORDER BY h.created_at ASC, h.id ASC
  `).all(updatedRow.id);
  return serializeTask(updatedRow, history);
}

function getInvestigationReminders(db, officer) {
  const tasks = listPoliceTasks(db, officer).filter(t => !["Completed", "Reviewed"].includes(t.status));
  const dueSoonTasks = tasks.filter(t => t.deadlineState === "overdue" || t.deadlineState === "due_soon");

  const caseValues = [];
  const staleThreshold = new Date(Date.now() - 72 * 3600 * 1000).toISOString();
  const staleCases = db.prepare(`
    SELECT cases.case_id AS caseId, missing_persons.name AS personName, cases.current_status AS status, cases.updated_at AS updatedAt
    FROM cases
    JOIN missing_persons ON missing_persons.id = cases.missing_person_id
    WHERE cases.current_status != 'Case Closed'
      AND cases.updated_at <= ?
      AND ${policeScopeClause(officer, caseValues)}
    ORDER BY cases.updated_at ASC
    LIMIT 20
  `).all(staleThreshold, ...caseValues);

  return {
    dueSoonTasks,
    staleCases,
    totalReminders: dueSoonTasks.length + staleCases.length
  };
}

module.exports = {
  TASK_PRIORITIES,
  TASK_STATUSES,
  createPoliceTask,
  getInvestigationReminders,
  listPoliceTasks,
  listStationOfficers,
  updatePoliceTaskStatus
};
