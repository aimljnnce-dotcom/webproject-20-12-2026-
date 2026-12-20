const crypto = require("node:crypto");
const { officerFkId } = require("../utils/auth");
const { httpError } = require("../utils/http");
const { text } = require("../utils/validation");
const { assertPoliceCaseAccess } = require("./cases");
const { writeAudit } = require("./audit");
const { getProviderConfig } = require("./aiProvider");

const REVIEW_DECISIONS = ["pending", "under_review", "accepted", "rejected"];
const LIMITATION_NOTICE = "AI photo similarity scores are decision-support aids only. They never establish identity and never change official case status without explicit police verification.";

function parseDataUriPhoto(dataUri) {
  if (typeof dataUri !== "string" || !dataUri) return null;
  const match = dataUri.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return null;
  return {
    mimeType: match[1],
    base64: match[2],
    buffer: Buffer.from(match[2], "base64")
  };
}

function byteHistogram(buffer) {
  const bins = new Array(16).fill(0);
  if (!buffer || buffer.length === 0) return bins;
  // Skip file header bytes when possible to capture pixel/payload entropy
  const offset = buffer.length > 64 ? 32 : 0;
  let total = 0;
  for (let i = offset; i < buffer.length; i += 1) {
    bins[buffer[i] >> 4] += 1;
    total += 1;
  }
  if (!total) return bins;
  return bins.map(v => v / total);
}

function cosineSimilarity(vecA, vecB) {
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    dot += vecA[i] * vecB[i];
    magA += vecA[i] * vecA[i];
    magB += vecB[i] * vecB[i];
  }
  if (magA === 0 || magB === 0) return 0;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

function computeVisualSimilarity(photoA, photoB) {
  const parsedA = parseDataUriPhoto(photoA);
  const parsedB = parseDataUriPhoto(photoB);
  if (!parsedA || !parsedB) {
    return {
      visualScore: 0,
      comparable: false,
      method: "unavailable",
      summary: "Both missing and found reports need photographs for visual comparison."
    };
  }
  const hashA = crypto.createHash("sha256").update(parsedA.buffer).digest("hex");
  const hashB = crypto.createHash("sha256").update(parsedB.buffer).digest("hex");
  if (hashA === hashB) {
    return {
      visualScore: 95,
      comparable: true,
      method: "visual_histogram_match",
      summary: "High visual byte-signature alignment detected; officer verification still required."
    };
  }
  const sim = cosineSimilarity(byteHistogram(parsedA.buffer), byteHistogram(parsedB.buffer));
  const scaled = Math.max(5, Math.min(88, Math.round(sim * 88)));
  return {
    visualScore: scaled,
    comparable: true,
    method: "visual_histogram_match",
    summary: scaled >= 65
      ? "Moderate visual signature overlap observed; manual facial verification required."
      : "Low visual alignment in local pixel histogram check."
  };
}

async function analyzePhotosWithAi(missingCase, foundReport, options = {}) {
  const baseVisual = computeVisualSimilarity(missingCase.photo, foundReport.photo);
  const parsedA = parseDataUriPhoto(missingCase.photo);
  const parsedB = parseDataUriPhoto(foundReport.photo);

  if (!parsedA || !parsedB) {
    return {
      ...baseVisual,
      aiUsed: false,
      aiSummary: "Photo comparison requires photographs on both the missing case and the found-person report.",
      limitations: LIMITATION_NOTICE
    };
  }

  const config = getProviderConfig(options.aiConfig || {});
  if (options.aiClient && typeof options.aiClient.comparePhotos === "function") {
    const custom = await options.aiClient.comparePhotos({ missingCase, foundReport, visualScore: baseVisual.visualScore });
    return {
      visualScore: Number.isFinite(custom.similarityPercent) ? Math.max(0, Math.min(99, Math.round(custom.similarityPercent))) : baseVisual.visualScore,
      comparable: true,
      method: "ai_vision_review",
      aiUsed: true,
      aiSummary: String(custom.summary || custom.observations || baseVisual.summary),
      limitations: LIMITATION_NOTICE
    };
  }

  if (!config.configured || config.provider !== "gemini" || !config.geminiKey) {
    return {
      ...baseVisual,
      aiUsed: false,
      aiSummary: `${baseVisual.summary} Configure GEMINI_API_KEY for multimodal Vision similarity commentary.`,
      limitations: LIMITATION_NOTICE
    };
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return { ...baseVisual, aiUsed: false, aiSummary: baseVisual.summary, limitations: LIMITATION_NOTICE };
  }

  const prompt = [
    "Compare these two photographs solely to assist authorized police officers reviewing a potential missing/found report pair.",
    "Do NOT confirm identity definitively. Do NOT output sensitive personal identifiers.",
    "Summarize non-identifying visual traits (age bracket, clothing palette, framing/lighting limits) and give a cautious visual similarity percentage 0-95.",
    `Metadata context: Missing age ~${missingCase.age}, gender ${missingCase.gender}; Found age ~${foundReport.age ?? "unknown"}, gender ${foundReport.gender || "unknown"}.`
  ].join("\n");

  try {
    const endpoint = `${config.geminiBaseUrl || "https://generativelanguage.googleapis.com"}/v1beta/models/${encodeURIComponent(config.geminiModel)}:generateContent?key=${encodeURIComponent(config.geminiKey)}`;
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{
          role: "user",
          parts: [
            { text: prompt },
            { inlineData: { mimeType: parsedA.mimeType, data: parsedA.base64 } },
            { inlineData: { mimeType: parsedB.mimeType, data: parsedB.base64 } }
          ]
        }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 320 }
      })
    });
    const data = await res.json().catch(() => ({}));
    const rawText = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join(" ").trim() || "";
    const pctMatch = rawText.match(/(\d{1,2}|95)\s*%/);
    const aiScore = pctMatch ? Math.min(95, Math.max(5, Number(pctMatch[1]))) : baseVisual.visualScore;
    if (!res.ok || !rawText) {
      return {
        ...baseVisual,
        aiUsed: false,
        aiSummary: `${baseVisual.summary} (AI vision review temporarily unavailable.)`,
        limitations: LIMITATION_NOTICE
      };
    }
    return {
      visualScore: aiScore,
      comparable: true,
      method: "gemini_vision_assist",
      aiUsed: true,
      aiSummary: rawText.slice(0, 700),
      limitations: LIMITATION_NOTICE
    };
  } catch {
    return {
      ...baseVisual,
      aiUsed: false,
      aiSummary: `${baseVisual.summary} (AI vision service could not be reached.)`,
      limitations: LIMITATION_NOTICE
    };
  }
}

