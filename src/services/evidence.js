const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { httpError } = require("../utils/http");
const { isLawEnforcementUser, officerFkId } = require("../utils/auth");
const { nextSequentialCode } = require("../utils/codes");
const { text } = require("../utils/validation");
const { assertPoliceCaseAccess, canPoliceAccessCaseRow, getCaseRow } = require("./cases");
const { writeAudit } = require("./audit");
const { createPoliceNotification } = require("./alertCenter");

const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024;
const ALLOWED_CATEGORIES = ["supporting_document", "id_proof", "cctv_still", "witness_statement", "medical_record", "other"];
const ALLOWED_MIME_EXT = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "text/plain": "txt"
};

function resolveEvidenceDir(db, options = {}) {
  if (options.evidenceDir) return path.resolve(options.evidenceDir);
  if (process.env.EVIDENCE_DIR) return path.resolve(process.env.EVIDENCE_DIR);
  if (db && typeof db.name === "string" && db.name && db.name !== ":memory:") {
    return path.join(path.dirname(path.resolve(db.name)), "evidence");
  }
  return path.join(__dirname, "..", "..", "data", "evidence");
}

function validateEvidencePayload(dataUri, rawFilename) {
  if (typeof dataUri !== "string" || !dataUri) {
    throw httpError(400, "Select a valid evidence file to upload.");
  }
  const match = dataUri.match(/^data:([a-zA-Z0-9.+/-]+);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) {
    throw httpError(400, "Evidence must be uploaded as JPEG, PNG, WebP, PDF, or plain text.");
  }
  const mimeType = match[1].toLowerCase();
  const ext = ALLOWED_MIME_EXT[mimeType];
  if (!ext) {
    throw httpError(400, "Unsupported evidence file type. Allowed: JPEG, PNG, WebP, PDF, TXT.");
  }
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.length === 0 || buffer.length > MAX_EVIDENCE_BYTES) {
    throw httpError(400, "Evidence file must be non-empty and smaller than 5 MB.");
  }

  let validMagic = false;
  if (mimeType === "image/png") {
    validMagic = buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  } else if (mimeType === "image/jpeg") {
    validMagic = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  } else if (mimeType === "image/webp") {
    validMagic = buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP";
  } else if (mimeType === "application/pdf") {
    validMagic = buffer.subarray(0, 5).toString("ascii") === "%PDF-";
  } else if (mimeType === "text/plain") {
    validMagic = !buffer.includes(0);
  }
  if (!validMagic) {
    throw httpError(400, "The uploaded file signature does not match its declared file type.");
  }

  const baseName = path.basename(String(rawFilename || `evidence.${ext}`))
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 120) || `evidence.${ext}`;

  return { mimeType, ext, buffer, originalFilename: baseName };
}

function serializeEvidence(row) {
  return {
    evidenceId: row.evidence_id,
    originalFilename: row.original_filename,
    mimeType: row.mime_type,
    fileSize: Number(row.file_size || 0),
    sha256: row.sha256,
    category: row.category,
    notes: row.notes,
    uploaderType: row.uploader_type,
    uploaderName: row.uploader_name,
    reviewedAt: row.reviewed_at || "",
    reviewNotes: row.review_notes || "",
    reviewedBy: row.reviewer_name ? `${row.reviewer_name} (${row.reviewer_police_id || ""})` : "",
    createdAt: row.created_at
  };
}

function assertCaseReadAccess(db, user, caseId) {
  const row = getCaseRow(db, caseId);
  if (!row) throw httpError(404, "Case not found.");
  if (user.role === "citizen") {
    if (row.citizen_id !== user.id) {
      writeAudit(db, "citizen", user.id, "auth.failed_access", "case_evidence", row.internal_id, { caseId: row.case_id });
      throw httpError(404, "Case not found.");
    }
    return row;
  }
  if (!isLawEnforcementUser(user) || !canPoliceAccessCaseRow(user, row, db)) {
    writeAudit(db, user.role || "unknown", user.id || "", "auth.failed_access", "case_evidence", row.internal_id, {
      caseId: row.case_id,
      officerStation: user.station || "",
      targetStation: row.assigned_station || ""
    });
    throw httpError(403, "Access restricted to authorized station or assigned officer.");
  }
  return row;
}

function listCaseEvidence(db, user, caseId) {
  const caseRow = assertCaseReadAccess(db, user, caseId);
  return db.prepare(`
    SELECT ev.*, po.name AS reviewer_name, po.police_id AS reviewer_police_id
    FROM case_evidence AS ev
    LEFT JOIN police_officers AS po ON po.id = ev.reviewed_by_officer_id
    WHERE ev.case_id = ?
    ORDER BY ev.created_at DESC
  `).all(caseRow.internal_id).map(serializeEvidence);
}

