const crypto = require("node:crypto");
const { httpError } = require("../utils/http");
const { isLawEnforcementUser } = require("../utils/auth");
const { nextSequentialCode } = require("../utils/codes");
const { text } = require("../utils/validation");
const { findCases, listPublicCases, policeScopeClause } = require("./cases");
const { generateAiCompletion } = require("./aiProvider");
const { writeAudit } = require("./audit");

const DISASTER_SEVERITIES = ["Moderate", "High", "Critical"];
const DISASTER_STATUSES = ["Active", "Standdown", "Resolved"];

function createDisasterIncident(db, officer, body) {
  const title = text(body.title, "Disaster / Emergency incident title", 140, true);
  const district = text(body.district, "Affected district / region", 100, true);
  const severity = text(body.severity || "High", "Severity", 20, true);
  if (!DISASTER_SEVERITIES.includes(severity)) {
    throw httpError(400, "Severity must be Moderate, High, or Critical.");
  }
  const id = crypto.randomUUID();
  const incidentCode = nextSequentialCode(db, "disaster_incidents", "incident_code", "DIS");
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO disaster_incidents (id, incident_code, title, district, severity, status, created_by_officer_id, created_at)
    VALUES (?, ?, ?, ?, ?, 'Active', ?, ?)
  `).run(id, incidentCode, title, district, severity, officer.id, now);

  writeAudit(db, officer.role || "police", officer.id, "disaster.incident_created", "disaster_incident", id, {
    incidentCode,
    title,
    district,
    severity
  }, now);

  return { id, incidentCode, title, district, severity, status: "Active", createdAt: now };
}

function updateDisasterStatus(db, officer, incidentCode, body) {
  const status = text(body.status, "Incident status", 30, true);
  if (!DISASTER_STATUSES.includes(status)) {
    throw httpError(400, "Status must be Active, Standdown, or Resolved.");
  }
  const row = db.prepare("SELECT * FROM disaster_incidents WHERE incident_code = ?").get(incidentCode.toUpperCase());
  if (!row) throw httpError(404, "Disaster incident not found.");
  db.prepare("UPDATE disaster_incidents SET status = ? WHERE id = ?").run(status, row.id);
  writeAudit(db, officer.role || "police", officer.id, "disaster.incident_updated", "disaster_incident", row.id, { incidentCode: row.incident_code, status });
  return { ...row, incidentCode: row.incident_code, status };
}

function listDisasterSummary(db, officer = null) {
  const incidents = db.prepare(`
    SELECT incident_code AS incidentCode, title, district, severity, status, created_at AS createdAt
    FROM disaster_incidents
    ORDER BY created_at DESC
    LIMIT 25
  `).all();

  let disasterCaseCount = 0;
  let disasterCases = [];
  if (isLawEnforcementUser(officer)) {
    const values = [];
    const scope = policeScopeClause(officer, values);
    disasterCases = db.prepare(`
      SELECT cases.case_id AS caseId, cases.current_status AS currentStatus, cases.disaster_event AS disasterEvent,
        missing_persons.name AS personName, missing_persons.age, missing_persons.district, missing_persons.location
      FROM cases
      JOIN missing_persons ON missing_persons.id = cases.missing_person_id
      WHERE cases.disaster_mode = 1 AND cases.current_status != 'Case Closed' AND ${scope}
      ORDER BY cases.created_at DESC
    `).all(...values);
    disasterCaseCount = disasterCases.length;
  } else {
    const publicDisaster = listPublicCases(db).filter(c => c.disasterMode);
    disasterCaseCount = publicDisaster.length;
    disasterCases = publicDisaster.map(c => ({
      caseId: c.caseId,
      personName: c.personName,
      district: c.district || c.city,
      disasterEvent: c.disasterEvent,
      currentStatus: c.currentStatus
    }));
  }

  return { incidents, disasterCaseCount, disasterCases };
}

const KN_TO_EN_PLACES = {
  "ಶಿವಮೊಗ್ಗ": "shivamogga",
  "ಮೈಸೂರು": "mysuru",
  "ಬೆಂಗಳೂರು": "bengaluru",
  "ಮಂಗಳೂರು": "mangaluru",
  "ಉಡುಪಿ": "udupi",
  "ಕೊಡಗು": "kodagu",
  "ದಾವಣಗೆರೆ": "davanagere",
  "ಹುಬ್ಬಳ್ಳಿ": "hubballi",
  "ಧಾರವಾಡ": "dharwad",
  "ಬೆಳಗಾವಿ": "belagavi",
  "ಕಲಬುರಗಿ": "kalaburagi",
  "ಹಾಸನ": "hassan",
  "ತುಮಕೂರು": "tumakuru",
  "ಮಂಡ್ಯ": "mandya"
};

function extractNaturalLanguageFilters(queryText) {
  let raw = String(queryText || "").trim();
  for (const [kn, en] of Object.entries(KN_TO_EN_PLACES)) {
    if (raw.includes(kn)) raw = `${raw} ${en}`;
  }
  const lower = raw.toLowerCase();
  const parsed = {
    gender: "",
    minAge: null,
    maxAge: null,
    status: "",
    awaitingVerification: /(awaiting\s*verification|unverified|pending\s*verification)|ಪರಿಶೀಲನೆಗೆ\s*ಬಾಕಿ|ಪರಿಶೀಲನೆ/i.test(raw),
    thisMonth: /(this\s*month|current\s*month|past\s*30\s*days)|ಈ\s*ತಿಂಗಳು/i.test(raw),
    recentlyUpdated: /(recently\s*updated|recent\s*updates?|latest\s*updated|recent\s*cases)|ಇತ್ತೀಚಿನ/i.test(raw),
    myCasesOnly: /\bmy\b|ನನ್ನ/i.test(raw),
    withPendingTasks: /(pending\s*(?:investigation\s*)?tasks?|overdue\s*tasks?)|ಬಾಕಿ\s*ಕೆಲಸ/i.test(raw),
    disasterOnly: /\b(flood|earthquake|disaster|emergency|storm|cyclone|landslide|प्रलय|आपदा)\b|ಪ್ರಕೃತಿ\s*ವಿಕೋಪ/i.test(raw),
    keywords: []
  };

  if (/\b(female|woman|girl|mother|sister|daughter|lady|महिला|लड़की)\b|ಮಹಿಳೆ|ಬಾಲಕಿ/i.test(raw)) parsed.gender = "Female";
  else if (/\b(male|man|boy|father|brother|son|gentleman|पुरुष|लड़का)\b|ಪುರುಷ|ಬಾಲಕ/i.test(raw)) parsed.gender = "Male";

  if (/(under\s*investigation|investigation\s*started)|ವಿಚಾರಣೆ/i.test(raw)) parsed.status = "Investigation Started";
  else if (/\bfir\b/i.test(lower)) parsed.status = "FIR Registered";
  else if (/(person\s*found)|ಪತ್ತೆಯಾಗಿದೆ/i.test(raw)) parsed.status = "Person Found";
  else if (/(closed\s*cases?|case\s*closed)|ಮುಚ್ಚಿದ/i.test(raw)) parsed.status = "Case Closed";

  const exactAge = lower.match(/\b(?:age|aged|around|yrs|years)\s*[:~]?\s*(\d{1,3})\b/) || lower.match(/\b(\d{1,3})\s*(?:years?|yrs)\b/);
  if (exactAge && Number(exactAge[1]) <= 120) {
    const age = Number(exactAge[1]);
    parsed.minAge = Math.max(0, age - 5);
    parsed.maxAge = Math.min(120, age + 5);
  } else if (/\b(child|kid|toddler|boy|girl|minor)\b|ಮಗು|ಬಾಲಕ|ಬಾಲಕಿ/i.test(raw)) {
    parsed.minAge = 0;
    parsed.maxAge = 17;
  } else if (/\b(elderly|senior|old\s+man|old\s+woman|grandfather|grandmother)\b|ವೃದ್ಧ/i.test(raw)) {
    parsed.minAge = 60;
    parsed.maxAge = 120;
  }

  const stop = new Set([
    "find", "search", "show", "get", "list", "all", "cases", "case", "report", "reports",
    "missing", "person", "people", "wearing", "seen", "last", "reported", "updated", "recent",
    "recently", "awaiting", "verification", "pending", "investigation", "tasks", "task", "month",
    "similar", "description", "descriptions", "near", "from", "with", "that", "this", "age", "aged",
    "around", "years", "year", "yrs", "male", "female", "man", "woman", "boy", "girl", "child",
    "elderly", "in", "at", "and", "or", "for", "the", "my", "under", "status", "by", "of",
    "ಪ್ರಕರಣಗಳು", "ಕೇಸ್", "ಕಾಣೆಯಾದ", "ನನ್ನ", "ಈ", "ತಿಂಗಳು", "ಇತ್ತೀಚಿನ", "ಪರಿಶೀಲನೆಗೆ", "ಬಾಕಿ", "ಕೆಲಸ", "ವಿಚಾರಣೆ"
  ]);
  const tokens = lower.match(/[a-z0-9\u0C80-\u0CFF-]{2,}/g) || [];
  const deduped = [];
  for (const tok of tokens) {
    if (tok.length < 3 || stop.has(tok) || /^\d+$/.test(tok)) continue;
    if (KN_TO_EN_PLACES[tok]) continue;
    if (!deduped.includes(tok)) deduped.push(tok);
  }
  parsed.keywords = deduped.slice(0, 8);

  return parsed;
}

async function smartSearchReports(db, user, body = {}, options = {}) {
  const query = text(body.query || body.q || "", "Search query", 300, true);
  let filters = extractNaturalLanguageFilters(query);

  if (options.aiClient && typeof options.aiClient.parseSearch === "function") {
    const custom = await options.aiClient.parseSearch({ query });
    if (custom && typeof custom === "object") filters = { ...filters, ...custom };
  } else if (body.useAiParser) {
    const prompt = `Extract JSON search filters from missing-person query (English or Kannada): gender ("Female"|"Male"|""), minAge (number|null), maxAge (number|null), awaitingVerification (boolean), thisMonth (boolean), recentlyUpdated (boolean), disasterOnly (boolean), keywords (string[] of English district/city/clothing/description keywords). Query: ${query}`;
    const aiRes = await generateAiCompletion({ systemPrompt: "Output valid JSON only.", history: [], userMessage: prompt }, options);
    if (aiRes.ok) {
      try {
        const m = aiRes.text.match(/\{[\s\S]*\}/);
        if (m) {
          const j = JSON.parse(m[0]);
          if (j.gender) filters.gender = j.gender;
          if (Number.isFinite(j.minAge)) filters.minAge = j.minAge;
          if (Number.isFinite(j.maxAge)) filters.maxAge = j.maxAge;
          if (typeof j.disasterOnly === "boolean") filters.disasterOnly = j.disasterOnly;
          if (typeof j.awaitingVerification === "boolean") filters.awaitingVerification = filters.awaitingVerification || j.awaitingVerification;
          if (typeof j.thisMonth === "boolean") filters.thisMonth = filters.thisMonth || j.thisMonth;
          if (typeof j.recentlyUpdated === "boolean") filters.recentlyUpdated = filters.recentlyUpdated || j.recentlyUpdated;
          if (Array.isArray(j.keywords) && j.keywords.length) {
            for (const k of j.keywords.slice(0, 6)) {
              const cleanKw = String(k).trim().toLowerCase();
              if (cleanKw && !filters.keywords.includes(cleanKw)) filters.keywords.push(cleanKw);
            }
          }
        }
      } catch {}
    }
  }

  // Strict authorization BEFORE retrieval
  if (filters.withPendingTasks && !isLawEnforcementUser(user)) {
    return {
      ok: true,
      query,
      interpretedFilters: filters,
      scope: "restricted_police_only",
      notice: "Investigation task search is restricted to authorized police accounts.",
      results: []
    };
  }

  if (!user && filters.myCasesOnly) {
    return {
      ok: true,
      query,
      interpretedFilters: filters,
      scope: "authentication_required",
      notice: "Sign in to search your personal submitted reports.",
      results: []
    };
  }

  let pool = [];
  let scope = "verified_public_directory";
  let pendingTaskCaseIds = null;

  if (isLawEnforcementUser(user)) {
    scope = user.role === "sp" ? "sp_jurisdiction" : "authorized_police_station";
    pool = findCases(db, user, {
      stationScoped: true,
      onlyClosed: filters.status === "Case Closed"
    });
    if (filters.myCasesOnly) {
      pool = pool.filter(c => c.assignedOfficerId === user.id || (c.assignedOfficer?.policeId && c.assignedOfficer.policeId === user.policeId));
    }
    if (filters.withPendingTasks) {
      const taskValues = [];
      const taskScope = policeScopeClause(user, taskValues).replace(/cases\./g, "c.");
      const taskCaseRows = db.prepare(`
        SELECT DISTINCT c.case_id
        FROM police_tasks AS t
        JOIN cases AS c ON c.id = t.case_id
        WHERE t.status IN ('Pending', 'In Progress')
          AND ${taskScope}
      `).all(...taskValues);
      pendingTaskCaseIds = new Set(taskCaseRows.map(r => r.case_id));
    }
  } else if (user && user.role === "citizen" && (filters.myCasesOnly || filters.awaitingVerification || filters.recentlyUpdated)) {
    scope = "citizen_own_cases";
    pool = findCases(db, user, {});
  } else {
    pool = listPublicCases(db);
  }

  const nowMonth = new Date().toISOString().slice(0, 7);
  const fourteenDaysAgoMs = Date.now() - 14 * 86400 * 1000;
  const hasStructuredIntent = Boolean(
    filters.gender || filters.minAge !== null || filters.disasterOnly ||
    filters.awaitingVerification || filters.thisMonth || filters.recentlyUpdated ||
    filters.status || filters.withPendingTasks || filters.myCasesOnly
  );

  const scored = pool.map(item => {
    let score = 0;
    const matchedOn = [];
    if (filters.gender && item.gender && item.gender !== filters.gender) return null;
    if (filters.gender && item.gender === filters.gender) {
      score += 25;
      matchedOn.push(`gender: ${filters.gender}`);
    }
    if (filters.minAge !== null && Number.isInteger(item.age)) {
      if (item.age < filters.minAge || (filters.maxAge !== null && item.age > filters.maxAge)) return null;
      score += 20;
      matchedOn.push(`age ~${item.age}`);
    }
    if (filters.awaitingVerification) {
      if (item.verified) return null;
      score += 25;
      matchedOn.push("awaiting verification");
    }
    if (filters.status) {
      if (item.currentStatus !== filters.status) return null;
      score += 25;
      matchedOn.push(`status: ${filters.status}`);
    }
    if (filters.thisMonth) {
      const createdYm = String(item.createdAt || "").slice(0, 7);
      const lastSeenYm = String(item.lastSeenDate || "").slice(0, 7);
      if (createdYm !== nowMonth && lastSeenYm !== nowMonth) return null;
      score += 20;
      matchedOn.push(`this month (${nowMonth})`);
    }
    if (filters.recentlyUpdated) {
      const updMs = Date.parse(item.updatedAt || item.createdAt || "");
      if (Number.isFinite(updMs) && updMs < fourteenDaysAgoMs) return null;
      score += 18;
      matchedOn.push("recently updated");
    }
    if (pendingTaskCaseIds) {
      if (!pendingTaskCaseIds.has(item.caseId)) return null;
      score += 30;
      matchedOn.push("pending investigation tasks");
    }
    if (filters.disasterOnly && !item.disasterMode) return null;
    if (filters.disasterOnly && item.disasterMode) {
      score += 20;
      matchedOn.push("disaster mode");
    }

    const hay = [
      item.caseId, item.personName, item.location, item.district, item.city,
      item.clothing, item.identificationMarks, item.build, item.circumstances, item.disasterEvent
    ].join(" ").toLowerCase();

    for (const kw of filters.keywords) {
      if (hay.includes(kw.toLowerCase())) {
        score += 18;
        matchedOn.push(kw);
      }
    }

    if (filters.keywords.length > 0 && !filters.keywords.some(kw => hay.includes(kw.toLowerCase()))) return null;
    if (!filters.keywords.length && !hasStructuredIntent) return null;
    if (hasStructuredIntent && score === 0) {
      score = 10;
      matchedOn.push("authorized scope");
    }
    return { item, score, matchedOn };
  }).filter(Boolean).sort((a, b) => (b.score - a.score) || String(b.item.updatedAt || "").localeCompare(String(a.item.updatedAt || "")));

  if (isLawEnforcementUser(user)) {
    writeAudit(db, user.role, user.id, "search.smart_query", "cases", user.station || "station", {
      resultCount: scored.length
    });
  }

  return {
    ok: true,
    query,
    interpretedFilters: filters,
    scope,
    results: scored.slice(0, 25).map(entry => ({
      ...entry.item,
      relevanceScore: entry.score,
      matchedOn: entry.matchedOn
    }))
  };
}

module.exports = {
  createDisasterIncident,
  extractNaturalLanguageFilters,
  listDisasterSummary,
  smartSearchReports,
  updateDisasterStatus
};
