function renderCaseTimeline(caseRecord, targetId) {
  const target = $(targetId);
  target.classList.remove("hidden");
  const entries = Array.isArray(caseRecord.history) ? caseRecord.history : [];
  const currentIndex = CASE_STATUSES.indexOf(caseRecord.currentStatus);

  const timeline = CASE_STATUSES.map((status, index) => {
    const statusEntries = entries.filter(entry => entry.status === status);
    const isCurrent = status === caseRecord.currentStatus;
    const isPassed = currentIndex > -1 && index < currentIndex;
    const state = isCurrent
      ? "current"
      : (statusEntries.length || isPassed)
        ? "complete"
        : "pending";
    const entryMarkup = statusEntries.length
      ? statusEntries.map(entry => `<div class="timeline-update"><time>${escapeHTML(formatDateTime(entry.createdAt))}</time><p>${escapeHTML(entry.remarks || "No remarks provided.")}</p><small>Updated by ${escapeHTML(entry.actorName || entry.actorType)}${entry.policeId ? ` · ${escapeHTML(entry.policeId)}` : ""}${entry.policeStation ? ` · ${escapeHTML(entry.policeStation)}` : ""}</small></div>`).join("")
      : isPassed
        ? '<p class="timeline-pending">Completed prior to current stage</p>'
        : '<p class="timeline-pending">Pending</p>';
    const currentLabel = isCurrent ? ' <span class="timeline-current-tag">Current stage</span>' : "";
    return `<li class="timeline-item ${state}"><span class="timeline-marker" aria-hidden="true"></span><div class="timeline-content"><strong>${escapeHTML(status)}${currentLabel}</strong>${entryMarkup}</div></li>`;
  }).join("");

  const officerText = caseRecord.assignedOfficer
    ? `${caseRecord.assignedOfficer.name}${caseRecord.assignedOfficer.policeId ? ` (${caseRecord.assignedOfficer.policeId})` : ""}`
    : "Pending assignment";
  const latestUpdateText = caseRecord.currentRemarks
    || (caseRecord.currentStatus === "Case Closed"
      ? "Case closed by police."
      : caseRecord.currentStatus === "Person Found"
        ? "Person marked as found by police."
        : "No remarks added yet.");

  target.innerHTML = `
    <div class="case-card-heading">
      <h3>${escapeHTML(caseRecord.caseId)} · ${escapeHTML(caseRecord.personName)}</h3>
    </div>
    <div class="case-timeline-heading">
      <div>
        ${statusBadge(caseRecord.currentStatus)}
        <p>Last updated ${escapeHTML(formatDateTime(caseRecord.updatedAt))}</p>
      </div>
    </div>
    <div class="case-handling-summary">
      <div class="detail-field"><small>Handling police officer</small><strong>${escapeHTML(officerText)}</strong></div>
      <div class="detail-field"><small>Assigned police station</small><strong>${escapeHTML(caseRecord.assignedStation || "Pending assignment")}</strong></div>
      <div class="detail-field"><small>Last-seen location</small><strong>${escapeHTML(caseRecord.location || "Not provided")}${caseRecord.district ? ` (${escapeHTML(caseRecord.district)})` : ""}</strong></div>
      <div class="detail-field"><small>Latest police update</small><strong>${escapeHTML(latestUpdateText)}</strong></div>
    </div>
    <ol class="case-timeline">${timeline}</ol>
    ${Array.isArray(caseRecord.activity) && caseRecord.activity.length ? `
      <div class="case-activity-strip">
        <h4>Activity Log (${caseRecord.activity.length})</h4>
        <ul class="activity-feed-list">
          ${caseRecord.activity.slice().reverse().slice(0, 12).map(ev => `
            <li>
              <time>${escapeHTML(formatDateTime(ev.createdAt))}</time>
              <strong>${escapeHTML(ev.actorLabel || ev.actorType)}</strong> — ${escapeHTML(ev.summary)}
            </li>
          `).join("")}
        </ul>
      </div>
    ` : ""}
    ${targetId === "citizenCaseTimeline" ? renderCitizenEvidenceBlock(caseRecord) : ""}
  `;
}

