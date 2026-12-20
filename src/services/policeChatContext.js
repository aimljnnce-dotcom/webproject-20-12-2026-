const { httpError } = require("../utils/http");
const { isLawEnforcementUser, isSpUser } = require("../utils/auth");
const { findCases, getCaseById } = require("./cases");
const { listFoundReports } = require("./foundReports");
const { listCaseTips } = require("./tips");
const { listAllCandidateMatches } = require("./matching");

const CASE_ID_GLOBAL_RE = /\bFH-\d{4}-\d{3}\b/gi;

function omitEmpty(obj) {
  const result = {};
  for (const [key, value] of Object.entries(obj || {})) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (typeof value === "object" && !Array.isArray(value)) {
      const cleaned = omitEmpty(value);
      if (Object.keys(cleaned).length === 0) continue;
      result[key] = cleaned;
      continue;
    }
    result[key] = value;
  }
  return result;
}

function isOfficerAuthorizedForCase(caseRecord, officer) {
  if (!caseRecord || !isLawEnforcementUser(officer)) return false;
  if (isSpUser(officer)) return true;
  if (caseRecord.isArchived) return false;
  if (caseRecord.assignedOfficerId && caseRecord.assignedOfficerId === officer.id) {
    return true;
  }
  if (
    caseRecord.assignedStation &&
    officer.station &&
    caseRecord.assignedStation.trim().toLowerCase() === officer.station.trim().toLowerCase()
  ) {
    return true;
  }
  // Unassigned pending intake reports awaiting verification are visible to authorized officers
  if (!caseRecord.verified && !caseRecord.assignedStation && !caseRecord.assignedOfficerId) {
    return true;
  }
  return false;
}

function summarizePoliceCase(caseRecord) {
  const officerText = caseRecord.assignedOfficer
    ? `${caseRecord.assignedOfficer.name}${caseRecord.assignedOfficer.policeId ? ` (${caseRecord.assignedOfficer.policeId})` : ""}`
    : undefined;

  return omitEmpty({
    caseId: caseRecord.caseId,
    complaintReference: caseRecord.complaintReference,
    personName: caseRecord.personName,
    age: caseRecord.age,
    gender: caseRecord.gender,
    lastSeenLocation: caseRecord.location,
    lastSeenDate: caseRecord.lastSeenDate,
    lastSeenTime: caseRecord.lastSeenTime,
    currentStatus: caseRecord.currentStatus,
    verified: caseRecord.verified,
    assignedStation: caseRecord.assignedStation,
    assignedOfficer: officerText,
    reportedDate: caseRecord.createdAt,
    lastUpdated: caseRecord.updatedAt,
    closedAt: caseRecord.closedAt
  });
}

