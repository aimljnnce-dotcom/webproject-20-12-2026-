let activePoliceCaseRecord = null;
const policeCaseCache = new Map();
let policeTableRenderSeq = 0;

function rememberPoliceCases(cases) {
  (cases || []).forEach(item => {
    if (item && item.caseId) policeCaseCache.set(item.caseId, item);
  });
}

function formatOfficerSummary(caseRecord) {
  const officerLabel = caseRecord.assignedOfficer
    ? `${caseRecord.assignedOfficer.name}${caseRecord.assignedOfficer.policeId ? ` (${caseRecord.assignedOfficer.policeId})` : ""}`
    : "Not assigned";
  return `${escapeHTML(officerLabel)}<br><small>${escapeHTML(caseRecord.assignedStation || "—")}</small>`;
}

function activePoliceTimelineId() {
  return $("policeManageCasesPage")?.classList.contains("active")
    ? "policeManageCaseTimeline"
    : "policeCaseTimeline";
}

async function refreshPoliceViews() {
  await renderPolice();
  if ($("policeManageCasesPage")?.classList.contains("active")) {
    await searchPoliceCases();
  }
}

function spFirstLoginBannerHtml() {
  if (!isSpUser(currentUser) || !currentUser.mustChangePassword) return "";
  return `
    <div id="spFirstLoginBanner" class="notice warning-notice sp-first-login-banner">
      <div>
        <strong>First-Login Password Update Required</strong>
        <p style="margin:4px 0 0;font-size:13px">You are currently signed in with the initial Superintendent of Police setup password. Set a new personal password in Security Settings now.</p>
      </div>
      <button class="btn btn-primary btn-small" type="button" onclick="setPoliceTab('security', document.querySelector('#policePage .side-nav-btn[data-tab=security]'))">Change Initial Password</button>
    </div>
  `;
}

function updatePoliceSidebarOfficer() {
  if (!isLawEnforcementUser(currentUser)) return;
  const isSp = isSpUser(currentUser);
  if (!isSp && ["approvals", "manageOfficers", "spRequests", "archived"].includes(policeTab)) {
    policeTab = "missing";
  }
  const cardMarkup = `
    <span class="eyebrow">${isSp ? escapeHTML(currentUser.designation || "Superintendent of Police") : "AUTHORIZED POLICE"}</span>
    <strong>${escapeHTML(currentUser.name)}</strong>
    <small>${escapeHTML(currentUser.policeId)}${currentUser.station ? ` · ${escapeHTML(currentUser.station)}` : ""}</small>
  `;
  if ($("policeSidebarOfficer")) $("policeSidebarOfficer").innerHTML = cardMarkup;
  if ($("policeManageSidebarOfficer")) $("policeManageSidebarOfficer").innerHTML = cardMarkup;
  document.querySelectorAll(".sp-only-nav").forEach(btn => {
    btn.classList.toggle("hidden", !isSp);
  });
}

function ensurePoliceNavVisible(button) {
  const nav = button?.closest(".police-side-nav");
  if (!nav || !button) return;
  const top = button.offsetTop;
  const bottom = top + button.offsetHeight;
  if (top < nav.scrollTop) {
    nav.scrollTop = Math.max(0, top - 6);
  } else if (bottom > nav.scrollTop + nav.clientHeight) {
    nav.scrollTop = bottom - nav.clientHeight + 6;
  }
}

function openPoliceTabFromManage(tab) {
  policeTab = tab;
  document.querySelectorAll("#policePage .side-nav-btn[data-tab]").forEach(item => {
    const isMatch = item.dataset.tab === tab;
    item.classList.toggle("active", isMatch);
    if (isMatch) ensurePoliceNavVisible(item);
  });
  showPage("police");
}

async function renderPoliceManageCases() {
  if (!isLawEnforcementUser(currentUser)) {
    showPage("login");
    setLoginRole("police");
    return;
  }
  updatePoliceSidebarOfficer();
  const timeline = $("policeManageCaseTimeline");
  if (timeline) {
    timeline.innerHTML = "";
    timeline.classList.add("hidden");
  }
  const host = $("policeManageCasesPage")?.querySelector(".police-header");
  if (host) {
    const existingBanner = $("spFirstLoginManageBanner");
    if (existingBanner) existingBanner.remove();
    if (isSpUser(currentUser) && currentUser.mustChangePassword) {
      host.insertAdjacentHTML("beforebegin", spFirstLoginBannerHtml().replace('id="spFirstLoginBanner"', 'id="spFirstLoginManageBanner"'));
    }
  }
  await searchPoliceCases();
}

let policeManagePage = 1;
const POLICE_MANAGE_PAGE_SIZE = 8;

let policeAnalyticsFilters = { dateFrom: "", dateTo: "", district: "" };

function renderPoliceAnalytics(metrics, analyticsData = null) {
  const host = $("policeAnalytics");
  if (!host) return;
  const summary = analyticsData?.summary || metrics;
  const total = Math.max(1, Number(summary.totalCases || 0));
  const pending = Number(summary.awaitingVerification || 0);
  const found = Number(summary.personFound || 0);
  const closed = Number(summary.closedCases || 0);
  const activeInv = Math.max(0, Number(summary.activeCases || 0) - found);

  const segments = [
    ["Awaiting Verification", pending, "var(--warning)"],
    ["Active Investigation", activeInv, "var(--primary)"],
    ["Person Found", found, "var(--success)"],
    ["Case Closed", closed, "var(--secondary)"]
  ];

  const monthly = Array.isArray(analyticsData?.monthlyStats) ? analyticsData.monthlyStats.slice(-6) : [];
  const maxMonth = Math.max(1, ...monthly.map(m => Math.max(m.reported || 0, m.closed || 0)));
  const stations = Array.isArray(analyticsData?.stationStats) ? analyticsData.stationStats.slice(0, 8) : [];
  const maxStation = Math.max(1, ...stations.map(s => s.total || 0));
  const districts = Array.isArray(analyticsData?.districtStats) ? analyticsData.districtStats.slice(0, 6) : [];
  const maxDistrict = Math.max(1, ...districts.map(d => d.total || 0));
  const workload = Array.isArray(analyticsData?.officerWorkload) ? analyticsData.officerWorkload.slice(0, 5) : [];
  const isSpWide = analyticsData?.scope === "system_wide";
  const scopeLabel = isSpWide
    ? "SP System-Wide Command"
    : `Station Scope: ${analyticsData?.stationName || currentUser?.station || "Assigned Cases"}`;

  host.innerHTML = `
    <div class="dashboard-panel police-chart-card">
      <div class="section-heading" style="margin-bottom:12px">
        <div><span class="eyebrow">INVESTIGATION ANALYTICS</span><h2>Case Pipeline &amp; Resolution</h2></div>
        <div class="case-action-row">
          <small class="muted">${summary.totalCases} total · Avg close: ${escapeHTML(summary.avgResolutionDays ?? 0)}d (${escapeHTML(summary.avgResolutionHours ?? 0)}h)</small>
          <button class="btn btn-outline btn-small" type="button" onclick="window.print()">Print / Save PDF</button>
        </div>
      </div>
      <div class="case-manager-search" style="margin:0 0 12px">
        <input id="analyticsDateFrom" type="text" data-picker="date" value="${escapeHTML(policeAnalyticsFilters.dateFrom)}" placeholder="From YYYY-MM-DD" style="max-width:145px" aria-label="Analytics start date">
        <input id="analyticsDateTo" type="text" data-picker="date" value="${escapeHTML(policeAnalyticsFilters.dateTo)}" placeholder="To YYYY-MM-DD" style="max-width:145px" aria-label="Analytics end date">
        <input id="analyticsDistrict" value="${escapeHTML(policeAnalyticsFilters.district)}" placeholder="Filter district / city" style="max-width:165px" aria-label="Filter analytics by district">
        <button class="btn btn-primary btn-small" type="button" onclick="applyAnalyticsFilters()">Apply Filter</button>
        <button class="btn btn-outline btn-small" type="button" onclick="resetAnalyticsFilters()">Reset</button>
      </div>
      <div class="pipeline-bars">
        ${segments.map(([label, count, color]) => {
          const pct = summary.totalCases ? Math.round((count / total) * 100) : 0;
          return `
            <div class="pipeline-row">
              <div class="pipeline-label-row"><span>${label}</span><strong>${count} (${pct}%)</strong></div>
              <div class="pipeline-track"><span style="width:${pct}%;background:${color}"></span></div>
            </div>
          `;
        }).join("")}
      </div>
      ${monthly.length ? `
        <div class="analytics-subchart">
          <h4>Monthly Trends (Reported vs Closed)</h4>
          <div class="monthly-bars-grid">
            ${monthly.map(m => `
              <div class="month-col">
                <div class="month-bars-pair">
                  <span class="bar-reported" style="height:${Math.max(8, Math.round(((m.reported || 0) / maxMonth) * 56))}px" title="Reported: ${m.reported}"></span>
                  <span class="bar-closed" style="height:${Math.max(4, Math.round(((m.closed || 0) / maxMonth) * 56))}px" title="Closed: ${m.closed}"></span>
                </div>
                <small>${escapeHTML(m.month)}</small>
              </div>
            `).join("")}
          </div>
        </div>
      ` : ""}
    </div>
    <div class="dashboard-panel police-chart-card">
      <div class="section-heading" style="margin-bottom:12px">
        <div><span class="eyebrow">STATION BREAKDOWN &amp; COMMAND</span><h2>Stations, Districts &amp; Officer Workload</h2></div>
        <div class="case-action-row" style="gap:8px">
          <span class="analytics-scope-badge">${escapeHTML(scopeLabel)}</span>
          <small class="muted">Assigned to you: <strong>${summary.assignedToMe ?? 0}</strong></small>
        </div>
      </div>
      ${stations.length ? `
        <span class="analytics-subblock-title">Station-Wise Breakdown</span>
        <div class="pipeline-bars" style="margin-bottom:14px">
          ${stations.map(s => {
            const pct = Math.round(((s.total || 0) / maxStation) * 100);
            return `
              <div class="pipeline-row">
                <div class="pipeline-label-row"><span>${escapeHTML(s.station)}</span><strong>${s.total} (${s.active} active / ${s.closed} closed)</strong></div>
                <div class="pipeline-track"><span style="width:${pct}%;background:var(--primary)"></span></div>
              </div>
            `;
          }).join("")}
        </div>
      ` : ""}
      ${districts.length ? `
        <span class="analytics-subblock-title">District Distribution</span>
        <div class="pipeline-bars" style="margin-bottom:14px">
          ${districts.map(d => {
            const pct = Math.round(((d.total || 0) / maxDistrict) * 100);
            return `
              <div class="pipeline-row">
                <div class="pipeline-label-row"><span>${escapeHTML(d.district)}</span><strong>${d.total} (${d.active} active / ${d.closed} closed)</strong></div>
                <div class="pipeline-track"><span style="width:${pct}%;background:var(--secondary)"></span></div>
              </div>
            `;
          }).join("")}
        </div>
      ` : '<p class="muted" style="font-size:13px">District analytics populate as cases include location/district details.</p>'}
      ${workload.length ? `
        <div style="margin-bottom:12px">
          <span class="analytics-subblock-title" style="margin-top:4px">Officer Assignments</span>
          <div class="audit-details">
            ${workload.map(o => `<span class="reason-chip"><strong>${escapeHTML(o.officerName)}:</strong> ${o.total} (${o.active} active)</span>`).join("")}
          </div>
        </div>
      ` : ""}
      <div class="case-action-row" style="gap:10px">
        <button class="btn btn-primary" type="button" onclick="showPage('policeManageCases')">Manage Active Cases</button>
        <button class="btn btn-secondary" type="button" onclick="setPoliceTab('map', document.querySelector('#policePage .side-nav-btn[data-tab=map]'))">Live Map</button>
        <button class="btn btn-outline" type="button" onclick="setPoliceTab('matches', document.querySelector('#policePage .side-nav-btn[data-tab=matches]'))">Matches (${summary.foundReports || 0})</button>
        <button class="btn btn-outline" type="button" onclick="setPoliceTab('duplicates', document.querySelector('#policePage .side-nav-btn[data-tab=duplicates]'))">Duplicates</button>
        <button class="btn btn-outline" type="button" onclick="setPoliceTab('notifications', document.querySelector('#policePage .side-nav-btn[data-tab=notifications]'))">Alerts</button>
      </div>
    </div>
  `;
  window.refreshDateTimePickers?.();
}

async function applyAnalyticsFilters() {
  policeAnalyticsFilters = {
    dateFrom: $("analyticsDateFrom")?.value.trim() || "",
    dateTo: $("analyticsDateTo")?.value.trim() || "",
    district: $("analyticsDistrict")?.value.trim() || ""
  };
  await renderPolice();
}

async function resetAnalyticsFilters() {
  policeAnalyticsFilters = { dateFrom: "", dateTo: "", district: "" };
  await renderPolice();
}

