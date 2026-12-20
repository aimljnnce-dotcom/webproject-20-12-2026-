const { httpError } = require("../utils/http");
const { isLawEnforcementUser } = require("../utils/auth");
const { text, validDate } = require("../utils/validation");
const { assertPoliceCaseAccess, getCaseById, policeScopeClause } = require("./cases");
const { scoreDuplicatePair } = require("./duplicates");
const { parseDataUriPhoto } = require("./photoMatcher");
const { listCaseEvidence } = require("./evidence");

function addIssue(issues, severity, category, field, message, suggestion) {
  issues.push({ severity, category, field, message, suggestion });
}

function checkDocumentReadability(photoOrDoc, issues, field = "photo") {
  if (!photoOrDoc) return;
  if (typeof photoOrDoc !== "string") {
    addIssue(issues, "warning", "unreadable_document", field, "Attached file payload is malformed.", "Re-upload a valid JPEG, PNG, WebP, or PDF file.");
    return;
  }
  const parsedImg = parseDataUriPhoto(photoOrDoc);
  if (parsedImg) {
    if (parsedImg.buffer.length < 180) {
      addIssue(issues, "warning", "unreadable_document", field, "Uploaded image file is extremely small (< 180 bytes) and may be blank or blurry.", "Upload a clearer photograph showing facial features or document text.");
    }
    return;
  }
  const pdfMatch = photoOrDoc.match(/^data:application\/pdf;base64,([A-Za-z0-9+/=]+)$/);
  if (pdfMatch) {
    const raw = Buffer.from(pdfMatch[1], "base64");
    const ascii = raw.toString("latin1");
    if (raw.length < 100 || !ascii.includes("%PDF")) {
      addIssue(issues, "warning", "unreadable_document", field, "Uploaded PDF header appears damaged or unreadable.", "Re-export or re-scan the document as a standard PDF or crisp PNG/JPEG image.");
    }
    return;
  }
  const txtMatch = photoOrDoc.match(/^data:text\/plain(?:;charset=[^;]+)?;base64,([A-Za-z0-9+/=]+)$/);
  if (txtMatch) {
    const raw = Buffer.from(txtMatch[1], "base64").toString("utf8").trim();
    if (raw.length < 10) {
      addIssue(issues, "warning", "unreadable_document", field, "Attached text note contains very little readable content.", "Provide fuller details or a clearer scanned note.");
    }
  }
}

function detectAgeInconsistency(ageNum, combinedText, issues) {
  if (!Number.isFinite(ageNum)) return;
  const txt = String(combinedText || "").toLowerCase();
  const saysChild = /\b(toddler|infant|baby|newborn|kindergarten|nursery|primary school|3 year|4 year|5 year)\b/.test(txt);
  const saysElderly = /\b(elderly|senior citizen|grandfather|grandmother|retired|pensioner|alzheimer|dementia|80 year|75 year)\b/.test(txt);

  if (ageNum < 0 || ageNum > 120) {
    addIssue(issues, "error", "inconsistent_age", "age", `Entered age (${ageNum}) is outside valid range 0–120.`, "Enter an approximate age between 0 and 120 years.");
    return;
  }
  if (ageNum <= 12 && saysElderly) {
    addIssue(issues, "warning", "inconsistent_age", "age", `Entered child age (${ageNum}) conflicts with elderly/senior terms in description.`, "Verify whether the person's age or description text was mistyped.");
  }
  if (ageNum >= 60 && saysChild) {
    addIssue(issues, "warning", "inconsistent_age", "age", `Entered senior age (${ageNum}) conflicts with infant/toddler/child terms in description.`, "Confirm the correct age before submitting.");
  }
}

