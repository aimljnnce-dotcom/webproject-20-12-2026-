const { CASE_STATUSES, findCases, isSystemWidePoliceAdmin, policeScopeClause } = require("./cases");

function buildDateFilter(dateFrom, dateTo, values) {
  const clauses = [];
  if (dateFrom) {
    clauses.push("substr(cases.created_at, 1, 10) >= ?");
    values.push(dateFrom);
  }
  if (dateTo) {
    clauses.push("substr(cases.created_at, 1, 10) <= ?");
    values.push(dateTo);
  }
  return clauses;
}

function getPoliceAnalytics(db, officer, filters = {}) {
  const spAdmin = isSystemWidePoliceAdmin(officer);
  const where = [];
  const values = [];
  if (!spAdmin) {
    where.push(policeScopeClause(officer, values));
  }
  where.push(...buildDateFilter(filters.dateFrom, filters.dateTo, values));
  if (filters.district) {
    where.push("(instr(lower(missing_persons.district), lower(?)) > 0 OR instr(lower(missing_persons.city), lower(?)) > 0 OR instr(lower(missing_persons.location), lower(?)) > 0)");
    values.push(filters.district, filters.district, filters.district);
  }

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const rows = db.prepare(`
    SELECT cases.id, cases.case_id, cases.verified, cases.current_status, cases.assigned_officer_id,
      cases.assigned_officer_name, cases.assigned_station, cases.created_at, cases.updated_at, cases.closed_at,
      missing_persons.name AS person_name, missing_persons.age, missing_persons.district,
      missing_persons.city, missing_persons.location,
      police_officers.name AS officer_join_name
    FROM cases
    JOIN missing_persons ON missing_persons.id = cases.missing_person_id
    LEFT JOIN police_officers ON police_officers.id = cases.assigned_officer_id
    ${whereSql}
    ORDER BY cases.created_at DESC
  `).all(...values);

  let awaitingVerification = 0;
  let activeCases = 0;
  let personFound = 0;
  let closedCases = 0;
  let assignedToMe = 0;
  const resolutionHours = [];

  const statusCounts = Object.fromEntries(CASE_STATUSES.map(s => [s, 0]));
  const monthlyMap = new Map();
  const yearlyMap = new Map();
  const districtMap = new Map();
  const stationMap = new Map();
  const officerMap = new Map();

  for (const row of rows) {
    if (!row.verified) awaitingVerification += 1;
    if (row.verified && row.current_status !== "Case Closed") activeCases += 1;
    if (row.current_status === "Person Found") personFound += 1;
    if (row.current_status === "Case Closed") closedCases += 1;
    if (row.assigned_officer_id === officer.id) assignedToMe += 1;
    statusCounts[row.current_status] = (statusCounts[row.current_status] || 0) + 1;

    const createdDate = String(row.created_at || "");
    const monthKey = /^\d{4}-\d{2}/.test(createdDate) ? createdDate.slice(0, 7) : "Unknown";
    const yearKey = /^\d{4}/.test(createdDate) ? createdDate.slice(0, 4) : "Unknown";

    const mEntry = monthlyMap.get(monthKey) || { month: monthKey, reported: 0, closed: 0 };
    mEntry.reported += 1;
    monthlyMap.set(monthKey, mEntry);

    const yEntry = yearlyMap.get(yearKey) || { year: yearKey, reported: 0, closed: 0 };
    yEntry.reported += 1;
    yearlyMap.set(yearKey, yEntry);

    if (row.current_status === "Case Closed") {
      const closedDate = String(row.closed_at || row.updated_at || "");
      const closedMonth = /^\d{4}-\d{2}/.test(closedDate) ? closedDate.slice(0, 7) : monthKey;
      const closedYear = /^\d{4}/.test(closedDate) ? closedDate.slice(0, 4) : yearKey;
      const cm = monthlyMap.get(closedMonth) || { month: closedMonth, reported: 0, closed: 0 };
      cm.closed += 1;
      monthlyMap.set(closedMonth, cm);
      const cy = yearlyMap.get(closedYear) || { year: closedYear, reported: 0, closed: 0 };
      cy.closed += 1;
      yearlyMap.set(closedYear, cy);

      const startMs = Date.parse(row.created_at);
      const endMs = Date.parse(closedDate);
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        resolutionHours.push((endMs - startMs) / (1000 * 60 * 60));
      }
    }

    const districtLabel = (row.district || row.city || row.location || "Unspecified").trim();
    const dEntry = districtMap.get(districtLabel) || { district: districtLabel, total: 0, active: 0, closed: 0 };
    dEntry.total += 1;
    if (row.current_status === "Case Closed") dEntry.closed += 1;
    else dEntry.active += 1;
    districtMap.set(districtLabel, dEntry);

    const stationLabel = (row.assigned_station || "Unassigned Intake").trim();
    const sEntry = stationMap.get(stationLabel) || {
      station: stationLabel,
      total: 0,
      active: 0,
      awaitingVerification: 0,
      personFound: 0,
      closed: 0
    };
    sEntry.total += 1;
    if (!row.verified) sEntry.awaitingVerification += 1;
    if (row.current_status === "Person Found") sEntry.personFound += 1;
    if (row.current_status === "Case Closed") sEntry.closed += 1;
    else sEntry.active += 1;
    stationMap.set(stationLabel, sEntry);

    const offLabel = (row.assigned_officer_name || row.officer_join_name || "Unassigned Intake").trim();
    const oEntry = officerMap.get(offLabel) || { officerName: offLabel, total: 0, active: 0, closed: 0 };
    oEntry.total += 1;
    if (row.current_status === "Case Closed") oEntry.closed += 1;
    else oEntry.active += 1;
    officerMap.set(offLabel, oEntry);
  }

  const avgResolutionHours = resolutionHours.length
    ? Math.round((resolutionHours.reduce((a, b) => a + b, 0) / resolutionHours.length) * 10) / 10
    : 0;
  const avgResolutionDays = Math.round((avgResolutionHours / 24) * 10) / 10;

  const foundValues = spAdmin ? [] : [officer.id || "", officer.station || ""];
  const foundScopeSql = spAdmin
    ? ""
    : `AND ((found.matched_case_id IS NOT NULL AND (cases.assigned_officer_id = ? OR lower(trim(cases.assigned_station)) = lower(trim(?))))
        OR (found.matched_case_id IS NULL))`;
  const openFoundCount = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM found_reports AS found
    LEFT JOIN cases ON cases.id = found.matched_case_id
    WHERE found.status NOT IN ('Matched to case', 'Resolved')
      ${foundScopeSql}
  `).get(...foundValues)?.cnt || 0;

  const tipValues = [];
  const tipScope = spAdmin ? "" : `AND ${policeScopeClause(officer, tipValues)}`;
  const openTipsCount = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM case_tips
    JOIN cases ON cases.id = case_tips.case_id
    WHERE case_tips.status IN ('New', 'Follow-up Required') ${tipScope}
  `).get(...tipValues)?.cnt || 0;

  const recentReported = rows.slice(0, 8).map(r => ({
    caseId: r.case_id,
    personName: r.person_name,
    age: r.age,
    district: r.district || r.city || r.location,
    currentStatus: r.current_status,
    assignedOfficer: r.assigned_officer_name || r.officer_join_name || "Unassigned",
    createdAt: r.created_at
  }));

  const recentUpdated = rows.slice()
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
    .slice(0, 8)
    .map(r => ({
      caseId: r.case_id,
      personName: r.person_name,
      currentStatus: r.current_status,
      district: r.district || r.city || r.location,
      updatedAt: r.updated_at
    }));

  return {
    scope: spAdmin ? "system_wide" : "station_scoped",
    stationName: officer?.station || "",
    summary: {
      totalCases: rows.length,
      activeCases,
      awaitingVerification,
      personFound,
      closedCases,
      assignedToMe,
      foundReports: Number(openFoundCount),
      openTips: Number(openTipsCount),
      avgResolutionHours,
      avgResolutionDays
    },
    statusDistribution: CASE_STATUSES.map(status => ({ status, count: statusCounts[status] || 0 })),
    monthlyStats: Array.from(monthlyMap.values()).sort((a, b) => a.month.localeCompare(b.month)),
    yearlyStats: Array.from(yearlyMap.values()).sort((a, b) => a.year.localeCompare(b.year)),
    stationStats: Array.from(stationMap.values()).sort((a, b) => b.total - a.total),
    districtStats: Array.from(districtMap.values()).sort((a, b) => b.total - a.total).slice(0, 15),
    officerWorkload: Array.from(officerMap.values()).sort((a, b) => b.total - a.total),
    recentReported,
    recentUpdated,
    matchingCases: findCases(db, officer, { stationScoped: !spAdmin })
  };
}

module.exports = {
  getPoliceAnalytics
};
