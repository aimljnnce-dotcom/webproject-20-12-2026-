const crypto = require("node:crypto");
const { officerFkId } = require("../utils/auth");
const { httpError } = require("../utils/http");
const { text } = require("../utils/validation");
const { assertPoliceCaseAccess, policeScopeClause } = require("./cases");
const { writeAudit } = require("./audit");

const DUPLICATE_DECISIONS = ["flagged", "confirmed_duplicate", "dismissed"];

function normalizeWords(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(w => w.length >= 2);
}

function jaccard(leftList, rightList) {
  const a = new Set(leftList);
  const b = new Set(rightList);
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const token of a) if (b.has(token)) inter += 1;
  return inter / (a.size + b.size - inter);
}

function levenshtein(a, b) {
  const s = a.toLowerCase().trim();
  const t = b.toLowerCase().trim();
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  const prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i += 1) {
    let curr = [i];
    for (let j = 1; j <= t.length; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr.push(Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost));
    }
    for (let j = 0; j < curr.length; j += 1) prev[j] = curr[j];
  }
  return prev[t.length];
}

function scoreDuplicatePair(left, right) {
  const leftName = String(left.person_name || "").trim().toLowerCase();
  const rightName = String(right.person_name || "").trim().toLowerCase();
  if (!leftName || !rightName) return null;

  const reasons = [];
  let score = 0;

  if (leftName === rightName) {
    score += 45;
    reasons.push("Exact name match");
  } else {
    const maxLen = Math.max(leftName.length, rightName.length);
    const editRatio = 1 - levenshtein(leftName, rightName) / maxLen;
    const tokenSim = jaccard(normalizeWords(leftName), normalizeWords(rightName));
    const bestName = Math.max(editRatio, tokenSim);
    if (bestName >= 0.72) {
      score += Math.round(bestName * 40);
      reasons.push(`Similar name (${Math.round(bestName * 100)}% overlap)`);
    }
  }

  if (Number.isInteger(left.age) && Number.isInteger(right.age)) {
    const ageDiff = Math.abs(left.age - right.age);
    if (ageDiff <= 2) {
      score += 20;
      reasons.push(`Age closely aligned (${left.age} vs ${right.age})`);
    } else if (ageDiff <= 5) {
      score += 10;
      reasons.push(`Age within ${ageDiff} years`);
    } else if (ageDiff > 12) {
      return null;
    }
  }

  if (left.gender && right.gender && left.gender === right.gender) {
    score += 10;
    reasons.push(`Same gender (${left.gender})`);
  } else if (
    (left.gender === "Female" && right.gender === "Male") ||
    (left.gender === "Male" && right.gender === "Female")
  ) {
    return null;
  }

  const locSim = jaccard(
    normalizeWords(`${left.location} ${left.district} ${left.city}`),
    normalizeWords(`${right.location} ${right.district} ${right.city}`)
  );
  if (locSim >= 0.25) {
    score += Math.min(20, Math.round(locSim * 30));
    reasons.push("Overlapping last-seen location");
  }

  if (left.last_seen_date && right.last_seen_date) {
    const diffDays = Math.abs(Date.parse(left.last_seen_date) - Date.parse(right.last_seen_date)) / 86400000;
    if (Number.isFinite(diffDays) && diffDays <= 7) {
      score += 15;
      reasons.push(`Last-seen dates within ${Math.round(diffDays)} day(s)`);
    }
  }

  if (score < 55 || reasons.length < 2) return null;
  return { score: Math.min(100, score), reasons };
}

function listPotentialDuplicates(db, officer) {
  const values = [];
  const scope = policeScopeClause(officer, values);
  const rows = db.prepare(`
    SELECT cases.id AS internal_id, cases.case_id, cases.current_status, cases.created_at,
      missing_persons.name AS person_name, missing_persons.age, missing_persons.gender,
      missing_persons.location, missing_persons.district, missing_persons.city, missing_persons.last_seen_date
    FROM cases
    JOIN missing_persons ON missing_persons.id = cases.missing_person_id
    WHERE cases.current_status != 'Case Closed' AND ${scope}
    ORDER BY cases.case_id ASC
  `).all(...values);

  const reviewRows = db.prepare(`
    SELECT dr.primary_case_id, dr.candidate_case_id, dr.decision, dr.notes, dr.reviewed_at,
      po.name AS officer_name, po.police_id AS officer_police_id
    FROM duplicate_reviews AS dr
    LEFT JOIN police_officers AS po ON po.id = dr.reviewed_by_officer_id
  `).all();
  const reviewMap = new Map();
  for (const r of reviewRows) {
    reviewMap.set(`${r.primary_case_id}::${r.candidate_case_id}`, {
      decision: r.decision,
      notes: r.notes || "",
      reviewedAt: r.reviewed_at || "",
      reviewedBy: r.officer_name ? `${r.officer_name} (${r.officer_police_id || ""})` : ""
    });
  }

  const pairs = [];
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = i + 1; j < rows.length; j += 1) {
      const a = rows[i];
      const b = rows[j];
      const scored = scoreDuplicatePair(a, b);
      if (!scored) continue;
      const review = reviewMap.get(`${a.internal_id}::${b.internal_id}`);
      pairs.push({
        primaryCaseId: a.case_id,
        candidateCaseId: b.case_id,
        primaryPersonName: a.person_name,
        candidatePersonName: b.person_name,
        primaryLocation: a.location,
        candidateLocation: b.location,
        primaryDate: a.last_seen_date,
        candidateDate: b.last_seen_date,
        similarityScore: scored.score,
        reasons: scored.reasons,
        decision: review ? review.decision : "flagged",
        notes: review ? review.notes : "",
        reviewedBy: review ? review.reviewedBy : "",
        reviewedAt: review ? review.reviewedAt : ""
      });
    }
  }

  pairs.sort((l, r) => r.similarityScore - l.similarityScore);
  return pairs;
}