function hydrateFullPoliceCase(db, user, baseCaseRecord, allFoundReports) {
  const fullRecord = getCaseById(db, user, baseCaseRecord.caseId, { stationScoped: true });
  if (!fullRecord || !isOfficerAuthorizedForCase(fullRecord, user)) return null;

  const tips = listCaseTips(db, {
    caseId: fullRecord.caseId,
    policeUser: user,
    stationScoped: true
  }).map(t => omitEmpty({
    tipId: t.tipId,
    sightingLocation: t.sightingLocation,
    sightingDateTime: t.sightingDateTime,
    description: t.description,
    reporterName: t.reporterName,
    reporterContact: t.reporterContact,
    status: t.status,
    policeNotes: t.policeNotes,
    reviewedBy: t.reviewedBy ? `${t.reviewedBy.name} (${t.reviewedBy.policeId})` : undefined,
    createdAt: t.createdAt
  }));

  const linkedFoundReports = allFoundReports
    .filter(r => r.matchedCaseId === fullRecord.caseId)
    .map(r => omitEmpty({
      reportId: r.reportId,
      location: r.location,
      foundDateTime: r.foundDateTime,
      age: r.age,
      gender: r.gender,
      clothing: r.clothing,
      notes: r.notes,
      status: r.status,
      assignedOfficer: r.assignedOfficer?.name,
      policeRemarks: r.policeRemarks
    }));

  const candidateMatches = fullRecord.currentStatus === "Case Closed"
    ? []
    : listAllCandidateMatches(db, { caseId: fullRecord.caseId, limit: 5 }).map(m => omitEmpty({
      reportId: m.reportId,
      score: m.score,
      reasons: m.reasons,
      foundLocation: m.foundLocation,
      foundDateTime: m.foundDateTime,
      foundAge: m.foundAge,
      foundGender: m.foundGender,
      foundClothing: m.foundClothing,
      foundStatus: m.foundStatus
    }));

  const timeline = (fullRecord.history || []).map(entry => omitEmpty({
    status: entry.status,
    remarks: entry.remarks,
    actorType: entry.actorType,
    updatedBy: entry.actorName,
    policeId: entry.policeId,
    policeStation: entry.policeStation,
    timestamp: entry.createdAt
  }));

  const officerLabel = fullRecord.assignedOfficer
    ? `${fullRecord.assignedOfficer.name}${fullRecord.assignedOfficer.policeId ? ` (${fullRecord.assignedOfficer.policeId})` : ""}`
    : undefined;

  return omitEmpty({
    caseInformation: {
      caseId: fullRecord.caseId,
      complaintReference: fullRecord.complaintReference,
      personName: fullRecord.personName,
      age: fullRecord.age,
      gender: fullRecord.gender,
      currentStatus: fullRecord.currentStatus,
      verified: fullRecord.verified,
      verificationProgress: fullRecord.verified
        ? "Verified by police"
        : "Pending initial police verification",
      reportedDate: fullRecord.createdAt,
      lastUpdated: fullRecord.updatedAt
    },
    personDescription: {
      photograph: fullRecord.photo ? "On file in case record (viewable in Police Dashboard)" : undefined,
      heightCm: fullRecord.height,
      weightKg: fullRecord.weight,
      build: fullRecord.build,
      identificationMarks: fullRecord.identificationMarks,
      languagesSpoken: fullRecord.languages,
      clothing: fullRecord.clothing,
      belongings: fullRecord.belongings
    },
    lastSeenInformation: {
      location: fullRecord.location,
      date: fullRecord.lastSeenDate,
      time: fullRecord.lastSeenTime,
      circumstances: fullRecord.circumstances
    },
    complainantContactInformation: {
      complainantName: fullRecord.reporterName,
      relationship: fullRecord.reporterRelation,
      contactPhone: fullRecord.reporterPhone,
      contactEmail: fullRecord.reporterEmail,
      policeStationContacted: fullRecord.policeStationContacted
    },
    investigationInformation: {
      assignedStation: fullRecord.assignedStation,
      assignedOfficer: officerLabel,
      latestRemarks: fullRecord.currentRemarks,
      policeNotes: fullRecord.policeNotes,
      timeline
    },
    relatedInformation: {
      recentTips: tips,
      linkedFoundReports,
      candidateFoundMatches: candidateMatches,
      closureDetails: fullRecord.currentStatus === "Case Closed"
        ? omitEmpty({
          status: "Case Closed",
          closedAt: fullRecord.closedAt || fullRecord.updatedAt,
          closureRemarks: fullRecord.currentRemarks,
          closedByOfficer: officerLabel
        })
        : undefined
    }
  });
}

function extractMostRecentTurnFocusIds(history = [], authorizedById) {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const turn = history[i];
    const msgMatches = [...new Set(((turn?.message || "").match(CASE_ID_GLOBAL_RE) || []).map(x => x.toUpperCase()))]
      .filter(id => authorizedById.has(id));
    if (msgMatches.length) return msgMatches;

    const respMatches = [...new Set(((turn?.response || "").match(CASE_ID_GLOBAL_RE) || []).map(x => x.toUpperCase()))]
      .filter(id => authorizedById.has(id));
    if (respMatches.length) return respMatches;
  }
  return [];
}

function isBroadListQuery(lowerMsg) {
  return /\b(all\s+(active|closed|pending|verified|station)?\s*cases|show\s+(my|all)\s*(active|closed|pending)\s*cases|summary\s+of\s+(my|all)?\s*closed|which\s+cases\s+are\s+awaiting|station\s+cases)\b/i.test(lowerMsg);
}

function isSpecificDetailFollowUp(lowerMsg) {
  return /\b(complete\s+details|full\s+details|details\s+of|who\s+is|last\s+seen|where\s+was|when\s+was|current\s+status|timeline|history|progress|action\s+has\s+been\s+taken|latest\s+update|remarks|tips|found\s+report|height|clothing|marks|phone|contact|officer|this\s+case|that\s+case|its\s+)\b|ವಿವರ|ಎಲ್ಲಿ|ಯಾರು|ಸ್ಥಿತಿ|ಇತಿಹಾಸ|ಟಿಪ್ಪಣಿ/i.test(lowerMsg);
}