async function uploadCaseEvidence(db, user, caseId, body, options = {}) {
  const caseRow = assertCaseReadAccess(db, user, caseId);
  if (caseRow.current_status === "Case Closed") {
    throw httpError(409, "Cannot attach new evidence to an already closed case.");
  }

  const parsed = validateEvidencePayload(body.fileData || body.dataUri, body.filename);
  const categoryInput = text(body.category, "Evidence category", 40) || "supporting_document";
  const category = ALLOWED_CATEGORIES.includes(categoryInput) ? categoryInput : "supporting_document";
  const notes = text(body.notes, "Evidence description", 1000);

  const evidenceDir = resolveEvidenceDir(db, options);
  await fsp.mkdir(evidenceDir, { recursive: true });
  const id = crypto.randomUUID();
  const evidenceId = nextSequentialCode(db, "case_evidence", "evidence_id", "EVD");
  const storedFilename = `${id}.${parsed.ext}`;
  const targetPath = path.join(evidenceDir, storedFilename);
  const sha256 = crypto.createHash("sha256").update(parsed.buffer).digest("hex");
  const now = new Date().toISOString();

  await fsp.writeFile(targetPath, parsed.buffer, { flag: "wx" });

  try {
    db.transaction(() => {
      db.prepare(`
        INSERT INTO case_evidence
          (id, evidence_id, case_id, uploader_type, uploader_id, uploader_name, original_filename,
           stored_filename, mime_type, file_size, sha256, category, notes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, evidenceId, caseRow.internal_id, user.role, user.id, user.name,
        parsed.originalFilename, storedFilename, parsed.mimeType, parsed.buffer.length, sha256,
        category, notes, now
      );

      db.prepare(`
        INSERT INTO case_activity (case_id, event_type, actor_type, actor_id, actor_label, summary, metadata, is_public, created_at)
        VALUES (?, 'evidence.uploaded', ?, ?, ?, ?, ?, 1, ?)
      `).run(
        caseRow.internal_id,
        user.role,
        user.id,
        isLawEnforcementUser(user) ? `${user.name} (${user.spId || user.policeId})` : user.name,
        `Uploaded supporting evidence ${evidenceId} (${parsed.originalFilename}).`,
        JSON.stringify({ evidenceId, category, mimeType: parsed.mimeType }),
        now
      );

      writeAudit(db, user.role, user.id, "evidence.uploaded", "case", caseRow.internal_id, {
        caseId: caseRow.case_id,
        evidenceId,
        category,
        fileSize: parsed.buffer.length,
        sha256
      }, now);

      if (user.role === "citizen") {
        createPoliceNotification(db, {
          officerId: caseRow.assigned_officer_id || null,
          station: caseRow.assigned_station || "",
          caseCode: caseRow.case_id,
          category: "evidence_uploaded",
          message: `New supporting evidence ${evidenceId} uploaded by citizen for case ${caseRow.case_id}.`,
          createdAt: now
        });
      }
    })();
  } catch (error) {
    fs.rmSync(targetPath, { force: true });
    throw error;
  }

  return serializeEvidence(db.prepare("SELECT * FROM case_evidence WHERE id = ?").get(id));
}

async function downloadCaseEvidence(db, user, caseId, evidenceId, options = {}) {
  const caseRow = assertCaseReadAccess(db, user, caseId);
  const row = db.prepare("SELECT * FROM case_evidence WHERE case_id = ? AND evidence_id = ?")
    .get(caseRow.internal_id, evidenceId);
  if (!row) throw httpError(404, "Evidence record not found.");

  const evidenceDir = resolveEvidenceDir(db, options);
  const resolved = path.resolve(evidenceDir, path.basename(row.stored_filename));
  if (!resolved.startsWith(path.resolve(evidenceDir) + path.sep)) {
    throw httpError(403, "Invalid evidence storage reference.");
  }

  let fileBuffer;
  try {
    fileBuffer = await fsp.readFile(resolved);
  } catch (error) {
    if (error.code === "ENOENT") throw httpError(404, "Stored evidence file could not be located.");
    throw error;
  }

  writeAudit(db, user.role, user.id, "evidence.downloaded", "case", caseRow.internal_id, {
    caseId: caseRow.case_id,
    evidenceId: row.evidence_id
  });

  return {
    evidenceId: row.evidence_id,
    originalFilename: row.original_filename,
    mimeType: row.mime_type,
    buffer: fileBuffer
  };
}

function reviewCaseEvidence(db, officer, caseId, evidenceId, body) {
  const caseRow = assertPoliceCaseAccess(db, officer, caseId);
  const row = db.prepare("SELECT * FROM case_evidence WHERE case_id = ? AND evidence_id = ?")
    .get(caseRow.internal_id, evidenceId);
  if (!row) throw httpError(404, "Evidence record not found.");
  const reviewNotes = text(body.reviewNotes ?? body.notes, "Evidence review notes", 1000, true);
  const now = new Date().toISOString();

  db.transaction(() => {
    db.prepare(`
      UPDATE case_evidence
      SET reviewed_by_officer_id = ?, reviewed_at = ?, review_notes = ?
      WHERE id = ?
    `).run(officerFkId(officer), now, reviewNotes, row.id);

    db.prepare(`
      INSERT INTO case_activity (case_id, event_type, actor_type, actor_id, actor_label, summary, metadata, is_public, created_at)
      VALUES (?, 'evidence.reviewed', ?, ?, ?, ?, ?, 0, ?)
    `).run(
      caseRow.internal_id,
      officer.role || "police",
      officer.id,
      `${officer.name} (${officer.spId || officer.policeId})`,
      `Officer reviewed evidence ${evidenceId}.`,
      JSON.stringify({ evidenceId, reviewNotes }),
      now
    );

    writeAudit(db, officer.role || "police", officer.id, "evidence.reviewed", "case", caseRow.internal_id, {
      caseId: caseRow.case_id,
      evidenceId,
      reviewNotes
    }, now);
  })();

  return serializeEvidence(db.prepare(`
    SELECT ev.*, po.name AS reviewer_name, po.police_id AS reviewer_police_id
    FROM case_evidence AS ev
    LEFT JOIN police_officers AS po ON po.id = ev.reviewed_by_officer_id
    WHERE ev.id = ?
  `).get(row.id));
}

function listCaseActivity(db, user, caseId) {
  const caseRow = assertCaseReadAccess(db, user, caseId);
  const statusEvents = db.prepare(`
    SELECT h.status, h.remarks, h.actor_type, h.officer_name, h.officer_police_id, h.police_station, h.created_at
    FROM case_status_history AS h
    WHERE h.case_id = ?
    ORDER BY h.created_at ASC, h.id ASC
  `).all(caseRow.internal_id).map(entry => ({
    eventType: entry.status === "Report Submitted" ? "case.registered" : (entry.status === "Case Closed" ? "case.closed" : "case.status_updated"),
    actorType: entry.actor_type,
    actorLabel: entry.actor_type === "police"
      ? `${entry.officer_name || "Police"}${entry.officer_police_id ? ` (${entry.officer_police_id})` : ""}`
      : "Reporting Citizen",
    summary: entry.remarks ? `${entry.status}: ${entry.remarks}` : `Status updated to ${entry.status}`,
    createdAt: entry.created_at
  }));

  const activityWhere = isLawEnforcementUser(user) ? "case_id = ?" : "case_id = ? AND is_public = 1";
  const activityEvents = db.prepare(`
    SELECT event_type, actor_type, actor_label, summary, created_at
    FROM case_activity
    WHERE ${activityWhere}
    ORDER BY created_at ASC, id ASC
  `).all(caseRow.internal_id).map(ev => ({
    eventType: ev.event_type,
    actorType: ev.actor_type,
    actorLabel: ev.actor_label,
    summary: ev.summary,
    createdAt: ev.created_at
  }));

  let tipEvents = [];
  if (isLawEnforcementUser(user)) {
    tipEvents = db.prepare(`
      SELECT tip_id, sighting_location, status, created_at
      FROM case_tips
      WHERE case_id = ?
      ORDER BY created_at ASC
    `).all(caseRow.internal_id).map(t => ({
      eventType: "tip.received",
      actorType: "public",
      actorLabel: "Anonymous / Public Tip",
      summary: `Tip ${t.tip_id} reported at ${t.sighting_location} (${t.status})`,
      createdAt: t.created_at
    }));
  }

  return [...statusEvents, ...activityEvents, ...tipEvents]
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

module.exports = {
  ALLOWED_CATEGORIES,
  MAX_EVIDENCE_BYTES,
  downloadCaseEvidence,
  listCaseActivity,
  listCaseEvidence,
  reviewCaseEvidence,
  uploadCaseEvidence
};
