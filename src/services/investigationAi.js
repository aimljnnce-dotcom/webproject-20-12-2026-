const crypto = require("node:crypto");
const { httpError } = require("../utils/http");
const { officerFkId } = require("../utils/auth");
const { text } = require("../utils/validation");
const { assertPoliceCaseAccess, getCaseById, policeScopeClause } = require("./cases");
const { listCaseTips } = require("./tips");
const { listAllCandidateMatches } = require("./matching");
const { listCaseActivity, listCaseEvidence } = require("./evidence");
const { generateAiCompletion, getProviderConfig } = require("./aiProvider");
const { writeAudit } = require("./audit");

const RISK_LEVELS = ["Low", "Medium", "High", "Critical"];
const URGENT_CIRCUMSTANCE_RE = /\b(insulin|diabet|medication|heart|seizure|epilep|asthma|dementia|alzheimer|autism|suicide|self-harm|abduct|kidnap|threat|hostage|injur|unconscious|disabled|pregnant)\b|ತುರ್ತು|ಅಪಹರಣ|औषधि|अस्वस्थ|अपहरण|लापता/i;

function assessCaseDataQuality(input = {}) {
  const checks = [
    ["height", input.height !== null && input.height !== undefined && input.height !== "", "Add approximate height (cm) to improve candidate matching accuracy."],
    ["weight", input.weight !== null && input.weight !== undefined && input.weight !== "", "Add approximate weight (kg) if known."],
    ["build", Boolean(String(input.build || "").trim()), "Specify physical build/complexion details."],
    ["marks", Boolean(String(input.marks || input.identificationMarks || "").trim()), "Include birthmarks, scars, tattoos, or spectacles for visual verification."],
    ["languages", Boolean(String(input.languages || "").trim()), "List languages spoken by the missing person."],
    ["clothing", Boolean(String(input.clothing || "").trim()), "Describe clothing and footwear worn when last seen."],
    ["circumstances", String(input.circumstances || "").trim().length >= 20, "Provide fuller last-seen circumstances (destination, companions, or medical needs)."],
    ["time", Boolean(String(input.time || input.lastSeenTime || "").trim()), "Add approximate last-seen time if available."],
    ["coordinates", input.latitude !== null && input.latitude !== undefined && input.latitude !== "" && input.longitude !== null && input.longitude !== undefined && input.longitude !== "", "Capture approximate district/map coordinates for localized alerts."],
    ["policeRef", Boolean(String(input.station || input.policeStationContacted || input.complaint || input.complaintReference || "").trim()), "Enter nearest police station contacted or FIR/CSR number when available."]
  ];

  const missingFields = [];
  const warnings = [];
  let earned = 0;
  for (const [key, passed, hint] of checks) {
    if (passed) earned += 1;
    else {
      missingFields.push(key);
      warnings.push(hint);
    }
  }
  const score = Math.max(20, Math.min(100, Math.round((earned / checks.length) * 100)));
  return { score, missingFields, warnings };
}

function findRepeatMissingHistory(db, officer, caseRecord) {
  const values = [];
  const scope = policeScopeClause(officer, values);
  const rows = db.prepare(`
    SELECT cases.case_id, cases.current_status, cases.closed_at, cases.created_at,
      missing_persons.name, missing_persons.age, missing_persons.gender, missing_persons.location
    FROM cases
    JOIN missing_persons ON missing_persons.id = cases.missing_person_id
    WHERE cases.case_id != ? AND ${scope}
    ORDER BY cases.created_at DESC
  `).all(caseRecord.caseId, ...values);

  const cleanName = String(caseRecord.personName || "").trim().toLowerCase();
  const matches = [];
  for (const row of rows) {
    const otherName = String(row.name || "").trim().toLowerCase();
    if (!otherName || otherName !== cleanName) continue;
    const ageClose = Number.isInteger(row.age) && Number.isInteger(caseRecord.age)
      ? Math.abs(row.age - caseRecord.age) <= 3
      : true;
    const sameGender = !row.gender || !caseRecord.gender || row.gender === caseRecord.gender;
    if (ageClose && sameGender) {
      matches.push({
        caseId: row.case_id,
        status: row.current_status,
        location: row.location,
        reportedDate: row.created_at,
        closedAt: row.closed_at || ""
      });
    }
  }
  return matches;
}