function evaluateDraftQuality(db, user, input = {}, existingCaseId = "") {
  const issues = [];
  const name = String(input.personName ?? input.name ?? "").trim();
  const rawAge = input.age;
  const ageProvided = rawAge !== undefined && rawAge !== null && String(rawAge).trim() !== "";
  const ageNum = ageProvided ? Number(rawAge) : NaN;
  const gender = String(input.gender || "").trim();
  const lastSeenDate = String(input.lastSeenDate ?? input.date ?? "").trim();
  const lastSeenTime = String(input.lastSeenTime ?? input.time ?? "").trim();
  const location = String(input.location || "").trim();
  const district = String(input.district || "").trim();
  const city = String(input.city || "").trim();
  const clothing = String(input.clothing || "").trim();
  const marks = String(input.identificationMarks ?? input.marks ?? "").trim();
  const circumstances = String(input.circumstances || "").trim();
  const photo = input.photo || "";
  const documentData = input.documentData || input.ocrFileData || "";

  // 1. Missing mandatory fields
  if (name.length < 2) {
    addIssue(issues, "error", "missing_mandatory", "name", "Missing person's full name is required.", "Enter the person's known name or primary alias.");
  }
  if (!ageProvided || !Number.isInteger(ageNum)) {
    addIssue(issues, "error", "missing_mandatory", "age", "Approximate age is required.", "Enter age in years (0–120).");
  }
  if (!lastSeenDate) {
    addIssue(issues, "error", "missing_mandatory", "date", "Last-seen date is required.", "Select the date when the person was last seen.");
  }
  if (location.length < 3) {
    addIssue(issues, "error", "missing_mandatory", "location", "Last-seen location is required.", "Provide landmark, street, bus stand, or neighborhood.");
  }
  if (!photo && !existingCaseId) {
    addIssue(issues, "error", "missing_mandatory", "photo", "A recent photograph is required for identification.", "Upload a clear front-facing JPEG, PNG, or WebP photograph.");
  }

  // 2. Invalid dates & times
  if (lastSeenDate) {
    if (!validDate(lastSeenDate)) {
      addIssue(issues, "error", "invalid_date", "date", `Invalid last-seen date format (${lastSeenDate}).`, "Use YYYY-MM-DD calendar format.");
    } else {
      const todayIso = new Date().toISOString().slice(0, 10);
      if (lastSeenDate > todayIso) {
        addIssue(issues, "error", "invalid_date", "date", `Last-seen date (${lastSeenDate}) cannot be in the future.`, "Adjust the calendar date to today or earlier.");
      } else {
        const ageDays = (Date.parse(`${todayIso}T00:00:00Z`) - Date.parse(`${lastSeenDate}T00:00:00Z`)) / 86400000;
        if (ageDays > 365 * 25) {
          addIssue(issues, "warning", "invalid_date", "date", `Last-seen date (${lastSeenDate}) is over 25 years ago.`, "Confirm year was not mistyped (e.g. 2026 vs 2000).");
        }
      }
    }
  }
  if (lastSeenTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(lastSeenTime)) {
    addIssue(issues, "warning", "invalid_date", "time", "Last-seen time should follow 24-hour HH:MM format.", "Use the clock picker to set HH:MM.");
  }

  // 3. Inconsistent age info
  detectAgeInconsistency(ageNum, `${circumstances} ${clothing} ${marks} ${input.policeNotes || ""}`, issues);

  // 4. Incomplete descriptions
  if (circumstances.length < 20) {
    addIssue(issues, "warning", "incomplete_description", "circumstances", "Last-seen circumstances are brief or incomplete.", "Describe destination, companions, transit mode, or medical needs.");
  }
  if (!clothing) {
    addIssue(issues, "warning", "incomplete_description", "clothing", "Clothing details are missing.", "Add shirt/saree/jacket color and footwear details.");
  }
  if (!marks) {
    addIssue(issues, "info", "incomplete_description", "marks", "Identification marks (scar, mole, tattoo, glasses) not provided.", "Adding distinct marks improves verification accuracy.");
  }
  if (!input.height && !input.build) {
    addIssue(issues, "info", "incomplete_description", "height", "Approximate height or physical build is not specified.", "Add estimated height in cm or build.");
  }

  // 5. Missing location details
  if (location && location.length < 6) {
    addIssue(issues, "warning", "missing_location", "location", "Last-seen location appears too short.", "Include street, area name, or nearest police jurisdiction.");
  }
  if (!district && !city) {
    addIssue(issues, "warning", "missing_location", "district", "District / City field is missing.", "Select or type district/city so regional alerts target the right area.");
  }
  if (input.latitude === undefined || input.latitude === null || input.latitude === "") {
    addIssue(issues, "info", "missing_location", "latitude", "Map coordinates are not pinned.", "Use the map pin or location detector for accurate geographic mapping.");
  }

  // 6. Unreadable uploaded photo / documents
  checkDocumentReadability(photo, issues, "photo");
  checkDocumentReadability(documentData, issues, "documentData");

  // 7. Potential duplicate detection (strictly authorized scope)
  const potentialDuplicates = [];
  let hiddenOtherCitizenSimilarCount = 0;
  if (name.length >= 2) {
    const candidateInput = {
      person_name: name,
      age: Number.isInteger(ageNum) ? ageNum : null,
      gender,
      location,
      district,
      city,
      last_seen_date: lastSeenDate
    };
    if (isLawEnforcementUser(user)) {
      const values = [];
      const scope = policeScopeClause(user, values);
      const rows = db.prepare(`
        SELECT cases.case_id, cases.current_status, missing_persons.name AS person_name,
          missing_persons.age, missing_persons.gender, missing_persons.location,
          missing_persons.district, missing_persons.city, missing_persons.last_seen_date
        FROM cases
        JOIN missing_persons ON missing_persons.id = cases.missing_person_id
        WHERE cases.current_status != 'Case Closed' AND ${scope}
      `).all(...values);
      for (const row of rows) {
        if (existingCaseId && row.case_id === existingCaseId) continue;
        const match = scoreDuplicatePair(candidateInput, row);
        if (match) {
          potentialDuplicates.push({
            caseId: row.case_id,
            personName: row.person_name,
            location: row.location,
            status: row.current_status,
            similarityScore: match.score,
            reasons: match.reasons
          });
        }
      }
    } else if (user) {
      // Citizens see ONLY their own matching prior reports + anonymous count notice for other verified reports
      const allNonClosed = db.prepare(`
        SELECT cases.case_id, cases.citizen_id, cases.verified, cases.current_status,
          missing_persons.name AS person_name, missing_persons.age, missing_persons.gender,
          missing_persons.location, missing_persons.district, missing_persons.city, missing_persons.last_seen_date
        FROM cases
        JOIN missing_persons ON missing_persons.id = cases.missing_person_id
        WHERE cases.current_status != 'Case Closed'
      `).all();
      for (const row of allNonClosed) {
        if (existingCaseId && row.case_id === existingCaseId) continue;
        const match = scoreDuplicatePair(candidateInput, row);
        if (!match) continue;
        if (user.role === "citizen" && row.citizen_id === user.id) {
          potentialDuplicates.push({
            caseId: row.case_id,
            personName: row.person_name,
            status: row.current_status,
            similarityScore: match.score,
            reasons: match.reasons
          });
        } else if (row.verified) {
          hiddenOtherCitizenSimilarCount += 1;
        }
      }
    }
    if (potentialDuplicates.length > 0 || hiddenOtherCitizenSimilarCount > 0) {
      addIssue(
        issues,
        "warning",
        "potential_duplicate",
        "name",
        potentialDuplicates.length
          ? `Found ${potentialDuplicates.length} potentially matching report(s) (${potentialDuplicates.map(d => d.caseId).join(", ")}).`
          : `At least ${hiddenOtherCitizenSimilarCount} similar report already exists in the system.`,
        "Check if a report was already filed to avoid duplicate investigations; you may still submit if distinct."
      );
    }
  }

  const errorCount = issues.filter(i => i.severity === "error").length;
  const warningCount = issues.filter(i => i.severity === "warning").length;
  const score = Math.max(15, Math.min(100, 100 - errorCount * 16 - warningCount * 8 - (issues.length - errorCount - warningCount) * 4));

  return {
    score,
    status: errorCount > 0 ? "needs_attention" : warningCount > 0 ? "improvable" : "high_quality",
    canSubmitDespiteWarnings: true,
    advisoryNotice: "Quality warnings and AI suggestions are advisory only and never reject or block a missing-person report automatically.",
    issueCount: issues.length,
    issues,
    potentialDuplicates,
    hiddenOtherCitizenSimilarCount
  };
}