function renderCitizenEvidenceBlock(caseRecord) {
  const list = Array.isArray(caseRecord.evidence) ? caseRecord.evidence : [];
  const canUpload = caseRecord.currentStatus !== "Case Closed";
  return `
    <div class="evidence-panel" style="margin-top:16px">
      <div class="notification-heading">
        <h4 style="margin:0">Supporting Evidence (${list.length})</h4>
        <small class="muted">Authorized download only · Private to your case &amp; police</small>
      </div>
      ${list.length ? `
        <div class="evidence-list">
          ${list.map(ev => `
            <div class="evidence-row">
              <div>
                <strong>${escapeHTML(ev.evidenceId)} · ${escapeHTML(ev.originalFilename)}</strong>
                <small class="muted" style="display:block">${escapeHTML(ev.category)} · ${Math.max(1, Math.round(ev.fileSize / 1024))} KB · Uploaded by ${escapeHTML(ev.uploaderName)} on ${escapeHTML(formatDateTime(ev.createdAt))}</small>
                ${ev.notes ? `<small style="display:block">${escapeHTML(ev.notes)}</small>` : ""}
              </div>
              <a class="btn btn-outline btn-small" href="/api/cases/${encodeURIComponent(caseRecord.caseId)}/evidence/${encodeURIComponent(ev.evidenceId)}" download="${escapeHTML(ev.originalFilename)}">Download</a>
            </div>
          `).join("")}
        </div>
      ` : '<p class="muted" style="font-size:13px;margin:8px 0">No supporting documents or CCTV stills uploaded yet.</p>'}
      ${canUpload ? `
        <form class="evidence-upload-form" onsubmit="return submitCaseEvidenceUpload(event, '${escapeHTML(caseRecord.caseId)}')">
          <div class="form-grid" style="margin-top:10px">
            <label>Category<select id="cit-ev-cat-${escapeHTML(caseRecord.caseId)}"><option value="supporting_document">Supporting Document</option><option value="id_proof">Identity / School Record</option><option value="cctv_still">CCTV / Sighting Image</option><option value="medical_record">Medical Info</option></select></label>
            <label>Attach file (JPG/PNG/PDF/TXT, max 5 MB)<input type="file" id="cit-ev-file-${escapeHTML(caseRecord.caseId)}" accept="image/jpeg,image/png,image/webp,application/pdf,text/plain" required></label>
          </div>
          <label>Evidence note<input id="cit-ev-notes-${escapeHTML(caseRecord.caseId)}" maxlength="300" placeholder="Optional note explaining this document or photograph"></label>
          <button class="btn btn-secondary btn-small" type="submit">Upload Supporting Evidence</button>
        </form>
      ` : ""}
    </div>
  `;
}

async function submitCaseEvidenceUpload(event, caseId) {
  event.preventDefault();
  const fileInput = $(`cit-ev-file-${caseId}`);
  const file = fileInput?.files?.[0];
  if (!file) {
    showToast("Choose a valid file to upload.");
    return false;
  }
  const btn = event.target.querySelector('button[type="submit"]');
  setButtonBusy(btn, true, "Uploading...");
  try {
    const fileData = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("Could not read selected file."));
      reader.readAsDataURL(file);
    });
    await apiPost(`/api/cases/${encodeURIComponent(caseId)}/evidence`, {
      filename: file.name,
      fileData,
      category: $(`cit-ev-cat-${caseId}`)?.value || "supporting_document",
      notes: $(`cit-ev-notes-${caseId}`)?.value.trim() || ""
    });
    showToast("Supporting evidence uploaded securely.");
    await showCitizenCase(caseId, false);
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(btn, false);
  }
  return false;
}

function syncActiveCitizenCard(caseId) {
  document.querySelectorAll("#citizenCases .case-card").forEach(card => {
    card.classList.toggle("active-case", card.dataset.caseId === caseId);
  });
}

function citizenCaseCard(caseRecord) {
  const isSelected = $("citizenCaseTimeline")?.dataset.activeCaseId === caseRecord.caseId;
  return `
    <article class="case-card ${isSelected ? "active-case" : ""}" data-case-id="${escapeHTML(caseRecord.caseId)}">
      <div class="case-card-heading">
        <strong>${escapeHTML(caseRecord.caseId)}</strong>
        ${statusBadge(caseRecord.currentStatus)}
      </div>
      <h3>${escapeHTML(caseRecord.personName)}</h3>
      <p>${escapeHTML(caseRecord.location)}</p>
      <p>Handling officer: ${escapeHTML(caseRecord.assignedOfficer ? caseRecord.assignedOfficer.name : "Pending assignment")}</p>
      <p class="muted">Last updated ${escapeHTML(formatDateTime(caseRecord.updatedAt))}</p>
      <button class="btn btn-outline" type="button" onclick="showCitizenCase('${escapeHTML(caseRecord.caseId)}', true)">View timeline</button>
    </article>
  `;
}