async function renderPoliceAnalyticsTab(seq = ++policeTableRenderSeq) {
  const container = $("policeTable");
  if (!container) return;
  container.innerHTML = `<div class="empty-state">Loading investigation analytics…</div>`;
  try {
    const analyticsParams = new URLSearchParams();
    if (policeAnalyticsFilters.dateFrom) analyticsParams.set("dateFrom", policeAnalyticsFilters.dateFrom);
    if (policeAnalyticsFilters.dateTo) analyticsParams.set("dateTo", policeAnalyticsFilters.dateTo);
    if (policeAnalyticsFilters.district) analyticsParams.set("district", policeAnalyticsFilters.district);

    const [{ metrics }, analyticsRes] = await Promise.all([
      apiGet("/api/police/dashboard"),
      apiGet(`/api/police/analytics?${analyticsParams.toString()}`)
    ]);
    if (seq !== policeTableRenderSeq || policeTab !== "analytics") return;
    const summary = analyticsRes?.analytics?.summary || metrics;
    container.innerHTML = `
      ${spFirstLoginBannerHtml()}
      <div class="police-header">
        <div class="case-card-heading">
          <div>
            <span class="eyebrow">AUTHORIZED POLICE PORTAL</span>
            <h1>Police Administration Dashboard</h1>
            <p>Inspect live investigation statistics, case pipeline trends, station comparisons, and command-level insights.</p>
          </div>
          <div class="case-action-row">
            <a class="btn btn-outline btn-small" href="/api/police/export" download="findhope-cases-export.csv">Export Active CSV</a>
          </div>
        </div>
      </div>
      <div class="police-metrics" id="policeMetrics">
        <div class="metric"><strong>${metrics.totalCases}</strong><span>Total Cases</span></div>
        <div class="metric"><strong>${metrics.activeCases}</strong><span>Active Cases</span></div>
        <div class="metric"><strong>${metrics.awaitingVerification}</strong><span>Pending Verification</span></div>
        <div class="metric"><strong>${metrics.personFound ?? 0}</strong><span>Person Found</span></div>
        <div class="metric"><strong>${metrics.closedCases}</strong><span>Closed Cases</span></div>
        ${isSpUser(currentUser) ? `<div class="metric"><strong>${metrics.archivedCases ?? 0}</strong><span>Archived Cases</span></div>` : ""}
        <div class="metric"><strong>${metrics.foundReports}</strong><span>Open Found Reports</span></div>
        <div class="metric"><strong>${metrics.openTips}</strong><span>Open Sighting Tips</span></div>
        <div class="metric"><strong>${summary.avgResolutionDays ?? metrics.avgResolutionDays ?? 0}d</strong><span>Average Close Time</span></div>
      </div>
      <div id="policeAnalytics" class="police-analytics-grid"></div>
    `;
    renderPoliceAnalytics(metrics, analyticsRes?.analytics || null);
  } catch (error) {
    if (seq !== policeTableRenderSeq || policeTab !== "analytics") return;
    container.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

async function renderPolice() {
  if (!isLawEnforcementUser(currentUser)) {
    showPage("login");
    setLoginRole("police");
    return;
  }
  updatePoliceSidebarOfficer();
  try {
    await renderPoliceTable();
  } catch (error) {
    $("policeTable").innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

function setPoliceTab(tab, button) {
  policeTab = tab;
  let activeBtn = button || null;
  document.querySelectorAll("#policePage .side-nav-btn[data-tab]").forEach(item => {
    const isMatch = item.dataset.tab === tab;
    item.classList.toggle("active", isMatch);
    if (isMatch && !activeBtn) activeBtn = item;
  });
  if (button) button.classList.add("active");
  ensurePoliceNavVisible(activeBtn);
  $("policeCaseTimeline").innerHTML = "";
  $("policeCaseTimeline").classList.add("hidden");
  renderPoliceTable();
}

function onPoliceStatusSelectChange() {}

function activePoliceScope() {
  return $("policeManageCasesPage")?.classList.contains("active") ? "manage" : "missing";
}

function policeStatusControl(caseRecord, scope = "missing") {
  if (caseRecord.currentStatus === "Case Closed") {
    return '<span class="muted">Closed (archived)</span>';
  }
  if (!caseRecord.verified) {
    return `<button class="btn btn-primary" onclick="approveMissing('${escapeHTML(caseRecord.caseId)}', '${escapeHTML(scope)}')">Verify &amp; publish</button>`;
  }
  const baseOptions = (caseRecord.allowedTransitions && caseRecord.allowedTransitions.length
    ? caseRecord.allowedTransitions
    : CASE_STATUSES.filter(s => s !== "Report Submitted"))
    .filter(status => status !== "Case Closed");
  const canClose = caseRecord.currentStatus === "Person Found";
  return `
    <div class="case-update-controls">
      <select id="${escapeHTML(scope)}-status-${escapeHTML(caseRecord.caseId)}" aria-label="Status for ${escapeHTML(caseRecord.caseId)}">
        ${baseOptions.map(status => `<option value="${escapeHTML(status)}" ${caseRecord.currentStatus === status ? "selected" : ""}>${escapeHTML(status)}</option>`).join("")}
      </select>
      <textarea id="${escapeHTML(scope)}-remarks-${escapeHTML(caseRecord.caseId)}" rows="2" maxlength="2000" placeholder="Investigation remarks"></textarea>
      <div class="case-action-row">
        <button class="btn btn-primary" type="button" onclick="updateCaseStatus('${escapeHTML(caseRecord.caseId)}', this, '${escapeHTML(scope)}')">Save update</button>
        ${canClose ? `<button class="btn btn-danger btn-small" type="button" onclick="openCloseCaseModal('${escapeHTML(caseRecord.caseId)}', '${escapeHTML(scope)}')">Close Case</button>` : ""}
      </div>
      ${canClose ? "" : '<small class="remarks-hint">Mark status as Person Found to enable Close Case.</small>'}
    </div>
  `;
}

function policeOfficerControl(caseRecord, scope = "missing") {
  const officerName = caseRecord.assignedOfficer?.name || "";
  const officerId = caseRecord.assignedOfficer?.policeId || "";
  const station = caseRecord.assignedStation || "";
  return `
    <div class="officer-edit-controls">
      <input id="${escapeHTML(scope)}-officer-name-${escapeHTML(caseRecord.caseId)}" value="${escapeHTML(officerName)}" maxlength="100" placeholder="Handling officer name" aria-label="Handling officer name for ${escapeHTML(caseRecord.caseId)}">
      <input id="${escapeHTML(scope)}-officer-station-${escapeHTML(caseRecord.caseId)}" value="${escapeHTML(station)}" maxlength="120" placeholder="Assigned station" aria-label="Assigned station for ${escapeHTML(caseRecord.caseId)}">
      <div class="officer-edit-foot">
        <small>${officerId ? escapeHTML(officerId) : "Assign on save"}</small>
        <button class="btn btn-outline btn-small" type="button" onclick="saveCaseOfficer('${escapeHTML(caseRecord.caseId)}', this, '${escapeHTML(scope)}')">Save officer</button>
      </div>
    </div>
  `;
}

function policeCaseTable(cases, showControls, allowOfficerEdit = showControls, scope = "missing") {
  if (!cases.length) return '<div class="empty-state">No cases match your search.</div>';
  return `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Case ID</th>
            <th>Missing person</th>
            <th>Location</th>
            <th>Citizen / contact</th>
            <th>Current status</th>
            <th>Handling officer / station</th>
            ${showControls ? "<th>Update</th>" : ""}
          </tr>
        </thead>
        <tbody>
          ${cases.map(item => `
            <tr>
              <td><strong>${escapeHTML(item.caseId)}</strong></td>
              <td>
                ${escapeHTML(item.personName)}<br>
                <small>Age ${escapeHTML(item.age)}</small><br>
                <button class="text-btn" onclick="showPoliceCase('${escapeHTML(item.caseId)}')">Information about lost person</button>
              </td>
              <td>${escapeHTML(item.location)}</td>
              <td>
                ${escapeHTML(item.citizenName || item.reporterName)}<br>
                <small>${escapeHTML(item.reporterPhone || "")}</small>
              </td>
              <td>
                ${statusBadge(item.currentStatus)}
                ${item.verified ? "" : "<br><small>Awaiting police verification</small>"}
              </td>
              <td>${allowOfficerEdit ? policeOfficerControl(item, scope) : formatOfficerSummary(item)}</td>
              ${showControls ? `<td>${policeStatusControl(item, scope)}</td>` : ""}
            </tr>
          `).join("")}
        </tbody>
      </table>
    </div>
  `;
}

function policeClosedCasesTable(cases) {
  if (!cases.length) return '<div class="empty-state">No closed cases match your filter.</div>';
  const isSp = isSpUser(currentUser);
  return `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Case ID</th>
            <th>Missing person</th>
            <th>Age</th>
            <th>Last-seen location</th>
            <th>Report date</th>
            <th>Closure date</th>
            <th>Case status</th>
            <th>Assigned officer</th>
            <th>Details</th>
            ${isSp ? "<th>SP Action</th>" : ""}
          </tr>
        </thead>
        <tbody>
          ${cases.map(item => `
            <tr>
              <td><strong>${escapeHTML(item.caseId)}</strong></td>
              <td>${escapeHTML(item.personName)}</td>
              <td>${escapeHTML(item.age)}</td>
              <td>${escapeHTML(item.location)}</td>
              <td><small>${escapeHTML(formatDateTime(item.createdAt))}</small></td>
              <td><small>${escapeHTML(formatDateTime(item.closedAt || item.updatedAt))}</small></td>
              <td>${statusBadge(item.currentStatus)}</td>
              <td>${formatOfficerSummary(item)}</td>
              <td><button class="btn btn-outline btn-small" type="button" onclick="showPoliceCase('${escapeHTML(item.caseId)}')">View Details</button></td>
              ${isSp ? `<td><button class="btn btn-danger btn-small" type="button" onclick="openArchiveCaseModal('${escapeHTML(item.caseId)}')">Archive Case</button></td>` : ""}
            </tr>
          `).join("")}
        </tbody>
      </table>
    </div>
  `;
}

function policeArchivedCasesTable(cases) {
  if (!cases.length) return '<div class="empty-state">No archived cases recorded yet.</div>';
  return `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Case ID</th>
            <th>Missing person</th>
            <th>Age</th>
            <th>Last-seen location</th>
            <th>Closed On</th>
            <th>Archived By &amp; Date</th>
            <th>Assigned Officer</th>
            <th>SP Actions</th>
          </tr>
        </thead>
        <tbody>
          ${cases.map(item => `
            <tr>
              <td><strong>${escapeHTML(item.caseId)}</strong><br>${statusBadge("Archived")}</td>
              <td>${escapeHTML(item.personName)}</td>
              <td>${escapeHTML(item.age)}</td>
              <td>${escapeHTML(item.location)}</td>
              <td><small>${escapeHTML(formatDateTime(item.closedAt || item.updatedAt))}</small></td>
              <td>
                <strong>${escapeHTML(item.archivedBySpName || item.archivedBySpId || "SP")}</strong><br>
                <small>${escapeHTML(formatDateTime(item.archivedAt))}</small>
                ${item.archiveRemarks ? `<br><small class="muted">${escapeHTML(item.archiveRemarks)}</small>` : ""}
              </td>
              <td>${formatOfficerSummary(item)}</td>
              <td>
                <div class="case-action-row">
                  <button class="btn btn-outline btn-small" type="button" onclick="showPoliceCase('${escapeHTML(item.caseId)}')">View Details</button>
                  <button class="btn btn-secondary btn-small" type="button" onclick="restoreArchivedCaseUi('${escapeHTML(item.caseId)}', this)">Restore</button>
                </div>
              </td>
            </tr>
          `).join("")}
        </tbody>
      </table>
    </div>
  `;
}

function renderFoundReportsTable(reports) {
  if (!reports.length) return '<div class="empty-state">No found-person reports have been submitted yet.</div>';
  return `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Report ID</th>
            <th>Person details</th>
            <th>Location &amp; time</th>
            <th>Submitted by</th>
            <th>Status &amp; match</th>
            <th>Police actions</th>
          </tr>
        </thead>
        <tbody>
          ${reports.map(item => {
            const safePhoto = safePhotoSrc(item.photo);
            return `
              <tr>
                <td>
                  <strong>${escapeHTML(item.reportId)}</strong><br>
                  <small>${escapeHTML(formatDateTime(item.createdAt))}</small>
                  ${safePhoto ? `<br><img class="upload-preview" style="max-width:78px;max-height:78px;margin-top:6px" src="${safePhoto}" alt="Submitted found report">` : ""}
                </td>
                <td>
                  Age: ${escapeHTML(item.age ?? "Not specified")}<br>
                  Gender: ${escapeHTML(item.gender || "Not known")}<br>
                  <small>${escapeHTML(item.clothing || item.notes || "No description")}</small>
                </td>
                <td>
                  ${escapeHTML(item.location)}<br>
                  <small>${escapeHTML(formatDateTime(item.foundDateTime))}</small>
                </td>
                <td>
                  ${escapeHTML(item.citizenName || "Citizen")}<br>
                  <small>${escapeHTML(item.reporterPhone || "—")}</small>
                </td>
                <td>
                  ${statusBadge(item.status)}
                  ${item.matchedCaseId ? `<br><small>Linked: <button class="text-btn" onclick="showPoliceCase('${escapeHTML(item.matchedCaseId)}')">${escapeHTML(item.matchedCaseId)}</button></small>` : ""}
                  ${item.verifiedPublic ? "<br><small>Public summary enabled</small>" : ""}
                </td>
                <td>
                  <div class="case-update-controls">
                    <input id="found-officer-${escapeHTML(item.reportId)}" value="${escapeHTML(item.assignedOfficer?.name || "")}" maxlength="100" placeholder="Handling officer name" aria-label="Handling officer name for ${escapeHTML(item.reportId)}">
                    <select id="found-status-${escapeHTML(item.reportId)}">
                      ${FOUND_STATUSES.map(status => `<option value="${escapeHTML(status)}" ${item.status === status ? "selected" : ""}>${escapeHTML(status)}</option>`).join("")}
                    </select>
                    <label class="inline-check">
                      <input type="checkbox" id="found-public-${escapeHTML(item.reportId)}" ${item.verifiedPublic ? "checked" : ""}>
                      Publish safe summary to search
                    </label>
                    <textarea id="found-remarks-${escapeHTML(item.reportId)}" rows="2" maxlength="2000" placeholder="Police remarks">${escapeHTML(item.policeRemarks || "")}</textarea>
                    <div style="display:flex;gap:6px">
                      <button class="btn btn-primary" style="flex:1" onclick="saveFoundStatus('${escapeHTML(item.reportId)}', this)">Save</button>
                      ${item.status !== "Matched to case" && item.status !== "Resolved"
                        ? `<button class="btn btn-outline" style="flex:1" onclick="openLinkFoundModal('${escapeHTML(item.reportId)}')">Link case</button>`
                        : ""}
                    </div>
                  </div>
                </td>
              </tr>
            `;
          }).join("")}
        </tbody>
      </table>
    </div>
  `;
}

function renderMatchCards(matches) {
  if (!matches.length) {
    return '<div class="empty-state">No automated candidate matches above the confidence threshold right now.</div>';
  }
  return matches.map(match => {
    const mPhoto = safePhotoSrc(match.missingPhoto);
    const fPhoto = safePhotoSrc(match.foundPhoto);
    const decisionBadge = statusBadge(
      match.reviewDecision === "accepted"
        ? "Officer Reviewed: Accepted"
        : match.reviewDecision === "rejected"
          ? "Rejected"
          : match.reviewDecision === "under_review"
            ? "Under review"
            : "Pending Human Review"
    );
    return `
      <div class="match-card">
        <div style="flex:1 1 340px">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <span class="match-score-pill ${match.score >= 60 ? "match-score-high" : "match-score-medium"}">${match.score}% composite</span>
            ${match.visualComparable ? `<span class="reason-chip">Visual signal: ${match.visualScore}%</span>` : ""}
            ${decisionBadge}
            <strong>${escapeHTML(match.caseId)} (${escapeHTML(match.personName)}) ↔ ${escapeHTML(match.reportId)}</strong>
          </div>
          <p class="muted" style="margin:6px 0 0;font-size:12px">
            Missing: Age ${escapeHTML(match.missingAge)} · ${escapeHTML(match.missingLocation)} |
            Found: Age ~${escapeHTML(match.foundAge ?? "?")} · ${escapeHTML(match.foundLocation)}
          </p>
          <p class="muted" style="margin:4px 0 0;font-size:11.5px">${escapeHTML(match.limitations || "AI scores require explicit police human verification and never change case status.")}</p>
          ${(mPhoto || fPhoto) ? `
            <div class="match-photo-compare">
              ${mPhoto ? `<figure><img src="${mPhoto}" alt="Missing photo"><figcaption>Missing</figcaption></figure>` : ""}
              ${fPhoto ? `<figure><img src="${fPhoto}" alt="Found photo"><figcaption>Found</figcaption></figure>` : ""}
            </div>
          ` : ""}
          <div class="match-reasons">
            ${match.reasons.map(reason => `<span class="reason-chip">${escapeHTML(reason)}</span>`).join("")}
          </div>
          <div id="ai-vision-out-${escapeHTML(match.caseId)}-${escapeHTML(match.reportId)}" class="muted" style="font-size:12px;margin-top:6px"></div>
        </div>
        <div class="case-update-controls" style="min-width:220px">
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn btn-outline btn-small" type="button" onclick="showPoliceCase('${escapeHTML(match.caseId)}')">Inspect case</button>
            <button class="btn btn-secondary btn-small" type="button" onclick="runAiPhotoCompare('${escapeHTML(match.caseId)}', '${escapeHTML(match.reportId)}', this)">AI Vision Check</button>
          </div>
          <input id="match-note-${escapeHTML(match.caseId)}-${escapeHTML(match.reportId)}" value="${escapeHTML(match.reviewNotes || "")}" maxlength="250" placeholder="Officer review note">
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn btn-primary btn-small" type="button" onclick="submitMatchReview('${escapeHTML(match.caseId)}', '${escapeHTML(match.reportId)}', 'accepted', this)">Accept Review</button>
            <button class="btn btn-outline btn-small" type="button" onclick="submitMatchReview('${escapeHTML(match.caseId)}', '${escapeHTML(match.reportId)}', 'under_review', this)">Hold</button>
            <button class="btn btn-danger btn-small" type="button" onclick="submitMatchReview('${escapeHTML(match.caseId)}', '${escapeHTML(match.reportId)}', 'rejected', this)">Reject</button>
          </div>
          <button class="btn btn-outline btn-small" type="button" onclick="openLinkFoundModal('${escapeHTML(match.reportId)}', '${escapeHTML(match.caseId)}')">Official Case Link…</button>
        </div>
      </div>
    `;
  }).join("");
}

async function runAiPhotoCompare(caseId, reportId, button) {
  setButtonBusy(button, true, "Analyzing...");
  try {
    const { analysis } = await apiPost("/api/police/matches/analyze", { caseId, reportId });
    const out = $(`ai-vision-out-${caseId}-${reportId}`);
    if (out) {
      out.innerHTML = `<strong>Visual Similarity (${analysis.visualScore}%, ${escapeHTML(analysis.method)}):</strong> ${escapeHTML(analysis.aiSummary)}<br><em>${escapeHTML(analysis.limitations)}</em>`;
    }
    showToast(`Visual comparison complete (${analysis.visualScore}% signal).`);
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
}

async function submitMatchReview(caseId, reportId, decision, button) {
  const notes = $(`match-note-${caseId}-${reportId}`)?.value.trim() || "";
  setButtonBusy(button, true, "Saving...");
  try {
    await apiPost("/api/police/matches/review", { caseId, reportId, decision, notes });
    showToast(`Match review recorded (${decision}). Case status unchanged until official verification.`);
    await renderPoliceTable();
    if (activePoliceCaseRecord && activePoliceCaseRecord.caseId === caseId) {
      await showPoliceCase(caseId);
    }
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
}

function renderTipsTable(tips) {
  if (!tips.length) {
    return '<div class="empty-state">No public sighting tips submitted yet.</div>';
  }
  return `
    <div class="table-wrap" style="margin-top:14px">
      <table>
        <thead>
          <tr>
            <th>Tip / Case</th>
            <th>Sighting</th>
            <th>Details &amp; source</th>
            <th>Status</th>
            <th>Police review</th>
          </tr>
        </thead>
        <tbody>
          ${tips.map(tip => `
            <tr>
              <td>
                <strong>${escapeHTML(tip.tipId)}</strong><br>
                <button class="text-btn" onclick="showPoliceCase('${escapeHTML(tip.caseId)}')">${escapeHTML(tip.caseId)}</button><br>
                <small>${escapeHTML(tip.personName)}</small>
              </td>
              <td>
                ${escapeHTML(tip.sightingLocation)}<br>
                <small>${escapeHTML(formatDateTime(tip.sightingDateTime))}</small>
              </td>
              <td>
                ${escapeHTML(tip.description)}<br>
                <small>Source: ${escapeHTML(tip.reporterName || "Anonymous")}${tip.reporterContact ? ` · ${escapeHTML(tip.reporterContact)}` : ""}${tip.district ? ` · District: ${escapeHTML(tip.district)}` : ""}</small>
                ${safePhotoSrc(tip.photo) ? `<br><img class="upload-preview" style="max-width:86px;max-height:86px;margin-top:6px" src="${safePhotoSrc(tip.photo)}" alt="Tip attachment (police only)">` : ""}
              </td>
              <td>${statusBadge(tip.status)}</td>
              <td>
                <div class="case-update-controls">
                  <select id="tip-status-${escapeHTML(tip.tipId)}">
                    ${TIP_STATUSES.map(status => `<option value="${escapeHTML(status)}" ${tip.status === status ? "selected" : ""}>${escapeHTML(status)}</option>`).join("")}
                  </select>
                  <textarea id="tip-notes-${escapeHTML(tip.tipId)}" rows="2" maxlength="2000" placeholder="Officer review notes">${escapeHTML(tip.policeNotes || "")}</textarea>
                  <button class="btn btn-primary" onclick="saveTipStatus('${escapeHTML(tip.tipId)}', this)">Save tip review</button>
                </div>
              </td>
            </tr>
          `).join("")}
        </tbody>
      </table>
    </div>
  `;
}

async function renderPoliceTable() {
  if (!isLawEnforcementUser(currentUser)) return;
  const container = $("policeTable");
  if (!isSpUser(currentUser) && ["approvals", "spRequests", "archived"].includes(policeTab)) {
    policeTab = "missing";
  }
  const targetTab = policeTab;
  const seq = ++policeTableRenderSeq;

  if (targetTab === "analytics") {
    await renderPoliceAnalyticsTab(seq);
    return;
  }

  if (targetTab === "closed") {
    await renderClosedCasesTab();
    return;
  }

  if (targetTab === "archived") {
    await renderArchivedCasesTab();
    return;
  }

  if (targetTab === "spRequests") {
    await renderSpRequestsTab();
    return;
  }

  if (policeTab === "found") {
    try {
      const { reports } = await apiGet("/api/found-reports");
      if (seq !== policeTableRenderSeq || policeTab !== targetTab) return;
      container.innerHTML = `
        <div class="dashboard-panel police-subpanel">
          <div class="section-heading" style="margin-bottom:14px">
            <div>
              <span class="eyebrow">PUBLIC SUBMISSIONS</span>
              <h2>Found-Person Reports</h2>
              <p class="muted" style="margin:6px 0 0;font-size:13.5px">Review found-person leads, cross-link potential matches, and verify identity before updating cases.</p>
            </div>
          </div>
          ${renderFoundReportsTable(reports)}
        </div>
      `;
    } catch (error) {
      if (seq !== policeTableRenderSeq || policeTab !== targetTab) return;
      container.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
    }
    return;
  }

  if (policeTab === "matches") {
    try {
      const [{ matches }, { tips }] = await Promise.all([
        apiGet("/api/police/matches"),
        apiGet("/api/tips")
      ]);
      container.innerHTML = `
        <div class="dashboard-panel police-subpanel">
          <div class="section-heading" style="margin-bottom:10px">
            <div><span class="eyebrow">CANDIDATE MATCHING</span><h2>Suggested Found-to-Missing Matches</h2></div>
          </div>
          ${renderMatchCards(matches)}
        </div>
        <div class="dashboard-panel police-subpanel">
          <div class="section-heading" style="margin-bottom:10px">
            <div><span class="eyebrow">COMMUNITY LEADS</span><h2>Public Sighting Tips</h2></div>
          </div>
          ${renderTipsTable(tips)}
        </div>
      `;
    } catch (error) {
      container.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
    }
    return;
  }

  if (policeTab === "approvals") {
    await renderOfficerApprovalsTab();
    return;
  }

  if (policeTab === "manageOfficers") {
    await renderSpOfficerManagementTab();
    return;
  }

  if (policeTab === "security") {
    if (typeof FindHopeAuth !== "undefined") {
      await FindHopeAuth.renderAccountSecurityPanel("policeTable");
    }
    return;
  }

  if (policeTab === "map") {
    await renderPoliceMapTab();
    return;
  }

  if (policeTab === "tasks") {
    await renderPoliceTasksTab();
    return;
  }

  if (policeTab === "intelligence") {
    if (window.FindHopeIntel) {
      await window.FindHopeIntel.renderPoliceIntelligenceTab();
    }
    return;
  }

  if (policeTab === "referrals") {
    await renderPoliceReferralsTab();
    return;
  }

  if (policeTab === "disasters") {
    await renderPoliceDisastersTab();
    return;
  }

  if (policeTab === "duplicates") {
    await renderDuplicateChecksTab();
    return;
  }

  if (policeTab === "notifications") {
    await renderPoliceNotificationsTab();
    return;
  }

  if (policeTab === "audit") {
    await renderAuditLogTab();
    return;
  }

  try {
    const { cases } = await apiGet("/api/cases?excludeClosed=1");
    if (seq !== policeTableRenderSeq || policeTab !== targetTab) return;
    rememberPoliceCases(cases);
    container.innerHTML = `
      ${spFirstLoginBannerHtml()}
      <div class="dashboard-panel police-subpanel">
        <div class="section-heading" style="margin-bottom:14px">
          <div>
            <span class="eyebrow">ACTIVE &amp; PENDING QUEUE</span>
            <h2>Missing-Person Reports</h2>
            <p class="muted" style="margin:6px 0 0;font-size:13.5px">Verify submitted reports, update investigation progress, and assign investigating officers.</p>
          </div>
          <div class="case-action-row">
            <a class="btn btn-outline btn-small" href="/api/police/export" download="findhope-cases-export.csv">Export Active CSV</a>
          </div>
        </div>
        ${policeCaseTable(cases, true, true, "missing")}
      </div>
    `;
  } catch (error) {
    if (seq !== policeTableRenderSeq || policeTab !== targetTab) return;
    container.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

async function renderClosedCasesTab() {
  const container = $("policeTable");
  if (!container) return;
  container.innerHTML = `
    ${spFirstLoginBannerHtml()}
    <div class="dashboard-panel police-subpanel">
      <div class="section-heading" style="margin-bottom:14px">
        <div>
          <span class="eyebrow">POLICE CASE ARCHIVE</span>
          <h2>Closed Cases</h2>
          <p class="muted" style="margin:6px 0 0;font-size:13.5px">Cases closed after official police review are removed from Manage Cases and preserved here.</p>
        </div>
      </div>
      <div class="case-manager-search" style="margin:0 0 16px">
        <input id="closedCaseQuery" placeholder="Search Case ID, missing person, location, or officer">
        <select id="closedCaseOfficer">
          <option value="">All assigned officers</option>
        </select>
        <select id="closedCaseSort">
          <option value="newest">Newest closed first</option>
          <option value="oldest">Oldest closed first</option>
        </select>
        <button class="btn btn-primary" type="button" onclick="searchClosedCases()">Filter closed</button>
      </div>
      <div id="closedCaseResults"><div class="empty-state">Loading closed cases…</div></div>
    </div>
  `;
  $("closedCaseQuery")?.addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      searchClosedCases();
    }
  });
  $("closedCaseOfficer")?.addEventListener("change", searchClosedCases);
  $("closedCaseSort")?.addEventListener("change", searchClosedCases);
  await searchClosedCases();
}

async function searchClosedCases() {
  const query = $("closedCaseQuery")?.value.trim() || "";
  const officer = $("closedCaseOfficer")?.value || "";
  const sort = $("closedCaseSort")?.value || "newest";
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (officer) params.set("officer", officer);
  if (sort) params.set("sort", sort);
  try {
    const { cases } = await apiGet(`/api/police/closed-cases?${params.toString()}`);
    rememberPoliceCases(cases);
    const officerSelect = $("closedCaseOfficer");
    if (officerSelect && !officer && !query) {
      const uniqueOfficers = [...new Set(cases.map(item => item.assignedOfficer?.name).filter(Boolean))].sort((a, b) => a.localeCompare(b));
      officerSelect.innerHTML = `<option value="">All assigned officers</option>${uniqueOfficers.map(name => `<option value="${escapeHTML(name)}">${escapeHTML(name)}</option>`).join("")}`;
    }
    if ($("closedCaseResults")) {
      $("closedCaseResults").innerHTML = policeClosedCasesTable(cases);
    }
  } catch (error) {
    if ($("closedCaseResults")) {
      $("closedCaseResults").innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
    }
  }
}

let officerRegFilterStatus = "all";
let officerRegSearchQuery = "";
const officerRegCache = new Map();

async function setOfficerRegFilter(status) {
  officerRegFilterStatus = status || "all";
  await renderOfficerApprovalsTab();
}

async function applyOfficerRegSearch() {
  officerRegSearchQuery = $("officerRegQuery")?.value.trim() || "";
  await renderOfficerApprovalsTab();
}

function openOfficerDetailsModal(officerId) {
  const item = officerRegCache.get(officerId);
  if (!item || !isSpUser(currentUser)) return;
  const body = $("officerDetailsModalBody");
  if (!body) return;
  if ($("officerDetailsModalTitle")) {
    $("officerDetailsModalTitle").textContent = "Police Registration Request Details";
  }
  const canApprove = item.accountApprovalStatus !== "approved" || !item.active;
  const canReject = item.accountApprovalStatus !== "rejected" || item.active;
  body.innerHTML = `
    <div style="margin-bottom:12px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px">
      <strong>${escapeHTML(item.name)} (${escapeHTML(item.policeId)})</strong>
      ${statusBadge(item.statusLabel || "Pending Approval")}
    </div>
    <div class="detail-grid">
      <div class="detail-field"><small>Full Name</small><strong>${escapeHTML(item.name)}</strong></div>
      <div class="detail-field"><small>Official Police ID</small><strong>${escapeHTML(item.policeId)}</strong></div>
      <div class="detail-field"><small>Designation</small><strong>${escapeHTML(item.designation || "Police Officer")}</strong></div>
      <div class="detail-field"><small>Police Station</small><strong>${escapeHTML(item.station)}</strong></div>
      <div class="detail-field"><small>Official Email</small><strong>${escapeHTML(item.email)}</strong></div>
      <div class="detail-field"><small>Mobile Number</small><strong>${escapeHTML(item.phone || "Not provided")}</strong></div>
      <div class="detail-field"><small>Account Status</small><strong>${escapeHTML(item.statusLabel || "Pending Approval")} (${item.active ? "Active" : "Inactive"})</strong></div>
      <div class="detail-field"><small>Registration Date</small><strong>${escapeHTML(formatDateTime(item.createdAt))}</strong></div>
      ${item.approvedAt ? `<div class="detail-field"><small>Approval Date</small><strong>${escapeHTML(formatDateTime(item.approvedAt))}</strong></div>` : ""}
      ${item.approvedBySpId ? `<div class="detail-field"><small>Reviewed By SP ID</small><strong>${escapeHTML(item.approvedBySpId)}</strong></div>` : ""}
      ${item.rejectedAt ? `<div class="detail-field"><small>Rejection Date</small><strong>${escapeHTML(formatDateTime(item.rejectedAt))}</strong></div>` : ""}
      ${item.rejectionReason ? `<div class="detail-field" style="grid-column:1 / -1"><small>Rejection Reason</small><strong>${escapeHTML(item.rejectionReason)}</strong></div>` : ""}
    </div>
    <div class="modal-actions" style="margin-top:16px">
      <button class="btn btn-outline" type="button" onclick="closeModal('officerDetailsModal')">Close</button>
      ${canReject ? `<button class="btn btn-danger" type="button" onclick="closeModal('officerDetailsModal');openRejectOfficerModal('${escapeHTML(item.id)}')">Reject</button>` : ""}
      ${canApprove ? `<button class="btn btn-primary" type="button" onclick="closeModal('officerDetailsModal');decideOfficerApproval('${escapeHTML(item.id)}', 'approve', this)">Approve</button>` : ""}
    </div>
  `;
  openModal("officerDetailsModal");
}

function openRejectOfficerModal(officerId) {
  const item = officerRegCache.get(officerId);
  if (!isSpUser(currentUser)) return;
  $("rejectOfficerId").value = officerId;
  $("rejectOfficerSummary").innerHTML = item
    ? `<strong>Reject registration for ${escapeHTML(item.name)}?</strong><br>Police ID: <strong>${escapeHTML(item.policeId)}</strong> · ${escapeHTML(item.designation || "Police Officer")} · ${escapeHTML(item.station)}`
    : `<strong>Reject police officer registration request?</strong>`;
  $("rejectOfficerReason").value = item?.rejectionReason || "";
  openModal("rejectOfficerModal");
  setTimeout(() => $("rejectOfficerReason")?.focus(), 40);
}

async function renderOfficerApprovalsTab() {
  const container = $("policeTable");
  if (!container) return;
  if (!isSpUser(currentUser)) {
    container.innerHTML = `<div class="empty-state">Access restricted to Superintendent of Police (SP).</div>`;
    return;
  }
  try {
    const params = new URLSearchParams();
    if (officerRegFilterStatus && officerRegFilterStatus !== "all") {
      params.set("status", officerRegFilterStatus);
    }
    if (officerRegSearchQuery) {
      params.set("q", officerRegSearchQuery);
    }
    const qs = params.toString();
    const { registrations, counts } = await apiGet(`/api/police/registrations${qs ? `?${qs}` : ""}`);
    const summary = counts || {
      all: registrations.length,
      pendingApproval: registrations.filter(r => r.accountApprovalStatus === "pending_approval" || r.accountApprovalStatus === "pending_verification").length,
      approved: registrations.filter(r => r.accountApprovalStatus === "approved").length,
      rejected: registrations.filter(r => r.accountApprovalStatus === "rejected").length
    };
    const { registrations: allCached } = (!qs ? { registrations } : await apiGet("/api/police/registrations").catch(() => ({ registrations })));
    officerRegCache.clear();
    for (const r of (allCached || registrations || [])) {
      officerRegCache.set(r.id, r);
    }
    container.innerHTML = `
      ${spFirstLoginBannerHtml()}
      <div class="dashboard-panel police-subpanel">
        <div class="section-heading" style="margin-bottom:14px">
          <div>
            <span class="eyebrow">SUPERINTENDENT OF POLICE GOVERNANCE</span>
            <h2>Police Registration Requests</h2>
            <p class="muted" style="margin:6px 0 0;font-size:13.5px">Verify Official Police IDs, designations, and station assignments before approving or rejecting Police Officer registrations.</p>
          </div>
        </div>
        <div class="citizen-subtabs" style="margin:0 0 12px" role="tablist" aria-label="Filter registration requests by status">
          <button class="role-option ${officerRegFilterStatus === "all" ? "selected" : ""}" type="button" onclick="setOfficerRegFilter('all')">All (${summary.all})</button>
          <button class="role-option ${officerRegFilterStatus === "pending_approval" ? "selected" : ""}" type="button" onclick="setOfficerRegFilter('pending_approval')">Pending Approval (${summary.pendingApproval})</button>
          <button class="role-option ${officerRegFilterStatus === "approved" ? "selected" : ""}" type="button" onclick="setOfficerRegFilter('approved')">Approved (${summary.approved})</button>
          <button class="role-option ${officerRegFilterStatus === "rejected" ? "selected" : ""}" type="button" onclick="setOfficerRegFilter('rejected')">Rejected (${summary.rejected})</button>
        </div>
        <div class="case-manager-search" style="margin:0 0 16px">
          <input id="officerRegQuery" value="${escapeHTML(officerRegSearchQuery)}" placeholder="Search by officer name, Police ID, designation, station, email, or mobile">
          <button class="btn btn-primary" type="button" onclick="applyOfficerRegSearch()">Search</button>
          ${officerRegSearchQuery ? `<button class="btn btn-outline" type="button" onclick="$('officerRegQuery').value='';applyOfficerRegSearch()">Clear</button>` : ""}
        </div>
        ${registrations.length ? `
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Officer Name &amp; Police ID</th>
                  <th>Designation &amp; Station</th>
                  <th>Contacts &amp; Dates</th>
                  <th>Status &amp; Review</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                ${registrations.map(item => `
                  <tr>
                    <td>
                      <strong>${escapeHTML(item.name)}</strong><br>
                      <small>${escapeHTML(item.policeId)}</small>
                    </td>
                    <td>
                      <strong>${escapeHTML(item.designation || "Police Officer")}</strong><br>
                      <small>${escapeHTML(item.station)}</small>
                    </td>
                    <td>
                      <small>${escapeHTML(item.email)}</small><br>
                      <small>${escapeHTML(item.phone || "No mobile")}</small><br>
                      <small class="muted">Registered: ${escapeHTML(formatDateTime(item.createdAt))}</small>
                    </td>
                    <td>
                      ${statusBadge(item.statusLabel || "Pending Approval")}
                      <br><small class="muted">${item.active ? "Active account" : "Inactive"}</small>
                      ${item.approvedAt && item.accountApprovalStatus === "approved" ? `<br><small class="muted">Approved ${escapeHTML(formatDateTime(item.approvedAt))}${item.approvedBySpId ? ` by ${escapeHTML(item.approvedBySpId)}` : ""}</small>` : ""}
                      ${item.accountApprovalStatus === "rejected" && item.rejectionReason ? `<br><small class="muted">Reason: ${escapeHTML(item.rejectionReason)}</small>` : ""}
                    </td>
                    <td>
                      <div class="case-action-row">
                        <button class="btn btn-outline btn-small" type="button" onclick="openOfficerDetailsModal('${escapeHTML(item.id)}')">View Details</button>
                        ${item.accountApprovalStatus !== "approved" || !item.active ? `<button class="btn btn-primary btn-small" type="button" onclick="decideOfficerApproval('${escapeHTML(item.id)}', 'approve', this)">Approve</button>` : ""}
                        ${item.accountApprovalStatus !== "rejected" || item.active ? `<button class="btn btn-danger btn-small" type="button" onclick="openRejectOfficerModal('${escapeHTML(item.id)}')">Reject</button>` : ""}
                      </div>
                    </td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty-state">${officerRegSearchQuery || officerRegFilterStatus !== "all" ? "No police registration requests match this filter." : "No police officer registration requests submitted yet."}</div>`}
      </div>
    `;
    $("officerRegQuery")?.addEventListener("keydown", event => {
      if (event.key === "Enter") {
        event.preventDefault();
        applyOfficerRegSearch();
      }
    });
  } catch (error) {
    container.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

async function decideOfficerApproval(officerId, decision, button, rejectionReason = "") {
  setButtonBusy(button, true, decision === "approve" ? "Approving..." : "Rejecting...");
  try {
    await apiPost(`/api/police/approvals/${encodeURIComponent(officerId)}/decision`, {
      decision,
      rejectionReason
    });
    showToast(decision === "approve"
      ? "Police officer account approved, activated, and notified."
      : "Police registration request rejected.");
    await renderOfficerApprovalsTab();
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
}

let spOfficerFilterStatus = "all";
let spOfficerSearchQuery = "";
const spOfficerCache = new Map();

async function setSpOfficerFilter(status) {
  spOfficerFilterStatus = status || "all";
  await renderSpOfficerManagementTab();
}

async function applySpOfficerSearch() {
  spOfficerSearchQuery = $("spOfficerSearchQuery")?.value.trim() || "";
  await renderSpOfficerManagementTab();
}

function openEditOfficerModal(officerId) {
  const item = spOfficerCache.get(officerId);
  if (!item || !isSpUser(currentUser)) return;
  if (item.accountApprovalStatus === "removed") {
    showToast("Removed officers cannot be edited. They must submit a new registration request.");
    return;
  }
  $("editOfficerId").value = item.id;
  $("editOfficerSummary").innerHTML = `Editing <strong>${escapeHTML(item.name)}</strong> · Status: ${escapeHTML(item.statusLabel)} · Handled Cases: <strong>${item.handledCasesCount || 0}</strong>`;
  $("editOfficerName").value = item.name || "";
  $("editOfficerPoliceId").value = item.policeId || "";
  $("editOfficerDesignation").value = item.designation || "Police Officer";
  $("editOfficerStation").value = item.station || "";
  $("editOfficerEmail").value = item.email || "";
  $("editOfficerPhone").value = item.phone || "";
  openModal("editOfficerModal");
  setTimeout(() => $("editOfficerName")?.focus(), 40);
}

function openDeactivatePoliceIdModal(officerId) {
  const item = spOfficerCache.get(officerId);
  if (!item || !isSpUser(currentUser)) return;
  $("deactivateIdOfficerId").value = item.id;
  $("deactivateIdSummary").innerHTML = `<strong>Deactivate Official Police ID ${escapeHTML(item.policeId)}?</strong><br>${escapeHTML(item.name)} (${escapeHTML(item.designation)}) · ${escapeHTML(item.station)}`;
  $("deactivateIdReason").value = "";
  openModal("deactivatePoliceIdModal");
  setTimeout(() => $("deactivateIdReason")?.focus(), 40);
}

function openRemoveOfficerModal(officerId) {
  const item = spOfficerCache.get(officerId);
  if (!item || !isSpUser(currentUser)) return;
  $("removeOfficerId").value = item.id;
  $("removeOfficerSummary").innerHTML = `<strong>Remove Police Account for ${escapeHTML(item.name)} (${escapeHTML(item.policeId)})?</strong><br>${escapeHTML(item.designation)} · ${escapeHTML(item.station)} · Handled Cases Preserved: <strong>${item.handledCasesCount || 0}</strong>`;
  $("removeOfficerReason").value = "";
  if ($("removeOfficerConfirm")) $("removeOfficerConfirm").checked = false;
  openModal("removeOfficerModal");
  setTimeout(() => $("removeOfficerReason")?.focus(), 40);
}

async function openSpOfficerHistoryModal(officerId) {
  if (!isSpUser(currentUser)) return;
  try {
    const { officer, idHistory } = await apiGet(`/api/sp/officers/${encodeURIComponent(officerId)}`);
    const body = $("officerDetailsModalBody");
    if (!body) return;
    $("officerDetailsModalTitle").textContent = "Officer Credentials & Police ID History";
    body.innerHTML = `
      <div style="margin-bottom:12px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px">
        <strong>${escapeHTML(officer.name)} (${escapeHTML(officer.policeId)})</strong>
        ${statusBadge(officer.statusLabel || "Pending Approval")}
      </div>
      <div class="detail-grid">
        <div class="detail-field"><small>Designation</small><strong>${escapeHTML(officer.designation)}</strong></div>
        <div class="detail-field"><small>Police Station</small><strong>${escapeHTML(officer.station)}</strong></div>
        <div class="detail-field"><small>Official Email</small><strong>${escapeHTML(officer.email)}</strong></div>
        <div class="detail-field"><small>Mobile Number</small><strong>${escapeHTML(officer.phone || "Not set")}</strong></div>
        <div class="detail-field"><small>Registration Date</small><strong>${escapeHTML(formatDateTime(officer.createdAt))}</strong></div>
        <div class="detail-field"><small>Approval Date</small><strong>${officer.approvedAt ? escapeHTML(formatDateTime(officer.approvedAt)) : "Not approved"}</strong></div>
        <div class="detail-field"><small>Handled Cases Preserved</small><strong>${officer.handledCasesCount || 0}</strong></div>
        <div class="detail-field"><small>Active Sessions</small><strong>${officer.activeSessionsCount || 0}</strong></div>
        ${officer.removedAt ? `<div class="detail-field"><small>Removed At / By SP</small><strong>${escapeHTML(formatDateTime(officer.removedAt))}${officer.removedBySpId ? ` by ${escapeHTML(officer.removedBySpId)}` : ""}</strong></div>` : ""}
        ${officer.removalReason ? `<div class="detail-field" style="grid-column:1 / -1"><small>Removal / Deactivation Reason</small><strong>${escapeHTML(officer.removalReason)}</strong></div>` : ""}
      </div>
      <div style="margin-top:16px">
        <h4 style="margin:0 0 8px">Police ID Assignment History</h4>
        ${(idHistory || []).length ? `
          <div class="table-wrap">
            <table>
              <thead><tr><th>Police ID</th><th>Status</th><th>Assigned</th><th>Ended / SP</th><th>Notes</th></tr></thead>
              <tbody>
                ${idHistory.map(h => `
                  <tr>
                    <td><strong>${escapeHTML(h.policeId)}</strong></td>
                    <td>${statusBadge(h.status)}</td>
                    <td><small>${escapeHTML(formatDateTime(h.assignedAt))}</small></td>
                    <td><small>${h.endedAt ? escapeHTML(formatDateTime(h.endedAt)) : "Current"}${h.deactivatedBySpId ? ` · ${escapeHTML(h.deactivatedBySpId)}` : h.assignedBySpId ? ` · Approved by ${escapeHTML(h.assignedBySpId)}` : ""}</small></td>
                    <td><small>${escapeHTML(h.reason || "—")}</small></td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty-state">No historical Police ID changes recorded.</div>`}
      </div>
      <div class="modal-actions" style="margin-top:16px">
        <button class="btn btn-outline" type="button" onclick="closeModal('officerDetailsModal')">Close</button>
      </div>
    `;
    openModal("officerDetailsModal");
  } catch (error) {
    showToast(error.message);
  }
}

async function renderSpOfficerManagementTab() {
  const container = $("policeTable");
  if (!container) return;
  if (!isSpUser(currentUser)) {
    container.innerHTML = `<div class="empty-state">Access restricted to Superintendent of Police (SP).</div>`;
    return;
  }
  try {
    const params = new URLSearchParams();
    if (spOfficerFilterStatus && spOfficerFilterStatus !== "all") {
      params.set("status", spOfficerFilterStatus);
    }
    if (spOfficerSearchQuery) {
      params.set("q", spOfficerSearchQuery);
    }
    const qs = params.toString();
    const { officers, idHistory, counts } = await apiGet(`/api/sp/officers${qs ? `?${qs}` : ""}`);
    const summary = counts || { all: officers.length, active: 0, pending: 0, rejected: 0, removed: 0 };
    const { officers: allCached } = (!qs ? { officers } : await apiGet("/api/sp/officers").catch(() => ({ officers })));
    spOfficerCache.clear();
    for (const o of (allCached || officers || [])) {
      spOfficerCache.set(o.id, o);
    }
    container.innerHTML = `
      ${spFirstLoginBannerHtml()}
      <div class="dashboard-panel police-subpanel">
        <div class="section-heading" style="margin-bottom:14px">
          <div>
            <span class="eyebrow">SP GOVERNANCE &amp; CREDENTIAL CONTROL</span>
            <h2>Police Officer Management</h2>
            <p class="muted" style="margin:6px 0 0;font-size:13.5px">Manage registered police officers, edit station/designation/contact details, manage Official Police IDs, or remove officer login credentials while preserving all historical case records.</p>
          </div>
        </div>
        <div class="citizen-subtabs" style="margin:0 0 12px" role="tablist" aria-label="Filter police officers by account status">
          <button class="role-option ${spOfficerFilterStatus === "all" ? "selected" : ""}" type="button" onclick="setSpOfficerFilter('all')">All (${summary.all})</button>
          <button class="role-option ${spOfficerFilterStatus === "active" ? "selected" : ""}" type="button" onclick="setSpOfficerFilter('active')">Active (${summary.active})</button>
          <button class="role-option ${spOfficerFilterStatus === "pending" ? "selected" : ""}" type="button" onclick="setSpOfficerFilter('pending')">Pending Approval (${summary.pending})</button>
          <button class="role-option ${spOfficerFilterStatus === "rejected" ? "selected" : ""}" type="button" onclick="setSpOfficerFilter('rejected')">Rejected (${summary.rejected})</button>
          <button class="role-option ${spOfficerFilterStatus === "removed" ? "selected" : ""}" type="button" onclick="setSpOfficerFilter('removed')">Removed (${summary.removed})</button>
        </div>
        <div class="case-manager-search" style="margin:0 0 16px">
          <input id="spOfficerSearchQuery" value="${escapeHTML(spOfficerSearchQuery)}" placeholder="Search by officer name, Police ID, or police station">
          <button class="btn btn-primary" type="button" onclick="applySpOfficerSearch()">Search</button>
          ${spOfficerSearchQuery ? `<button class="btn btn-outline" type="button" onclick="$('spOfficerSearchQuery').value='';applySpOfficerSearch()">Clear</button>` : ""}
        </div>
        ${officers.length ? `
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Officer Name</th>
                  <th>Official Police ID</th>
                  <th>Designation</th>
                  <th>Police Station</th>
                  <th>Official Email</th>
                  <th>Mobile Number</th>
                  <th>Account Status</th>
                  <th>Registration Date</th>
                  <th>Approval Date</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                ${officers.map(item => {
                  const isRemoved = item.accountApprovalStatus === "removed";
                  const isIdDeactivated = item.policeIdStatus === "deactivated";
                  return `
                    <tr>
                      <td>
                        <strong>${escapeHTML(item.name)}</strong>
                        ${item.handledCasesCount ? `<br><small class="muted">${item.handledCasesCount} case(s)</small>` : ""}
                      </td>
                      <td>
                        <strong>${escapeHTML(item.policeId)}</strong>
                        ${isIdDeactivated ? `<br><small class="muted">ID Deactivated</small>` : ""}
                      </td>
                      <td>${escapeHTML(item.designation || "Police Officer")}</td>
                      <td>${escapeHTML(item.station)}</td>
                      <td><small>${escapeHTML(item.email)}</small></td>
                      <td><small>${escapeHTML(item.phone || "Not set")}</small></td>
                      <td>
                        ${statusBadge(item.statusLabel)}
                        ${item.removedAt ? `<br><small class="muted">Removed ${escapeHTML(formatDateTime(item.removedAt))}${item.removedBySpId ? ` by ${escapeHTML(item.removedBySpId)}` : ""}</small>` : ""}
                        ${!item.removedAt && item.policeIdDeactivatedAt ? `<br><small class="muted">ID deactivated ${escapeHTML(formatDateTime(item.policeIdDeactivatedAt))}</small>` : ""}
                      </td>
                      <td><small>${escapeHTML(formatDateTime(item.createdAt))}</small></td>
                      <td><small>${item.approvedAt ? escapeHTML(formatDateTime(item.approvedAt)) : "—"}</small></td>
                      <td>
                        <div class="case-action-row">
                          <button class="btn btn-outline btn-small" type="button" onclick="openSpOfficerHistoryModal('${escapeHTML(item.id)}')">History</button>
                          ${!isRemoved ? `<button class="btn btn-secondary btn-small" type="button" onclick="openEditOfficerModal('${escapeHTML(item.id)}')">Edit Officer</button>` : ""}
                          ${!isRemoved && !isIdDeactivated ? `<button class="btn btn-outline btn-small" type="button" onclick="openDeactivatePoliceIdModal('${escapeHTML(item.id)}')">Deactivate Police ID</button>` : ""}
                          ${!isRemoved ? `<button class="btn btn-danger btn-small" type="button" onclick="openRemoveOfficerModal('${escapeHTML(item.id)}')">Remove Police Account</button>` : `<span class="muted"><small>Credentials Removed</small></span>`}
                        </div>
                      </td>
                    </tr>
                  `;
                }).join("")}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty-state">${spOfficerSearchQuery || spOfficerFilterStatus !== "all" ? "No police officers match the selected status or search criteria." : "No police officer accounts found in the database."}</div>`}
      </div>
      <div class="dashboard-panel police-subpanel" style="margin-top:18px">
        <div class="section-heading" style="margin-bottom:12px">
          <div>
            <span class="eyebrow">CREDENTIAL AUDIT TRAIL</span>
            <h3>Historical Police ID Assignments</h3>
            <p class="muted" style="margin:4px 0 0;font-size:13px">Permanent ledger of Official Police IDs issued, superseded, deactivated, or removed. Historical IDs cannot be transferred to another officer.</p>
          </div>
        </div>
        ${(idHistory || []).length ? `
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Official Police ID</th>
                  <th>Officer Name &amp; Email</th>
                  <th>Station &amp; Designation</th>
                  <th>Status</th>
                  <th>Assigned</th>
                  <th>Ended / Actioned By</th>
                  <th>Notes</th>
                </tr>
              </thead>
              <tbody>
                ${idHistory.map(h => `
                  <tr>
                    <td><strong>${escapeHTML(h.policeId)}</strong></td>
                    <td><strong>${escapeHTML(h.officerName)}</strong><br><small>${escapeHTML(h.officerEmail)}</small></td>
                    <td>${escapeHTML(h.designation || "Police Officer")}<br><small>${escapeHTML(h.station)}</small></td>
                    <td>${statusBadge(h.status)}</td>
                    <td><small>${escapeHTML(formatDateTime(h.assignedAt))}</small></td>
                    <td><small>${h.endedAt ? escapeHTML(formatDateTime(h.endedAt)) : "Active / Current"}${h.deactivatedBySpId ? `<br>SP: ${escapeHTML(h.deactivatedBySpId)}` : h.assignedBySpId ? `<br>SP: ${escapeHTML(h.assignedBySpId)}` : ""}</small></td>
                    <td><small>${escapeHTML(h.reason || "—")}</small></td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty-state">No Official Police ID assignment history recorded yet.</div>`}
      </div>
    `;
    $("spOfficerSearchQuery")?.addEventListener("keydown", event => {
      if (event.key === "Enter") {
        event.preventDefault();
        applySpOfficerSearch();
      }
    });
  } catch (error) {
    container.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

async function renderArchivedCasesTab() {
  const container = $("policeTable");
  if (!container) return;
  if (!isSpUser(currentUser)) {
    container.innerHTML = `<div class="empty-state">Archived cases are accessible exclusively to the Superintendent of Police.</div>`;
    return;
  }
  container.innerHTML = `
    ${spFirstLoginBannerHtml()}
    <div class="dashboard-panel police-subpanel">
      <div class="section-heading" style="margin-bottom:14px">
        <div>
          <span class="eyebrow">SP JURISDICTION ARCHIVE</span>
          <h2>Archived Cases</h2>
          <p class="muted" style="margin:6px 0 0;font-size:13.5px">Closed cases archived by the Superintendent of Police are hidden from ordinary Police Officers and preserved with full audit records here.</p>
        </div>
      </div>
      <div class="case-manager-search" style="margin:0 0 16px">
        <input id="archivedCaseQuery" placeholder="Search Case ID, missing person, location, or officer">
        <select id="archivedCaseSort">
          <option value="newest">Newest first</option>
          <option value="oldest">Oldest first</option>
        </select>
        <button class="btn btn-primary" type="button" onclick="searchArchivedCases()">Filter archived</button>
      </div>
      <div id="archivedCaseResults"><div class="empty-state">Loading archived cases…</div></div>
    </div>
  `;
  $("archivedCaseQuery")?.addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      searchArchivedCases();
    }
  });
  $("archivedCaseSort")?.addEventListener("change", searchArchivedCases);
  await searchArchivedCases();
}

async function searchArchivedCases() {
  const query = $("archivedCaseQuery")?.value.trim() || "";
  const sort = $("archivedCaseSort")?.value || "newest";
  const params = new URLSearchParams({ sort });
  if (query) params.set("q", query);
  try {
    const { cases } = await apiGet(`/api/sp/archived-cases?${params.toString()}`);
    if ($("archivedCaseResults")) {
      $("archivedCaseResults").innerHTML = policeArchivedCasesTable(cases);
    }
  } catch (error) {
    if ($("archivedCaseResults")) {
      $("archivedCaseResults").innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
    }
  }
}

async function openArchiveCaseModal(caseId) {
  if (!isSpUser(currentUser)) return;
  let caseRecord = policeCaseCache.get(caseId) || (activePoliceCaseRecord?.caseId === caseId ? activePoliceCaseRecord : null);
  if (!caseRecord) {
    try {
      const result = await apiGet(`/api/cases/${encodeURIComponent(caseId)}`);
      caseRecord = result.case;
      if (caseRecord) policeCaseCache.set(caseId, caseRecord);
    } catch (error) {
      showToast(error.message);
      return;
    }
  }
  if (!caseRecord) return;
  $("archiveCaseId").value = caseRecord.caseId;
  $("archiveCaseSummary").innerHTML = `
    <strong>Archive closed case ${escapeHTML(caseRecord.caseId)}?</strong><br>
    ${escapeHTML(caseRecord.personName)} (Age ${escapeHTML(caseRecord.age)}) · Station: ${escapeHTML(caseRecord.assignedStation || "Unassigned")}
  `;
  $("archiveCaseRemarks").value = "";
  openModal("archiveCaseModal");
  setTimeout(() => $("archiveCaseRemarks")?.focus(), 40);
}

async function restoreArchivedCaseUi(caseId, button) {
  if (!isSpUser(currentUser)) return;
  setButtonBusy(button, true, "Restoring...");
  try {
    const result = await apiPost(`/api/sp/cases/${encodeURIComponent(caseId)}/restore`, {
      remarks: "Restored to active Closed Cases view by SP"
    });
    if (result.case) policeCaseCache.set(caseId, result.case);
    showToast(`Case ${caseId} restored to Closed Cases.`);
    await searchArchivedCases();
    if (activePoliceCaseRecord?.caseId === caseId) {
      await showPoliceCase(caseId);
    }
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
}

async function renderSpRequestsTab() {
  const container = $("policeTable");
  if (!container) return;
  if (!isSpUser(currentUser)) {
    container.innerHTML = `<div class="empty-state">Access restricted to Superintendent of Police (SP).</div>`;
    return;
  }
  try {
    const { requests, history } = await apiGet("/api/sp/requests");
    container.innerHTML = `
      ${spFirstLoginBannerHtml()}
      <div class="dashboard-panel police-subpanel">
        <div class="section-heading" style="margin-bottom:14px">
          <div>
            <span class="eyebrow">SUPERINTENDENT OF POLICE COMMAND REVIEW</span>
            <h2>SP Requests &amp; Applications</h2>
            <p class="muted" style="margin:6px 0 0;font-size:13.5px">Review verification documents and approve or reject applications for new Superintendent of Police accounts.</p>
          </div>
        </div>
        ${(requests || []).length ? `
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Request / SP ID</th>
                  <th>Applicant &amp; Station</th>
                  <th>Verification Document</th>
                  <th>Status</th>
                  <th>SP Decision</th>
                </tr>
              </thead>
              <tbody>
                ${requests.map(req => `
                  <tr>
                    <td>
                      <strong>${escapeHTML(req.requestCode)}</strong><br>
                      <small>${escapeHTML(req.spId)} · ${escapeHTML(req.designation)}</small>
                    </td>
                    <td>
                      <strong>${escapeHTML(req.name)}</strong><br>
                      <small>${escapeHTML(req.station)} · ${escapeHTML(req.email)} · ${escapeHTML(req.phone)}</small>
                      ${(req.verificationNotes || req.notes) ? `<br><small class="muted">${escapeHTML(req.verificationNotes || req.notes)}</small>` : ""}
                    </td>
                    <td>
                      ${req.hasDocument ? `
                        <button class="btn btn-outline btn-small" type="button" onclick="previewSpDocument('${escapeHTML(req.id)}', '${escapeHTML(req.verificationDocName || req.documentFilename || "document")}', '${escapeHTML(req.verificationDocMime || req.documentMimeType || "")}')">View Document</button>
                        <br><small class="muted">${escapeHTML(req.verificationDocName || req.documentFilename || "Verification file")}</small>
                      ` : '<span class="muted">None attached</span>'}
                    </td>
                    <td>
                      ${statusBadge(req.status)}
                      ${(req.reviewedBySpName || req.decidedBySpName) ? `<br><small class="muted">By ${escapeHTML(req.reviewedBySpName || req.decidedBySpName)} · ${escapeHTML(formatDateTime(req.reviewedAt || req.decidedAt))}</small>` : ""}
                      ${(req.reviewNotes || req.decisionRemarks) ? `<br><small class="muted">${escapeHTML(req.reviewNotes || req.decisionRemarks)}</small>` : ""}
                    </td>
                    <td>
                      ${req.status === "pending_approval" ? `
                        <div class="case-update-controls">
                          <input id="sp-req-notes-${escapeHTML(req.id)}" maxlength="300" placeholder="Decision remarks (optional)">
                          <div class="case-action-row">
                            <button class="btn btn-primary btn-small" type="button" onclick="decideSpRequestUi('${escapeHTML(req.id)}', 'approve', this)">Approve &amp; Activate</button>
                            <button class="btn btn-danger btn-small" type="button" onclick="decideSpRequestUi('${escapeHTML(req.id)}', 'reject', this)">Reject</button>
                          </div>
                        </div>
                      ` : `<small class="muted">${req.status === "approved" ? "Activated in SP Roster" : "Application Rejected"}</small>`}
                    </td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        ` : '<div class="empty-state">No new SP account applications submitted yet.</div>'}
      </div>
      <div class="dashboard-panel police-subpanel">
        <div class="section-heading" style="margin-bottom:12px">
          <div>
            <span class="eyebrow">AUDIT TRAIL</span>
            <h2>SP Approval History (${(history || []).length})</h2>
          </div>
        </div>
        ${(history || []).length ? `
          <div class="table-wrap">
            <table>
              <thead><tr><th>Date &amp; Time</th><th>Request / SP ID</th><th>Applicant</th><th>Action</th><th>Decided By</th><th>Remarks</th></tr></thead>
              <tbody>
                ${history.map(h => `
                  <tr>
                    <td><small>${escapeHTML(formatDateTime(h.createdAt))}</small></td>
                    <td><strong>${escapeHTML(h.requestCode)}</strong><br><small>${escapeHTML(h.applicantSpId || h.spId || "")}</small></td>
                    <td>${escapeHTML(h.applicantName)}</td>
                    <td>${statusBadge(h.decision || h.action)}</td>
                    <td>${escapeHTML(h.approvedBySpName || h.approvedBySpCode || h.actorSpName || h.actorSpId || "SP")}</td>
                    <td><small>${escapeHTML(h.notes || h.remarks || "—")}</small></td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        ` : '<div class="empty-state">No SP approval decisions logged yet.</div>'}
      </div>
    `;
  } catch (error) {
    container.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

function previewSpDocument(requestId, filename, mimeType) {
  const url = `/api/sp/requests/${encodeURIComponent(requestId)}/document`;
  $("spDocModalTitle").textContent = `Verification Document · ${filename || "Attachment"}`;
  if (String(mimeType || "").toLowerCase().includes("pdf")) {
    $("spDocPreviewBody").innerHTML = `
      <p style="margin-bottom:8px"><a class="btn btn-outline btn-small" href="${url}" target="_blank" rel="noopener">Open / Download PDF</a></p>
      <iframe class="sp-doc-frame" src="${url}" title="SP Verification Document"></iframe>
    `;
  } else {
    $("spDocPreviewBody").innerHTML = `
      <p style="margin-bottom:8px"><a class="btn btn-outline btn-small" href="${url}" download="${escapeHTML(filename || "verification")}">Download Image</a></p>
      <img class="sp-doc-preview" src="${url}" alt="SP Verification Document">
    `;
  }
  openModal("spDocPreviewModal");
}

async function decideSpRequestUi(requestId, decision, button) {
  const notes = $(`sp-req-notes-${requestId}`)?.value.trim() || "";
  setButtonBusy(button, true, decision === "approve" ? "Approving..." : "Rejecting...");
  try {
    await apiPost(`/api/sp/requests/${encodeURIComponent(requestId)}/decision`, { decision, notes });
    showToast(decision === "approve" ? "SP application approved and activated." : "SP application rejected.");
    await renderSpRequestsTab();
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
}

async function searchPoliceCases(page = policeManagePage) {
  policeManagePage = Math.max(1, Number(page) || 1);
  const query = $("policeCaseQuery")?.value.trim() || "";
  const status = $("policeCaseStatus")?.value || "";
  const dateFrom = $("policeDateFrom")?.value.trim() || "";
  const dateTo = $("policeDateTo")?.value.trim() || "";
  const sort = $("policeCaseSort")?.value || "newest";
  const parameters = new URLSearchParams();
  parameters.set("excludeClosed", "1");
  parameters.set("sort", sort);
  if (query) parameters.set("q", query);
  if (status) parameters.set("status", status);
  try {
    const { cases } = await apiGet(`/api/cases?${parameters.toString()}`);
    const dateFiltered = cases.filter(item => {
      const day = String(item.lastSeenDate || item.createdAt || "").slice(0, 10);
      if (dateFrom && day && day < dateFrom) return false;
      if (dateTo && day && day > dateTo) return false;
      return true;
    });
    rememberPoliceCases(dateFiltered);
    const totalPages = Math.max(1, Math.ceil(dateFiltered.length / POLICE_MANAGE_PAGE_SIZE));
    if (policeManagePage > totalPages) policeManagePage = totalPages;
    const start = (policeManagePage - 1) * POLICE_MANAGE_PAGE_SIZE;
    const slice = dateFiltered.slice(start, start + POLICE_MANAGE_PAGE_SIZE);
    if ($("policeCaseResults")) $("policeCaseResults").innerHTML = policeCaseTable(slice, true, true, "manage");
    if ($("policeManagePagination")) {
      $("policeManagePagination").innerHTML = dateFiltered.length > POLICE_MANAGE_PAGE_SIZE
        ? `
          <span class="muted">Showing ${start + 1}–${Math.min(start + POLICE_MANAGE_PAGE_SIZE, dateFiltered.length)} of ${dateFiltered.length} cases</span>
          <div class="case-action-row">
            <button class="btn btn-outline btn-small" type="button" ${policeManagePage <= 1 ? "disabled" : ""} onclick="searchPoliceCases(${policeManagePage - 1})">Previous</button>
            <small>Page ${policeManagePage} / ${totalPages}</small>
            <button class="btn btn-outline btn-small" type="button" ${policeManagePage >= totalPages ? "disabled" : ""} onclick="searchPoliceCases(${policeManagePage + 1})">Next</button>
          </div>
        `
        : "";
    }
  } catch (error) {
    if ($("policeCaseResults")) $("policeCaseResults").innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

async function renderPoliceMapTab() {
  const container = $("policeTable");
  if (!container) return;
  container.innerHTML = `
    <div class="dashboard-panel police-subpanel">
      <div class="section-heading" style="margin-bottom:12px">
        <div>
          <span class="eyebrow">GEO-SPATIAL POLICE VIEW</span>
          <h2>Station Live Map &amp; Sightings</h2>
          <p class="muted" style="margin:4px 0 0;font-size:13px">Authorized officers view exact coordinates of station missing cases, open found reports, and sighting leads.</p>
        </div>
      </div>
      <div class="case-manager-search" style="margin:0 0 14px">
        <input id="policeMapDistrict" placeholder="Filter by district">
        <input id="policeMapCity" placeholder="Filter by city">
        <button class="btn btn-primary" type="button" onclick="loadPoliceMapMarkers()">Update Map</button>
      </div>
      <div id="policeMapContainer"></div>
    </div>
  `;
  await loadPoliceMapMarkers();
}

async function loadPoliceMapMarkers() {
  const params = new URLSearchParams();
  const dist = $("policeMapDistrict")?.value.trim() || "";
  const city = $("policeMapCity")?.value.trim() || "";
  if (dist) params.set("district", dist);
  if (city) params.set("city", city);
  try {
    const data = await apiGet(`/api/police/map-sightings?${params.toString()}`);
    const combined = [
      ...(data.cases || []).map(c => ({ ...c, markerType: "missing" })),
      ...(data.foundReports || []).map(f => ({ ...f, markerType: "found" })),
      ...(data.tips || []).map(t => ({ ...t, markerType: "tip" }))
    ];
    window.FindHopeMap?.renderInteractiveMap("policeMapContainer", combined, {
      showPoliceLegend: true,
      onSelectCase: caseId => showPoliceCase(caseId)
    });
  } catch (error) {
    if ($("policeMapContainer")) $("policeMapContainer").innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

async function renderDuplicateChecksTab() {
  const container = $("policeTable");
  if (!container) return;
  try {
    const { duplicates } = await apiGet("/api/police/duplicates");
    container.innerHTML = `
      <div class="dashboard-panel police-subpanel">
        <div class="section-heading" style="margin-bottom:12px">
          <div>
            <span class="eyebrow">DUPLICATE REPORT DETECTION</span>
            <h2>Potential Duplicate Cases</h2>
            <p class="muted" style="margin:4px 0 0;font-size:13px">Cases flagged by name, age, location, and date overlap. Duplicate reviews never auto-merge or delete database records.</p>
          </div>
        </div>
        ${duplicates.length ? duplicates.map(d => `
          <div class="match-card">
            <div style="flex:1 1 320px">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <span class="match-score-pill ${d.similarityScore >= 75 ? "match-score-high" : "match-score-medium"}">${d.similarityScore}% overlap</span>
                ${statusBadge(d.decision)}
                <strong>${escapeHTML(d.primaryCaseId)} (${escapeHTML(d.primaryPersonName)}) ↔ ${escapeHTML(d.candidateCaseId)} (${escapeHTML(d.candidatePersonName)})</strong>
              </div>
              <p class="muted" style="margin:6px 0 0;font-size:12.5px">
                ${escapeHTML(d.primaryLocation)} (${escapeHTML(d.primaryDate)}) vs ${escapeHTML(d.candidateLocation)} (${escapeHTML(d.candidateDate)})
              </p>
              <div class="match-reasons">${d.reasons.map(r => `<span class="reason-chip">${escapeHTML(r)}</span>`).join("")}</div>
            </div>
            <div class="case-update-controls" style="min-width:220px">
              <input id="dup-note-${escapeHTML(d.primaryCaseId)}-${escapeHTML(d.candidateCaseId)}" value="${escapeHTML(d.notes || "")}" maxlength="250" placeholder="Audit review note">
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button class="btn btn-outline btn-small" type="button" onclick="showPoliceCase('${escapeHTML(d.primaryCaseId)}')">View ${escapeHTML(d.primaryCaseId)}</button>
                <button class="btn btn-primary btn-small" type="button" onclick="submitDuplicateReview('${escapeHTML(d.primaryCaseId)}', '${escapeHTML(d.candidateCaseId)}', 'confirmed_duplicate', this)">Confirm Duplicate</button>
                <button class="btn btn-outline btn-small" type="button" onclick="submitDuplicateReview('${escapeHTML(d.primaryCaseId)}', '${escapeHTML(d.candidateCaseId)}', 'dismissed', this)">Dismiss</button>
              </div>
            </div>
          </div>
        `).join("") : '<div class="empty-state">No potential duplicate missing-person cases detected in your station records.</div>'}
      </div>
    `;
  } catch (error) {
    container.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

async function submitDuplicateReview(primaryCaseId, candidateCaseId, decision, button) {
  const notes = $(`dup-note-${primaryCaseId}-${candidateCaseId}`)?.value.trim() || "";
  setButtonBusy(button, true, "Saving...");
  try {
    await apiPost("/api/police/duplicates/review", { primaryCaseId, candidateCaseId, decision, notes });
    showToast(`Duplicate pair decision recorded (${decision}). Both case records preserved.`);
    await renderDuplicateChecksTab();
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
}

async function renderPoliceNotificationsTab() {
  const container = $("policeTable");
  if (!container) return;
  try {
    const { notifications } = await apiGet("/api/notifications");
    container.innerHTML = `
      <div class="dashboard-panel police-subpanel">
        <div class="notification-heading">
          <div>
            <span class="eyebrow">SMART STATION DISPATCH</span>
            <h2 style="margin:4px 0 0">Police Alerts Center</h2>
          </div>
          <button class="btn btn-outline btn-small" type="button" onclick="markPoliceNotificationsRead()">Mark All Read</button>
        </div>
        ${notifications.length ? notifications.map(n => `
          <button class="notification-card ${n.readAt ? "read" : "unread"}" type="button" onclick="${n.caseId ? `showPoliceCase('${escapeHTML(n.caseId)}')` : ""}">
            <strong>${escapeHTML(n.caseId || n.status)} · ${escapeHTML(n.category || "alert")}</strong>
            <span>${escapeHTML(n.message)}</span>
            <time>${escapeHTML(formatDateTime(n.createdAt))}</time>
          </button>
        `).join("") : '<div class="empty-state">No station notifications right now.</div>'}
      </div>
    `;
  } catch (error) {
    container.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

async function markPoliceNotificationsRead() {
  try {
    await apiPost("/api/notifications/read");
    await renderPoliceNotificationsTab();
    showToast("Police alerts marked as read.");
  } catch (error) {
    showToast(error.message);
  }
}

async function renderAuditLogTab() {
  $("policeTable").innerHTML = `
    <div class="dashboard-panel" style="padding:18px">
      <div class="case-manager-search" style="margin:0 0 16px">
        <input id="auditSearchQuery" placeholder="Search Case ID, Report ID, officer, or details">
        <select id="auditActionFilter">
          <option value="">All audit actions</option>
          <option value="case.created">case.created</option>
          <option value="case.viewed">case.viewed</option>
          <option value="case.verified">case.verified</option>
          <option value="case.status_updated">case.status_updated</option>
          <option value="case.officer_updated">case.officer_updated</option>
          <option value="evidence.uploaded">evidence.uploaded</option>
          <option value="evidence.downloaded">evidence.downloaded</option>
          <option value="evidence.reviewed">evidence.reviewed</option>
          <option value="match.reviewed">match.reviewed</option>
          <option value="match.analyzed">match.analyzed</option>
          <option value="duplicate.reviewed">duplicate.reviewed</option>
          <option value="case.tip_submitted">case.tip_submitted</option>
          <option value="case.tip_updated">case.tip_updated</option>
          <option value="found_report.created">found_report.created</option>
          <option value="found_report.status_updated">found_report.status_updated</option>
          <option value="found_report.matched">found_report.matched</option>
          <option value="auth.failed_access">auth.failed_access</option>
          <option value="auth.password_changed">auth.password_changed</option>
          <option value="auth.password_reset_requested">auth.password_reset_requested</option>
          <option value="auth.password_reset">auth.password_reset</option>
        </select>
        <button class="btn btn-primary" onclick="searchAuditLogs()">Filter logs</button>
      </div>
      <div id="auditLogResults"><div class="empty-state">Loading audit history…</div></div>
    </div>
  `;
  await searchAuditLogs();
}

async function searchAuditLogs() {
  const query = $("auditSearchQuery")?.value.trim() || "";
  const action = $("auditActionFilter")?.value || "";
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (action) params.set("action", action);
  try {
    const { entries } = await apiGet(`/api/audit-log?${params.toString()}`);
    const target = $("auditLogResults");
    if (!target) return;
    if (!entries.length) {
      target.innerHTML = '<div class="empty-state">No audit records match your filter.</div>';
      return;
    }
    target.innerHTML = `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Actor</th>
              <th>Action</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            ${entries.map(entry => {
              const detailChips = Object.entries(entry.details || {})
                .filter(([, value]) => value !== "" && value !== null && value !== undefined)
                .map(([key, value]) => `<span class="reason-chip"><strong>${escapeHTML(key)}:</strong> ${escapeHTML(typeof value === "object" ? JSON.stringify(value) : String(value))}</span>`)
                .join("");
              return `
                <tr>
                  <td><small>${escapeHTML(formatDateTime(entry.createdAt))}</small></td>
                  <td>${escapeHTML(entry.actorLabel)}</td>
                  <td>${statusBadge(entry.action)}</td>
                  <td><div class="audit-details">${detailChips || '<span class="muted">—</span>'}</div></td>
                </tr>
              `;
            }).join("")}
          </tbody>
        </table>
      </div>
    `;
  } catch (error) {
    if ($("auditLogResults")) {
      $("auditLogResults").innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
    }
  }
}

async function approveMissing(caseId, scope = activePoliceScope()) {
  try {
    const officerName = $(`${scope}-officer-name-${caseId}`)?.value.trim() || "";
    const station = $(`${scope}-officer-station-${caseId}`)?.value.trim() || "";
    await apiPost(`/api/cases/${encodeURIComponent(caseId)}/verify`, { officerName, station });
    showToast("Case verified, assigned, and published.");
    await refreshPoliceViews();
    renderSearch();
    renderHome();
  } catch (error) {
    showToast(error.message);
  }
}

async function saveCaseOfficer(caseId, button, source = "missing") {
  const nameInput = $(source === "detail" ? `detail-officer-name-${caseId}` : `${source}-officer-name-${caseId}`);
  const stationInput = $(source === "detail" ? `detail-officer-station-${caseId}` : `${source}-officer-station-${caseId}`);
  const officerName = nameInput?.value.trim() || "";
  const station = stationInput?.value.trim() || "";
  if (!officerName) {
    showToast("Enter the handling police officer's name.");
    nameInput?.focus();
    return;
  }
  setButtonBusy(button, true, "Saving...");
  try {
    await apiPost(`/api/cases/${encodeURIComponent(caseId)}/officer`, { officerName, station });
    showToast(`Handling officer for ${caseId} updated to ${officerName}.`);
    await refreshPoliceViews();
    if (activePoliceCaseRecord && activePoliceCaseRecord.caseId === caseId) {
      await showPoliceCase(caseId);
    }
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
}

async function openCloseCaseModal(caseId, scope = activePoliceScope()) {
  let caseRecord = policeCaseCache.get(caseId) || (activePoliceCaseRecord?.caseId === caseId ? activePoliceCaseRecord : null);
  if (!caseRecord) {
    try {
      const result = await apiGet(`/api/cases/${encodeURIComponent(caseId)}`);
      caseRecord = result.case;
      if (caseRecord) policeCaseCache.set(caseId, caseRecord);
    } catch (error) {
      showToast(error.message);
      return;
    }
  }
  if (!caseRecord) return;
  if (caseRecord.currentStatus !== "Person Found") {
    showToast("Change status to Person Found before closing this case.");
    return;
  }
  const closeForm = $("closeCaseForm");
  if (closeForm) closeForm.dataset.scope = scope;
  $("closeCaseId").value = caseRecord.caseId;
  $("closeCaseSummary").innerHTML = `
    <strong>Close case ${escapeHTML(caseRecord.caseId)}?</strong><br>
    ${escapeHTML(caseRecord.personName)} (Age ${escapeHTML(caseRecord.age)}) · Last seen: ${escapeHTML(caseRecord.location)}<br>
    <small>Assigned officer: ${escapeHTML(caseRecord.assignedOfficer?.name || "Assigned Officer")}${caseRecord.assignedStation ? ` · ${escapeHTML(caseRecord.assignedStation)}` : ""}</small>
  `;
  const existingRemarks = $(`${scope}-remarks-${caseId}`)?.value.trim() || "";
  $("closeCaseRemarks").value = existingRemarks;
  openModal("closeCaseModal");
  setTimeout(() => $("closeCaseRemarks")?.focus(), 40);
}

async function updateCaseStatus(caseId, button, scope = activePoliceScope()) {
  const statusEl = $(`${scope}-status-${caseId}`);
  const remarksEl = $(`${scope}-remarks-${caseId}`);
  const status = statusEl?.value || "";
  const remarks = remarksEl?.value.trim() || "";
  const officerName = $(`${scope}-officer-name-${caseId}`)?.value.trim() || "";
  const station = $(`${scope}-officer-station-${caseId}`)?.value.trim() || "";
  if (status === "Case Closed") {
    await openCloseCaseModal(caseId, scope);
    return;
  }
  setButtonBusy(button, true, "Saving...");
  try {
    const result = await apiPost(`/api/cases/${encodeURIComponent(caseId)}/status`, { status, remarks, officerName, station });
    if (result.case) policeCaseCache.set(caseId, result.case);
    showToast(status === "Person Found"
      ? "Person Found recorded. Case remains active for police review until explicitly closed."
      : "Case status and police update saved.");
    await refreshPoliceViews();
    if (activePoliceCaseRecord && activePoliceCaseRecord.caseId === caseId) {
      await showPoliceCase(caseId);
    }
    renderHome();
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
}

async function saveFoundStatus(reportId, button) {
  const status = $(`found-status-${reportId}`).value;
  const officerName = $(`found-officer-${reportId}`)?.value.trim() || "";
  const verifiedPublic = $(`found-public-${reportId}`).checked;
  const policeRemarks = $(`found-remarks-${reportId}`).value.trim();
  setButtonBusy(button, true, "Saving...");
  try {
    await apiPost(`/api/found-reports/${encodeURIComponent(reportId)}/status`, {
      status,
      officerName,
      verifiedPublic,
      policeRemarks
    });
    showToast(`Found report ${reportId} updated.`);
    await renderPolice();
    renderHome();
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
}

async function saveTipStatus(tipId, button) {
  const status = $(`tip-status-${tipId}`).value;
  const policeNotes = $(`tip-notes-${tipId}`).value.trim();
  setButtonBusy(button, true, "Saving...");
  try {
    await apiPost(`/api/tips/${encodeURIComponent(tipId)}/status`, { status, policeNotes });
    showToast(`Sighting tip ${tipId} updated.`);
    await refreshPoliceViews();
    if (activePoliceCaseRecord) await showPoliceCase(activePoliceCaseRecord.caseId);
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
}

function openLinkFoundModal(reportId, preselectedCaseId = "") {
  $("linkFoundReportId").value = reportId;
  $("linkFoundReportLabel").textContent = `Linking found-person report ${reportId} to an active missing-person case.`;
  $("linkCaseId").value = preselectedCaseId;
  $("linkRemarks").value = "";
  $("linkMarkPersonFound").checked = false;
  openModal("linkFoundModal");
}

function renderPoliceCaseDetails(caseRecord, targetId = activePoliceTimelineId()) {
  activePoliceCaseRecord = caseRecord;
  if (caseRecord?.caseId) policeCaseCache.set(caseRecord.caseId, caseRecord);
  renderCaseTimeline(caseRecord, targetId);
  const target = $(targetId);
  const field = (label, value) => `<div class="detail-field"><small>${escapeHTML(label)}</small><strong>${value === "" || value === null || value === undefined ? "Not provided" : escapeHTML(value)}</strong></div>`;
  const section = (title, fields) => `<section class="case-report-section"><h4>${title}</h4><div class="detail-grid">${fields.map(([label, value]) => field(label, value)).join("")}</div></section>`;
  const safePhoto = safePhotoSrc(caseRecord.photo);
  const closureSection = caseRecord.currentStatus === "Case Closed"
    ? section("Case Closure Archive Details", [
      ["Case ID", caseRecord.caseId],
      ["Case status", caseRecord.currentStatus],
      ["Report date", formatDateTime(caseRecord.createdAt)],
      ["Closure date", formatDateTime(caseRecord.closedAt || caseRecord.updatedAt)],
      ["Assigned officer", caseRecord.assignedOfficer ? `${caseRecord.assignedOfficer.name}${caseRecord.assignedOfficer.policeId ? ` (${caseRecord.assignedOfficer.policeId})` : ""}` : "Not assigned"],
      ["Assigned police station", caseRecord.assignedStation],
      ["Closure remarks", caseRecord.currentRemarks]
    ])
    : "";

  const tipsSection = `
    <section class="case-report-section">
      <h4>Submitted Sighting Tips (${(caseRecord.tips || []).length})</h4>
      ${(caseRecord.tips && caseRecord.tips.length)
        ? renderTipsTable(caseRecord.tips)
        : '<p class="muted" style="margin-top:10px;font-size:13px">No public sighting tips submitted for this case yet.</p>'}
    </section>
  `;

  const evidenceList = Array.isArray(caseRecord.evidence) ? caseRecord.evidence : [];
  const evidenceSection = `
    <section class="case-report-section">
      <h4>Secure Evidence Locker (${evidenceList.length})</h4>
      ${evidenceList.length ? evidenceList.map(ev => `
        <div class="evidence-row" style="margin-top:8px">
          <div>
            <strong>${escapeHTML(ev.evidenceId)} · ${escapeHTML(ev.originalFilename)}</strong>
            <small class="muted" style="display:block">${escapeHTML(ev.category)} · ${Math.max(1, Math.round(ev.fileSize / 1024))} KB · SHA256: ${escapeHTML(ev.sha256.slice(0, 12))}…</small>
            ${ev.notes ? `<small style="display:block">${escapeHTML(ev.notes)}</small>` : ""}
            ${ev.reviewNotes ? `<small class="status-badge status-person-found" style="margin-top:4px">Officer review (${escapeHTML(ev.reviewedBy)}): ${escapeHTML(ev.reviewNotes)}</small>` : ""}
          </div>
          <div class="case-action-row">
            <a class="btn btn-outline btn-small" href="/api/cases/${encodeURIComponent(caseRecord.caseId)}/evidence/${encodeURIComponent(ev.evidenceId)}" download="${escapeHTML(ev.originalFilename)}">Download</a>
            <button class="btn btn-secondary btn-small" type="button" onclick="reviewEvidenceUi('${escapeHTML(caseRecord.caseId)}', '${escapeHTML(ev.evidenceId)}')">Add Review Note</button>
          </div>
        </div>
      `).join("") : '<p class="muted" style="font-size:13px">No evidence files attached yet.</p>'}
      ${caseRecord.currentStatus !== "Case Closed" ? `
        <form onsubmit="return uploadPoliceEvidenceUi(event, '${escapeHTML(caseRecord.caseId)}')" style="margin-top:12px">
          <div class="form-grid">
            <label>Category<select id="pol-ev-cat-${escapeHTML(caseRecord.caseId)}"><option value="cctv_still">CCTV Still</option><option value="witness_statement">Witness Statement</option><option value="supporting_document">Police Supporting Document</option><option value="id_proof">Identity Verification</option></select></label>
            <label>Evidence file (JPG/PNG/PDF/TXT, max 5 MB)<input type="file" id="pol-ev-file-${escapeHTML(caseRecord.caseId)}" accept="image/jpeg,image/png,image/webp,application/pdf,text/plain" required></label>
          </div>
          <label>Police evidence notes<input id="pol-ev-notes-${escapeHTML(caseRecord.caseId)}" maxlength="300" placeholder="Enter chain-of-custody or examination notes"></label>
          <button class="btn btn-primary btn-small" type="submit">Upload Police Evidence</button>
        </form>
      ` : ""}
    </section>
  `;

  const matchesSection = caseRecord.currentStatus === "Case Closed"
    ? ""
    : `
      <section class="case-report-section">
        <h4>Candidate Found-Person Matches (${(caseRecord.candidateMatches || []).length})</h4>
        ${(caseRecord.candidateMatches && caseRecord.candidateMatches.length)
          ? renderMatchCards(caseRecord.candidateMatches)
          : '<p class="muted" style="margin-top:10px;font-size:13px">No open found-person reports currently match this case.</p>'}
      </section>
    `;

  const details = `
    <section class="case-report-details">
      <div class="detail-header">
        <div>
          <span class="eyebrow">AUTHORIZED POLICE CASE RECORD</span>
          <h3 style="margin:6px 0 0">${escapeHTML(caseRecord.caseId)} · Full submitted report</h3>
        </div>
        <div class="case-action-row">
          ${caseRecord.currentStatus === "Person Found" ? `<button class="btn btn-danger btn-small" type="button" onclick="openCloseCaseModal('${escapeHTML(caseRecord.caseId)}')">Close Case</button>` : ""}
          ${caseRecord.currentStatus === "Case Closed" && isSpUser(currentUser) && !caseRecord.isArchived ? `<button class="btn btn-danger btn-small" type="button" onclick="openArchiveCaseModal('${escapeHTML(caseRecord.caseId)}')">Archive Case</button>` : ""}
          ${caseRecord.currentStatus === "Case Closed" && isSpUser(currentUser) && caseRecord.isArchived ? `<button class="btn btn-secondary btn-small" type="button" onclick="restoreArchivedCaseUi('${escapeHTML(caseRecord.caseId)}', this)">Restore Case</button>` : ""}
          <button class="btn btn-outline btn-small" type="button" onclick="openMissingPoster(activePoliceCaseRecord)">Print Missing Poster</button>
          <button class="btn btn-secondary btn-small" type="button" onclick="runPoliceInvestigationAiUi('${escapeHTML(caseRecord.caseId)}', this)">🤖 AI Copilot Brief</button>
          <button class="btn btn-outline btn-small" type="button" onclick="FindHopeIntel?.analyzeCaseSightingsUi('${escapeHTML(caseRecord.caseId)}', this)">🔍 Analyze Sightings</button>
          <button class="btn btn-outline btn-small" type="button" onclick="FindHopeIntel?.checkCaseQualityUi('${escapeHTML(caseRecord.caseId)}', this)">✓ Quality Check</button>
          <button class="btn btn-primary btn-small" type="button" onclick="FindHopeIntel?.openReportStudioForCase('${escapeHTML(caseRecord.caseId)}')">📝 AI Report Studio</button>
        </div>
      </div>
      <div id="pol-ai-brief-slot-${escapeHTML(caseRecord.caseId)}" class="hidden" style="margin-bottom:14px"></div>
      <div id="pol-risk-slot-${escapeHTML(caseRecord.caseId)}" class="case-report-section" style="margin-bottom:14px"><small class="muted">Loading risk &amp; repeat-history assessment…</small></div>
      ${safePhoto ? `<img class="detail-photo" src="${safePhoto}" alt="Photograph submitted with the missing-person report">` : ""}
      ${closureSection}
      ${section("Person's information", [
        ["Full name", caseRecord.personName],
        ["Age", caseRecord.age],
        ["Gender", caseRecord.gender],
        ["Approximate height (cm)", caseRecord.height],
        ["Approximate weight (kg)", caseRecord.weight],
        ["Build / physical appearance", caseRecord.build],
        ["Identification marks", caseRecord.identificationMarks],
        ["Languages spoken", caseRecord.languages]
      ])}
      ${section("Last-seen information", [
        ["Date last seen", caseRecord.lastSeenDate],
        ["Approximate time", caseRecord.lastSeenTime],
        ["Last-seen location / address", caseRecord.location],
        ["Clothing worn", caseRecord.clothing],
        ["Other belongings", caseRecord.belongings],
        ["Additional circumstances", caseRecord.circumstances]
      ])}
      ${section("Complainant / police information", [
        ["Complainant name", caseRecord.reporterName],
        ["Relationship to person", caseRecord.reporterRelation],
        ["Contact phone", caseRecord.reporterPhone],
        ["Contact email", caseRecord.reporterEmail],
        ["Police station contacted", caseRecord.policeStationContacted],
        ["Complaint / FIR / CSR number", caseRecord.complaintReference],
        ["Other information for police", caseRecord.policeNotes]
      ])}
        <section class="case-report-section">
          <h4>Handling Police Officer</h4>
          <div class="detail-grid" style="align-items:end">
            <label style="margin:0">Handling officer name *<input id="detail-officer-name-${escapeHTML(caseRecord.caseId)}" value="${escapeHTML(caseRecord.assignedOfficer?.name || "")}" maxlength="100" placeholder="Enter officer name"></label>
            <label style="margin:0">Assigned police station<input id="detail-officer-station-${escapeHTML(caseRecord.caseId)}" value="${escapeHTML(caseRecord.assignedStation || "")}" maxlength="120" placeholder="Enter police station"></label>
          </div>
          <button class="btn btn-primary btn-small" type="button" onclick="saveCaseOfficer('${escapeHTML(caseRecord.caseId)}', this, 'detail')">Save handling officer</button>
        </section>
      ${evidenceSection}
      ${matchesSection}
      ${tipsSection}
    </section>
  `;

  target.innerHTML = `${details}${target.innerHTML}`;
  target.scrollIntoView({ behavior: "smooth", block: "start" });
  loadPoliceCaseRisk(caseRecord.caseId);
}

async function loadPoliceCaseRisk(caseId) {
  try {
    const briefRes = await apiGet(`/api/police/cases/${encodeURIComponent(caseId)}/brief`).catch(() => null);
    const riskSlot = $(`pol-risk-slot-${caseId}`);
    if (riskSlot && briefRes?.brief) {
      const r = briefRes.brief.risk;
      const repeats = briefRes.brief.repeatHistory || [];
      riskSlot.innerHTML = `
        <div class="case-card-heading">
          <div>
            <h4 style="margin:0">AI-Assisted Risk Assessment &amp; Data Quality (${briefRes.brief.dataQuality.score}%)</h4>
            <small class="muted">${escapeHTML(r.explanation)}</small>
          </div>
          <span class="risk-badge risk-${escapeHTML(r.effectiveLevel.toLowerCase())}">${escapeHTML(r.effectiveLevel)} Risk (${r.riskScore}/100)</span>
        </div>
        ${repeats.length ? `<div class="notice warning-notice" style="margin-top:8px">Repeat Missing-Person History: ${repeats.map(rp => `${escapeHTML(rp.caseId)} (${escapeHTML(rp.status)})`).join(", ")}</div>` : ""}
        <div class="case-action-row" style="margin-top:8px;align-items:center">
          <select id="pol-risk-sel-${escapeHTML(caseId)}" style="width:auto;padding:5px 9px;font-size:12px">
            ${["Low", "Medium", "High", "Critical"].map(l => `<option ${r.effectiveLevel === l ? "selected" : ""}>${l}</option>`).join("")}
          </select>
          <input id="pol-risk-notes-${escapeHTML(caseId)}" value="${escapeHTML(r.overrideNotes || "")}" placeholder="Officer review / override justification" style="max-width:260px">
          <button class="btn btn-outline btn-small" type="button" onclick="overridePoliceRiskUi('${escapeHTML(caseId)}', this)">Save Human Review</button>
        </div>
      `;
    }
  } catch {}
}

async function overridePoliceRiskUi(caseId, button) {
  const riskLevel = $(`pol-risk-sel-${caseId}`)?.value || "";
  const overrideNotes = $(`pol-risk-notes-${caseId}`)?.value.trim() || "";
  if (!overrideNotes) {
    showToast("Enter brief officer justification notes when reviewing risk level.");
    return;
  }
  setButtonBusy(button, true, "Saving...");
  try {
    await apiPost(`/api/police/cases/${encodeURIComponent(caseId)}/risk/override`, { riskLevel, overrideNotes });
    showToast(`Risk level updated to ${riskLevel}.`);
    await loadPoliceCaseRisk(caseId);
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
}

async function runPoliceInvestigationAiUi(caseId, button) {
  const slot = $(`pol-ai-brief-slot-${caseId}`);
  setButtonBusy(button, true, "Generating...");
  try {
    const res = await apiPost(`/api/police/cases/${encodeURIComponent(caseId)}/ai-assistant`, {});
    const questions = res.brief?.suggestedQuestions || [];
    if (slot) {
      slot.classList.remove("hidden");
      slot.innerHTML = `
        <div class="dashboard-panel" style="padding:14px">
          <div class="case-card-heading">
            <strong>AI Investigation Copilot Brief</strong>
            <small class="muted">${res.aiUsed ? escapeHTML(res.model || "AI") : "Deterministic Structured DB Summary"}</small>
          </div>
          ${res.aiNotice ? `<small class="muted" style="display:block;margin-top:4px">${escapeHTML(res.aiNotice)}</small>` : ""}
          <pre style="white-space:pre-wrap;font-family:inherit;font-size:13px;margin:8px 0 0">${escapeHTML(res.summaryText)}</pre>
          ${questions.length ? `
            <div style="margin-top:10px;padding-top:8px;border-top:1px solid var(--border)">
              <strong style="font-size:12.5px">Suggested Questions Officers May Consider:</strong>
              <ul style="margin:4px 0 0;padding-left:18px;font-size:12.5px">
                ${questions.map(q => `<li>${escapeHTML(q)}</li>`).join("")}
              </ul>
            </div>
          ` : ""}
        </div>
      `;
    }
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
}

async function downloadStructuredReportUi(caseId) {
  try {
    const { report } = await apiGet(`/api/police/cases/${encodeURIComponent(caseId)}/report`);
    const blob = new Blob([report.markdown], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `findhope-investigation-report-${caseId}.md`;
    a.click();
    showToast(`Structured investigation report exported for ${caseId}.`);
  } catch (error) {
    showToast(error.message);
  }
}

async function renderPoliceTasksTab() {
  const container = $("policeTable");
  if (!container) return;
  try {
    const [{ tasks }, remRes, officersRes, casesRes] = await Promise.all([
      apiGet("/api/police/tasks"),
      apiGet("/api/police/reminders"),
      apiGet("/api/police/officers"),
      apiGet("/api/cases?excludeClosed=1")
    ]);
    const isSup = ["supervisor", "admin"].includes(currentUser.officerRole);
    container.innerHTML = `
      <div class="dashboard-panel police-subpanel">
        <div class="section-heading">
          <div><span class="eyebrow">DEADLINES &amp; INVESTIGATION REMINDERS</span><h2>Active Alerts (${remRes.totalReminders || 0})</h2></div>
        </div>
        ${(remRes.dueSoonTasks?.length || remRes.staleCases?.length) ? `
          <div class="audit-details">
            ${(remRes.dueSoonTasks || []).map(t => `<span class="reason-chip"><strong>Task ${escapeHTML(t.taskId)} (${escapeHTML(t.deadlineState)}):</strong> ${escapeHTML(t.title)} — ${escapeHTML(t.caseId)}</span>`).join("")}
            ${(remRes.staleCases || []).map(c => `<span class="reason-chip"><strong>Stale Case (>72h):</strong> ${escapeHTML(c.caseId)} (${escapeHTML(c.personName)})</span>`).join("")}
          </div>
        ` : '<p class="muted" style="font-size:13px">No overdue tasks or stale cases right now.</p>'}
      </div>

      ${isSup ? `
        <div class="dashboard-panel police-subpanel">
          <div class="section-heading"><div><span class="eyebrow">SUPERVISOR TASK DISPATCH</span><h2>Assign Investigation Task</h2></div></div>
          <form onsubmit="return createPoliceTaskUi(event)">
            <div class="form-grid">
              <label>Case ID *<select id="tskCaseId" required>${(casesRes.cases || []).map(c => `<option value="${escapeHTML(c.caseId)}">${escapeHTML(c.caseId)} — ${escapeHTML(c.personName)}</option>`).join("")}</select></label>
              <label>Assign to Officer *<select id="tskOfficerId" required>${(officersRes.officers || []).map(o => `<option value="${escapeHTML(o.id)}">${escapeHTML(o.name)} (${escapeHTML(o.policeId)})</option>`).join("")}</select></label>
              <label>Task Title *<input id="tskTitle" required maxlength="160" placeholder="Verify bus stand CCTV footage"></label>
              <label>Priority<select id="tskPriority"><option>Medium</option><option>Low</option><option>High</option><option>Urgent</option></select></label>
              <label>Deadline (YYYY-MM-DD) *<input id="tskDue" required placeholder="2026-12-25" value="${new Date(Date.now() + 86400000 * 2).toISOString().slice(0, 10)}"></label>
              <label>Instructions<input id="tskDesc" maxlength="1000" placeholder="Specific action & reporting instructions"></label>
            </div>
            <button class="btn btn-primary btn-small" type="submit">Assign Task &amp; Notify Officer</button>
          </form>
        </div>
      ` : ""}

      <div class="dashboard-panel police-subpanel">
        <div class="section-heading"><div><span class="eyebrow">STATION WORKLOAD</span><h2>Assigned Investigation Tasks (${tasks.length})</h2></div></div>
        ${tasks.length ? `
          <div class="table-wrap"><table>
            <thead><tr><th>Task / Case</th><th>Title &amp; History</th><th>Assignee</th><th>Priority &amp; Deadline</th><th>Status</th><th>Update</th></tr></thead>
            <tbody>
              ${tasks.map(t => `
                <tr>
                  <td><strong>${escapeHTML(t.taskId)}</strong><br><button class="text-btn" onclick="showPoliceCase('${escapeHTML(t.caseId)}')">${escapeHTML(t.caseId)}</button></td>
                  <td><strong>${escapeHTML(t.title)}</strong><br><small class="muted">${escapeHTML(t.description || "")}</small></td>
                  <td>${escapeHTML(t.assignedTo.name)}<br><small>${escapeHTML(t.assignedTo.policeId)}</small></td>
                  <td>${statusBadge(t.priority)}<br><small>${escapeHTML(t.dueAt.slice(0, 10))} (${escapeHTML(t.deadlineState)})</small></td>
                  <td>${statusBadge(t.status)}</td>
                  <td>
                    <div class="case-action-row">
                      ${t.status === "Pending" ? `<button class="btn btn-outline btn-small" onclick="updateTaskStatusUi('${escapeHTML(t.taskId)}', 'In Progress', this)">Start</button>` : ""}
                      ${["Pending", "In Progress"].includes(t.status) ? `<button class="btn btn-primary btn-small" onclick="updateTaskStatusUi('${escapeHTML(t.taskId)}', 'Completed', this)">Complete</button>` : ""}
                      ${isSup && t.status === "Completed" ? `<button class="btn btn-secondary btn-small" onclick="updateTaskStatusUi('${escapeHTML(t.taskId)}', 'Reviewed', this)">Supervisor Approve</button>` : ""}
                    </div>
                  </td>
                </tr>
              `).join("")}
            </tbody>
          </table></div>
        ` : '<div class="empty-state">No investigation tasks assigned in your station yet.</div>'}
      </div>
    `;
  } catch (error) {
    container.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

async function createPoliceTaskUi(event) {
  event.preventDefault();
  try {
    await apiPost("/api/police/tasks", {
      caseId: $("tskCaseId").value,
      assignedToOfficerId: $("tskOfficerId").value,
      title: $("tskTitle").value.trim(),
      priority: $("tskPriority").value,
      dueAt: $("tskDue").value.trim(),
      description: $("tskDesc").value.trim()
    });
    showToast("Task assigned to station officer.");
    await renderPoliceTasksTab();
  } catch (error) {
    showToast(error.message);
  }
  return false;
}

async function updateTaskStatusUi(taskId, status, button) {
  setButtonBusy(button, true, "Saving...");
  try {
    await apiPost(`/api/police/tasks/${encodeURIComponent(taskId)}/status`, { status });
    showToast(`Task ${taskId} updated to ${status}.`);
    await renderPoliceTasksTab();
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
}

async function renderPoliceReferralsTab() {
  const container = $("policeTable");
  if (!container) return;
  try {
    const [{ referrals }, { cases }] = await Promise.all([
      apiGet("/api/police/referrals"),
      apiGet("/api/cases?excludeClosed=1")
    ]);
    container.innerHTML = `
      <div class="dashboard-panel police-subpanel">
        <div class="section-heading"><div><span class="eyebrow">MULTI-STATION COORDINATION</span><h2>Request Assistance or Case Transfer</h2></div></div>
        <form onsubmit="return createReferralUi(event)">
          <div class="form-grid">
            <label>Case ID *<select id="refCaseId" required>${(cases || []).map(c => `<option value="${escapeHTML(c.caseId)}">${escapeHTML(c.caseId)} — ${escapeHTML(c.personName)}</option>`).join("")}</select></label>
            <label>Destination Station *<input id="refToStation" required maxlength="120" placeholder="Demo Police Station 02"></label>
            <label>Coordination Type<select id="refType"><option value="assistance">Cross-Station Assistance</option><option value="transfer">Formal Responsibility Transfer</option></select></label>
            <label>Sharing Permission<select id="refScope"><option value="summary">Privacy-Safe Summary Only</option><option value="full_authorized">Full Authorized Case File</option></select></label>
          </div>
          <label>Reason &amp; Operational Notes *<input id="refNotes" required maxlength="1000" placeholder="Last-seen transit corridor crosses jurisdiction..."></label>
          <button class="btn btn-primary btn-small" type="submit">Send Station Referral</button>
        </form>
      </div>
      <div class="dashboard-panel police-subpanel">
        <div class="section-heading"><div><span class="eyebrow">STATION REFERRAL LOG</span><h2>Incoming &amp; Outgoing Coordination (${referrals.length})</h2></div></div>
        ${referrals.length ? `
          <div class="table-wrap"><table>
            <thead><tr><th>Referral</th><th>Case</th><th>Stations</th><th>Type &amp; Scope</th><th>Status</th><th>Decision</th></tr></thead>
            <tbody>
              ${referrals.map(r => `
                <tr>
                  <td><strong>${escapeHTML(r.referralId)}</strong></td>
                  <td><button class="text-btn" onclick="showPoliceCase('${escapeHTML(r.caseId)}')">${escapeHTML(r.caseId)}</button><br><small>${escapeHTML(r.personName)}</small></td>
                  <td>${escapeHTML(r.fromStation)} → <strong>${escapeHTML(r.toStation)}</strong></td>
                  <td>${escapeHTML(r.referralType)} (${escapeHTML(r.sharedScope)})<br><small class="muted">${escapeHTML(r.notes)}</small></td>
                  <td>${statusBadge(r.status)}</td>
                  <td>
                    ${r.isIncoming && r.status === "Pending" ? `
                      <div class="case-action-row">
                        <button class="btn btn-primary btn-small" onclick="decideReferralUi('${escapeHTML(r.referralId)}', 'Approved', this)">Approve</button>
                        <button class="btn btn-danger btn-small" onclick="decideReferralUi('${escapeHTML(r.referralId)}', 'Declined', this)">Decline</button>
                      </div>
                    ` : `<small class="muted">${escapeHTML(r.decisionNotes || r.status)}</small>`}
                  </td>
                </tr>
              `).join("")}
            </tbody>
          </table></div>
        ` : '<div class="empty-state">No station referrals or transfers recorded yet.</div>'}
      </div>
    `;
  } catch (error) {
    container.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

async function createReferralUi(event) {
  event.preventDefault();
  try {
    await apiPost("/api/police/referrals", {
      caseId: $("refCaseId").value,
      toStation: $("refToStation").value.trim(),
      referralType: $("refType").value,
      sharedScope: $("refScope").value,
      notes: $("refNotes").value.trim()
    });
    showToast("Station referral created and destination station notified.");
    await renderPoliceReferralsTab();
  } catch (error) {
    showToast(error.message);
  }
  return false;
}

async function decideReferralUi(referralId, decision, button) {
  setButtonBusy(button, true, "Saving...");
  try {
    await apiPost(`/api/police/referrals/${encodeURIComponent(referralId)}/decision`, { decision, decisionNotes: `Reviewed at ${currentUser.station}` });
    showToast(`Referral ${referralId} marked ${decision}.`);
    await refreshPoliceViews();
    await renderPoliceReferralsTab();
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
}

async function renderPoliceDisastersTab() {
  const container = $("policeTable");
  if (!container) return;
  try {
    const data = await apiGet("/api/police/disasters");
    container.innerHTML = `
      <div class="dashboard-panel police-subpanel">
        <div class="section-heading"><div><span class="eyebrow">DISASTER RESPONSE MODE</span><h2>Activate Emergency Missing-Person Response</h2></div></div>
        <form onsubmit="return createDisasterUi(event)">
          <div class="form-grid">
            <label>Emergency / Disaster Title *<input id="disTitle" required maxlength="140" placeholder="Flood Relief & Missing Tracking 2026"></label>
            <label>District / Affected Region *<input id="disDistrict" required maxlength="100" placeholder="Kodagu / Dakshina Kannada"></label>
            <label>Severity<select id="disSeverity"><option>High</option><option>Moderate</option><option>Critical</option></select></label>
          </div>
          <button class="btn btn-danger btn-small" type="submit">Activate Disaster Incident</button>
        </form>
      </div>
      <div class="dashboard-panel police-subpanel">
        <div class="section-heading"><div><span class="eyebrow">ACTIVE DISASTER CASES (${data.disasterCaseCount || 0})</span><h2>Incidents &amp; Prioritized Cases</h2></div></div>
        ${(data.incidents || []).length ? data.incidents.map(inc => `
          <div class="match-card" style="margin-bottom:8px">
            <div><strong>${escapeHTML(inc.incidentCode)} · ${escapeHTML(inc.title)}</strong><br><small class="muted">${escapeHTML(inc.district)} · ${escapeHTML(inc.severity)} · ${escapeHTML(inc.status)}</small></div>
            ${inc.status === "Active" ? `<button class="btn btn-outline btn-small" onclick="resolveDisasterUi('${escapeHTML(inc.incidentCode)}')">Mark Resolved</button>` : ""}
          </div>
        `).join("") : '<div class="empty-state">No disaster incidents declared.</div>'}
      </div>
    `;
  } catch (error) {
    container.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

async function createDisasterUi(event) {
  event.preventDefault();
  try {
    await apiPost("/api/police/disasters", {
      title: $("disTitle").value.trim(),
      district: $("disDistrict").value.trim(),
      severity: $("disSeverity").value
    });
    showToast("Disaster response mode activated for specified district.");
    await renderPoliceDisastersTab();
  } catch (error) {
    showToast(error.message);
  }
  return false;
}

async function resolveDisasterUi(code) {
  try {
    await apiPost(`/api/police/disasters/${encodeURIComponent(code)}/status`, { status: "Resolved" });
    showToast(`Disaster incident ${code} marked Resolved.`);
    await renderPoliceDisastersTab();
  } catch (error) {
    showToast(error.message);
  }
}

async function uploadPoliceEvidenceUi(event, caseId) {
  event.preventDefault();
  const file = $(`pol-ev-file-${caseId}`)?.files?.[0];
  if (!file) return false;
  const btn = event.target.querySelector('button[type="submit"]');
  setButtonBusy(btn, true, "Uploading...");
  try {
    const fileData = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("Could not read file."));
      reader.readAsDataURL(file);
    });
    await apiPost(`/api/cases/${encodeURIComponent(caseId)}/evidence`, {
      filename: file.name,
      fileData,
      category: $(`pol-ev-cat-${caseId}`)?.value || "supporting_document",
      notes: $(`pol-ev-notes-${caseId}`)?.value.trim() || ""
    });
    showToast("Police evidence recorded and audit-logged.");
    await showPoliceCase(caseId);
  } catch (error) {
    showToast(error.message);
  } finally {
    setButtonBusy(btn, false);
  }
  return false;
}

async function reviewEvidenceUi(caseId, evidenceId) {
  const reviewNotes = window.prompt(`Enter official police examination note for ${evidenceId}:`);
  if (!reviewNotes || !reviewNotes.trim()) return;
  try {
    await apiPost(`/api/cases/${encodeURIComponent(caseId)}/evidence/${encodeURIComponent(evidenceId)}/review`, {
      reviewNotes: reviewNotes.trim()
    });
    showToast(`Examination note added to ${evidenceId}.`);
    await showPoliceCase(caseId);
  } catch (error) {
    showToast(error.message);
  }
}

async function showPoliceCase(caseId) {
  try {
    const result = await apiGet(`/api/cases/${encodeURIComponent(caseId)}`);
    renderPoliceCaseDetails(result.case);
  } catch (error) {
    showToast(error.message);
  }
}

function initPoliceHandlers() {
  if ($("policeCaseQuery")) {
    $("policeCaseQuery").addEventListener("keydown", event => {
      if (event.key === "Enter") {
        event.preventDefault();
        searchPoliceCases();
      }
    });
  }
  if ($("policeCaseStatus")) {
    $("policeCaseStatus").addEventListener("change", searchPoliceCases);
  }

  const closeForm = $("closeCaseForm");
  if (closeForm) {
    closeForm.addEventListener("submit", async event => {
      event.preventDefault();
      const caseId = $("closeCaseId").value.trim();
      const remarks = $("closeCaseRemarks").value.trim();
      if (!remarks) {
        showToast("Enter police closure remarks before closing this case.");
        $("closeCaseRemarks")?.focus();
        return;
      }
      const scope = closeForm.dataset.scope || activePoliceScope();
      const officerName = $(`${scope}-officer-name-${caseId}`)?.value.trim() || "";
      const station = $(`${scope}-officer-station-${caseId}`)?.value.trim() || "";
      const submitBtn = $("confirmCloseCaseBtn");
      setButtonBusy(submitBtn, true, "Closing...");
      try {
        const result = await apiPost(`/api/cases/${encodeURIComponent(caseId)}/close`, {
          remarks,
          officerName,
          station
        });
        if (result.case) policeCaseCache.set(caseId, result.case);
        closeModal("closeCaseModal");
        if (activePoliceCaseRecord?.caseId === caseId && ($("policeManageCasesPage")?.classList.contains("active") || policeTab === "missing")) {
          const tl = $(activePoliceTimelineId());
          if (tl) {
            tl.innerHTML = "";
            tl.classList.add("hidden");
          }
          activePoliceCaseRecord = null;
        }
        await refreshPoliceViews();
        if (activePoliceCaseRecord && activePoliceCaseRecord.caseId === caseId) {
          await showPoliceCase(caseId);
        }
        renderHome();
        showToast(`Case ${caseId} closed and moved to Closed Cases.`);
      } catch (error) {
        showToast(error.message);
      } finally {
        setButtonBusy(submitBtn, false);
      }
    });
  }

  const archiveForm = $("archiveCaseForm");
  if (archiveForm) {
    archiveForm.addEventListener("submit", async event => {
      event.preventDefault();
      const caseId = $("archiveCaseId").value.trim();
      const remarks = $("archiveCaseRemarks").value.trim();
      const submitBtn = $("confirmArchiveCaseBtn");
      setButtonBusy(submitBtn, true, "Archiving...");
      try {
        const result = await apiPost(`/api/sp/cases/${encodeURIComponent(caseId)}/archive`, { remarks });
        if (result.case) policeCaseCache.set(caseId, result.case);
        closeModal("archiveCaseModal");
        await refreshPoliceViews();
        if (activePoliceCaseRecord?.caseId === caseId) {
          await showPoliceCase(caseId);
        }
        showToast(`Case ${caseId} moved to Archived Cases.`);
      } catch (error) {
        showToast(error.message);
      } finally {
        setButtonBusy(submitBtn, false);
      }
    });
  }

  const rejectOfficerForm = $("rejectOfficerForm");
  if (rejectOfficerForm) {
    rejectOfficerForm.addEventListener("submit", async event => {
      event.preventDefault();
      const officerId = $("rejectOfficerId").value.trim();
      const rejectionReason = $("rejectOfficerReason").value.trim();
      if (!rejectionReason) {
        showToast("Enter a rejection reason before submitting.");
        $("rejectOfficerReason")?.focus();
        return;
      }
      const submitBtn = $("confirmRejectOfficerBtn");
      setButtonBusy(submitBtn, true, "Rejecting...");
      try {
        await apiPost(`/api/police/approvals/${encodeURIComponent(officerId)}/decision`, {
          decision: "reject",
          rejectionReason
        });
        closeModal("rejectOfficerModal");
        showToast("Police registration request rejected.");
        await renderOfficerApprovalsTab();
      } catch (error) {
        showToast(error.message);
      } finally {
        setButtonBusy(submitBtn, false);
      }
    });
  }

  const editOfficerForm = $("editOfficerForm");
  if (editOfficerForm) {
    editOfficerForm.addEventListener("submit", async event => {
      event.preventDefault();
      const officerId = $("editOfficerId").value.trim();
      const submitBtn = $("saveEditOfficerBtn");
      setButtonBusy(submitBtn, true, "Saving...");
      try {
        await apiPost(`/api/sp/officers/${encodeURIComponent(officerId)}/update`, {
          name: $("editOfficerName").value.trim(),
          policeId: $("editOfficerPoliceId").value.trim().toUpperCase(),
          designation: $("editOfficerDesignation").value.trim(),
          station: $("editOfficerStation").value.trim(),
          email: $("editOfficerEmail").value.trim().toLowerCase(),
          phone: $("editOfficerPhone").value.trim()
        });
        closeModal("editOfficerModal");
        showToast("Police officer details updated and officer notified.");
        await renderSpOfficerManagementTab();
      } catch (error) {
        showToast(error.message);
      } finally {
        setButtonBusy(submitBtn, false);
      }
    });
  }

  const deactivateIdForm = $("deactivatePoliceIdForm");
  if (deactivateIdForm) {
    deactivateIdForm.addEventListener("submit", async event => {
      event.preventDefault();
      const officerId = $("deactivateIdOfficerId").value.trim();
      const reason = $("deactivateIdReason").value.trim();
      if (!reason) {
        showToast("Enter a reason for deactivating this Official Police ID.");
        $("deactivateIdReason")?.focus();
        return;
      }
      const submitBtn = $("confirmDeactivateIdBtn");
      setButtonBusy(submitBtn, true, "Deactivating...");
      try {
        await apiPost(`/api/sp/officers/${encodeURIComponent(officerId)}/deactivate-id`, { reason });
        closeModal("deactivatePoliceIdModal");
        showToast("Official Police ID deactivated and active sessions revoked.");
        await renderSpOfficerManagementTab();
      } catch (error) {
        showToast(error.message);
      } finally {
        setButtonBusy(submitBtn, false);
      }
    });
  }

  const removeOfficerForm = $("removeOfficerForm");
  if (removeOfficerForm) {
    removeOfficerForm.addEventListener("submit", async event => {
      event.preventDefault();
      const officerId = $("removeOfficerId").value.trim();
      const reason = $("removeOfficerReason").value.trim();
      if (!reason) {
        showToast("Enter a removal reason before removing officer credentials.");
        $("removeOfficerReason")?.focus();
        return;
      }
      if (!$("removeOfficerConfirm")?.checked) {
        showToast("Check the confirmation box to remove police login credentials.");
        return;
      }
      const submitBtn = $("confirmRemoveOfficerBtn");
      setButtonBusy(submitBtn, true, "Removing...");
      try {
        await apiPost(`/api/sp/officers/${encodeURIComponent(officerId)}/remove`, { reason });
        closeModal("removeOfficerModal");
        showToast("Police account removed, sessions revoked, and historical cases preserved.");
        await renderSpOfficerManagementTab();
      } catch (error) {
        showToast(error.message);
      } finally {
        setButtonBusy(submitBtn, false);
      }
    });
  }

  const linkForm = $("linkFoundForm");
  if (!linkForm) return;
  linkForm.addEventListener("submit", async event => {
    event.preventDefault();
    const reportId = $("linkFoundReportId").value;
    const caseId = $("linkCaseId").value.trim().toUpperCase();
    const remarks = $("linkRemarks").value.trim();
    const markPersonFound = $("linkMarkPersonFound").checked;
    const submitBtn = event.target.querySelector('button[type="submit"]');
    setButtonBusy(submitBtn, true, "Linking...");
    try {
      await apiPost(`/api/found-reports/${encodeURIComponent(reportId)}/link`, {
        caseId,
        remarks,
        markPersonFound
      });
      closeModal("linkFoundModal");
      showToast(`Found report ${reportId} linked to ${caseId}.`);
      await refreshPoliceViews();
      if (activePoliceCaseRecord && activePoliceCaseRecord.caseId === caseId) {
        await showPoliceCase(caseId);
      }
      renderHome();
    } catch (error) {
      showToast(error.message);
    } finally {
      setButtonBusy(submitBtn, false);
    }
  });
}

function clearPoliceClientState() {
  policeTab = "missing";
  officerRegFilterStatus = "all";
  officerRegSearchQuery = "";
  officerRegCache.clear();
  spOfficerFilterStatus = "all";
  spOfficerSearchQuery = "";
  spOfficerCache.clear();
  document.querySelectorAll("#policePage .side-nav-btn[data-tab]").forEach(item => {
    item.classList.toggle("active", item.dataset.tab === "missing");
  });
  activePoliceCaseRecord = null;
  policeCaseCache.clear();
  if ($("policeTable")) $("policeTable").innerHTML = "";
  if ($("policeCaseResults")) $("policeCaseResults").innerHTML = "";
  ["policeCaseTimeline", "policeManageCaseTimeline"].forEach(id => {
    const el = $(id);
    if (el) {
      el.innerHTML = "";
      el.classList.add("hidden");
    }
  });
}

window.clearPoliceClientState = clearPoliceClientState;