function buildPoliceAuthorizedContext(db, user, { message, explicitCaseId = "", history = [] }) {
  try {
    const requestedCaseId = explicitCaseId ? explicitCaseId.toUpperCase() : ((String(message || "").match(/\bFH-\d{4}-\d{3}\b/i) || [])[0] || "").toUpperCase();
    // Enforce station/officer isolation directly inside SQLite queries before any JS filtering
    const openRaw = findCases(db, user, { excludeClosed: true, stationScoped: true });
    const closedRaw = findCases(db, user, {
      onlyClosed: true,
      includeArchived: isSpUser(user),
      sort: "newest",
      stationScoped: true
    });
    const allFoundReports = listFoundReports(db, user, { stationScoped: true });

    const authorizedOpen = openRaw.filter(item => isOfficerAuthorizedForCase(item, user));
    const authorizedClosedAll = closedRaw.filter(item => isOfficerAuthorizedForCase(item, user));
    const authorizedClosed = authorizedClosedAll.filter(item => !item.isArchived);
    const authorizedArchived = isSpUser(user) ? authorizedClosedAll.filter(item => item.isArchived) : [];
    const authorizedAll = [...authorizedOpen, ...authorizedClosedAll];
    const authorizedById = new Map(authorizedAll.map(item => [item.caseId, item]));

    const authorizedActive = authorizedOpen.filter(item => item.verified);
    const authorizedPending = authorizedOpen.filter(item => !item.verified);
    const authorizedPersonFound = authorizedOpen.filter(item => item.currentStatus === "Person Found");

    // Scope tips strictly in SQL to cases this officer is authorized to access
    const authorizedTips = listCaseTips(db, { policeUser: user, stationScoped: true })
      .filter(tip => authorizedById.has(tip.caseId))
      .slice(0, 15)
      .map(t => omitEmpty({
        tipId: t.tipId,
        caseId: t.caseId,
        personName: t.personName,
        sightingLocation: t.sightingLocation,
        sightingDateTime: t.sightingDateTime,
        description: t.description,
        status: t.status,
        policeNotes: t.policeNotes,
        createdAt: t.createdAt
      }));

    // Scope found reports to ones linked to authorized cases or open unlinked intake reports
    const authorizedFoundReports = allFoundReports
      .filter(r => (r.matchedCaseId && authorizedById.has(r.matchedCaseId)) || (!r.matchedCaseId && !["Matched to case", "Resolved"].includes(r.status)))
      .slice(0, 15)
      .map(r => omitEmpty({
        reportId: r.reportId,
        matchedCaseId: r.matchedCaseId,
        location: r.location,
        foundDateTime: r.foundDateTime,
        age: r.age,
        gender: r.gender,
        clothing: r.clothing,
        status: r.status,
        assignedOfficer: r.assignedOfficer?.name,
        policeRemarks: r.policeRemarks
      }));

    // Optional keyword search matches across authorized records
    const lowerMsg = String(message || "").toLowerCase();
    let searchMatches = [];
    const searchTrigger = lowerMsg.match(/(?:find|search|locate|check|about|named|called|ಹುಡುಕಿ|ಬಗ್ಗೆ)\s+([a-z0-9.\u0C80-\u0CFF\s-]{3,40})/i);
    if (!requestedCaseId && searchTrigger) {
      const term = searchTrigger[1].replace(/\b(cases?|reports?|closed|pending|active|recently|all|open|the|for|me|station|my)\b/gi, "").trim();
      if (term.length >= 3) {
        searchMatches = authorizedAll
          .filter(c =>
            c.caseId.toLowerCase().includes(term) ||
            String(c.personName || "").toLowerCase().includes(term) ||
            String(c.location || "").toLowerCase().includes(term) ||
            String(c.assignedOfficer?.name || "").toLowerCase().includes(term)
          )
          .slice(0, 8)
          .map(summarizePoliceCase);
      }
    }

    // Focus case resolution (strictly re-checking authorization)
    let requestedCaseDeniedOrMissing = "";
    let focusAmbiguityPrompt = "";
    const focusedCaseIds = [];

    if (requestedCaseId) {
      if (authorizedById.has(requestedCaseId)) {
        focusedCaseIds.push(requestedCaseId);
      } else {
        requestedCaseDeniedOrMissing = requestedCaseId;
      }
    } else {
      const asksClosed = /\b(closed|archived|closure|closed\s+case)\b|ಮುಚ್ಚಿದ/i.test(lowerMsg);
      const asksPending = /\b(pending|awaiting\s+verification|unverified)\b|ಬಾಕಿ/i.test(lowerMsg);
      const asksPersonFound = /\b(person\s+found)\b/i.test(lowerMsg);
      const detailIntent = isSpecificDetailFollowUp(lowerMsg);
      const broadIntent = isBroadListQuery(lowerMsg);

      const historyIds = extractMostRecentTurnFocusIds(history, authorizedById);
      const mostRecentHistoryCase = historyIds.length === 1 ? authorizedById.get(historyIds[0]) : null;

      if (mostRecentHistoryCase && !broadIntent) {
        const compatibleWithClosed = !(asksClosed && mostRecentHistoryCase.currentStatus !== "Case Closed");
        if (compatibleWithClosed) {
          focusedCaseIds.push(mostRecentHistoryCase.caseId);
        }
      } else if (historyIds.length > 1 && detailIntent && !broadIntent) {
        focusAmbiguityPrompt = `Multiple cases were discussed recently (${historyIds.join(", ")}). Ask the officer which specific Case ID they mean instead of guessing.`;
      }

      if (!focusedCaseIds.length && !requestedCaseDeniedOrMissing) {
        if (asksClosed) {
          if (authorizedClosed.length === 1) {
            focusedCaseIds.push(authorizedClosed[0].caseId);
          } else if (authorizedClosed.length > 1 && !broadIntent && detailIntent) {
            focusAmbiguityPrompt = `Multiple authorized closed cases exist (${authorizedClosed.map(c => c.caseId).join(", ")}). Ask the officer which specific Case ID they mean instead of guessing.`;
          }
        } else if (asksPending) {
          if (authorizedPending.length === 1) {
            focusedCaseIds.push(authorizedPending[0].caseId);
          }
        } else if (asksPersonFound) {
          if (authorizedPersonFound.length === 1) {
            focusedCaseIds.push(authorizedPersonFound[0].caseId);
          }
        } else if (authorizedActive.length === 1) {
          focusedCaseIds.push(authorizedActive[0].caseId);
        } else if (authorizedActive.length > 1 && detailIntent && !broadIntent) {
          focusAmbiguityPrompt = `Multiple active cases exist in ${user.station} (${authorizedActive.map(c => `${c.caseId} - ${c.personName}`).join(", ")}). Ask the officer which specific Case ID they want details for instead of guessing.`;
        } else if (authorizedAll.length === 1) {
          focusedCaseIds.push(authorizedAll[0].caseId);
        }
      }

      // If still nothing focused and officer matched 1 keyword search result, hydrate it
      if (!focusedCaseIds.length && searchMatches.length === 1 && !broadIntent) {
        focusedCaseIds.push(searchMatches[0].caseId);
      }
    }

    const detailedFocusedCases = focusedCaseIds
      .slice(0, 2)
      .map(id => hydrateFullPoliceCase(db, user, authorizedById.get(id), allFoundReports))
      .filter(Boolean);

    const authorizedMetrics = {
      stationTotalCases: authorizedOpen.length + authorizedClosed.length,
      activeCases: authorizedActive.length,
      awaitingVerification: authorizedPending.length,
      personFound: authorizedPersonFound.length,
      closedCases: authorizedClosed.length,
      ...(isSpUser(user) ? { archivedCases: authorizedArchived.length } : {}),
      authorizedRecentTips: authorizedTips.length,
      openFoundReports: authorizedFoundReports.filter(r => !["Matched to case", "Resolved"].includes(r.status)).length
    };

    return {
      role: user.role,
      officerName: user.name,
      policeId: user.policeId,
      designation: isSpUser(user) ? (user.designation || "Superintendent of Police") : "",
      station: isSpUser(user) ? (user.station || "All Authorized Stations") : user.station,
      authorizedMetrics,
      authorizedActiveCases: authorizedActive.slice(0, 12).map(summarizePoliceCase),
      authorizedPendingVerification: authorizedPending.slice(0, 12).map(summarizePoliceCase),
      authorizedPersonFoundCases: authorizedPersonFound.slice(0, 12).map(summarizePoliceCase),
      authorizedClosedCases: authorizedClosed.slice(0, 12).map(summarizePoliceCase),
      ...(isSpUser(user) ? { authorizedArchivedCases: authorizedArchived.slice(0, 12).map(summarizePoliceCase) } : {}),
      authorizedRecentTips: authorizedTips,
      authorizedFoundReports,
      searchMatches,
      requestedCaseId,
      requestedCaseDeniedOrMissing: requestedCaseDeniedOrMissing || undefined,
      focusAmbiguityPrompt: focusAmbiguityPrompt || undefined,
      detailedFocusedCases
    };
  } catch (error) {
    if (error.status) throw error;
    console.error("[FindHope AI] Police database retrieval error:", error.message);
    throw httpError(500, "Database retrieval error: unable to fetch authorized police case records right now.");
  }
}

module.exports = {
  buildPoliceAuthorizedContext,
  hydrateFullPoliceCase,
  isOfficerAuthorizedForCase,
  omitEmpty,
  summarizePoliceCase
};
