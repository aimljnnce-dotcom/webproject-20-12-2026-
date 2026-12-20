const THEME_KEY = "findhope_theme";
let activePublicCaseRecord = null;
let publicFoundCache = [];
let citizenOtpSent = false;
let lastNonChatPage = "home";

function getCurrentTheme() {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

function applyTheme(theme, persist = true) {
  const next = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  document.documentElement.style.colorScheme = next;
  if (persist) {
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {}
  }
  const btn = $("themeToggleBtn");
  const label = $("themeToggleLabel");
  if (btn) {
    btn.setAttribute("aria-pressed", String(next === "dark"));
    btn.setAttribute("aria-label", next === "dark" ? "Switch to light theme" : "Switch to dark theme");
  }
  if (label) {
    label.textContent = next === "dark" ? "Light" : "Dark";
  }
  const chatBtn = $("chatThemeToggleBtn");
  const chatLabel = $("chatThemeToggleLabel");
  if (chatBtn) {
    chatBtn.setAttribute("aria-pressed", String(next === "dark"));
    chatBtn.setAttribute("aria-label", next === "dark" ? "Switch to light theme" : "Switch to dark theme");
  }
  if (chatLabel) {
    chatLabel.textContent = next === "dark" ? "Light" : "Dark";
  }
}

function toggleTheme() {
  applyTheme(getCurrentTheme() === "dark" ? "light" : "dark", true);
}

function closeMobileNav() {
  const topbar = $("topbar");
  const btn = $("mobileNavBtn");
  if (topbar) topbar.classList.remove("nav-open");
  if (btn) btn.setAttribute("aria-expanded", "false");
}

function toggleMobileNav() {
  const topbar = $("topbar");
  const btn = $("mobileNavBtn");
  if (!topbar || !btn) return;
  const open = topbar.classList.toggle("nav-open");
  btn.setAttribute("aria-expanded", String(open));
}

function showPage(name) {
  window.closeDateTimePicker?.();
  closeMobileNav();
  if (isLawEnforcementUser(currentUser) && !["police", "policeManageCases", "changePassword", "aiChat"].includes(name)) {
    showToast("Authorized law-enforcement accounts can access only the Police/SP workspace.");
    name = "police";
  }
  if (!isLawEnforcementUser(currentUser) && ["police", "policeManageCases"].includes(name)) {
    if (currentUser?.role === "citizen") {
      showToast("This section is available only to authorized police or SP accounts.");
      name = "citizenDashboard";
    } else {
      showToast("Please sign in with an authorized police or SP account.");
      name = "login";
      setLoginRole("police");
    }
  }
  if (name !== "aiChat") {
    lastNonChatPage = name;
  }
  document.body.classList.toggle("chat-page-active", name === "aiChat");
  if (name !== "aiChat") window.syncChatViewportHeight?.();
  document.querySelectorAll(".page").forEach(page => page.classList.remove("active"));
  const page = $(`${name}Page`);
  if (page) page.classList.add("active");
  document.querySelectorAll(".nav-link").forEach(button => {
    button.classList.toggle("active", button.dataset.page === name);
  });
  window.scrollTo({ top: 0, behavior: name === "aiChat" ? "auto" : "smooth" });
  if (name === "home") renderHome();
  if (name === "search") renderSearch();
  if (name === "police") renderPolice();
  if (name === "policeManageCases") renderPoliceManageCases();
  if (name === "citizenDashboard") renderCitizenDashboard();
  if (name === "report" || name === "found") fillReporterFields();
  if (name === "register") FindHopeAuth?.resetRegisterFormUi?.();
  if (name === "applySp") window.FindHopeAuth?.resetApplySpUi?.();
  if (name === "aiChat") window.onOpenFindHopeChatPage?.();
}

function exitFindHopeChat() {
  if (window.location.search.includes("view=chat") && window.history?.replaceState) {
    window.history.replaceState({}, "", window.location.pathname || "/");
  }
  const fallback = isLawEnforcementUser(currentUser) ? "police" : "home";
  const target = isLawEnforcementUser(currentUser)
    ? (["police", "policeManageCases"].includes(lastNonChatPage) ? lastNonChatPage : "police")
    : (lastNonChatPage && !["police", "policeManageCases", "aiChat"].includes(lastNonChatPage) ? lastNonChatPage : fallback);
  showPage(target);
}

function updateNav() {
  const nav = $("mainNav");
  const area = $("navActions");
  if (isLawEnforcementUser(currentUser)) {
    const dashLabel = isSpUser(currentUser) ? "SP Dashboard" : "Police Dashboard";
    const actorPrefix = isSpUser(currentUser) ? "SP" : "Officer";
    nav.innerHTML = `<button class="nav-link" data-page="police" onclick="showPage('police')">${dashLabel}</button><button class="nav-link" data-page="policeManageCases" onclick="showPage('policeManageCases')">Manage Cases</button><button class="nav-link" data-page="aiChat" onclick="openFindHopeChat()">Chat with AI</button>`;
    area.innerHTML = `<span class="nav-user-label">${actorPrefix}: ${escapeHTML(currentUser.name)}</span><button class="btn btn-primary" onclick="logout()">Logout</button>`;
    window.syncChatbotContext?.();
    return;
  }
  const badge = unreadNotificationsCount > 0
    ? `<span class="nav-badge" aria-label="${unreadNotificationsCount} unread updates">${unreadNotificationsCount}</span>`
    : "";
  nav.innerHTML = `<button class="nav-link" data-page="home" onclick="showPage('home')">Home</button><button class="nav-link" data-page="search" onclick="showPage('search')">Search Reports</button><button class="nav-link" data-page="citizenDashboard" onclick="requireCitizen('citizenDashboard')">Track My Case ${badge}</button><button class="nav-link" data-page="report" onclick="requireCitizen('report')">Report Missing</button><button class="nav-link" data-page="found" onclick="requireCitizen('found')">Report Found</button><button class="nav-link" data-page="aiChat" onclick="openFindHopeChat()">Chat with AI</button>`;
  if (!currentUser) {
    area.innerHTML = `<button class="btn btn-outline" onclick="showPage('login')">Login</button><button class="btn btn-primary" onclick="showPage('register')">Create account</button>`;
    window.syncChatbotContext?.();
    return;
  }
  area.innerHTML = `<span class="nav-user-label">Hi, ${escapeHTML(currentUser.name.split(" ")[0])}</span><button class="btn btn-primary" onclick="logout()">Logout</button>`;
  window.syncChatbotContext?.();
}

function setLoginRole(role) {
  loginRole = role === "police" ? "police" : role === "sp" ? "sp" : "citizen";
  for (const [id, selected] of [
    ["citizenRoleBtn", loginRole === "citizen"],
    ["policeRoleBtn", loginRole === "police"],
    ["spRoleBtn", loginRole === "sp"]
  ]) {
    $(id)?.classList.toggle("selected", selected);
  }
  const isSp = loginRole === "sp";
  const isPolice = loginRole === "police";
  $("loginPoliceIdWrap")?.classList.toggle("hidden", !isSp);
  if ($("loginPoliceIdLabelText")) {
    $("loginPoliceIdLabelText").textContent = "Superintendent SP ID";
  }
  if ($("loginPoliceId")) {
    $("loginPoliceId").required = isSp;
    $("loginPoliceId").placeholder = "SP-POLICE-01";
  }
  if ($("loginEmailLabelText")) {
    $("loginEmailLabelText").textContent = isPolice ? "Official Email or Police ID" : "Email address";
  }
  if ($("loginEmail")) {
    $("loginEmail").type = isPolice ? "text" : "email";
    $("loginEmail").placeholder = isPolice ? "officer@police.in or KA-BLR-104" : "you@example.com";
  }
  $("policeCreateAccountWrap")?.classList.toggle("hidden", !isPolice);
  if ($("loginSubmitBtn")) {
    $("loginSubmitBtn").textContent = isSp
      ? "Sign in as Superintendent of Police (SP)"
      : isPolice
        ? "Sign in as Police Officer"
        : "Sign in";
  }
}

function togglePassword(inputId, button) {
  const input = $(inputId);
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  button.textContent = show ? "Hide" : "Show";
  button.setAttribute("aria-label", show ? "Hide password" : "Show password");
}

function requireCitizen(page) {
  if (!currentUser) {
    pendingPage = page;
    showToast("Please sign in as a citizen to continue.");
    showPage("login");
    setLoginRole("citizen");
    return;
  }
  if (currentUser.role !== "citizen") {
    showToast("This action is for citizen accounts.");
    return;
  }
  showPage(page);
}

function fillReporterFields() {
  if (!currentUser || currentUser.role !== "citizen") return;
  if ($("mReporter")) $("mReporter").value = currentUser.name;
  if ($("mPhone")) $("mPhone").value = currentUser.phone;
  if ($("mEmail")) $("mEmail").value = currentUser.email;
  if ($("fPhone")) $("fPhone").value = currentUser.phone;
}

function clearPrivateClientViews() {
  if ($("citizenCaseTimeline")) {
    delete $("citizenCaseTimeline").dataset.activeCaseId;
    $("citizenCaseTimeline").innerHTML = '<div class="empty-state">Choose one of your cases or search by Case ID to view its timeline.</div>';
  }
  if ($("citizenCaseId")) $("citizenCaseId").value = "";
  if ($("citizenCases")) $("citizenCases").innerHTML = "";
  if ($("citizenFoundReports")) $("citizenFoundReports").innerHTML = "";
  if ($("citizenNotifications")) $("citizenNotifications").innerHTML = "";
  if (typeof window.clearPoliceClientState === "function") {
    window.clearPoliceClientState();
  }
}

async function logout() {
  try {
    await apiPost("/api/logout");
    currentUser = null;
    unreadNotificationsCount = 0;
    pendingPage = "";
    $("loginForm").reset();
    clearPrivateClientViews();
    setLoginRole("citizen");
    updateNav();
    showToast("You have signed out.");
    showPage("home");
  } catch (error) {
    showToast(error.message);
  }
}

async function refreshCitizenUnreadCount() {
  if (!currentUser || currentUser.role !== "citizen") {
    unreadNotificationsCount = 0;
    return;
  }
  try {
    const { notifications } = await apiGet("/api/notifications");
    unreadNotificationsCount = notifications.filter(item => !item.readAt).length;
    updateNav();
  } catch {
    unreadNotificationsCount = 0;
  }
}

async function signIn(user) {
  $("loginPassword").value = "";
  clearPrivateClientViews();
  currentUser = user;
  await refreshCitizenUnreadCount();
  updateNav();
  showToast(
    isSpUser(user) && user.mustChangePassword
      ? "Signed in as SP. Security notice: please update your initial password."
      : "Signed in successfully."
  );
  const destination = pendingPage || (isLawEnforcementUser(user) ? "police" : "citizenDashboard");
  pendingPage = "";
  showPage(destination);
}

function reportFromCase(item) {
  return {
    id: item.caseId,
    caseId: item.caseId,
    name: item.personName,
    age: item.age,
    gender: item.gender,
    location: item.location,
    lastSeenDate: item.lastSeenDate,
    photo: item.photo,
    status: item.currentStatus,
    submitted: item.createdAt,
    type: "missing"
  };
}

function reportFromFound(item) {
  return {
    id: item.reportId,
    reportId: item.reportId,
    name: "Found-person information",
    age: item.age,
    gender: item.gender,
    location: item.location,
    photo: "",
    status: item.status,
    submitted: item.createdAt,
    type: "found"
  };
}

function photoMarkup(item) {
  const src = safePhotoSrc(item.photo);
  return src
    ? `<img class="person-photo" src="${src}" alt="Submitted report photograph">`
    : '<div class="person-photo">✦</div>';
}

function cardMarkup(item) {
  const title = item.type === "missing" ? (item.name || "Name not provided") : "Found-person information";
  const sub = item.type === "missing"
    ? `Age: ${escapeHTML(item.age ?? "Not known")} · ${escapeHTML(item.gender || "Not specified")}`
    : `Approx. age: ${escapeHTML(item.age ?? "Not known")}${item.gender ? ` · ${escapeHTML(item.gender)}` : ""}`;
  const statusClass = `status-${String(item.status || "").toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  const detailsButton = item.type === "missing"
    ? `<button class="btn btn-outline" onclick="viewPublicCase('${escapeHTML(item.caseId)}')">View details</button>`
    : `<button class="btn btn-outline" onclick="viewPublicFound('${escapeHTML(item.reportId)}')">View details</button>`;

  return `
    <article class="person-card">
      <div class="person-photo-wrap">${photoMarkup(item)}</div>
      <div class="person-info">
        <span class="pill ${statusClass}">${escapeHTML(item.status)}</span>
        <h3>${escapeHTML(title)}</h3>
        <div class="person-meta-list">
          <p>${sub}</p>
          <p>⌖ ${escapeHTML(item.location || "Location not provided")}</p>
          ${item.lastSeenDate ? `<p>Last seen: ${escapeHTML(item.lastSeenDate)}</p>` : ""}
          ${item.caseId ? `<p class="case-id-label">Case ID: ${escapeHTML(item.caseId)}</p>` : ""}
          ${item.reportId ? `<p class="case-id-label">Report ID: ${escapeHTML(item.reportId)}</p>` : ""}
        </div>
        <div class="card-actions">${detailsButton}</div>
      </div>
    </article>
  `;
}

async function renderHome() {
  const recentEl = $("recentCards");
  if (recentEl && !recentEl.children.length) {
    recentEl.innerHTML = '<div class="skeleton-card"><div class="skeleton-line"></div><div class="skeleton-line short"></div></div>';
  }
  try {
    const [{ reports }, { reports: foundReports }, { stats }] = await Promise.all([
      apiGet("/api/public/reports"),
      apiGet("/api/public/found-reports"),
      apiGet("/api/public/stats")
    ]);
    const missingReports = reports
      .filter(report => !["Person Found", "Case Closed"].includes(report.currentStatus))
      .map(reportFromCase);
    publicFoundCache = foundReports;
    const publicFound = foundReports.map(reportFromFound);

    if ($("statTotalMissing")) $("statTotalMissing").textContent = stats.totalMissing;
    $("statMissing").textContent = stats.activeMissing;
    $("statFound").textContent = stats.totalFound;
    $("statResolved").textContent = stats.resolvedCases;

    const query = ($("homeSearchInput")?.value || "").trim().toLowerCase();
    const filter = $("homeStatusFilter")?.value || "all";
    const items = [...missingReports, ...publicFound]
      .filter(item => {
        const hay = [item.caseId, item.reportId, item.name, item.location, item.status].join(" ").toLowerCase();
        return (!query || hay.includes(query)) && (filter === "all" || item.status === filter);
      })
      .sort((left, right) => new Date(right.submitted) - new Date(left.submitted))
      .slice(0, query || filter !== "all" ? 9 : 3);

    recentEl.innerHTML = items.length
      ? items.map(cardMarkup).join("")
      : (query || filter !== "all")
        ? '<div class="empty-state">No verified active reports match that search filter.</div>'
        : stats.awaitingVerification > 0
          ? `<div class="empty-state">${stats.awaitingVerification} submitted report${stats.awaitingVerification === 1 ? " is" : "s are"} currently awaiting police verification before public listing.</div>`
          : stats.resolvedCases > 0
            ? `<div class="empty-state">No active missing alerts are open right now. ${stats.resolvedCases} reported case${stats.resolvedCases === 1 ? " has" : "s have"} been resolved or closed.</div>`
            : '<div class="empty-state">No verified reports have been published yet.</div>';
    $("recentClosedCards").innerHTML = stats.resolvedCases > 0
      ? `<div class="empty-state">${stats.resolvedCases} resolved or closed case${stats.resolvedCases === 1 ? "" : "s"} out of ${stats.totalMissing} total missing report${stats.totalMissing === 1 ? "" : "s"} (${stats.totalFound} found-person report${stats.totalFound === 1 ? "" : "s"} logged). Full closure details remain private in the authorized police dashboard.</div>`
      : '<div class="empty-state">Closed case details are available only in the authorized police dashboard.</div>';
  } catch (error) {
    if (recentEl) recentEl.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

async function renderSearch() {
  const requestNumber = ++searchRequest;
  const query = ($("searchInput").value || "").trim().toLowerCase();
  const district = ($("searchDistrictFilter")?.value || "").trim();
  const dateFrom = ($("searchDateFromFilter")?.value || "").trim();
  const filter = $("statusFilter").value || "all";
  const params = new URLSearchParams();
  if (district) params.set("district", district);
  if (dateFrom) params.set("dateFrom", dateFrom);
  try {
    const [{ reports }, { reports: foundReports }, mapRes, disRes] = await Promise.all([
      apiGet(`/api/public/reports?${params.toString()}`),
      apiGet("/api/public/found-reports"),
      apiGet(`/api/public/map-cases?${params.toString()}`).catch(() => ({ markers: [] })),
      apiGet("/api/public/disasters").catch(() => ({ incidents: [] }))
    ]);
    const disBanner = $("publicDisasterBanner");
    const activeIncidents = (disRes?.incidents || []).filter(i => i.status === "Active");
    if (disBanner) {
      if (activeIncidents.length) {
        disBanner.classList.remove("hidden");
        disBanner.innerHTML = `<strong>Active Disaster Emergency Mode:</strong> ${activeIncidents.map(i => `${escapeHTML(i.title)} (${escapeHTML(i.district)})`).join(" · ")}`;
      } else {
        disBanner.classList.add("hidden");
      }
    }
    if (requestNumber !== searchRequest) return;
    publicFoundCache = foundReports;
    const searchable = [...reports.map(reportFromCase), ...foundReports.map(reportFromFound)];
    const matches = searchable.filter(item => {
      const haystack = [item.caseId, item.reportId, item.name, item.location, item.district, item.city, item.status].join(" ").toLowerCase();
      return haystack.includes(query) && (filter === "all" || item.status === filter);
    });
    if ($("publicMapContainer") && window.FindHopeMap) {
      window.FindHopeMap.renderInteractiveMap("publicMapContainer", mapRes.markers || [], {
        onSelectCase: caseId => viewPublicCase(caseId)
      });
    }
    $("searchCards").innerHTML = matches.length
      ? matches.map(cardMarkup).join("")
      : '<div class="empty-state">No matching verified reports found.</div>';
    $("recentClosedSearchCards").innerHTML = '<div class="empty-state">Closed case details are available only in the authorized police dashboard.</div>';
  } catch (error) {
    $("searchCards").innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

async function viewPublicCase(caseId) {
  try {
    const { report: item } = await apiGet(`/api/public/reports/${encodeURIComponent(caseId)}`);
    activePublicCaseRecord = item;
    const safePhoto = safePhotoSrc(item.photo);
    const fields = [
      ["Case ID", item.caseId],
      ["Age", item.age],
      ["Gender", item.gender],
      ["Height (cm)", item.height],
      ["Build", item.build],
      ["Identification marks", item.identificationMarks],
      ["Languages spoken", item.languages],
      ["Date last seen", [item.lastSeenDate, item.lastSeenTime].filter(Boolean).join(" ")],
      ["Last-seen location", item.location],
      ["Clothing worn", item.clothing],
      ["Assigned station", item.assignedStation],
      ["Current status", item.currentStatus],
      ["Last updated", formatDateTime(item.updatedAt)]
    ];

    $("detailContent").innerHTML = `
      <div class="back-row">
        <button class="text-btn" onclick="showPage('search')">← Back to reports</button>
      </div>
      <article class="detail-card">
        <div class="detail-header">
          <div>
            <span class="eyebrow">POLICE-VERIFIED MISSING-PERSON REPORT</span>
            <h2>${escapeHTML(item.personName || "Missing person")}</h2>
          </div>
          <div class="detail-actions">
            <button class="btn btn-outline btn-small" type="button" onclick="openMissingPoster(activePublicCaseRecord)">Print Missing Poster</button>
            <button class="btn btn-primary btn-small" type="button" onclick="openTipModal(activePublicCaseRecord.caseId, activePublicCaseRecord.personName)">Submit Sighting / Tip</button>
          </div>
        </div>
        <div class="translate-strip">
          <span>Translate Summary:</span>
          <button class="btn btn-outline btn-small" type="button" onclick="FindHopeCommunity.translateElementText('${escapeHTML(`${item.personName || "Missing person"}, age ${item.age}, last seen at ${item.location} on ${item.lastSeenDate}. Case ${item.caseId}.`)}', 'kn', 'detail-translate-out')">ಕನ್ನಡ</button>
          <button class="btn btn-outline btn-small" type="button" onclick="FindHopeCommunity.translateElementText('${escapeHTML(`${item.personName || "Missing person"}, age ${item.age}, last seen at ${item.location} on ${item.lastSeenDate}. Case ${item.caseId}.`)}', 'hi', 'detail-translate-out')">हिन्दी</button>
          <button class="btn btn-outline btn-small" type="button" onclick="FindHopeCommunity.translateElementText('${escapeHTML(`${item.personName || "Missing person"}, age ${item.age}, last seen at ${item.location} on ${item.lastSeenDate}. Case ${item.caseId}.`)}', 'en', 'detail-translate-out')">English</button>
        </div>
        <div id="detail-translate-out" class="notice hidden" style="margin-bottom:12px"></div>
        ${safePhoto ? `<img class="detail-photo" src="${safePhoto}" alt="Report photo">` : ""}
        <div class="detail-grid">
          ${fields.map(([label, value]) => `<div class="detail-field"><small>${escapeHTML(label)}</small><strong>${escapeHTML(value === 0 ? "0" : (value || "Not provided"))}</strong></div>`).join("")}
        </div>
      </article>
    `;
    showPage("detail");
  } catch (error) {
    showToast(error.message);
  }
}

function viewPublicFound(reportId) {
  const item = publicFoundCache.find(report => report.reportId === reportId);
  if (!item) {
    showToast("This found-person summary is no longer available.");
    return;
  }
  const fields = [
    ["Report ID", item.reportId],
    ["Approximate age", item.age ?? "Not provided"],
    ["Gender", item.gender || "Not specified"],
    ["Approximate height (cm)", item.height || "Not provided"],
    ["Clothing / appearance", item.clothing || "Not provided"],
    ["Found at", item.location],
    ["Date and time", formatDateTime(item.foundDateTime)],
    ["Additional observations", item.notes || "Not provided"],
    ["Status", item.status]
  ];
  $("detailContent").innerHTML = `
    <div class="back-row">
      <button class="text-btn" onclick="showPage('search')">← Back to reports</button>
    </div>
    <article class="detail-card">
      <span class="eyebrow">POLICE-REVIEWED FOUND-PERSON SUMMARY</span>
      <h2>Found-person report ${escapeHTML(item.reportId)}</h2>
      <div class="notice">Photographs and reporter contact numbers are omitted publicly to protect potentially vulnerable individuals.</div>
      <div class="detail-grid">
        ${fields.map(([label, value]) => `<div class="detail-field"><small>${escapeHTML(label)}</small><strong>${escapeHTML(value)}</strong></div>`).join("")}
      </div>
    </article>
  `;
  showPage("detail");
}

function openTipModal(caseId, personName) {
  $("tipForm").reset();
  $("tipPhotoPreview")?.classList.add("hidden");
  $("tipPhotoPreview")?.removeAttribute("src");
  $("tipCaseId").value = caseId;
  $("tipModalCaseLabel").textContent = `Submitting confidential lead for ${caseId} (${personName}).`;
  if (currentUser && currentUser.role === "citizen") {
    $("tipReporterName").value = currentUser.name;
    $("tipReporterContact").value = currentUser.phone || currentUser.email;
  }
  openModal("tipModal");
}

function initAuthAndPublicHandlers() {
  $("loginForm").addEventListener("submit", async event => {
    event.preventDefault();
    const submitBtn = event.target.querySelector('button[type="submit"]');
    setButtonBusy(submitBtn, true, "Signing in...");
    try {
      const rawLogin = $("loginEmail").value.trim();
      const email = rawLogin.toLowerCase();
      const password = $("loginPassword").value;
      const result = loginRole === "sp"
        ? await apiPost("/api/sp/login", {
          email,
          spId: $("loginPoliceId").value.trim().toUpperCase(),
          password
        })
        : loginRole === "police"
          ? await apiPost("/api/police/login", {
            identifier: rawLogin,
            password
          })
          : await apiPost("/api/citizens/login", { email, password });

      if (result.requiresTwoFactor) {
        $("loginPassword").value = "";
        FindHopeAuth.showTwoFactorChallengeScreen(result);
        showToast(result.demoMode ? "2FA Demo OTP generated." : "Enter the 6-digit Two-Factor code.");
        return;
      }
      await signIn(result.user);
    } catch (error) {
      if (error.data?.reason === "verification_required") {
        FindHopeAuth.showVerificationScreen(error.data);
        showToast(error.message);
        return;
      }
      if (error.data?.reason === "pending_approval" || error.data?.reason === "approval_rejected") {
        FindHopeAuth.showPoliceApprovalStatusNotice(error.data);
        showToast(error.message);
        return;
      }
      showToast(error.message || "Unable to verify your login. Please try again.");
    } finally {
      setButtonBusy(submitBtn, false);
    }
  });

  previewFile("tipPhoto", "tipPhotoPreview");

  $("tipForm").addEventListener("submit", async event => {
    event.preventDefault();
    const caseId = $("tipCaseId").value;
    const submitBtn = event.target.querySelector('button[type="submit"]');
    setButtonBusy(submitBtn, true, "Sending tip...");
    try {
      const tipDate = $("tipDate").value.trim();
      const tipTime = $("tipTime").value.trim();
      const tipEndpoint = `/api/public/reports/${encodeURIComponent(caseId)}/tips`;
      const result = await apiPost(tipEndpoint, {
        caseId,
        sightingLocation: $("tipLocation").value.trim(),
        district: $("tipDistrict")?.value.trim() || "",
        sightingDateTime: `${tipDate}T${tipTime}`,
        description: $("tipDescription").value.trim(),
        photo: $("tipPhotoPreview")?.classList.contains("hidden") ? "" : ($("tipPhotoPreview")?.src || ""),
        reporterName: $("tipReporterName").value.trim(),
        reporterContact: $("tipReporterContact").value.trim(),
        website: $("tipWebsite")?.value || ""
      });
      closeModal("tipModal");
      $("tipForm").reset();
      $("tipPhotoPreview")?.classList.add("hidden");
      showToast(`Thank you. Tip ${result.tipId} has been forwarded privately to police.`);
    } catch (error) {
      showToast(error.message);
    } finally {
      setButtonBusy(submitBtn, false);
    }
  });

  $("homeSearchInput")?.addEventListener("input", renderHome);
  $("homeStatusFilter")?.addEventListener("change", renderHome);
  $("searchInput").addEventListener("input", renderSearch);
  $("searchDistrictFilter")?.addEventListener("input", renderSearch);
  $("searchDateFromFilter")?.addEventListener("change", renderSearch);
  $("statusFilter").addEventListener("change", renderSearch);
}

window.addEventListener("DOMContentLoaded", () => {
  applyTheme(getCurrentTheme(), false);
  window.FindHopePwa?.initAccessibilityAndPwa();
});

window.addEventListener("load", async () => {
  applyTheme(getCurrentTheme(), false);
  initAuthAndPublicHandlers();
  FindHopeAuth.initRegistrationAndSecurityHandlers();
  initCitizenHandlers();
  initPoliceHandlers();
  setLoginRole("citizen");

  try {
    const result = await apiGet("/api/session");
    currentUser = result.user;
    await refreshCitizenUnreadCount();
  } catch (error) {
    if (error.status !== 401) showToast(error.message);
  }
  updateNav();
  const initialParams = new URLSearchParams(window.location.search);
  const deepCaseId = (initialParams.get("case") || "").trim().toUpperCase();
  if (initialParams.get("view") === "chat") {
    showPage("aiChat");
  } else if (deepCaseId) {
    if (isLawEnforcementUser(currentUser)) {
      await showPage("policeManageCases");
      window.showPoliceCase?.(deepCaseId);
    } else if (currentUser?.role === "citizen") {
      await showPage("citizenDashboard");
      await showCitizenCase?.(deepCaseId, true);
    } else {
      await viewPublicCase(deepCaseId);
    }
  } else if (isLawEnforcementUser(currentUser)) {
    showPage("police");
  } else {
    renderHome();
  }
});