function evaluateRiskFromCase(db, officer, caseRecord, repeatHistory = null) {
  const repeats = Array.isArray(repeatHistory) ? repeatHistory : findRepeatMissingHistory(db, officer, caseRecord);
  const quality = assessCaseDataQuality(caseRecord);
  const flags = [];
  let score = 0;

  if (Number.isInteger(caseRecord.age)) {
    if (caseRecord.age <= 12) {
      score += 35;
      flags.push({ code: "age_child", points: 35, reason: `Child under 12 years old (Age ${caseRecord.age}) requires urgent human priority.` });
    } else if (caseRecord.age <= 17) {
      score += 20;
      flags.push({ code: "age_juvenile", points: 20, reason: `Juvenile / minor (Age ${caseRecord.age}).` });
    } else if (caseRecord.age >= 70) {
      score += 25;
      flags.push({ code: "age_elderly", points: 25, reason: `Senior adult aged 70+ (Age ${caseRecord.age}) may face disorientation or health risk.` });
    }
  }

  const circAndNotes = `${caseRecord.circumstances || ""} ${caseRecord.policeNotes || ""}`;
  if (URGENT_CIRCUMSTANCE_RE.test(circAndNotes)) {
    score += 30;
    flags.push({ code: "medical_or_safety", points: 30, reason: "Reported circumstances indicate potential medical dependency or immediate safety vulnerability." });
  }

  if (caseRecord.disasterMode) {
    score += 30;
    flags.push({ code: "disaster_mode", points: 30, reason: `Linked to active disaster response incident${caseRecord.disasterEvent ? `: ${caseRecord.disasterEvent}` : ""}.` });
  }

  if (repeats.length > 0) {
    score += 15;
    flags.push({ code: "repeat_episode", points: 15, reason: `Repeat missing-person history detected (${repeats.length} prior report(s) in authorized station scope).` });
  }

  const createdMs = Date.parse(caseRecord.createdAt || "");
  if (Number.isFinite(createdMs) && !caseRecord.verified && (Date.now() - createdMs) > 48 * 3600 * 1000) {
    score += 15;
    flags.push({ code: "verification_delay", points: 15, reason: "Case awaiting initial police verification for more than 48 hours." });
  }

  if (quality.score < 60 && caseRecord.currentStatus !== "Case Closed") {
    score += 10;
    flags.push({ code: "incomplete_data", points: 10, reason: `Initial data quality score is ${quality.score}% — verify missing traits with family.` });
  }

  score = Math.min(100, score);
  const riskLevel = score >= 75 ? "Critical" : score >= 50 ? "High" : score >= 25 ? "Medium" : "Low";
  const explanation = flags.length
    ? `Flagged via ${flags.length} transparent rule factor(s): ${flags.map(f => f.reason).join(" ")}`
    : "No urgent vulnerability rule flags detected. Standard verification and investigation timeline applies; case must never be auto-deprioritized.";

  return {
    riskLevel,
    riskScore: score,
    flags,
    explanation,
    dataQuality: quality,
    repeatHistoryCount: repeats.length
  };
}