function citizenFoundCard(report) {
  return `
    <article class="case-card">
      <div class="case-card-heading">
        <strong>${escapeHTML(report.reportId)}</strong>
        ${statusBadge(report.status)}
      </div>
      <h3>Found-person submission</h3>
      <p>Location: ${escapeHTML(report.location)}</p>
      <p>Approx. age: ${escapeHTML(report.age ?? "Not specified")}${report.gender ? ` · ${escapeHTML(report.gender)}` : ""}</p>
      <p>Handling officer: ${escapeHTML(report.assignedOfficer ? report.assignedOfficer.name : "Pending police review")}</p>
      <p class="muted">Submitted ${escapeHTML(formatDateTime(report.createdAt))}</p>
    </article>
  `;
}

let citizenCasesCache = [];

function setCitizenSubTab(tab) {
  const showSecurity = tab === "security";
  const showCases = !showSecurity;
  $("citizenTabCasesBtn")?.classList.toggle("selected", showCases);
  $("citizenTabSecurityBtn")?.classList.toggle("selected", showSecurity);
  $("citizenOverviewView")?.classList.toggle("hidden", !showCases);
  $("citizenSecurityView")?.classList.toggle("hidden", !showSecurity);
  if (showSecurity && typeof FindHopeAuth !== "undefined") {
    FindHopeAuth.renderAccountSecurityPanel("citizenSecurityContainer");
  }
}

function renderFilteredCitizenCases() {
  const query = ($("citizenCaseFilterQuery")?.value || "").trim().toLowerCase();
  const statusFilter = $("citizenCaseFilterStatus")?.value || "all";
  const filtered = citizenCasesCache.filter(item => {
    const hay = [item.caseId, item.personName, item.location, item.currentStatus].join(" ").toLowerCase();
    return (!query || hay.includes(query)) && (statusFilter === "all" || item.currentStatus === statusFilter);
  });
  if ($("citizenCases")) {
    $("citizenCases").innerHTML = filtered.length
      ? filtered.map(citizenCaseCard).join("")
      : citizenCasesCache.length
        ? '<div class="empty-state">No cases match your search filter.</div>'
        : '<div class="empty-state">You have not submitted any missing-person cases yet.</div>';
  }
}