function reviewDuplicatePair(db, officer, body) {
  const caseAId = text(body.primaryCaseId, "Primary Case ID", 40, true);
  const caseBId = text(body.candidateCaseId, "Candidate Case ID", 40, true);
  if (caseAId === caseBId) throw httpError(400, "Select two distinct cases.");
  const decision = text(body.decision, "Decision", 30, true).toLowerCase();
  if (!DUPLICATE_DECISIONS.includes(decision)) {
    throw httpError(400, "Decision must be flagged, confirmed_duplicate, or dismissed.");
  }
  const notes = text(body.notes, "Review notes", 1000);

  const rowA = assertPoliceCaseAccess(db, officer, caseAId);
  const rowB = assertPoliceCaseAccess(db, officer, caseBId);
  const [first, second] = rowA.case_id <= rowB.case_id ? [rowA, rowB] : [rowB, rowA];

  const scored = scoreDuplicatePair(
    {
      person_name: first.name, age: first.age, gender: first.gender,
      location: first.location, district: first.district, city: first.city, last_seen_date: first.last_seen_date
    },
    {
      person_name: second.name, age: second.age, gender: second.gender,
      location: second.location, district: second.district, city: second.city, last_seen_date: second.last_seen_date
    }
  );
  const now = new Date().toISOString();

  db.transaction(() => {
    const existing = db.prepare("SELECT id FROM duplicate_reviews WHERE primary_case_id = ? AND candidate_case_id = ?")
      .get(first.internal_id, second.internal_id);
    if (existing) {
      db.prepare(`
        UPDATE duplicate_reviews
        SET similarity_score = ?, reasons = ?, decision = ?, notes = ?, reviewed_by_officer_id = ?, reviewed_at = ?, updated_at = ?
        WHERE id = ?
      `).run(scored ? scored.score : 60, JSON.stringify(scored ? scored.reasons : []), decision, notes, officerFkId(officer), now, now, existing.id);
    } else {
      db.prepare(`
        INSERT INTO duplicate_reviews
          (id, primary_case_id, candidate_case_id, similarity_score, reasons, decision, notes, reviewed_by_officer_id, reviewed_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        crypto.randomUUID(), first.internal_id, second.internal_id,
        scored ? scored.score : 60, JSON.stringify(scored ? scored.reasons : []),
        decision, notes, officerFkId(officer), now, now, now
      );
    }

    db.prepare(`
      INSERT INTO case_activity (case_id, event_type, actor_type, actor_id, actor_label, summary, metadata, is_public, created_at)
      VALUES (?, 'duplicate.reviewed', ?, ?, ?, ?, ?, 0, ?)
    `).run(
      first.internal_id,
      officer.role || "police",
      officer.id,
      `${officer.name} (${officer.spId || officer.policeId})`,
      `Duplicate comparison with ${second.case_id} marked as "${decision}". Cases kept separate.`,
      JSON.stringify({ primaryCaseId: first.case_id, candidateCaseId: second.case_id, decision }),
      now
    );

    writeAudit(db, officer.role || "police", officer.id, "duplicate.reviewed", "case", first.internal_id, {
      primaryCaseId: first.case_id,
      candidateCaseId: second.case_id,
      decision,
      notes
    }, now);
  })();

  return {
    primaryCaseId: first.case_id,
    candidateCaseId: second.case_id,
    decision,
    notes,
    reviewedBy: `${officer.name} (${officer.policeId})`,
    reviewedAt: now
  };
}

module.exports = {
  DUPLICATE_DECISIONS,
  listPotentialDuplicates,
  reviewDuplicatePair,
  scoreDuplicatePair
};