function getOrComputeCaseRisk(db, officer, caseId) {
  const row = assertPoliceCaseAccess(db, officer, caseId);
  const caseRecord = getCaseById(db, officer, caseId, { stationScoped: true });
  const computed = evaluateRiskFromCase(db, officer, caseRecord);
  const existing = db.prepare(`
    SELECT ra.*,
      COALESCE(po.name, sp.name, '') AS reviewer_name,
      COALESCE(po.police_id, sp.sp_id, '') AS reviewer_police_id
    FROM case_risk_assessments AS ra
    LEFT JOIN police_officers AS po ON po.id = ra.reviewed_by_officer_id
    LEFT JOIN sp_accounts AS sp ON sp.id = ra.reviewed_by_officer_id
    WHERE ra.case_id = ?
  `).get(row.internal_id);

  const now = new Date().toISOString();
  if (!existing) {
    db.prepare(`
      INSERT INTO case_risk_assessments (id, case_id, risk_level, risk_score, flags, explanation, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(crypto.randomUUID(), row.internal_id, computed.riskLevel, computed.riskScore, JSON.stringify(computed.flags), computed.explanation, now);
  } else {
    db.prepare(`
      UPDATE case_risk_assessments
      SET risk_level = ?, risk_score = ?, flags = ?, explanation = ?, updated_at = ?
      WHERE id = ?
    `).run(computed.riskLevel, computed.riskScore, JSON.stringify(computed.flags), computed.explanation, now, existing.id);
  }

  return {
    caseId: caseRecord.caseId,
    computedLevel: computed.riskLevel,
    effectiveLevel: existing?.officer_override_level || computed.riskLevel,
    riskScore: computed.riskScore,
    flags: computed.flags,
    explanation: computed.explanation,
    officerOverrideLevel: existing?.officer_override_level || "",
    overrideNotes: existing?.override_notes || "",
    reviewedBy: existing?.reviewer_name ? `${existing.reviewer_name} (${existing.reviewer_police_id || ""})` : "",
    reviewedAt: existing?.reviewed_at || "",
    advisoryNotice: "AI risk assessment assists officer prioritization only and never rejects, closes, or deprioritizes any report."
  };
}

function overrideCaseRisk(db, officer, caseId, body) {
  const row = assertPoliceCaseAccess(db, officer, caseId);
  const overrideLevel = text(body.riskLevel ?? body.overrideLevel, "Risk level", 20, true);
  if (!RISK_LEVELS.includes(overrideLevel)) {
    throw httpError(400, "Choose a valid risk level: Low, Medium, High, or Critical.");
  }
  const overrideNotes = text(body.notes ?? body.overrideNotes, "Officer review notes", 1000, true);
  const riskState = getOrComputeCaseRisk(db, officer, caseId);
  const now = new Date().toISOString();

  db.transaction(() => {
    db.prepare(`
      UPDATE case_risk_assessments
      SET officer_override_level = ?, override_notes = ?, reviewed_by_officer_id = ?, reviewed_at = ?, updated_at = ?
      WHERE case_id = ?
    `).run(overrideLevel, overrideNotes, officerFkId(officer), now, now, row.internal_id);

    db.prepare(`
      INSERT INTO case_activity (case_id, event_type, actor_type, actor_id, actor_label, summary, metadata, is_public, created_at)
      VALUES (?, 'risk.reviewed', ?, ?, ?, ?, ?, 0, ?)
    `).run(
      row.internal_id,
      officer.role || "police",
      officer.id,
      `${officer.name} (${officer.policeId})`,
      `Officer set human-reviewed risk level to ${overrideLevel} (computed: ${riskState.computedLevel}).`,
      JSON.stringify({ computedLevel: riskState.computedLevel, overrideLevel, overrideNotes }),
      now
    );

    writeAudit(db, officer.role || "police", officer.id, "risk.reviewed", "case", row.internal_id, {
      caseId: row.case_id,
      computedLevel: riskState.computedLevel,
      overrideLevel,
      overrideNotes
    }, now);
  })();

  return getOrComputeCaseRisk(db, officer, caseId);
}

function buildInvestigationBrief(db, officer, caseId) {
  const row = assertPoliceCaseAccess(db, officer, caseId);
  const caseRecord = getCaseById(db, officer, caseId, { stationScoped: true });
  const tips = listCaseTips(db, { caseId, policeUser: officer, stationScoped: true });
  const matches = caseRecord.currentStatus === "Case Closed"
    ? []
    : listAllCandidateMatches(db, { caseId, limit: 8, policeUser: officer, stationScoped: true });
  const evidence = listCaseEvidence(db, officer, caseId);
  const activity = listCaseActivity(db, officer, caseId);
  const repeats = findRepeatMissingHistory(db, officer, caseRecord);
  const quality = assessCaseDataQuality(caseRecord);
  const risk = getOrComputeCaseRisk(db, officer, caseId);

  const tasks = db.prepare(`
    SELECT t.task_id, t.title, t.priority, t.status, t.due_at, o.name AS assignee_name
    FROM police_tasks AS t
    JOIN police_officers AS o ON o.id = t.assigned_to_officer_id
    WHERE t.case_id = ?
    ORDER BY t.due_at ASC
  `).all(row.internal_id);

  const referrals = db.prepare(`
    SELECT referral_id, from_station, to_station, referral_type, status, decided_at
    FROM case_referrals
    WHERE case_id = ?
    ORDER BY created_at DESC
  `).all(row.internal_id);

  const checklist = [];
  if (!caseRecord.verified) checklist.push({ step: "Verify report details with complainant and publish alert", priority: "Urgent", done: false });
  else checklist.push({ step: "Initial police report verification completed", priority: "Normal", done: true });

  checklist.push({
    step: caseRecord.assignedOfficer ? `Investigator assigned: ${caseRecord.assignedOfficer.name}` : "Assign handling investigating officer and police station",
    priority: caseRecord.assignedOfficer ? "Normal" : "High",
    done: Boolean(caseRecord.assignedOfficer)
  });

  if (tips.some(t => t.status === "New" || t.status === "Follow-up Required")) {
    const openTipCount = tips.filter(t => t.status === "New" || t.status === "Follow-up Required").length;
    checklist.push({ step: `Dispatch field follow-up for ${openTipCount} unreviewed sighting tip(s)`, priority: "High", done: false });
  }
  if (matches.some(m => m.reviewDecision === "pending")) {
    checklist.push({ step: `Review ${matches.filter(m => m.reviewDecision === "pending").length} candidate found-person match(es)`, priority: "High", done: false });
  }
  if (quality.warnings.length) {
    checklist.push({ step: `Collect incomplete profile details (${quality.missingFields.slice(0, 4).join(", ")})`, priority: "Medium", done: false });
  }
  if (risk.effectiveLevel === "Critical" || risk.effectiveLevel === "High") {
    checklist.push({ step: `Prioritize ${risk.effectiveLevel} risk review (${risk.flags.map(f => f.code).join(", ")})`, priority: "Urgent", done: false });
  }
  if (caseRecord.currentStatus === "Person Found") {
    checklist.push({ step: "Complete identity handover verification and enter official Case Closure remarks", priority: "High", done: false });
  }

  const chronologicalEvents = [
    ...(caseRecord.history || []).map(h => ({
      timestamp: h.createdAt,
      source: "status_history",
      actor: h.actorName || h.actorType,
      summary: `[Status: ${h.status}] ${h.remarks || "Stage updated"}`
    })),
    ...activity.map(ev => ({
      timestamp: ev.createdAt,
      source: "case_activity",
      actor: ev.actorLabel || ev.actorType,
      summary: ev.summary
    })),
    ...tips.map(t => ({
      timestamp: t.sightingDateTime || t.createdAt,
      source: "sighting_tip",
      actor: t.reporterName ? "Witness / Public Tip" : "Anonymous Tip",
      summary: `[Tip ${t.tipId} · ${t.status}] ${t.sightingLocation}: ${t.description.slice(0, 140)}`
    })),
    ...evidence.map(e => ({
      timestamp: e.createdAt,
      source: "evidence",
      actor: e.uploaderName || e.uploaderType,
      summary: `[Evidence ${e.evidenceId}] ${e.originalFilename} (${e.category})`
    })),
    ...tasks.map(t => ({
      timestamp: t.due_at,
      source: "task",
      actor: t.assignee_name || "Assigned Officer",
      summary: `[Task ${t.task_id} · ${t.status}] ${t.title} (${t.priority})`
    }))
  ].sort((a, b) => String(a.timestamp || "").localeCompare(String(b.timestamp || "")));

  const sightingsByStatus = { New: 0, Reviewed: 0, "Follow-up Required": 0, Dismissed: 0 };
  for (const t of tips) sightingsByStatus[t.status] = (sightingsByStatus[t.status] || 0) + 1;
  const sightingsSummary = {
    total: tips.length,
    byStatus: sightingsByStatus,
    items: tips.slice().sort((a, b) => String(a.sightingDateTime || a.createdAt).localeCompare(String(b.sightingDateTime || b.createdAt))).map(t => ({
      tipId: t.tipId,
      sightingLocation: t.sightingLocation,
      district: t.district || "",
      sightingDateTime: t.sightingDateTime,
      status: t.status,
      hasPhoto: Boolean(t.photo),
      summary: t.description.slice(0, 180)
    }))
  };

  const evidenceSummary = {
    total: evidence.length,
    items: evidence.map(e => ({
      evidenceId: e.evidenceId,
      filename: e.originalFilename,
      category: e.category,
      mimeType: e.mimeType,
      fileSize: e.fileSize,
      sha256Prefix: e.sha256.slice(0, 12),
      uploadedBy: e.uploaderName || e.uploaderType,
      uploadedAt: e.createdAt,
      reviewedBy: e.reviewedBy || "",
      reviewNotes: e.reviewNotes || ""
    }))
  };

  const suggestedQuestions = [];
  if (quality.missingFields.length) {
    suggestedQuestions.push(`Can the complainant or family clarify missing profile attributes (${quality.missingFields.slice(0, 4).join(", ")})?`);
  }
  if (!caseRecord.circumstances || caseRecord.circumstances.length < 25) {
    suggestedQuestions.push("What route, transit stop, or companion details were associated with the last confirmed sighting?");
  }
  if (sightingsByStatus.New > 0 || sightingsByStatus["Follow-up Required"] > 0) {
    suggestedQuestions.push("Have field units verified nearby CCTV cameras or transit staff around the pending sighting locations?");
  }
  if (evidence.length === 0) {
    suggestedQuestions.push("Are additional supporting documents (CCTV stills, medical records, or call-detail authorizations) available for upload?");
  }
  if (repeats.length > 0) {
    suggestedQuestions.push("Do circumstances or safe locations from prior episode records suggest familiar shelters or associates?");
  }
  if (caseRecord.currentStatus === "Person Found") {
    suggestedQuestions.push("Have identity verification documents, guardian confirmation, and welfare checks been completed before formal case closure?");
  }

  return {
    caseId: caseRecord.caseId,
    personName: caseRecord.personName,
    currentStatus: caseRecord.currentStatus,
    assignedStation: caseRecord.assignedStation || officer.station,
    assignedOfficer: caseRecord.assignedOfficer ? `${caseRecord.assignedOfficer.name} (${caseRecord.assignedOfficer.policeId || ""})` : "Unassigned",
    risk,
    dataQuality: quality,
    repeatHistory: repeats,
    incompleteFields: quality.missingFields,
    checklist,
    counts: {
      tips: tips.length,
      openTips: tips.filter(t => ["New", "Follow-up Required"].includes(t.status)).length,
      candidateMatches: matches.length,
      evidenceFiles: evidence.length,
      openTasks: tasks.filter(t => !["Completed", "Reviewed"].includes(t.status)).length,
      referrals: referrals.length
    },
    recentTimeline: activity.slice(-8),
    chronologicalEvents,
    sightingsSummary,
    evidenceSummary,
    suggestedQuestions,
    tasks,
    referrals
  };
}

async function generateInvestigationAssistant(db, officer, caseId, body = {}, options = {}) {
  const row = assertPoliceCaseAccess(db, officer, caseId);
  const focusPrompt = text(body.prompt || body.question || "", "Question", 800)
    || "Summarize chronological case history, sightings, evidence metadata, missing fields, investigative checklist, and suggested officer questions.";
  const brief = buildInvestigationBrief(db, officer, caseId);
  const caseRecord = getCaseById(db, officer, caseId, { stationScoped: true });

  const config = getProviderConfig(options.aiConfig || {});
  const sanitizedRecord = {
    caseId: caseRecord.caseId,
    personName: caseRecord.personName,
    age: caseRecord.age,
    gender: caseRecord.gender,
    location: caseRecord.location,
    district: caseRecord.district,
    lastSeenDate: caseRecord.lastSeenDate,
    lastSeenTime: caseRecord.lastSeenTime,
    currentStatus: caseRecord.currentStatus,
    verified: caseRecord.verified,
    assignedStation: brief.assignedStation,
    assignedOfficer: brief.assignedOfficer,
    clothing: caseRecord.clothing,
    marks: caseRecord.identificationMarks,
    circumstances: caseRecord.circumstances,
    disasterMode: Boolean(caseRecord.disasterMode),
    disasterEvent: caseRecord.disasterEvent || "",
    dataQuality: brief.dataQuality,
    riskAssessment: brief.risk,
    repeatMissingHistory: brief.repeatHistory,
    counts: brief.counts,
    checklist: brief.checklist,
    chronologicalEvents: brief.chronologicalEvents.slice(-20),
    sightingsSummary: brief.sightingsSummary,
    evidenceSummary: brief.evidenceSummary,
    suggestedQuestions: brief.suggestedQuestions,
    tasks: brief.tasks
  };

  const systemPrompt = [
    "You are FindHope Police Investigation Copilot assisting an authorized police officer.",
    "STRICT GROUNDING & SAFETY RULES:",
    "1. Clearly separate VERIFIED FACTS (from database JSON) from AI-GENERATED SUGGESTIONS / QUESTIONS.",
    "2. Include: Chronological Case Summary, Sighting & Evidence Metadata Summary, Missing/Incomplete Information, Investigation Checklist, and Suggested Officer Questions.",
    "3. Highlight any Risk Assessment flags or Repeat Missing-Person History clearly.",
    "4. NEVER invent witnesses, addresses, forensic results, or database rows.",
    "5. NEVER declare automatic case closure, automatic identity confirmation, or deprioritize a case.",
    `Verified Investigation Data:\n${JSON.stringify(sanitizedRecord)}`
  ].join("\n\n");

  const aiResult = await generateAiCompletion(
    { systemPrompt, history: [], userMessage: focusPrompt },
    options
  );

  writeAudit(db, "police", officer.id, "investigation.ai_assisted", "case", row.internal_id, {
    caseId: row.case_id,
    aiUsed: Boolean(aiResult.ok),
    provider: aiResult.provider || null
  });

  if (!aiResult.ok) {
    const fallbackSummary = [
      `=== VERIFIED DATABASE FACTS (${brief.caseId} · ${brief.personName}) ===`,
      `- Status: ${brief.currentStatus} | Handling Officer: ${brief.assignedOfficer} (${brief.assignedStation})`,
      `- Risk Level: ${brief.risk.effectiveLevel} (Score ${brief.risk.riskScore}/100) — ${brief.risk.explanation}`,
      `- Data Quality: ${brief.dataQuality.score}% | Repeat Episodes: ${brief.repeatHistory.length}`,
      `- Sightings Logged: ${brief.sightingsSummary.total} | Evidence Items: ${brief.evidenceSummary.total} | Open Tasks: ${brief.counts.openTasks}`,
      "",
      "Chronological Investigation Events:",
      ...(brief.chronologicalEvents.length ? brief.chronologicalEvents.slice(-10).map(e => `- [${e.timestamp}] (${e.source}) ${e.actor}: ${e.summary}`) : ["- No events logged yet."]),
      "",
      "Evidence Metadata Summary:",
      ...(brief.evidenceSummary.items.length ? brief.evidenceSummary.items.map(e => `- ${e.evidenceId}: ${e.filename} (${e.category}, SHA256 ${e.sha256Prefix})`) : ["- No evidence files uploaded."]),
      "",
      `=== AI COPILOT ADVISORY SUGGESTIONS (HUMAN REVIEW REQUIRED) ===`,
      "Missing / Incomplete Information:",
      ...(brief.dataQuality.warnings.length ? brief.dataQuality.warnings.map(w => `- ${w}`) : ["- No critical profile gaps identified."]),
      "",
      "Suggested Investigation Checklist:",
      ...brief.checklist.map(c => `- [${c.done ? "x" : " "}] (${c.priority}) ${c.step}`),
      "",
      "Questions Officers May Consider:",
      ...(brief.suggestedQuestions.length ? brief.suggestedQuestions.map(q => `- ${q}`) : ["- Verify complainant contactability and local patrol logs."])
    ].join("\n");

    return {
      ok: true,
      aiUsed: false,
      aiNotice: config.configured
        ? "AI model temporarily unreachable; generated structured database copilot brief with verified facts separated from suggestions."
        : "Gemini/OpenAI API key not configured; generated structured database copilot brief with verified facts separated from suggestions.",
      summaryText: fallbackSummary,
      brief
    };
  }

  return {
    ok: true,
    aiUsed: true,
    provider: aiResult.provider,
    model: aiResult.model,
    summaryText: aiResult.text,
    brief
  };
}

function generateStructuredCaseReport(db, officer, caseId) {
  const row = assertPoliceCaseAccess(db, officer, caseId);
  const caseRecord = getCaseById(db, officer, caseId, { stationScoped: true });
  const brief = buildInvestigationBrief(db, officer, caseId);
  const evidence = listCaseEvidence(db, officer, caseId);
  const tips = listCaseTips(db, { caseId, policeUser: officer, stationScoped: true });
  const now = new Date().toISOString();

  writeAudit(db, officer.role || "police", officer.id, "case.structured_report_generated", "case", row.internal_id, {
    caseId: row.case_id
  }, now);

  const markdown = [
    `# FindHope Official Police Investigation Case Report — ${caseRecord.caseId}`,
    `Generated: ${now} | Authorized Officer: ${officer.name} (${officer.policeId}) | Station: ${brief.assignedStation}`,
    "",
    `## 1. Missing Person & Filing Metadata`,
    `- Name: ${caseRecord.personName} | Age: ${caseRecord.age} | Gender: ${caseRecord.gender || "Unspecified"}`,
    `- Current Status: ${caseRecord.currentStatus} | Verified: ${caseRecord.verified ? "Yes" : "Pending"}`,
    `- Last Seen: ${caseRecord.lastSeenDate} ${caseRecord.lastSeenTime || ""} at ${caseRecord.location}`,
    `- Complainant: ${caseRecord.reporterName} (${caseRecord.reporterRelation || "Reporter"}) · ${caseRecord.reporterPhone}`,
    `- Risk Level: ${brief.risk.effectiveLevel} (${brief.risk.riskScore}/100) | Data Quality: ${brief.dataQuality.score}%`,
    `- Prior Repeat Episodes: ${brief.repeatHistory.length}`,
    "",
    `## 2. Physical Description & Circumstances`,
    `- Height: ${caseRecord.height || "N/A"} cm | Weight: ${caseRecord.weight || "N/A"} kg | Build: ${caseRecord.build || "N/A"}`,
    `- Identification Marks: ${caseRecord.identificationMarks || "None recorded"}`,
    `- Clothing & Belongings: ${[caseRecord.clothing, caseRecord.belongings].filter(Boolean).join("; ") || "Not specified"}`,
    `- Circumstances: ${caseRecord.circumstances || "Not recorded"}`,
    "",
    `## 3. Evidence Locker (${evidence.length} item(s))`,
    ...(evidence.length ? evidence.map(e => `- ${e.evidenceId}: ${e.originalFilename} (${e.category}, SHA256 ${e.sha256.slice(0, 12)})`) : ["- No evidence files uploaded."]),
    "",
    `## 4. Sighting Leads (${tips.length} tip(s))`,
    ...(tips.length ? tips.map(t => `- ${t.tipId} [${t.status}] at ${t.sightingLocation}: ${t.description}`) : ["- No sighting tips logged."]),
    "",
    `## 5. Chronological Activity Timeline`,
    ...brief.recentTimeline.map(ev => `- [${ev.createdAt}] ${ev.actorLabel}: ${ev.summary}`)
  ].join("\n");

  return {
    caseId: caseRecord.caseId,
    generatedAt: now,
    generatedBy: `${officer.name} (${officer.policeId})`,
    brief,
    markdown
  };
}

module.exports = {
  RISK_LEVELS,
  assessCaseDataQuality,
  buildInvestigationBrief,
  evaluateRiskFromCase,
  findRepeatMissingHistory,
  generateInvestigationAssistant,
  generateStructuredCaseReport,
  getOrComputeCaseRisk,
  overrideCaseRisk
};