async function renderCitizenDashboard() {
  if (!currentUser || currentUser.role !== "citizen") return;
  if ($("citizenWelcomeHeading")) {
    $("citizenWelcomeHeading").textContent = `Welcome back, ${currentUser.name.split(" ")[0]}`;
  }
  try {
    const [{ cases }, { notifications }, { reports: foundReports }] = await Promise.all([
      apiGet("/api/cases"),
      apiGet("/api/notifications"),
      apiGet("/api/found-reports")
    ]);
    citizenCasesCache = cases || [];

    const total = citizenCasesCache.length;
    const active = citizenCasesCache.filter(c => !["Person Found", "Case Closed"].includes(c.currentStatus)).length;
    const resolved = citizenCasesCache.filter(c => ["Person Found", "Case Closed"].includes(c.currentStatus)).length;
    if ($("citizenOverviewStats")) {
      $("citizenOverviewStats").innerHTML = `
        <div class="stat-card"><strong>${total}</strong><span>Total Reported Cases</span></div>
        <div class="stat-card"><strong>${active}</strong><span>Under Review / Active</span></div>
        <div class="stat-card"><strong>${resolved}</strong><span>Found / Resolved Cases</span></div>
      `;
    }

    unreadNotificationsCount = notifications.filter(item => !item.readAt).length;
    if (typeof updateNav === "function") updateNav();

    renderFilteredCitizenCases();

    if (cases.length && !$("citizenCaseTimeline").dataset.activeCaseId) {
      $("citizenCaseTimeline").dataset.activeCaseId = cases[0].caseId;
      if ($("citizenCaseId")) $("citizenCaseId").value = cases[0].caseId;
      renderCaseTimeline(cases[0], "citizenCaseTimeline");
      syncActiveCitizenCard(cases[0].caseId);
    } else if ($("citizenCaseTimeline").dataset.activeCaseId) {
      const activeMatch = cases.find(item => item.caseId === $("citizenCaseTimeline").dataset.activeCaseId);
      if (activeMatch) {
        renderCaseTimeline(activeMatch, "citizenCaseTimeline");
        syncActiveCitizenCard(activeMatch.caseId);
      }
    }

    $("citizenFoundReports").innerHTML = foundReports.length
      ? foundReports.map(citizenFoundCard).join("")
      : '<div class="empty-state">You have not submitted any found-person reports yet.</div>';

    $("citizenNotifications").innerHTML = notifications.length
      ? `<div class="notification-heading"><h3>Case notifications</h3><button class="text-btn" onclick="markNotificationsRead()">Mark all as read</button></div>${notifications.map(notification => `<button class="notification-card ${notification.readAt ? "read" : "unread"}" onclick="showCitizenCase('${escapeHTML(notification.caseId)}', true)"><strong>${escapeHTML(notification.caseId)}</strong><span>${escapeHTML(notification.message)}</span><time>${escapeHTML(formatDateTime(notification.createdAt))}</time></button>`).join("")}`
      : '<div class="empty-state">No case updates yet.</div>';
  } catch (error) {
    $("citizenCases").innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

async function showCitizenCase(caseId, scrollToTimeline = false) {
  if (!currentUser || currentUser.role !== "citizen") {
    requireCitizen("citizenDashboard");
    return;
  }
  const normalizedId = String(caseId || "").trim().toUpperCase();
  const timelinePanel = $("citizenCaseTimeline");
  timelinePanel.dataset.activeCaseId = normalizedId;
  if ($("citizenCaseId")) $("citizenCaseId").value = normalizedId;
  syncActiveCitizenCard(normalizedId);
  try {
    const result = await apiGet(`/api/cases/${encodeURIComponent(normalizedId)}`);
    const caseRecord = result.case;
    if (!caseRecord) {
      delete timelinePanel.dataset.activeCaseId;
      syncActiveCitizenCard("");
      timelinePanel.innerHTML = '<div class="empty-state">No case with that ID belongs to your account.</div>';
      if (scrollToTimeline) timelinePanel.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    timelinePanel.dataset.activeCaseId = caseRecord.caseId;
    renderCaseTimeline(caseRecord, "citizenCaseTimeline");
    syncActiveCitizenCard(caseRecord.caseId);
    if (scrollToTimeline) {
      timelinePanel.scrollIntoView({ behavior: "smooth", block: "start" });
      timelinePanel.classList.remove("timeline-pulse");
      void timelinePanel.offsetWidth;
      timelinePanel.classList.add("timeline-pulse");
    }
  } catch (error) {
    if (error.status === 401) {
      currentUser = null;
      if (typeof updateNav === "function") updateNav();
      requireCitizen("citizenDashboard");
      return;
    }
    timelinePanel.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

async function markNotificationsRead() {
  try {
    await apiPost("/api/notifications/read");
    await renderCitizenDashboard();
  } catch (error) {
    showToast(error.message);
  }
}

function attachPhotoDropzone(dropzoneId, inputId) {
  const zone = $(dropzoneId);
  const input = $(inputId);
  if (!zone || !input) return;
  ["dragenter", "dragover"].forEach(evtName => {
    zone.addEventListener(evtName, e => {
      e.preventDefault();
      zone.classList.add("drag-over");
    });
  });
  ["dragleave", "drop"].forEach(evtName => {
    zone.addEventListener(evtName, e => {
      e.preventDefault();
      zone.classList.remove("drag-over");
    });
  });
  zone.addEventListener("drop", e => {
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    try {
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event("change"));
    } catch {}
  });
}

function initCitizenHandlers() {
  previewFile("mPhoto", "mPreview");
  previewFile("fPhoto", "fPreview");
  attachPhotoDropzone("mPhotoDropzone", "mPhoto");
  attachPhotoDropzone("fPhotoDropzone", "fPhoto");
  window.FindHopeMap?.attachCoordinatePicker("m", "mLocation");
  window.FindHopeMap?.attachCoordinatePicker("f", "fLocation");

  $("citizenCaseFilterQuery")?.addEventListener("input", renderFilteredCitizenCases);
  $("citizenCaseFilterStatus")?.addEventListener("change", renderFilteredCitizenCases);

  ["mName", "mAge", "mPhoto"].forEach(id => $(id)?.addEventListener("input", () => $("reportStep1")?.classList.add("done")));
  ["mDate", "mLocation"].forEach(id => $(id)?.addEventListener("input", () => $("reportStep2")?.classList.add("done")));
  ["mRelation", "mConsent"].forEach(id => $(id)?.addEventListener("change", () => $("reportStep3")?.classList.add("done")));
  ["mHeight", "mWeight", "mBuild", "mMarks", "mLanguages", "mClothing", "mCircumstances", "mLat", "mLng"]
    .forEach(id => $(id)?.addEventListener("input", () => window.FindHopeCommunity?.updateMissingDataQualityPreview()));

  $("caseSearchForm").addEventListener("submit", async event => {
    event.preventDefault();
    const caseId = $("citizenCaseId").value.trim().toUpperCase();
    if (!caseId) {
      showToast("Enter a Case ID to search.");
      return;
    }
    await showCitizenCase(caseId);
  });

  $("missingForm").addEventListener("submit", async event => {
    event.preventDefault();
    if (!currentUser || currentUser.role !== "citizen") {
      pendingPage = "report";
      showToast("Please sign in as a citizen.");
      showPage("login");
      setLoginRole("citizen");
      return;
    }
    const photo = $("mPreview").src;
    if (!photo || $("mPreview").classList.contains("hidden")) {
      showToast("Please upload a photograph.");
      return;
    }
    const submitBtn = event.target.querySelector('button[type="submit"]');
    setButtonBusy(submitBtn, true, "Submitting report...");
    try {
      const result = await apiPost("/api/cases", {
        name: $("mName").value.trim(),
        age: $("mAge").value,
        gender: $("mGender").value,
        height: $("mHeight").value,
        weight: $("mWeight").value,
        build: $("mBuild").value,
        marks: $("mMarks").value,
        languages: $("mLanguages").value,
        photo,
        date: $("mDate").value,
        time: $("mTime").value,
        location: $("mLocation").value.trim(),
        district: $("mDistrict")?.value.trim() || "",
        city: $("mCity")?.value.trim() || "",
        latitude: $("mLat")?.value || "",
        longitude: $("mLng")?.value || "",
        clothing: $("mClothing").value,
        belongings: $("mBelongings").value,
        circumstances: $("mCircumstances").value,
        relation: $("mRelation").value,
        station: $("mStation").value,
        complaint: $("mComplaint").value,
        policeNotes: $("mPoliceNotes").value,
        disasterMode: Boolean($("mDisasterMode")?.checked),
        disasterEvent: $("mDisasterEvent")?.value.trim() || ""
      });
      event.target.reset();
      $("mPreview").classList.add("hidden");
      $("mPreview").removeAttribute("src");
      showToast(`Case ${result.caseId} submitted for police review.`);
      showPage("citizenDashboard");
      await showCitizenCase(result.caseId);
    } catch (error) {
      showToast(error.message);
    } finally {
      setButtonBusy(submitBtn, false);
    }
  });

  $("foundForm").addEventListener("submit", async event => {
    event.preventDefault();
    if (!currentUser || currentUser.role !== "citizen") {
      pendingPage = "found";
      showToast("Please sign in as a citizen.");
      showPage("login");
      setLoginRole("citizen");
      return;
    }
    if (!$("foundForm").reportValidity()) return;
    const submitBtn = event.target.querySelector('button[type="submit"]');
    setButtonBusy(submitBtn, true, "Submitting...");
    try {
      const foundDate = $("fDate").value.trim();
      const foundTime = $("fTime").value.trim();
      const result = await apiPost("/api/found-reports", {
        age: $("fAge").value,
        gender: $("fGender").value,
        height: $("fHeight").value,
        clothing: $("fClothing").value.trim(),
        location: $("fLocation").value.trim(),
        district: $("fDistrict")?.value.trim() || "",
        city: $("fCity")?.value.trim() || "",
        latitude: $("fLat")?.value || "",
        longitude: $("fLng")?.value || "",
        dateTime: `${foundDate}T${foundTime}`,
        phone: $("fPhone").value.trim(),
        notes: $("fNotes").value.trim(),
        photo: $("fPreview").classList.contains("hidden") ? "" : $("fPreview").src
      });
      event.target.reset();
      $("fPreview").classList.add("hidden");
      $("fPreview").removeAttribute("src");
      showToast(`Found-person report ${result.report.reportId} saved for police review.`);
      showPage("citizenDashboard");
    } catch (error) {
      showToast(error.message);
    } finally {
      setButtonBusy(submitBtn, false);
    }
  });
}
