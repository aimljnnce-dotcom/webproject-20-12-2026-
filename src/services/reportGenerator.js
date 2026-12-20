const crypto = require("node:crypto");
const { httpError } = require("../utils/http");
const { isSpUser, officerFkId } = require("../utils/auth");
const { nextSequentialCode } = require("../utils/codes");
const { text } = require("../utils/validation");
const { assertPoliceCaseAccess, canPoliceAccessCaseRow, getCaseById, getCaseRow } = require("./cases");
const { buildInvestigationBrief } = require("./investigationAi");
const { analyzeCaseSightings } = require("./sightingAnalysis");
const { analyzeCasePatterns } = require("./patternAnalysis");
const { listCaseEvidence, listCaseActivity } = require("./evidence");
const { generateAiCompletion, getProviderConfig } = require("./aiProvider");
const { writeAudit } = require("./audit");

const REPORT_TYPES = [
  "case_summary",
  "investigation_progress",
  "sighting_report",
  "evidence_activity",
  "monthly_station",
  "investigation_completion"
];

const REPORT_TYPE_LABELS = {
  case_summary: "Case Summary Report",
  investigation_progress: "Investigation Progress Report",
  sighting_report: "Sighting Analysis Report",
  evidence_activity: "Evidence & Activity Audit Report",
  monthly_station: "Monthly Station Intelligence Report",
  investigation_completion: "Investigation Completion Report"
};