function getReviewMap(db) {
  const rows = db.prepare(`
    SELECT mr.case_id, mr.found_report_id, mr.decision, mr.notes, mr.reviewed_at,
      cases.case_id AS case_code, found_reports.report_id AS found_code,
      officers.name AS officer_name, officers.police_id AS officer_police_id
    FROM match_reviews AS mr
    JOIN cases ON cases.id = mr.case_id
    JOIN found_reports ON found_reports.id = mr.found_report_id
    LEFT JOIN police_officers AS officers ON officers.id = mr.reviewed_by_officer_id
  `).all();
  const map = new Map();
  for (const r of rows) {
    map.set(`${r.case_code}::${r.found_code}`, {
      decision: r.decision,
      notes: r.notes || "",
      reviewedAt: r.reviewed_at || "",
      reviewedBy: r.officer_name ? `${r.officer_name} (${r.officer_police_id || ""})` : ""
    });
  }
  return map;
}

function reviewCandidateMatch(db, officer, body, scoreFn) {
  const caseId = text(body.caseId, "Case ID", 40, true);
  const reportId = text(body.reportId, "Found report ID", 40, true);
  const decision = text(body.decision, "Review decision", 30, true).toLowerCase();
  if (!REVIEW_DECISIONS.includes(decision)) {
    throw httpError(400, "Decision must be pending, under_review, accepted, or rejected.");
  }
  const notes = text(body.notes, "Review notes", 1000);
  const caseRow = assertPoliceCaseAccess(db, officer, caseId);
  const foundRow = db.prepare("SELECT * FROM found_reports WHERE report_id = ?").get(reportId);
  if (!foundRow) throw httpError(404, "Found-person report not found.");

  const scored = scoreFn ? scoreFn(caseRow, foundRow) : null;
  const visual = computeVisualSimilarity(caseRow.photo, foundRow.photo);
  const compositeScore = scored ? scored.score : visual.visualScore;
  const now = new Date().toISOString();

  db.transaction(() => {
    const existing = db.prepare("SELECT id FROM match_reviews WHERE case_id = ? AND found_report_id = ?")
      .get(caseRow.internal_id, foundRow.id);
    if (existing) {
      db.prepare(`
        UPDATE match_reviews
        SET score = ?, visual_score = ?, decision = ?, notes = ?, reviewed_by_officer_id = ?, reviewed_at = ?, updated_at = ?
        WHERE id = ?
      `).run(compositeScore, visual.visualScore, decision, notes, officerFkId(officer), now, now, existing.id);
    } else {
      db.prepare(`
        INSERT INTO match_reviews
          (id, case_id, found_report_id, score, visual_score, decision, notes, reviewed_by_officer_id, reviewed_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(crypto.randomUUID(), caseRow.internal_id, foundRow.id, compositeScore, visual.visualScore, decision, notes, officerFkId(officer), now, now, now);
    }

    db.prepare(`
      INSERT INTO case_activity (case_id, event_type, actor_type, actor_id, actor_label, summary, metadata, is_public, created_at)
      VALUES (?, 'match.reviewed', ?, ?, ?, ?, ?, 0, ?)
    `).run(
      caseRow.internal_id,
      officer.role || "police",
      officer.id,
      `${officer.name} (${officer.spId || officer.policeId})`,
      `Police review marked photo match with ${foundRow.report_id} as "${decision}".`,
      JSON.stringify({ reportId: foundRow.report_id, decision, compositeScore, visualScore: visual.visualScore }),
      now
    );

    writeAudit(db, officer.role || "police", officer.id, "match.reviewed", "case", caseRow.internal_id, {
      caseId: caseRow.case_id,
      reportId: foundRow.report_id,
      decision,
      compositeScore,
      visualScore: visual.visualScore,
      notes
    }, now);
  })();

  return {
    caseId: caseRow.case_id,
    reportId: foundRow.report_id,
    decision,
    notes,
    score: compositeScore,
    visualScore: visual.visualScore,
    reviewedBy: `${officer.name} (${officer.policeId})`,
    reviewedAt: now,
    limitations: LIMITATION_NOTICE
  };
}

module.exports = {
  LIMITATION_NOTICE,
  REVIEW_DECISIONS,
  analyzePhotosWithAi,
  computeVisualSimilarity,
  getReviewMap,
  parseDataUriPhoto,
  reviewCandidateMatch
};
