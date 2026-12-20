const { assertPoliceCaseAccess, getCaseById } = require("./cases");
const { listCaseTips } = require("./tips");
const { generateAiCompletion } = require("./aiProvider");
const { writeAudit } = require("./audit");

function extractDateTimeMentions(text = "") {
  const mentions = [];
  const raw = String(text || "");
  const isoDates = raw.match(/\b\d{4}-\d{2}-\d{2}\b/g) || [];
  const dmyDates = raw.match(/\b\d{2}[/-]\d{2}[/-]\d{4}\b/g) || [];
  const times = raw.match(/\b([01]\d|2[0-3]):([0-5]\d)\b/g) || [];
  const relative = raw.match(/\b(yesterday|today|this morning|morning|afternoon|evening|night|midnight)\b/gi) || [];
  mentions.push(...isoDates, ...dmyDates, ...times, ...relative.map(r => r.toLowerCase()));
  return Array.from(new Set(mentions));
}

function extractLocationClues(text = "") {
  const clues = [];
  const raw = String(text || "");
  const nearRe = /\b(?:near|at|outside|opposite|towards|beside|inside)\s+([A-Za-z0-9\s-]{3,40}?)(?=[.,;\n]|$)/gi;
  let m;
  while ((m = nearRe.exec(raw)) !== null) {
    clues.push(m[1].trim());
  }
  const landmarkRe = /\b(bus\s*stand|bus\s*stop|railway\s*station|metro\s*station|hospital|temple|school|market|junction|highway|park|shelter|ashram)\b/gi;
  while ((m = landmarkRe.exec(raw)) !== null) {
    clues.push(m[1].toLowerCase());
  }
  return Array.from(new Set(clues)).slice(0, 6);
}