function sanitizePdfAscii(str) {
  return String(str || "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[\u00A0]/g, " ")
    .replace(/[^\x20-\x7E]/g, "?")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

function wrapTextLines(inputText, maxChars = 88) {
  const out = [];
  for (const rawLine of String(inputText || "").split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) {
      out.push("");
      continue;
    }
    if (line.length <= maxChars) {
      out.push(line);
      continue;
    }
    const words = line.split(/\s+/);
    let current = "";
    for (const word of words) {
      if (!current) current = word;
      else if (`${current} ${word}`.length <= maxChars) current = `${current} ${word}`;
      else {
        out.push(current);
        current = word.length > maxChars ? word.slice(0, maxChars) : word;
      }
    }
    if (current) out.push(current);
  }
  return out;
}

function buildPdfBufferFromText(title, bodyText) {
  const lines = wrapTextLines(`${title}\n${"=".repeat(Math.min(72, title.length))}\n\n${bodyText}`, 86);
  const linesPerPage = 48;
  const pages = [];
  for (let i = 0; i < lines.length; i += linesPerPage) {
    pages.push(lines.slice(i, i + linesPerPage));
  }
  if (!pages.length) pages.push([title]);

  const objects = [];
  const addObj = content => {
    objects.push(content);
    return objects.length;
  };

  const catalogId = addObj("");
  const pagesId = addObj("");
  const fontId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const boldFontId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");

  const pageIds = [];
  for (let p = 0; p < pages.length; p += 1) {
    const streamCommands = ["BT", "/F1 10 Tf", "50 756 Td", "14 TL"];
    pages[p].forEach((line, idx) => {
      const escaped = sanitizePdfAscii(line);
      if (p === 0 && idx === 0) streamCommands.push(`/F2 13 Tf (${escaped}) Tj`, "/F1 10 Tf", "T*");
      else if (escaped.startsWith("===") || escaped.startsWith("1.") || escaped.startsWith("2.") || escaped.startsWith("3.") || escaped.startsWith("4.")) {
        streamCommands.push(`/F2 10.5 Tf (${escaped}) Tj`, "/F1 10 Tf", "T*");
      } else {
        streamCommands.push(`(${escaped}) Tj`, "T*");
      }
    });
    streamCommands.push("ET");
    const streamStr = streamCommands.join("\n");
    const contentId = addObj(`<< /Length ${Buffer.byteLength(streamStr, "latin1")} >>\nstream\n${streamStr}\nendstream`);
    const pageId = addObj(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R /F2 ${boldFontId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  const chunks = [Buffer.from("%PDF-1.4\n", "latin1")];
  const offsets = [0];
  let cursor = chunks[0].length;
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(cursor);
    const entry = Buffer.from(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`, "latin1");
    chunks.push(entry);
    cursor += entry.length;
  }

  const xrefOffset = cursor;
  const xrefLines = [`xref\n0 ${objects.length + 1}`, "0000000000 65535 f "];
  for (let i = 1; i <= objects.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n `);
  }
  xrefLines.push(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  chunks.push(Buffer.from(xrefLines.join("\n"), "latin1"));
  return Buffer.concat(chunks);
}

function serializeReportRow(row) {
  let verifiedFacts = {};
  try { verifiedFacts = JSON.parse(row.verified_facts_json || "{}"); } catch {}
  return {
    reportCode: row.report_code,
    reportType: row.report_type,
    reportTypeLabel: REPORT_TYPE_LABELS[row.report_type] || row.report_type,
    caseId: row.case_code || "",
    station: row.station,
    title: row.title,
    verifiedFacts,
    aiSuggestions: row.ai_suggestions || "",
    content: row.edited_content || "",
    status: row.status,
    createdBy: row.creator_name ? `${row.creator_name} (${row.creator_police_id || ""})` : "",
    editedBy: row.editor_name ? `${row.editor_name} (${row.editor_police_id || ""})` : "",
    approvedBy: row.approver_name ? `${row.approver_name} (${row.approver_police_id || ""})` : "",
    approvedAt: row.approved_at || "",
    approvalNotes: row.approval_notes || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function getReportQuerySql() {
  return `
    SELECT r.*, c.case_id AS case_code, c.assigned_station AS case_station, c.assigned_officer_id AS case_officer_id, c.verified AS case_verified, c.is_archived AS case_archived,
      COALESCE(cr.name, cr_sp.name, '') AS creator_name,
      COALESCE(cr.police_id, cr_sp.sp_id, '') AS creator_police_id,
      COALESCE(ed.name, ed_sp.name, '') AS editor_name,
      COALESCE(ed.police_id, ed_sp.sp_id, '') AS editor_police_id,
      COALESCE(ap.name, ap_sp.name, '') AS approver_name,
      COALESCE(ap.police_id, ap_sp.sp_id, '') AS approver_police_id
    FROM investigation_reports AS r
    LEFT JOIN cases AS c ON c.id = r.case_id
    LEFT JOIN police_officers AS cr ON cr.id = r.created_by_officer_id
    LEFT JOIN sp_accounts AS cr_sp ON cr_sp.id = r.created_by_officer_id
    LEFT JOIN police_officers AS ed ON ed.id = r.edited_by_officer_id
    LEFT JOIN sp_accounts AS ed_sp ON ed_sp.id = r.edited_by_officer_id
    LEFT JOIN police_officers AS ap ON ap.id = r.approved_by_officer_id
    LEFT JOIN sp_accounts AS ap_sp ON ap_sp.id = r.approved_by_officer_id
  `;
}

function assertReportAccess(db, officer, row) {
  if (!row) throw httpError(404, "Investigation report not found.");
  if (isSpUser(officer)) return;
  if (row.case_id && row.case_code) {
    assertPoliceCaseAccess(db, officer, row.case_code);
    return;
  }
  const sameStation = (row.station || "").trim().toLowerCase() === (officer.station || "").trim().toLowerCase();
  if (!sameStation) {
    writeAudit(db, officer.role || "police", officer.id, "auth.failed_access", "investigation_report", row.id, {
      reportCode: row.report_code,
      targetStation: row.station
    });
    throw httpError(403, "Access restricted: report belongs to another police station.");
  }
}

async function generatePoliceReport(db, officer, body = {}, aiOptions = {}) {
  const reportType = text(body.reportType || "case_summary", "Report type", 50, true);
  if (!REPORT_TYPES.includes(reportType)) {
    throw httpError(400, `Report type must be one of: ${REPORT_TYPES.join(", ")}.`);
  }

  const now = new Date().toISOString();
  let internalCaseId = null;
  let caseCode = "";
  let station = officer.station || "Authorized Police Station";
  let title = REPORT_TYPE_LABELS[reportType];
  let verifiedFacts = {};
  const factLines = [];
  const defaultSuggestionLines = [];

  if (reportType === "monthly_station") {
    const month = text(body.month || now.slice(0, 7), "Report month", 7);
    const dateFrom = /^\d{4}-\d{2}$/.test(month) ? `${month}-01` : "";
    const dateTo = /^\d{4}-\d{2}$/.test(month) ? `${month}-31` : "";
    const patterns = analyzeCasePatterns(db, officer, { dateFrom, dateTo });
    title = `Monthly Station Report (${month}) — ${station}`;
    verifiedFacts = {
      section: "VERIFIED STATION DATABASE RECORDS",
      reportType,
      month,
      station,
      generatedAt: now,
      generatedBy: `${officer.name} (${officer.policeId})`,
      coverage: patterns.coverage,
      statusTrends: patterns.statusTrends,
      locationPatterns: patterns.locationPatterns.slice(0, 8),
      delayPatterns: patterns.investigationDelayPatterns,
      workloadPatterns: patterns.workloadPatterns
    };
    factLines.push(
      `Station: ${station} | Coverage Period: ${month} (${patterns.coverage.totalCasesAnalyzed} cases, ${patterns.coverage.totalSightingsAnalyzed} sightings)`,
      `Status Breakdown: ${Object.entries(patterns.statusTrends).map(([k, v]) => `${k}: ${v}`).join(" | ")}`,
      `Delay Indicators: Unverified >24h: ${patterns.investigationDelayPatterns.unverifiedOver24h} | Active Stale >48h: ${patterns.investigationDelayPatterns.activeStaleOver48h}`,
      "Top Districts/Locations:",
      ...(patterns.locationPatterns.slice(0, 6).map(l => `- ${l.location}: ${l.total} total (${l.active} active, ${l.closed} closed)`))
    );
    defaultSuggestionLines.push(
      "- Review unverified or stale cases flagged in Investigation Delay Monitoring.",
      "- Historical counts summarize station workload only and do not predict missing-person locations."
    );
  } else {
    caseCode = text(body.caseId, "Case ID", 40, true).toUpperCase();
    const caseRow = assertPoliceCaseAccess(db, officer, caseCode);
    internalCaseId = caseRow.internal_id;
    const caseRecord = getCaseById(db, officer, caseCode, { stationScoped: true });
    station = caseRecord.assignedStation || station;
    const brief = buildInvestigationBrief(db, officer, caseCode);
    const evidence = listCaseEvidence(db, officer, caseCode);
    const activity = listCaseActivity(db, officer, caseCode);
    const sightingAnalysis = await analyzeCaseSightings(db, officer, caseCode, { useAi: false });

    title = `${REPORT_TYPE_LABELS[reportType]} — ${caseRecord.caseId} (${caseRecord.personName})`;
    verifiedFacts = {
      section: "VERIFIED CASE DATABASE RECORDS",
      reportType,
      caseId: caseRecord.caseId,
      personName: caseRecord.personName,
      age: caseRecord.age,
      gender: caseRecord.gender,
      currentStatus: caseRecord.currentStatus,
      verified: caseRecord.verified,
      assignedOfficer: brief.assignedOfficer,
      assignedStation: brief.assignedStation,
      lastSeenDate: caseRecord.lastSeenDate,
      location: caseRecord.location,
      riskEffectiveLevel: brief.risk.effectiveLevel,
      riskScore: brief.risk.riskScore,
      dataQualityScore: brief.dataQuality.score,
      repeatHistoryCount: brief.repeatHistory.length,
      closedAt: caseRecord.closedAt || ""
    };

    factLines.push(
      `Case ID: ${caseRecord.caseId} | Missing Person: ${caseRecord.personName} (Age ${caseRecord.age}, ${caseRecord.gender || "Unspecified"})`,
      `Status: ${caseRecord.currentStatus} | Verified: ${caseRecord.verified ? "Yes" : "Pending"} | Handling Officer: ${brief.assignedOfficer} (${brief.assignedStation})`,
      `Last Seen: ${caseRecord.lastSeenDate} ${caseRecord.lastSeenTime || ""} at ${caseRecord.location}`,
      `Human-Reviewed Risk: ${brief.risk.effectiveLevel} (${brief.risk.riskScore}/100) | Data Quality: ${brief.dataQuality.score}%`
    );

    if (reportType === "case_summary" || reportType === "investigation_progress") {
      factLines.push(
        "",
        "Chronological Investigation Timeline:",
        ...(brief.chronologicalEvents.length
          ? brief.chronologicalEvents.map(e => `- [${e.timestamp}] (${e.source}) ${e.actor}: ${e.summary}`)
          : ["- No timeline events recorded yet."]),
        "",
        `Police Tasks (${brief.tasks.length}):`,
        ...(brief.tasks.length
          ? brief.tasks.map(t => `- ${t.task_id} [${t.status}] (${t.priority}) ${t.title} — Due ${t.due_at}`)
          : ["- No investigation tasks assigned yet."])
      );
      defaultSuggestionLines.push(...brief.checklist.map(c => `- [${c.done ? "x" : " "}] (${c.priority}) ${c.step}`));
      defaultSuggestionLines.push(...brief.suggestedQuestions.map(q => `- Question to consider: ${q}`));
    } else if (reportType === "sighting_report") {
      verifiedFacts.sightings = sightingAnalysis.chronologicalSightings;
      verifiedFacts.clusters = sightingAnalysis.relatedClusters;
      verifiedFacts.inconsistencies = sightingAnalysis.inconsistencies;
      factLines.push(
        "",
        `Sighting Summary (${sightingAnalysis.totalSightings} submitted):`,
        ...(sightingAnalysis.chronologicalSightings.length
          ? sightingAnalysis.chronologicalSightings.map(s => `- ${s.tipId} [${s.status}] ${s.sightingDateTime} @ ${s.sightingLocation}: ${s.description}`)
          : ["- No sighting leads submitted yet."]),
        "",
        `Potential Spatial/Clue Groups (For Human Review Only): ${sightingAnalysis.relatedClusters.length}`,
        `Flagged Inconsistencies: ${sightingAnalysis.inconsistencies.length}`,
        ...sightingAnalysis.inconsistencies.map(inc => `- ${inc.detail}`)
      );
      defaultSuggestionLines.push("- Cross-verify high-priority sighting locations against CCTV retention windows; never assume two sightings show the same individual without proof.");
    } else if (reportType === "evidence_activity") {
      verifiedFacts.evidence = evidence;
      verifiedFacts.activity = activity;
      factLines.push(
        "",
        `Authorized Evidence Files (${evidence.length}):`,
        ...(evidence.length
          ? evidence.map(e => `- ${e.evidenceId}: ${e.originalFilename} (${e.category}, ${e.mimeType}, SHA256:${e.sha256.slice(0, 12)}) | Uploaded by ${e.uploaderName} at ${e.createdAt}${e.reviewNotes ? ` | Review: ${e.reviewNotes}` : ""}`)
          : ["- No evidence files uploaded."]),
        "",
        `Case Activity Log (${activity.length} entries):`,
        ...(activity.slice(-15).map(a => `- [${a.createdAt}] ${a.actorLabel || a.actorType}: ${a.summary}`))
      );
      defaultSuggestionLines.push("- Verify chain-of-custody examination notes are entered for every uploaded forensic or CCTV attachment.");
    } else if (reportType === "investigation_completion") {
      verifiedFacts.closureRemarks = caseRecord.currentRemarks || "";
      factLines.push(
        "",
        "Completion / Closure Record:",
        `- Current Case Status: ${caseRecord.currentStatus}`,
        `- Official Closure Timestamp: ${caseRecord.closedAt || "Not closed — case remains open for verification"}`,
        `- Closure Remarks: ${caseRecord.currentRemarks || "Pending formal closure entry"}`
      );
      if (caseRecord.currentStatus !== "Case Closed") {
        defaultSuggestionLines.push("- Case has NOT been officially closed yet. Complete Person Found verification before closing.");
      } else {
        defaultSuggestionLines.push("- Archive record preserved for authorized police inspection and audit traceability.");
      }
    }
  }

  let aiSuggestions = defaultSuggestionLines.join("\n");
  let aiUsed = false;
  if (body.includeAiSuggestions !== false) {
    const config = getProviderConfig(aiOptions.aiConfig || {});
    if (config.configured || aiOptions.aiClient) {
      const aiRes = await generateAiCompletion({
        systemPrompt: [
          "You are drafting strictly advisory investigative suggestions to accompany an official police report.",
          "NEVER invent facts, names, dates, or evidence. Keep suggestions clearly advisory for officer verification.",
          `Verified Facts:\n${factLines.join("\n")}`
        ].join("\n\n"),
        history: [],
        userMessage: `Provide concise AI-generated follow-up suggestions for report type "${REPORT_TYPE_LABELS[reportType]}".`
      }, aiOptions);
      if (aiRes.ok && aiRes.text) {
        aiSuggestions = aiRes.text.trim();
        aiUsed = true;
      }
    }
  }

  const fullContent = [
    `=== SECTION A: VERIFIED FACTS (FROM AUTHORIZED DATABASE) ===`,
    ...factLines,
    "",
    `=== SECTION B: AI-GENERATED SUGGESTIONS (ADVISORY ONLY — OFFICER VERIFICATION REQUIRED) ===`,
    aiSuggestions || "- No additional advisory suggestions."
  ].join("\n");

  const id = crypto.randomUUID();
  const reportCode = nextSequentialCode(db, "investigation_reports", "report_code", "RPT");

  db.transaction(() => {
    db.prepare(`
      INSERT INTO investigation_reports
        (id, report_code, report_type, case_id, station, title, verified_facts_json, ai_suggestions, edited_content,
         status, created_by_officer_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)
    `).run(id, reportCode, reportType, internalCaseId, station, title, JSON.stringify(verifiedFacts), aiSuggestions, fullContent, officer.id, now, now);

    writeAudit(db, officer.role || "police", officer.id, "report.generated", "investigation_report", id, {
      reportCode,
      reportType,
      caseId: caseCode || null,
      aiUsed
    }, now);
  })();

  const saved = db.prepare(`${getReportQuerySql()} WHERE r.report_code = ?`).get(reportCode);
  return { ...serializeReportRow(saved), aiUsed };
}

function listPoliceReports(db, officer, filters = {}) {
  const rows = db.prepare(`${getReportQuerySql()} ORDER BY r.updated_at DESC LIMIT 60`).all();
  return rows.filter(row => {
    if (filters.reportType && row.report_type !== filters.reportType) return false;
    if (filters.caseId && (row.case_code || "").toUpperCase() !== filters.caseId.toUpperCase()) return false;
    if (row.case_id && row.case_code) {
      return canPoliceAccessCaseRow(officer, {
        internal_id: row.case_id,
        case_id: row.case_code,
        assigned_station: row.case_station,
        assigned_officer_id: row.case_officer_id,
        verified: row.case_verified,
        is_archived: row.case_archived
      }, db);
    }
    if (isSpUser(officer)) return true;
    return (row.station || "").trim().toLowerCase() === (officer.station || "").trim().toLowerCase();
  }).map(serializeReportRow);
}

function getPoliceReport(db, officer, reportCode) {
  const row = db.prepare(`${getReportQuerySql()} WHERE r.report_code = ?`).get(String(reportCode || "").toUpperCase());
  assertReportAccess(db, officer, row);
  return serializeReportRow(row);
}

function editPoliceReport(db, officer, reportCode, body = {}) {
  const code = text(reportCode, "Report code", 40, true).toUpperCase();
  const existing = db.prepare(`${getReportQuerySql()} WHERE r.report_code = ?`).get(code);
  assertReportAccess(db, officer, existing);

  const nextTitle = text(body.title, "Report title", 200) || existing.title;
  const nextContent = text(body.content, "Report content", 20000, true);
  const nextSuggestions = body.aiSuggestions !== undefined
    ? text(body.aiSuggestions, "AI suggestions", 6000)
    : existing.ai_suggestions;
  const now = new Date().toISOString();

  db.transaction(() => {
    db.prepare(`
      UPDATE investigation_reports
      SET title = ?, edited_content = ?, ai_suggestions = ?, status = CASE WHEN status = 'approved' THEN 'edited' ELSE 'edited' END,
          edited_by_officer_id = ?, updated_at = ?
      WHERE id = ?
    `).run(nextTitle, nextContent, nextSuggestions, officerFkId(officer), now, existing.id);

    writeAudit(db, officer.role || "police", officer.id, "report.edited", "investigation_report", existing.id, {
      reportCode: code,
      caseId: existing.case_code || null
    }, now);
  })();

  return getPoliceReport(db, officer, code);
}

function approvePoliceReport(db, officer, reportCode, body = {}) {
  const code = text(reportCode, "Report code", 40, true).toUpperCase();
  const existing = db.prepare(`${getReportQuerySql()} WHERE r.report_code = ?`).get(code);
  assertReportAccess(db, officer, existing);

  const approvalNotes = text(body.approvalNotes ?? body.notes, "Approval remarks", 1000) || "Reviewed and approved by authorized police officer.";
  const nextContent = body.content ? text(body.content, "Report content", 20000, true) : existing.edited_content;
  const now = new Date().toISOString();

  db.transaction(() => {
    db.prepare(`
      UPDATE investigation_reports
      SET edited_content = ?, status = 'approved', approved_by_officer_id = ?, approved_at = ?, approval_notes = ?, updated_at = ?
      WHERE id = ?
    `).run(nextContent, officerFkId(officer), now, approvalNotes, now, existing.id);

    if (existing.case_id) {
      db.prepare(`
        INSERT INTO case_activity (case_id, event_type, actor_type, actor_id, actor_label, summary, metadata, is_public, created_at)
        VALUES (?, 'report.approved', ?, ?, ?, ?, ?, 0, ?)
      `).run(
        existing.case_id,
        officer.role || "police",
        officer.id,
        `${officer.name} (${officer.policeId})`,
        `Officer approved investigation report ${code} (${REPORT_TYPE_LABELS[existing.report_type] || existing.report_type}).`,
        JSON.stringify({ reportCode: code, reportType: existing.report_type, approvalNotes }),
        now
      );
    }

    writeAudit(db, officer.role || "police", officer.id, "report.approved", "investigation_report", existing.id, {
      reportCode: code,
      caseId: existing.case_code || null,
      approvalNotes
    }, now);
  })();

  return getPoliceReport(db, officer, code);
}

function exportPoliceReportPdf(db, officer, reportCode) {
  const report = getPoliceReport(db, officer, reportCode);
  const headerMeta = [
    `Report Code: ${report.reportCode} | Type: ${report.reportTypeLabel}`,
    `Station: ${report.station} | Status: ${report.status.toUpperCase()}`,
    `Created By: ${report.createdBy || "Officer"} on ${report.createdAt}`,
    report.approvedBy ? `Approved By: ${report.approvedBy} on ${report.approvedAt} (${report.approvalNotes})` : "Approval Status: Draft / Pending Officer Approval",
    ""
  ].join("\n");

  const buffer = buildPdfBufferFromText(report.title, `${headerMeta}${report.content}`);
  writeAudit(db, officer.role || "police", officer.id, "report.exported_pdf", "investigation_report", report.reportCode, {
    reportCode: report.reportCode,
    caseId: report.caseId || null
  });
  return {
    filename: `findhope-${report.reportCode.toLowerCase()}.pdf`,
    buffer
  };
}

module.exports = {
  REPORT_TYPES,
  REPORT_TYPE_LABELS,
  approvePoliceReport,
  buildPdfBufferFromText,
  editPoliceReport,
  exportPoliceReportPdf,
  generatePoliceReport,
  getPoliceReport,
  listPoliceReports
};
