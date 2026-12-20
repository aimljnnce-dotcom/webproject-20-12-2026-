const { CASE_STATUSES, policeScopeClause } = require("./cases");
const { isSpUser } = require("../utils/auth");

function timeWindowLabel(isoOrTime = "") {
  const m = String(isoOrTime || "").match(/\b([01]\d|2[0-3]):[0-5]\d/);
  if (!m) return "Unknown";
  const hr = Number(m[1]);
  if (hr >= 6 && hr < 12) return "Morning (06:00-11:59)";
  if (hr >= 12 && hr < 17) return "Afternoon (12:00-16:59)";
  if (hr >= 17 && hr < 21) return "Evening (17:00-20:59)";
  return "Night (21:00-05:59)";
}

function analyzeCasePatterns(db, officer, filters = {}) {
  const values = [];
  const where = [policeScopeClause(officer, values)];

  if (filters.dateFrom) {
    where.push("substr(cases.created_at, 1, 10) >= ?");
    values.push(filters.dateFrom);
  }
  if (filters.dateTo) {
    where.push("substr(cases.created_at, 1, 10) <= ?");
    values.push(filters.dateTo);
  }
  if (filters.district) {
    where.push("(instr(lower(missing_persons.district), lower(?)) > 0 OR instr(lower(missing_persons.city), lower(?)) > 0 OR instr(lower(missing_persons.location), lower(?)) > 0)");
    values.push(filters.district, filters.district, filters.district);
  }

  const cases = db.prepare(`
    SELECT cases.id AS internal_id, cases.case_id, cases.verified, cases.current_status,
      cases.assigned_officer_id, cases.assigned_officer_name, cases.assigned_station,
      cases.created_at, cases.updated_at, cases.closed_at,
      missing_persons.name AS person_name, missing_persons.age, missing_persons.gender,
      missing_persons.district, missing_persons.city, missing_persons.location,
      police_officers.name AS officer_join_name
    FROM cases
    JOIN missing_persons ON missing_persons.id = cases.missing_person_id
    LEFT JOIN police_officers ON police_officers.id = cases.assigned_officer_id
    WHERE ${where.join(" AND ")}
    ORDER BY cases.created_at ASC
  `).all(...values);

  const tipValues = [];
  const tipWhere = [policeScopeClause(officer, tipValues)];
  if (filters.dateFrom) {
    tipWhere.push("substr(case_tips.created_at, 1, 10) >= ?");
    tipValues.push(filters.dateFrom);
  }
  if (filters.dateTo) {
    tipWhere.push("substr(case_tips.created_at, 1, 10) <= ?");
    tipValues.push(filters.dateTo);
  }
  const tips = db.prepare(`
    SELECT case_tips.tip_id, case_tips.status, case_tips.sighting_location,
      case_tips.district, case_tips.city, case_tips.sighting_datetime, case_tips.created_at,
      cases.case_id AS case_code
    FROM case_tips
    JOIN cases ON cases.id = case_tips.case_id
    WHERE ${tipWhere.join(" AND ")}
    ORDER BY case_tips.created_at ASC
  `).all(...tipValues);

  const taskValues = [];
  const taskScope = policeScopeClause(officer, taskValues).replaceAll("cases.", "c.");
  const taskWhereClause = isSpUser(officer)
    ? taskScope
    : `(${taskScope} OR lower(trim(t.station)) = lower(trim(?)))`;
  if (!isSpUser(officer)) {
    taskValues.push(officer.station || "");
  }
  const openTaskRows = db.prepare(`
    SELECT po.name AS officer_name, COUNT(*) AS open_cnt
    FROM police_tasks AS t
    JOIN cases AS c ON c.id = t.case_id
    JOIN police_officers AS po ON po.id = t.assigned_to_officer_id
    WHERE t.status NOT IN ('Completed', 'Reviewed')
      AND ${taskWhereClause}
    GROUP BY po.id
  `).all(...taskValues);
  const taskMap = new Map(openTaskRows.map(r => [r.officer_name, Number(r.open_cnt || 0)]));

  const monthlyMap = new Map();
  const yearlyMap = new Map();
  const locationMap = new Map();
  const statusTrends = Object.fromEntries(CASE_STATUSES.map(s => [s, 0]));
  const workloadMap = new Map();
  const repeatBuckets = new Map();

  const nowMs = Date.now();
  const delayStats = {
    unverifiedOver24h: 0,
    unverifiedOver72h: 0,
    activeStaleOver48h: 0,
    activeStaleOver7d: 0,
    avgOpenAgeHours: 0
  };
  const openAgesHours = [];

  for (const row of cases) {
    statusTrends[row.current_status] = (statusTrends[row.current_status] || 0) + 1;

    const created = String(row.created_at || "");
    const mKey = /^\d{4}-\d{2}/.test(created) ? created.slice(0, 7) : "Unknown";
    const yKey = /^\d{4}/.test(created) ? created.slice(0, 4) : "Unknown";

    const mRec = monthlyMap.get(mKey) || { month: mKey, reported: 0, verified: 0, personFound: 0, closed: 0 };
    mRec.reported += 1;
    if (row.verified) mRec.verified += 1;
    if (row.current_status === "Person Found") mRec.personFound += 1;
    if (row.current_status === "Case Closed") mRec.closed += 1;
    monthlyMap.set(mKey, mRec);

    const yRec = yearlyMap.get(yKey) || { year: yKey, reported: 0, verified: 0, closed: 0 };
    yRec.reported += 1;
    if (row.verified) yRec.verified += 1;
    if (row.current_status === "Case Closed") yRec.closed += 1;
    yearlyMap.set(yKey, yRec);

    const locLabel = (row.district || row.city || row.location || "Unspecified").trim();
    const locRec = locationMap.get(locLabel) || { location: locLabel, total: 0, active: 0, closed: 0 };
    locRec.total += 1;
    if (row.current_status === "Case Closed") locRec.closed += 1;
    else locRec.active += 1;
    locationMap.set(locLabel, locRec);

    const offName = (row.assigned_officer_name || row.officer_join_name || "Unassigned Intake").trim();
    const wRec = workloadMap.get(offName) || {
      officerName: offName,
      totalCases: 0,
      activeCases: 0,
      closedCases: 0,
      openTasks: taskMap.get(offName) || 0
    };
    wRec.totalCases += 1;
    if (row.current_status === "Case Closed") wRec.closedCases += 1;
    else wRec.activeCases += 1;
    workloadMap.set(offName, wRec);

    const createdMs = Date.parse(row.created_at || "");
    const updatedMs = Date.parse(row.updated_at || row.created_at || "");
    if (row.current_status !== "Case Closed") {
      if (Number.isFinite(createdMs)) openAgesHours.push(Math.max(0, (nowMs - createdMs) / 3600000));
      if (!row.verified && Number.isFinite(createdMs)) {
        const waitHrs = (nowMs - createdMs) / 3600000;
        if (waitHrs >= 24) delayStats.unverifiedOver24h += 1;
        if (waitHrs >= 72) delayStats.unverifiedOver72h += 1;
      }
      if (Number.isFinite(updatedMs)) {
        const idleHrs = (nowMs - updatedMs) / 3600000;
        if (idleHrs >= 48) delayStats.activeStaleOver48h += 1;
        if (idleHrs >= 168) delayStats.activeStaleOver7d += 1;
      }
    }

    const repKey = `${String(row.person_name || "").trim().toLowerCase()}::${row.gender || ""}`;
    if (row.person_name) {
      const list = repeatBuckets.get(repKey) || [];
      list.push({ caseId: row.case_id, name: row.person_name, age: row.age, status: row.current_status, createdAt: row.created_at });
      repeatBuckets.set(repKey, list);
    }
  }

  delayStats.avgOpenAgeHours = openAgesHours.length
    ? Math.round((openAgesHours.reduce((a, b) => a + b, 0) / openAgesHours.length) * 10) / 10
    : 0;

  const repeatedReportingPatterns = [];
  for (const group of repeatBuckets.values()) {
    if (group.length >= 2) {
      repeatedReportingPatterns.push({
        personName: group[0].name,
        reportCount: group.length,
        caseIds: group.map(g => g.caseId),
        latestReportedAt: group[group.length - 1].createdAt
      });
    }
  }

  const sightingByStatus = { New: 0, Reviewed: 0, "Follow-up Required": 0, Dismissed: 0 };
  const sightingByLocation = new Map();
  const sightingByTimeWindow = new Map();
  for (const t of tips) {
    sightingByStatus[t.status] = (sightingByStatus[t.status] || 0) + 1;
    const area = (t.district || t.city || t.sighting_location || "Unspecified").trim();
    sightingByLocation.set(area, (sightingByLocation.get(area) || 0) + 1);
    const tw = timeWindowLabel(t.sighting_datetime);
    sightingByTimeWindow.set(tw, (sightingByTimeWindow.get(tw) || 0) + 1);
  }

  const earliestCaseAt = cases.length ? cases[0].created_at : "";
  const latestCaseAt = cases.length ? cases[cases.length - 1].created_at : "";

  return {
    coverage: {
      dateRange: {
        earliestCaseAt,
        latestCaseAt,
        filterFrom: filters.dateFrom || "",
        filterTo: filters.dateTo || "",
        districtFilter: filters.district || ""
      },
      stationScope: officer.station || "Authorized Station",
      totalCasesAnalyzed: cases.length,
      totalSightingsAnalyzed: tips.length,
      disclaimer: "Historical reporting patterns summarize past authorized station records only. They do NOT predict where a missing person will be found or substitute for active investigation."
    },
    monthlyTrends: Array.from(monthlyMap.values()).sort((a, b) => a.month.localeCompare(b.month)),
    yearlyTrends: Array.from(yearlyMap.values()).sort((a, b) => a.year.localeCompare(b.year)),
    locationPatterns: Array.from(locationMap.values()).sort((a, b) => b.total - a.total),
    repeatedReportingPatterns,
    statusTrends,
    investigationDelayPatterns: delayStats,
    sightingDistribution: {
      totalSightings: tips.length,
      byStatus: sightingByStatus,
      byLocation: Array.from(sightingByLocation.entries()).map(([area, count]) => ({ area, count })).sort((a, b) => b.count - a.count),
      byTimeWindow: Array.from(sightingByTimeWindow.entries()).map(([window, count]) => ({ window, count }))
    },
    workloadPatterns: Array.from(workloadMap.values()).sort((a, b) => b.totalCases - a.totalCases)
  };
}

module.exports = {
  analyzeCasePatterns
};