function haversineKm(lat1, lon1, lat2, lon2) {
  if (![lat1, lon1, lat2, lon2].every(n => typeof n === "number" && Number.isFinite(n))) return null;
  const toRad = d => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function analyzeCaseSightings(db, officer, caseId, options = {}) {
  const caseRow = assertPoliceCaseAccess(db, officer, caseId);
  const caseRecord = getCaseById(db, officer, caseId, { stationScoped: true });
  const tips = listCaseTips(db, { caseId, policeUser: officer, stationScoped: true })
    .slice()
    .sort((a, b) => String(a.sightingDateTime || a.createdAt).localeCompare(String(b.sightingDateTime || b.createdAt)));

  const analyzedItems = tips.map(tip => {
    const extractedDatesTimes = extractDateTimeMentions(tip.description);
    const extractedLocations = extractLocationClues(`${tip.sightingLocation} ${tip.description}`);
    const incompleteFlags = [];
    if (!tip.photo) incompleteFlags.push("No photograph attached");
    if ((tip.description || "").trim().length < 25) incompleteFlags.push("Brief description (< 25 chars) — clothing/direction missing");
    if (tip.latitude === null || tip.longitude === null) incompleteFlags.push("Exact map coordinates missing");
    if (!tip.reporterContact) incompleteFlags.push("Anonymous submitter (no callback number)");

    return {
      tipId: tip.tipId,
      sightingDateTime: tip.sightingDateTime,
      sightingLocation: tip.sightingLocation,
      district: tip.district || tip.city || "",
      latitude: tip.latitude,
      longitude: tip.longitude,
      status: tip.status,
      description: tip.description,
      extractedDatesTimes,
      extractedLocations,
      incompleteFlags
    };
  });

  // Group potentially related sightings for human review ONLY
  const clusters = [];
  const used = new Set();
  for (let i = 0; i < analyzedItems.length; i += 1) {
    if (used.has(analyzedItems[i].tipId)) continue;
    const seed = analyzedItems[i];
    const members = [seed];
    used.add(seed.tipId);
    for (let j = i + 1; j < analyzedItems.length; j += 1) {
      const other = analyzedItems[j];
      if (used.has(other.tipId)) continue;
      const distKm = haversineKm(seed.latitude, seed.longitude, other.latitude, other.longitude);
      const sameDistrict = seed.district && other.district && seed.district.toLowerCase() === other.district.toLowerCase();
      const sharedClue = seed.extractedLocations.some(loc => other.extractedLocations.includes(loc));
      const sameStreetWords = seed.sightingLocation.toLowerCase().split(/\s+/).some(w => w.length >= 4 && other.sightingLocation.toLowerCase().includes(w));
      if ((distKm !== null && distKm <= 15) || sameDistrict || sharedClue || sameStreetWords) {
        members.push(other);
        used.add(other.tipId);
      }
    }
    if (members.length >= 2) {
      clusters.push({
        clusterLabel: seed.district || seed.extractedLocations[0] || seed.sightingLocation,
        tipIds: members.map(m => m.tipId),
        count: members.length,
        reviewNotice: "Potentially related by area/landmark clues for human review ONLY — does not confirm same person."
      });
    }
  }

  // Highlight inconsistencies for officer review
  const inconsistencies = [];
  const caseMissingIso = caseRecord.lastSeenDate ? `${caseRecord.lastSeenDate}T00:00:00Z` : "";
  for (let i = 0; i < analyzedItems.length; i += 1) {
    const cur = analyzedItems[i];
    if (caseMissingIso && cur.sightingDateTime) {
      const sMs = Date.parse(cur.sightingDateTime);
      const mMs = Date.parse(caseMissingIso);
      if (Number.isFinite(sMs) && Number.isFinite(mMs) && sMs + 24 * 3600 * 1000 < mMs) {
        inconsistencies.push({
          type: "date_before_missing_report",
          tipIds: [cur.tipId],
          detail: `Sighting ${cur.tipId} (${cur.sightingDateTime.slice(0, 10)}) is dated before reported last-seen date (${caseRecord.lastSeenDate}). Verify timestamp accuracy.`
        });
      }
    }
    if (caseRecord.gender === "Female" && /\b(bearded man|bald gentleman|male wearing lungi)\b/i.test(cur.description)) {
      inconsistencies.push({
        type: "trait_mismatch",
        tipIds: [cur.tipId],
        detail: `Sighting ${cur.tipId} text contains male descriptor cues conflicting with missing person profile (${caseRecord.gender}).`
      });
    }
    if (i > 0) {
      const prev = analyzedItems[i - 1];
      const tDiffHours = Math.abs(Date.parse(cur.sightingDateTime || "") - Date.parse(prev.sightingDateTime || "")) / 3600000;
      const distKm = haversineKm(prev.latitude, prev.longitude, cur.latitude, cur.longitude);
      if (Number.isFinite(tDiffHours) && tDiffHours <= 6 && distKm !== null && distKm >= 80) {
        inconsistencies.push({
          type: "rapid_geographic_displacement",
          tipIds: [prev.tipId, cur.tipId],
          detail: `Sightings ${prev.tipId} and ${cur.tipId} are ~${Math.round(distKm)} km apart within ${Math.round(tDiffHours * 10) / 10} hours — review for transit or mistaken identity.`
        });
      } else if (
        Number.isFinite(tDiffHours) && tDiffHours <= 4 &&
        prev.district && cur.district &&
        prev.district.toLowerCase() !== cur.district.toLowerCase()
      ) {
        inconsistencies.push({
          type: "conflicting_districts_short_window",
          tipIds: [prev.tipId, cur.tipId],
          detail: `Sightings ${prev.tipId} (${prev.district}) and ${cur.tipId} (${cur.district}) occurred within ${Math.round(tDiffHours * 10) / 10}h across distinct districts.`
        });
      }
    }
  }

  let aiNarrative = "";
  let aiUsed = false;
  if (tips.length && options.useAi) {
    const aiRes = await generateAiCompletion({
      systemPrompt: [
        "Summarize verified sighting tips chronologically for an authorized police investigator.",
        "Highlight extracted dates/locations, incomplete reports, and any noted inconsistencies.",
        "NEVER state that two sightings are definitely the same person.",
        `Sightings JSON: ${JSON.stringify({ caseId: caseRecord.caseId, tips: analyzedItems, clusters, inconsistencies })}`
      ].join("\n\n"),
      history: [],
      userMessage: "Generate a concise chronological sighting summary and investigative review notes."
    }, options);
    if (aiRes.ok && aiRes.text) {
      aiUsed = true;
      aiNarrative = aiRes.text;
    }
  }

  if (!aiNarrative) {
    aiNarrative = tips.length
      ? `Logged ${tips.length} sighting lead(s) for ${caseRecord.caseId} (${caseRecord.personName}). ${clusters.length} spatial/clue cluster(s) and ${inconsistencies.length} inconsistency flag(s) noted for officer verification.`
      : `No public or volunteer sighting leads logged yet for ${caseRecord.caseId}.`;
  }

  writeAudit(db, "police", officer.id, "sightings.analyzed", "case", caseRow.internal_id, {
    caseId: caseRecord.caseId,
    tipCount: tips.length,
    clusterCount: clusters.length,
    inconsistencyCount: inconsistencies.length
  });

  return {
    caseId: caseRecord.caseId,
    personName: caseRecord.personName,
    totalSightings: analyzedItems.length,
    chronologicalSummary: aiNarrative,
    aiUsed,
    chronologicalSightings: analyzedItems,
    relatedClusters: clusters,
    inconsistencies,
    safeguardNotice: "AI sighting analysis highlights spatial/temporal patterns and discrepancies for officer verification ONLY and never concludes two sightings depict the same person."
  };
}

module.exports = {
  analyzeCaseSightings,
  extractDateTimeMentions,
  extractLocationClues
};