function checkExistingCaseQuality(db, user, caseId) {
  if (!user) throw httpError(401, "Sign in to check case quality.");
  let caseRecord;
  if (isLawEnforcementUser(user)) {
    assertPoliceCaseAccess(db, user, caseId);
    caseRecord = getCaseById(db, user, caseId, { stationScoped: true });
  } else if (user.role === "citizen") {
    caseRecord = getCaseById(db, user, caseId);
    if (!caseRecord) throw httpError(404, "Case not found.");
  } else {
    throw httpError(403, "Unauthorized access.");
  }

  const result = evaluateDraftQuality(db, user, {
    ...caseRecord,
    date: caseRecord.lastSeenDate,
    time: caseRecord.lastSeenTime,
    marks: caseRecord.identificationMarks
  }, caseRecord.caseId);

  const evidence = listCaseEvidence(db, user, caseId);
  if (evidence.some(ev => Number(ev.fileSize || 0) < 120)) {
    addIssue(result.issues, "warning", "unreadable_document", "evidence", "One or more attached evidence files is very small (< 120 bytes) and may be unreadable.", "Re-upload higher resolution evidence in Supporting Evidence.");
  }
  result.caseId = caseRecord.caseId;
  return result;
}

module.exports = {
  checkExistingCaseQuality,
  evaluateDraftQuality
};
