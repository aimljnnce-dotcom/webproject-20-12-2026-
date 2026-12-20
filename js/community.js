(function () {
  let voiceRecActive = null;

  function updateMissingDataQualityPreview() {
    const el = $("mDataQualityPreview");
    if (!el) return;
    const checks = [
      Boolean($("mHeight")?.value),
      Boolean($("mWeight")?.value),
      Boolean($("mBuild")?.value.trim()),
      Boolean($("mMarks")?.value.trim()),
      Boolean($("mLanguages")?.value.trim()),
      Boolean($("mClothing")?.value.trim()),
      ($("mCircumstances")?.value.trim().length || 0) >= 20,
      Boolean($("mLat")?.value && $("mLng")?.value)
    ];
    const done = checks.filter(Boolean).length;
    const pct = Math.max(20, Math.round((done / checks.length) * 100));
    el.innerHTML = `Data completeness check: <strong>${pct}%</strong> (${done}/${checks.length} recommended details entered)`;
  }

  async function runPreSubmitQualityCheck(button) {
    const out = $("mQualityCheckOut");
    const photoSrc = $("mPreview")?.classList.contains("hidden") ? "" : ($("mPreview")?.src || "");
    const payload = {
      name: $("mName")?.value.trim() || "",
      age: $("mAge")?.value || "",
      gender: $("mGender")?.value || "",
      height: $("mHeight")?.value || "",
      build: $("mBuild")?.value.trim() || "",
      marks: $("mMarks")?.value.trim() || "",
      date: $("mDate")?.value.trim() || "",
      time: $("mTime")?.value.trim() || "",
      location: $("mLocation")?.value.trim() || "",
      district: $("mDistrict")?.value.trim() || "",
      city: $("mCity")?.value.trim() || "",
      latitude: $("mLat")?.value || null,
      longitude: $("mLng")?.value || null,
      clothing: $("mClothing")?.value.trim() || "",
      circumstances: $("mCircumstances")?.value.trim() || "",
      photo: photoSrc
    };
    setButtonBusy(button, true, "Analyzing draft...");
    try {
      const { quality } = await apiPost("/api/cases/quality-check", payload);
      if (out) {
        out.classList.remove("hidden");
        out.innerHTML = `
          <div class="dashboard-panel" style="padding:12px">
            <div class="case-card-heading">
              <strong>AI Case Quality Score: ${quality.score}% (${escapeHTML(quality.status)})</strong>
              <small class="muted">${quality.issueCount} suggestion(s)</small>
            </div>
            <small class="muted" style="display:block;margin:4px 0">${escapeHTML(quality.advisoryNotice)}</small>
            ${quality.issues?.length ? `
              <div class="quality-issues-list">
                ${quality.issues.map(iss => `
                  <div class="quality-issue-item ${escapeHTML(iss.severity)}">
                    <strong>[${escapeHTML(iss.category)}]</strong> ${escapeHTML(iss.message)}
                    <br><small class="muted">Suggestion: ${escapeHTML(iss.suggestion)}</small>
                  </div>
                `).join("")}
              </div>
            ` : '<p class="muted" style="margin:6px 0 0">Looks complete! All key identifying fields look well structured.</p>'}
          </div>
        `;
      }
    } catch (error) {
      showToast(error.message);
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function runDocumentOcrScan(button) {
    const fileInput = $("mOcrFile");
    const rawText = $("mOcrRawText")?.value.trim() || "";
    const statusBox = $("mOcrStatus");
    let imageData = "";
    if (fileInput?.files?.[0]) {
      imageData = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error("Could not read selected document image."));
        reader.readAsDataURL(fileInput.files[0]);
      });
    }
    if (!imageData && !rawText) {
      showToast("Select a document image or paste text to scan.");
      return;
    }
    setButtonBusy(button, true, "Scanning...");
    try {
      const res = await apiPost("/api/documents/scan", { imageData, rawText });
      const s = res.suggestedFields || {};
      if (s.name && $("mName")) $("mName").value = s.name;
      if (s.age !== undefined && $("mAge")) $("mAge").value = String(s.age);
      if (s.gender && $("mGender")) $("mGender").value = s.gender;
      if (s.date && $("mDate")) $("mDate").value = s.date;
      if (s.time && $("mTime")) $("mTime").value = s.time;
      if (s.location && $("mLocation")) $("mLocation").value = s.location;
      if (s.district && $("mDistrict")) $("mDistrict").value = s.district;
      if (s.station && $("mStation")) $("mStation").value = s.station;
      if (s.complaint && $("mComplaint")) $("mComplaint").value = s.complaint;
      if (s.clothing && $("mClothing")) $("mClothing").value = s.clothing;
      if (s.marks && $("mMarks")) $("mMarks").value = s.marks;
      if (s.circumstances && $("mCircumstances")) $("mCircumstances").value = s.circumstances;
      updateMissingDataQualityPreview();
      if (statusBox) {
        statusBox.classList.remove("hidden");
        statusBox.innerHTML = `
          <strong>OCR Scan Review Required:</strong> Suggested ${Object.keys(s).length} field(s)${res.provider ? ` (${escapeHTML(res.provider)})` : ""}.
          ${res.notice ? `<br><span>${escapeHTML(res.notice)}</span>` : ""}
          ${res.rawText ? `<details style="margin-top:6px"><summary>Extracted text preview</summary><small>${escapeHTML(res.rawText)}</small></details>` : ""}
        `;
      }
      showToast("Form fields pre-filled from scan — verify every detail before submitting.");
    } catch (error) {
      showToast(error.message);
    } finally {
      setButtonBusy(button, false);
    }
  }

  function startVoiceReportInput(targetTextareaId, langSelectId) {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      showToast("Speech recognition is unavailable in this browser; please type details.");
      return;
    }
    if (voiceRecActive) {
      try { voiceRecActive.stop(); } catch {}
      voiceRecActive = null;
      return;
    }
    const rec = new SpeechRec();
    const langVal = $(langSelectId)?.value || "en-IN";
    rec.lang = langVal;
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    voiceRecActive = rec;
    showToast(`Listening (${langVal}) for spoken missing-person details...`);
    rec.onresult = event => {
      const spoken = event.results?.[0]?.[0]?.transcript?.trim() || "";
      const field = $(targetTextareaId);
      if (field && spoken) {
        field.value = field.value.trim() ? `${field.value.trim()} ${spoken}` : spoken;
        updateMissingDataQualityPreview();
        showToast("Voice dictation added — review text before submitting.");
      }
    };
    rec.onerror = () => {
      voiceRecActive = null;
      showToast("Could not capture speech clearly.");
    };
    rec.onend = () => { voiceRecActive = null; };
    try { rec.start(); } catch { voiceRecActive = null; }
  }

  function quickSmartQuery(sample) {
    if ($("smartNlQuery")) {
      $("smartNlQuery").value = sample;
      runSmartNaturalSearch();
    }
  }

  async function runSmartNaturalSearch() {
    const q = $("smartNlQuery")?.value.trim() || $("searchInput")?.value.trim() || "";
    if (!q) {
      showToast("Enter a natural-language query (e.g. 'cases reported in Shivamogga this month').");
      return;
    }
    try {
      const res = await apiPost("/api/search/smart", { query: q, useAiParser: true });
      const cardsEl = $("searchCards");
      const metaEl = $("smartSearchMeta");
      if (metaEl) {
        metaEl.classList.remove("hidden");
        const f = res.interpretedFilters || {};
        const tagList = [
          f.gender,
          f.minAge !== null ? `age ${f.minAge}–${f.maxAge}` : "",
          f.awaitingVerification ? "awaiting verification" : "",
          f.thisMonth ? "this month" : "",
          f.recentlyUpdated ? "recently updated" : "",
          f.withPendingTasks ? "pending tasks" : "",
          f.disasterOnly ? "Disaster" : "",
          ...(f.keywords || [])
        ].filter(Boolean);
        metaEl.innerHTML = res.notice
          ? `<strong>${escapeHTML(res.notice)}</strong>`
          : `Smart Search scope: <strong>${escapeHTML(res.scope)}</strong> · Filters detected: ${escapeHTML(tagList.join(", ") || "keywords")}`;
      }
      if (cardsEl && typeof reportFromCase === "function" && typeof cardMarkup === "function") {
        cardsEl.innerHTML = (res.results || []).length
          ? res.results.map(r => cardMarkup(reportFromCase(r))).join("")
          : '<div class="empty-state">No authorized records match your natural-language query.</div>';
      }
    } catch (error) {
      showToast(error.message);
    }
  }

  async function translateElementText(sourceText, targetLang, outputElId) {
    const out = $(outputElId);
    if (!out || !sourceText) return;
    out.textContent = "Translating...";
    out.classList.remove("hidden");
    try {
      const res = await apiPost("/api/translate", { text: sourceText, targetLanguage: targetLang });
      out.textContent = res.translatedText;
    } catch (error) {
      out.textContent = error.message;
    }
  }

  window.FindHopeCommunity = {
    quickSmartQuery,
    runDocumentOcrScan,
    runPreSubmitQualityCheck,
    runSmartNaturalSearch,
    startVoiceReportInput,
    translateElementText,
    updateMissingDataQualityPreview
  };
})();
