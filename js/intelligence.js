(function (global) {
  let activeIntelCaseId = "";
  let currentReportRecord = null;
  let patternFilters = { dateFrom: "", dateTo: "", district: "" };

  async function renderPoliceIntelligenceTab(preselectCaseId = "") {
    if (!isLawEnforcementUser(currentUser)) return;
    if (preselectCaseId) activeIntelCaseId = preselectCaseId;
    const container = $("policeTable");
    if (!container) return;
    container.innerHTML = '<div class="skeleton-card"><div class="skeleton-line"></div><div class="skeleton-line short"></div></div>';

    try {
      const pParams = new URLSearchParams();
      if (patternFilters.dateFrom) pParams.set("dateFrom", patternFilters.dateFrom);
      if (patternFilters.dateTo) pParams.set("dateTo", patternFilters.dateTo);
      if (patternFilters.district) pParams.set("district", patternFilters.district);

      const [{ patterns }, { delays }, { reports }, { cases }] = await Promise.all([
        apiGet(`/api/police/patterns?${pParams.toString()}`),
        apiGet("/api/police/delays?staleHours=48"),
        apiGet("/api/police/reports"),
        apiGet("/api/cases?includeClosed=1")
      ]);

      const allCases = cases || [];
      if (!activeIntelCaseId && allCases.length) activeIntelCaseId = allCases[0].caseId;
      const isSupervisor = ["supervisor", "admin"].includes(currentUser.officerRole);

      const cov = patterns.coverage || {};
      const dr = cov.dateRange || {};
      const topLoc = (patterns.locationPatterns || []).slice(0, 6);
      const maxLoc = Math.max(1, ...topLoc.map(l => l.total || 0));

      container.innerHTML = `
        <div class="dashboard-panel police-subpanel">
          <div class="section-heading" style="margin-bottom:10px">
            <div>
              <span class="eyebrow">INVESTIGATION DELAY MONITORING</span>
              <h2>Stale Cases (${delays.staleCaseCount}) &amp; Overdue Tasks (${delays.overdueTaskCount})</h2>
            </div>
            <div class="case-action-row">
              ${isSupervisor ? '<button class="btn btn-secondary btn-small" type="button" onclick="FindHopeIntel.notifyDelaysUi(this)">Notify Supervisors</button>' : ""}
              <span class="status-badge ${delays.unreviewedAlertCount ? "status-under-verification" : "status-person-found"}">${delays.unreviewedAlertCount} Unreviewed</span>
            </div>
          </div>
          <p class="muted" style="font-size:12.5px;margin:0 0 10px">${escapeHTML(delays.safeguardNotice)}</p>
          <pre class="intel-summary-pre">${escapeHTML(delays.periodicSummary)}</pre>
          ${(delays.staleCases || []).length ? `
            <h4 style="margin:14px 0 8px">Cases With No Recent Updates (&gt;= ${delays.staleHoursThreshold}h)</h4>
            <div class="intel-alerts-list">
              ${delays.staleCases.map(s => `
                <div class="match-card intel-alert-row">
                  <div style="flex:1 1 250px">
                    <div class="case-action-row">
                      <button class="text-btn" type="button" onclick="showPoliceCase('${escapeHTML(s.caseId)}')"><strong>${escapeHTML(s.caseId)}</strong></button>
                      <span>${escapeHTML(s.personName)}</span>
                      ${statusBadge(s.currentStatus)}
                      <span class="reason-chip">${escapeHTML(String(s.hoursWithoutUpdate))}h idle</span>
                    </div>
                    <small class="muted" style="display:block;margin-top:4px">${escapeHTML(s.pendingAction)} · Officer: ${escapeHTML(s.assignedOfficer)}</small>
                    ${s.reviewed ? `<small class="status-badge status-person-found" style="margin-top:6px">Reviewed by ${escapeHTML(s.reviewedBy)}: ${escapeHTML(s.reviewNotes)}</small>` : ""}
                  </div>
                  ${isSupervisor && !s.reviewed ? `
                    <div class="case-action-row">
                      <input id="delay-note-${escapeHTML(s.alertKey)}" placeholder="Supervisor review note" style="max-width:210px">
                      <button class="btn btn-outline btn-small" type="button" onclick="FindHopeIntel.reviewDelayAlertUi('${escapeHTML(s.alertKey)}', this)">Mark Reviewed</button>
                    </div>
                  ` : ""}
                </div>
              `).join("")}
            </div>
          ` : '<p class="muted" style="margin:10px 0 0;font-size:13px">No stale active cases exceeding the threshold.</p>'}
          ${(delays.overdueTasks || []).length ? `
            <h4 style="margin:14px 0 8px">Overdue Investigation Tasks</h4>
            <div class="intel-alerts-list">
              ${delays.overdueTasks.map(t => `
                <div class="match-card intel-alert-row">
                  <div style="flex:1 1 250px">
                    <strong>${escapeHTML(t.taskId)} · ${escapeHTML(t.title)}</strong> (${escapeHTML(t.caseId)})<br>
                    <small class="muted">Assigned: ${escapeHTML(t.assignedTo)} · Overdue by ${escapeHTML(String(t.hoursOverdue))}h</small>
                    ${t.reviewed ? `<br><small class="status-badge status-person-found">Reviewed: ${escapeHTML(t.reviewNotes)}</small>` : ""}
                  </div>
                  ${isSupervisor && !t.reviewed ? `
                    <div class="case-action-row">
                      <input id="delay-note-${escapeHTML(t.alertKey)}" placeholder="Supervisor note" style="max-width:210px">
                      <button class="btn btn-outline btn-small" type="button" onclick="FindHopeIntel.reviewDelayAlertUi('${escapeHTML(t.alertKey)}', this)">Mark Reviewed</button>
                    </div>
                  ` : ""}
                </div>
              `).join("")}
            </div>
          ` : ""}
        </div>

        <div class="dashboard-panel police-subpanel">
          <div class="section-heading" style="margin-bottom:10px">
            <div>
              <span class="eyebrow">HISTORICAL STATION RECORDS</span>
              <h2>Intelligent Case Pattern Analysis</h2>
            </div>
            <small class="muted">${cov.totalCasesAnalyzed || 0} cases · ${cov.totalSightingsAnalyzed || 0} sightings analyzed</small>
          </div>
          <div class="notice warning-notice" style="margin-bottom:12px">
            <strong>Data Coverage:</strong> ${escapeHTML(cov.stationScope || "")} · Earliest: ${dr.earliestCaseAt ? escapeHTML(dr.earliestCaseAt.slice(0, 10)) : "N/A"} to ${dr.latestCaseAt ? escapeHTML(dr.latestCaseAt.slice(0, 10)) : "N/A"}.<br>
            <small>${escapeHTML(cov.disclaimer || "")}</small>
          </div>
          <div class="case-manager-search" style="margin:0 0 14px">
            <input id="patDateFrom" type="text" data-picker="date" value="${escapeHTML(patternFilters.dateFrom)}" placeholder="From YYYY-MM-DD" style="max-width:145px">
            <input id="patDateTo" type="text" data-picker="date" value="${escapeHTML(patternFilters.dateTo)}" placeholder="To YYYY-MM-DD" style="max-width:145px">
            <input id="patDistrict" value="${escapeHTML(patternFilters.district)}" placeholder="District / city" style="max-width:180px">
            <button class="btn btn-outline btn-small" type="button" onclick="FindHopeIntel.applyPatternFilterUi()">Update Pattern Analysis</button>
          </div>
          <div class="case-dashboard-grid">
            <section>
              <h4>Location-Wise Reporting Patterns</h4>
              ${topLoc.length ? `
                <div class="pipeline-bars" style="margin-top:8px">
                  ${topLoc.map(l => `
                    <div class="pipeline-row">
                      <div class="pipeline-label-row"><span>${escapeHTML(l.location)}</span><strong>${l.total} (${l.active} active / ${l.closed} closed)</strong></div>
                      <div class="pipeline-track"><span style="width:${Math.round((l.total / maxLoc) * 100)}%;background:var(--secondary)"></span></div>
                    </div>
                  `).join("")}
                </div>
              ` : '<p class="muted" style="font-size:13px">No location records in selected range.</p>'}
              <h4 style="margin:14px 0 6px">Investigation Delay Buckets</h4>
              <div class="audit-details">
                <span class="reason-chip">Unverified &gt;24h: <strong>${patterns.investigationDelayPatterns?.unverifiedOver24h || 0}</strong></span>
                <span class="reason-chip">Unverified &gt;72h: <strong>${patterns.investigationDelayPatterns?.unverifiedOver72h || 0}</strong></span>
                <span class="reason-chip">Active Idle &gt;48h: <strong>${patterns.investigationDelayPatterns?.activeStaleOver48h || 0}</strong></span>
                <span class="reason-chip">Avg Open Age: <strong>${patterns.investigationDelayPatterns?.avgOpenAgeHours || 0}h</strong></span>
              </div>
            </section>
            <section>
              <h4>Sighting Time Windows &amp; Repeat Episodes</h4>
              <div class="audit-details" style="margin-top:8px">
                ${(patterns.sightingDistribution?.byTimeWindow || []).length
                  ? patterns.sightingDistribution.byTimeWindow.map(w => `<span class="reason-chip">${escapeHTML(w.window)}: <strong>${w.count}</strong></span>`).join("")
                  : '<span class="muted">No sighting tips in range.</span>'}
              </div>
              <h4 style="margin:14px 0 6px">Repeated Reporting Patterns (${(patterns.repeatedReportingPatterns || []).length})</h4>
              <div class="audit-details">
                ${(patterns.repeatedReportingPatterns || []).length
                  ? patterns.repeatedReportingPatterns.map(rp => `<span class="reason-chip"><strong>${escapeHTML(rp.personName)}:</strong> ${rp.reportCount} reports (${rp.caseIds.join(", ")})</span>`).join("")
                  : '<span class="muted">No repeat missing-person names flagged in station scope.</span>'}
              </div>
              <h4 style="margin:14px 0 6px">Officer Workload</h4>
              <div class="audit-details">
                ${(patterns.workloadPatterns || []).map(w => `<span class="reason-chip"><strong>${escapeHTML(w.officerName)}:</strong> ${w.totalCases} cases (${w.openTasks} open tasks)</span>`).join("")}
              </div>
            </section>
          </div>
        </div>

        <div class="dashboard-panel police-subpanel">
          <div class="section-heading" style="margin-bottom:12px">
            <div>
              <span class="eyebrow">STRUCTURED REPORTS &amp; APPROVAL WORKFLOW</span>
              <h2>AI Report Generator &amp; PDF Export Studio</h2>
            </div>
            <button class="btn btn-outline btn-small" type="button" onclick="window.print()">Print Report View</button>
          </div>
          <p class="muted" style="font-size:13px;margin:0 0 12px">All generated reports distinguish verified database facts from AI-generated advisory suggestions. Officers may review, edit, approve, export as PDF, or print.</p>
          <form id="intelReportGenForm">
            <div class="form-grid">
              <label>Report Type *
                <select id="rptTypeSelect" onchange="FindHopeIntel.toggleReportCaseField()">
                  <option value="case_summary">1. Case Summary Report</option>
                  <option value="investigation_progress">2. Investigation Progress Report</option>
                  <option value="sighting_report">3. Sighting Analysis Report</option>
                  <option value="evidence_activity">4. Evidence &amp; Activity Audit Report</option>
                  <option value="monthly_station">5. Monthly Station Report</option>
                  <option value="investigation_completion">6. Investigation Completion Report</option>
                </select>
              </label>
              <label id="rptCaseSelectWrap">Authorized Case *
                <select id="rptCaseSelect">
                  ${allCases.map(c => `<option value="${escapeHTML(c.caseId)}" ${c.caseId === activeIntelCaseId ? "selected" : ""}>${escapeHTML(c.caseId)} — ${escapeHTML(c.personName)} (${escapeHTML(c.currentStatus)})</option>`).join("")}
                </select>
              </label>
              <label id="rptMonthWrap" class="hidden">Month (YYYY-MM)
                <input id="rptMonthInput" value="${new Date().toISOString().slice(0, 7)}" pattern="\\d{4}-\\d{2}">
              </label>
            </div>
            <button class="btn btn-primary" type="submit">Generate Draft Report</button>
          </form>

          <div id="intelReportEditorHost" style="margin-top:16px"></div>

          ${(reports || []).length ? `
            <h4 style="margin:18px 0 8px">Saved Station Reports (${reports.length})</h4>
            <div class="table-wrap"><table>
              <thead><tr><th>Code</th><th>Type</th><th>Title</th><th>Status</th><th>Action</th></tr></thead>
              <tbody>
                ${reports.map(r => `
                  <tr>
                    <td><strong>${escapeHTML(r.reportCode)}</strong><br><small>${escapeHTML(r.caseId || r.station)}</small></td>
                    <td>${escapeHTML(r.reportTypeLabel)}</td>
                    <td>${escapeHTML(r.title)}</td>
                    <td><span class="status-badge ${r.status === "approved" ? "status-person-found" : r.status === "edited" ? "status-under-verification" : "status-report-submitted"}">${escapeHTML(r.status === "approved" ? "Approved" : r.status === "edited" ? "Edited Draft" : "Draft")}</span></td>
                    <td>
                      <div class="case-action-row">
                        <button class="btn btn-outline btn-small" type="button" onclick="FindHopeIntel.loadReportEditor('${escapeHTML(r.reportCode)}')">Open / Edit</button>
                        <a class="btn btn-secondary btn-small" href="/api/police/reports/${encodeURIComponent(r.reportCode)}/pdf" download>PDF</a>
                      </div>
                    </td>
                  </tr>
                `).join("")}
              </tbody>
            </table></div>
          ` : ""}
        </div>
      `;

      $("intelReportGenForm")?.addEventListener("submit", generateReportUi);
      if (currentReportRecord) renderReportEditorCard(currentReportRecord);
      else if (reports && reports.length) renderReportEditorCard(reports[0]);
      if (typeof window.initDateTimePickers === "function") window.initDateTimePickers();
    } catch (error) {
      container.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
    }
  }

  function toggleReportCaseField() {
    const type = $("rptTypeSelect")?.value || "case_summary";
    const isMonthly = type === "monthly_station";
    $("rptCaseSelectWrap")?.classList.toggle("hidden", isMonthly);
    $("rptMonthWrap")?.classList.toggle("hidden", !isMonthly);
  }

  function applyPatternFilterUi() {
    patternFilters = {
      dateFrom: $("patDateFrom")?.value.trim() || "",
      dateTo: $("patDateTo")?.value.trim() || "",
      district: $("patDistrict")?.value.trim() || ""
    };
    renderPoliceIntelligenceTab();
  }

  async function notifyDelaysUi(button) {
    setButtonBusy(button, true, "Notifying...");
    try {
      const res = await apiPost("/api/police/delays/notify", { staleHours: 48 });
      showToast(`Sent ${res.notificationsSent || 0} supervisor delay alert(s).`);
      await renderPoliceIntelligenceTab();
    } catch (error) {
      showToast(error.message);
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function reviewDelayAlertUi(alertKey, button) {
    const notes = $(`delay-note-${alertKey}`)?.value.trim() || "";
    if (!notes) {
      showToast("Enter brief supervisor review notes first.");
      return;
    }
    setButtonBusy(button, true, "Saving...");
    try {
      await apiPost("/api/police/delays/review", { alertKey, status: "reviewed", notes });
      showToast("Delay alert marked as reviewed.");
      await renderPoliceIntelligenceTab();
    } catch (error) {
      showToast(error.message);
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function generateReportUi(event) {
    event.preventDefault();
    const reportType = $("rptTypeSelect")?.value || "case_summary";
    const caseId = $("rptCaseSelect")?.value || "";
    const month = $("rptMonthInput")?.value.trim() || "";
    const btn = event.target.querySelector('button[type="submit"]');
    setButtonBusy(btn, true, "Generating...");
    try {
      const res = await apiPost("/api/police/reports", { reportType, caseId, month, includeAiSuggestions: true });
      currentReportRecord = res.report;
      showToast(`Draft report ${res.report.reportCode} generated.`);
      await renderPoliceIntelligenceTab(caseId);
    } catch (error) {
      showToast(error.message);
    } finally {
      setButtonBusy(btn, false);
    }
    return false;
  }

  async function loadReportEditor(reportCode) {
    try {
      const { report } = await apiGet(`/api/police/reports/${encodeURIComponent(reportCode)}`);
      currentReportRecord = report;
      renderReportEditorCard(report);
    } catch (error) {
      showToast(error.message);
    }
  }

  function renderReportEditorCard(report) {
    const host = $("intelReportEditorHost");
    if (!host || !report) return;
    host.innerHTML = `
      <div class="printable-report-sheet">
        <div class="case-card-heading">
          <div>
            <span class="eyebrow">${escapeHTML(report.reportCode)} · ${escapeHTML(report.reportTypeLabel)} · STATUS: ${escapeHTML(report.status.toUpperCase())}</span>
            <h3 style="margin:4px 0 0">${escapeHTML(report.title)}</h3>
            <small class="muted">Station: ${escapeHTML(report.station)} · Created by: ${escapeHTML(report.createdBy)}${report.approvedBy ? ` · Approved by ${escapeHTML(report.approvedBy)}` : ""}</small>
          </div>
          <div class="case-action-row">
            <a class="btn btn-outline btn-small" href="/api/police/reports/${encodeURIComponent(report.reportCode)}/pdf" download="findhope-${escapeHTML(report.reportCode.toLowerCase())}.pdf">Download PDF</a>
            <button class="btn btn-outline btn-small" type="button" onclick="window.print()">Print Report</button>
          </div>
        </div>
        <label style="margin-top:10px">Editable Official Narrative &amp; AI Suggestions
          <textarea id="rptEditorContent" rows="10" maxlength="20000">${escapeHTML(report.content)}</textarea>
        </label>
        <div class="case-action-row" style="margin-top:8px;align-items:center">
          <button class="btn btn-secondary btn-small" type="button" onclick="FindHopeIntel.saveReportEditsUi('${escapeHTML(report.reportCode)}', this)">Save Edits</button>
          <input id="rptApprovalNotes" value="${escapeHTML(report.approvalNotes || "")}" placeholder="Officer approval remarks (required to finalize)" style="max-width:300px">
          <button class="btn btn-primary btn-small" type="button" onclick="FindHopeIntel.approveReportUi('${escapeHTML(report.reportCode)}', this)">Approve Report</button>
        </div>
      </div>
    `;
  }

  async function saveReportEditsUi(reportCode, button) {
    const content = $("rptEditorContent")?.value || "";
    setButtonBusy(button, true, "Saving...");
    try {
      const res = await apiPost(`/api/police/reports/${encodeURIComponent(reportCode)}/edit`, { content });
      currentReportRecord = res.report;
      showToast(`Edits saved for ${reportCode}.`);
      await renderPoliceIntelligenceTab();
    } catch (error) {
      showToast(error.message);
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function approveReportUi(reportCode, button) {
    const content = $("rptEditorContent")?.value || "";
    const approvalNotes = $("rptApprovalNotes")?.value.trim() || "Verified and approved by authorized police officer.";
    setButtonBusy(button, true, "Approving...");
    try {
      const res = await apiPost(`/api/police/reports/${encodeURIComponent(reportCode)}/approve`, { content, approvalNotes });
      currentReportRecord = res.report;
      showToast(`Official report ${reportCode} approved.`);
      await renderPoliceIntelligenceTab();
    } catch (error) {
      showToast(error.message);
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function analyzeCaseSightingsUi(caseId, button) {
    const slot = $(`pol-ai-brief-slot-${caseId}`);
    setButtonBusy(button, true, "Analyzing sightings...");
    try {
      const { analysis } = await apiPost(`/api/police/cases/${encodeURIComponent(caseId)}/sightings/analysis`, { useAi: true });
      if (slot) {
        slot.classList.remove("hidden");
        slot.innerHTML = `
          <div class="dashboard-panel" style="padding:14px">
            <div class="case-card-heading">
              <strong>AI-Assisted Sighting Analysis (${escapeHTML(caseId)})</strong>
              <small class="muted">${analysis.totalSightings} sighting(s)</small>
            </div>
            <p style="font-size:13px;margin:8px 0">${escapeHTML(analysis.chronologicalSummary)}</p>
            <small class="muted">${escapeHTML(analysis.safeguardNotice)}</small>
            ${(analysis.relatedClusters || []).length ? `
              <div style="margin-top:8px">
                <strong>Potentially Related Sighting Groups (Officer Review):</strong>
                ${analysis.relatedClusters.map(c => `<div class="reason-chip" style="margin-top:4px">${escapeHTML(c.clusterLabel)}: ${escapeHTML(c.tipIds.join(", "))} (${escapeHTML(c.reviewNotice)})</div>`).join("")}
              </div>
            ` : ""}
            ${(analysis.inconsistencies || []).length ? `
              <div class="notice warning-notice" style="margin-top:8px">
                <strong>Inconsistencies Highlighted for Review:</strong>
                <ul style="margin:4px 0 0;padding-left:18px">${analysis.inconsistencies.map(inc => `<li>${escapeHTML(inc.detail)}</li>`).join("")}</ul>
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

  async function checkCaseQualityUi(caseId, button) {
    const slot = $(`pol-ai-brief-slot-${caseId}`);
    setButtonBusy(button, true, "Checking...");
    try {
      const { quality } = await apiGet(`/api/cases/${encodeURIComponent(caseId)}/quality`);
      if (slot) {
        slot.classList.remove("hidden");
        slot.innerHTML = `
          <div class="dashboard-panel" style="padding:14px">
            <div class="case-card-heading">
              <strong>AI Case Quality &amp; Duplicate Audit (${escapeHTML(caseId)})</strong>
              <span class="status-badge ${quality.score >= 75 ? "status-person-found" : "status-under-verification"}">Score: ${quality.score}%</span>
            </div>
            <small class="muted">${escapeHTML(quality.advisoryNotice)}</small>
            ${(quality.issues || []).length ? `
              <div class="quality-issues-list" style="margin-top:8px">
                ${quality.issues.map(iss => `<div class="quality-issue-item ${escapeHTML(iss.severity)}"><strong>[${escapeHTML(iss.category)}]</strong> ${escapeHTML(iss.message)} <small class="muted">Suggestion: ${escapeHTML(iss.suggestion)}</small></div>`).join("")}
              </div>
            ` : '<p class="muted" style="margin-top:8px">No incomplete traits, invalid dates, or duplicate conflicts detected.</p>'}
          </div>
        `;
      }
    } catch (error) {
      showToast(error.message);
    } finally {
      setButtonBusy(button, false);
    }
  }

  function openReportStudioForCase(caseId) {
    activeIntelCaseId = caseId;
    if ($("policeManageCasesPage")?.classList.contains("active")) {
      openPoliceTabFromManage("intelligence");
    } else {
      setPoliceTab("intelligence", document.querySelector('#policePage .side-nav-btn[data-tab="intelligence"]'));
    }
  }

  global.FindHopeIntel = {
    analyzeCaseSightingsUi,
    applyPatternFilterUi,
    approveReportUi,
    checkCaseQualityUi,
    loadReportEditor,
    notifyDelaysUi,
    openReportStudioForCase,
    renderPoliceIntelligenceTab,
    reviewDelayAlertUi,
    saveReportEditsUi,
    toggleReportCaseField
  };
})(window);
