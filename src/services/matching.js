const { policeScopeClause } = require("./cases");
const { computeVisualSimilarity, getReviewMap, LIMITATION_NOTICE } = require("./photoMatcher");

const STOP_WORDS = new Set([
  "near", "road", "street", "lane", "area", "city", "town", "village", "district",
  "state", "india", "main", "cross", "sector", "block", "phase", "ward", "station",
  "wearing", "shirt", "pants", "shoes", "with", "from", "that", "this", "have", "been"
]);

function tokenize(value) {
  if (!value) return [];
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(token => token.length >= 3 && !STOP_WORDS.has(token));
}

function overlap(leftText, rightText) {
  const left = new Set(tokenize(leftText));
  const right = new Set(tokenize(rightText));
  const shared = [];
  for (const token of left) {
    if (right.has(token)) shared.push(token);
  }
  return shared;
}

function scorePair(missingCase, foundReport) {
  const missingGender = (missingCase.gender || "").trim();
  const foundGender = (foundReport.gender || "").trim();
  if (
    (missingGender === "Female" && foundGender === "Male") ||
    (missingGender === "Male" && foundGender === "Female")
  ) {
    return null;
  }

  let score = 0;
  const reasons = [];

  if (missingGender && foundGender && missingGender === foundGender && missingGender !== "Other / Not known") {
    score += 20;
    reasons.push(`Gender matches (${missingGender})`);
  }

  if (Number.isInteger(missingCase.age) && Number.isInteger(foundReport.age)) {
    const ageDiff = Math.abs(missingCase.age - foundReport.age);
    if (ageDiff <= 2) {
      score += 25;
      reasons.push(`Age closely matches (${missingCase.age} vs ~${foundReport.age})`);
    } else if (ageDiff <= 5) {
      score += 18;
      reasons.push(`Age within ${ageDiff} years`);
    } else if (ageDiff <= 10) {
      score += 10;
      reasons.push(`Age within ${ageDiff} years`);
    } else if (ageDiff >= 20) {
      return null;
    }
  }

  if (Number.isInteger(missingCase.height) && Number.isInteger(foundReport.height)) {
    const heightDiff = Math.abs(missingCase.height - foundReport.height);
    if (heightDiff <= 5) {
      score += 12;
      reasons.push(`Height within ${heightDiff} cm`);
    } else if (heightDiff <= 12) {
      score += 6;
      reasons.push(`Height within ${heightDiff} cm`);
    }
  }

  const sharedLocations = overlap(missingCase.location, foundReport.location);
  if (sharedLocations.length > 0) {
    const pts = Math.min(28, sharedLocations.length * 14);
    score += pts;
    reasons.push(`Location match: ${sharedLocations.slice(0, 3).join(", ")}`);
  }

  const missingAppearance = [missingCase.clothing, missingCase.build, missingCase.identification_marks, missingCase.belongings].join(" ");
  const foundAppearance = [foundReport.clothing, foundReport.notes].join(" ");
  const sharedAppearance = overlap(missingAppearance, foundAppearance);
  if (sharedAppearance.length > 0) {
    const pts = Math.min(18, sharedAppearance.length * 6);
    score += pts;
    reasons.push(`Appearance keywords: ${sharedAppearance.slice(0, 4).join(", ")}`);
  }

  if (missingCase.last_seen_date && foundReport.found_datetime) {
    const lastSeen = Date.parse(`${missingCase.last_seen_date}T00:00:00Z`);
    const foundAt = Date.parse(foundReport.found_datetime);
    if (!Number.isNaN(lastSeen) && !Number.isNaN(foundAt) && foundAt >= lastSeen) {
      score += 5;
      reasons.push("Found after last-seen date");
    }
  }

  if (score < 25 || reasons.length === 0) return null;

  const visual = computeVisualSimilarity(missingCase.photo, foundReport.photo);
  let compositeScore = Math.min(100, score);
  if (visual.comparable && visual.visualScore >= 70) {
    compositeScore = Math.min(99, Math.round(score * 0.72 + visual.visualScore * 0.28));
    reasons.push(`Visual similarity signal: ${visual.visualScore}% (${visual.method})`);
  } else if (visual.comparable) {
    reasons.push(`Photo compared locally (${visual.visualScore}% signal — manual check needed)`);
  }

  return {
    score: compositeScore,
    metadataScore: Math.min(100, score),
    visualScore: visual.visualScore,
    visualComparable: visual.comparable,
    visualSummary: visual.summary,
    limitations: LIMITATION_NOTICE,
    reasons,
    caseId: missingCase.case_id,
    personName: missingCase.name,
    missingAge: missingCase.age,
    missingGender: missingCase.gender,
    missingLocation: missingCase.location,
    missingStatus: missingCase.current_status,
    missingPhoto: missingCase.photo,
    reportId: foundReport.report_id,
    foundAge: foundReport.age,
    foundGender: foundReport.gender,
    foundLocation: foundReport.location,
    foundDateTime: foundReport.found_datetime,
    foundStatus: foundReport.status,
    foundClothing: foundReport.clothing,
    foundPhoto: foundReport.photo || ""
  };
}

function activeMissingRows(db, caseId = "", policeUser = null, stationScoped = false) {
  const where = ["cases.current_status != 'Case Closed'", "cases.is_archived = 0"];
  const values = [];
  if (stationScoped && policeUser) {
    where.push(policeScopeClause(policeUser, values));
  }
  if (caseId) {
    where.push("cases.case_id = ?");
    values.push(caseId);
  }
  return db.prepare(`
    SELECT cases.case_id, cases.current_status, missing_persons.name, missing_persons.age,
      missing_persons.gender, missing_persons.height, missing_persons.build,
      missing_persons.identification_marks, missing_persons.clothing, missing_persons.belongings,
      missing_persons.last_seen_date, missing_persons.location, missing_persons.photo
    FROM cases
    JOIN missing_persons ON missing_persons.id = cases.missing_person_id
    WHERE ${where.join(" AND ")}
  `).all(...values);
}

function openFoundRows(db, reportId = "") {
  const where = ["status NOT IN ('Matched to case', 'Resolved')"];
  const values = [];
  if (reportId) {
    where.push("report_id = ?");
    values.push(reportId);
  }
  return db.prepare(`
    SELECT report_id, age, gender, height, clothing, location, found_datetime, notes, status, photo
    FROM found_reports
    WHERE ${where.join(" AND ")}
  `).all(...values);
}

function listAllCandidateMatches(db, { caseId = "", reportId = "", limit = 50, policeUser = null, stationScoped = false } = {}) {
  const missingRows = activeMissingRows(db, caseId, policeUser, stationScoped);
  const foundRows = openFoundRows(db, reportId);
  const reviewMap = getReviewMap(db);
  const matches = [];

  for (const missingCase of missingRows) {
    for (const foundReport of foundRows) {
      const scored = scorePair(missingCase, foundReport);
      if (scored) {
        const review = reviewMap.get(`${scored.caseId}::${scored.reportId}`);
        scored.reviewDecision = review ? review.decision : "pending";
        scored.reviewNotes = review ? review.notes : "";
        scored.reviewedBy = review ? review.reviewedBy : "";
        scored.reviewedAt = review ? review.reviewedAt : "";
        matches.push(scored);
      }
    }
  }

  matches.sort((left, right) => right.score - left.score || left.caseId.localeCompare(right.caseId));
  return matches.slice(0, limit);
}

module.exports = {
  listAllCandidateMatches,
  scorePair
};
