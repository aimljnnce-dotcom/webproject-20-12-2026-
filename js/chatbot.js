(function () {
  const CHAT_CONV_STORAGE = "findhope_chat_conv";
  const GUEST_HISTORY_STORAGE = "findhope_guest_chat_threads";
  const CHAT_LANG_STORAGE = "findhope_chat_lang";
  const CHAT_TTS_STORAGE = "findhope_chat_tts";

  let viewportListenersBound = false;

  const state = {
    sending: false,
    pendingUserMessage: "",
    listening: false,
    autoSpeak: false,
    language: "auto",
    conversationId: "",
    roleKey: "public:guest",
    aiConfigured: false,
    aiProvider: null,
    sidebarCollapsedDesktop: false,
    sidebarOpenMobile: false,
    conversations: [],
    messages: [],
    recognition: null
  };

  function safeStorageGet(key, fallback = "") {
    try {
      return localStorage.getItem(key) || fallback;
    } catch {
      return fallback;
    }
  }

  function safeStorageSet(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {}
  }

  function safeSessionGet(key, fallback = "") {
    try {
      return sessionStorage.getItem(key) || fallback;
    } catch {
      return fallback;
    }
  }

  function safeSessionSet(key, value) {
    try {
      sessionStorage.setItem(key, value);
    } catch {}
  }

  function generateUuid() {
    return (window.crypto && crypto.randomUUID)
      ? crypto.randomUUID()
      : `conv-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  }

  function roleStorageSuffix() {
    if (!currentUser) return "public:guest";
    return `${currentUser.role}:${currentUser.id}`;
  }

  function getOrCreateConversationId() {
    const key = `${CHAT_CONV_STORAGE}:${roleStorageSuffix()}`;
    let convId = safeStorageGet(key);
    if (!convId) {
      convId = generateUuid();
      safeStorageSet(key, convId);
    }
    return convId;
  }

  function readGuestThreads() {
    try {
      const parsed = JSON.parse(safeSessionGet(GUEST_HISTORY_STORAGE, "{}"));
      return (parsed && typeof parsed === "object") ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeGuestThreads(threads) {
    safeSessionSet(GUEST_HISTORY_STORAGE, JSON.stringify(threads));
  }

  function summarizeGuestConversations(threads) {
    return Object.entries(threads)
      .filter(([, msgs]) => Array.isArray(msgs) && msgs.length)
      .map(([conversationId, msgs]) => {
        const rawTitle = String(msgs[0]?.message || "New conversation").trim().replace(/\s+/g, " ");
        return {
          conversationId,
          title: rawTitle.length > 50 ? `${rawTitle.slice(0, 47)}...` : rawTitle,
          messageCount: msgs.length,
          updatedAt: msgs[msgs.length - 1]?.createdAt || ""
        };
      })
      .reverse()
      .slice(0, 20);
  }

  function formatChatMarkdown(rawText) {
    const escaped = escapeHTML(String(rawText || ""));
    const lines = escaped.split(/\r?\n/);
    const chunks = [];
    let listItems = [];

    const flushList = () => {
      if (listItems.length) {
        chunks.push(`<ul>${listItems.join("")}</ul>`);
        listItems = [];
      }
    };

    const inlineFormat = text => text
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\n]+?)\*/g, "$1<em>$2</em>");

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        flushList();
        continue;
      }
      if (/^---+$/.test(trimmed)) {
        flushList();
        chunks.push("<hr>");
        continue;
      }
      const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
      if (headingMatch) {
        flushList();
        chunks.push(`<h4>${inlineFormat(headingMatch[1])}</h4>`);
        continue;
      }
      const bulletMatch = trimmed.match(/^(?:•|-|\*|\d+\.)\s+(.+)$/);
      if (bulletMatch) {
        listItems.push(`<li>${inlineFormat(bulletMatch[1])}</li>`);
      } else {
        flushList();
        chunks.push(`<p>${inlineFormat(trimmed)}</p>`);
      }
    }
    flushList();
    return chunks.join("") || `<p>${escaped}</p>`;
  }

  function defaultSuggestionsForRole(role, lang) {
    if (role === "police" || role === "sp") {
      if (lang === "hi") {
        return [
          "सत्यापन के लिए लंबित केस दिखाएं",
          "केस सत्यापन प्रक्रिया समझाएं",
          "हाल ही में बंद हुए केस दिखाएं",
          "केस को औपचारिक रूप से बंद कैसे करें?",
          "Manage Cases की सुविधाएं बताएं"
        ];
      }
      return lang === "kn"
        ? [
          "ಬಾಕಿ ಇರುವ ಪ್ರಕರಣಗಳನ್ನು ತೋರಿಸಿ",
          "ಪ್ರಕರಣ ಪರಿಶೀಲನೆಯನ್ನು ವಿವರಿಸಿ",
          "ಇತ್ತೀಚೆಗೆ ಮುಚ್ಚಿದ ಪ್ರಕರಣಗಳನ್ನು ಹುಡುಕಿ",
          "ಪ್ರಕರಣವನ್ನು ಹೇಗೆ ಮುಚ್ಚುವುದು?",
          "Manage Cases ವೈಶಿಷ್ಟ್ಯಗಳನ್ನು ವಿವರಿಸಿ"
        ]
        : [
          "Show pending cases",
          "Explain case verification",
          "Find recently closed cases",
          "How do I close a case?",
          "Explain case-management features"
        ];
    }
    if (lang === "hi") {
      return [
        "लापता व्यक्ति की रिपोर्ट कैसे दर्ज करें?",
        "मैं अपनी शिकायत की स्थिति कैसे ट्रैक करूं?",
        "रिपोर्ट के लिए कौन-से विवरण और फोटो ज़रूरी हैं?",
        "Person Found और Case Closed में क्या अंतर है?",
        "पुलिस से संपर्क कैसे करें?"
      ];
    }
    return lang === "kn"
      ? [
        "ಕಾಣೆಯಾದ ವ್ಯಕ್ತಿಯ ಬಗ್ಗೆ ದೂರು ನೀಡುವುದು ಹೇಗೆ?",
        "ನನ್ನ ದೂರಿನ ಸ್ಥಿತಿಯನ್ನು ಹೇಗೆ ಪರಿಶೀಲಿಸುವುದು?",
        "ದೂರಿಗೆ ಯಾವ ವಿವರಗಳು ಮತ್ತು ಫೋಟೋ ಅಗತ್ಯವಿದೆ?",
        "Person Found ಎಂದರೆ ಏನು?",
        "ಪೊಲೀಸರನ್ನು ಹೇಗೆ ಸಂಪರ್ಕಿಸುವುದು?"
      ]
      : [
        "How do I report a missing person?",
        "How can I track my complaint?",
        "What details are required?",
        "What does Person Found mean?",
        "How do I contact the police?"
      ];
  }

  function ensureLauncherDom() {
    const root = $("chatbotRoot");
    if (!root || $("chatbotLauncher")) return;
    root.innerHTML = `
      <button id="chatbotLauncher" class="fh-chatbot-launcher" type="button" aria-label="Chat with FindHope AI">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
          <path d="M9.5 9.5h.01M14.5 9.5h.01"/>
        </svg>
        <span id="chatbotLauncherLabel">Chat with AI</span>
      </button>
    `;
    $("chatbotLauncher").addEventListener("click", openChatbotPage);
  }

  function ensureFullPageDom() {
    const page = $("aiChatPage");
    if (!page || $("chatPageForm")) return;
    page.innerHTML = `
      <div class="fh-ai-sidebar-backdrop" id="chatSidebarBackdrop"></div>

      <aside class="fh-ai-sidebar" id="chatSidebar" aria-label="Chat history and navigation">
        <div class="fh-ai-sidebar-top">
          <div class="fh-ai-brand-chip">
            <span class="fh-ai-logo-badge" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 3l1.9 4.5L18.5 9l-4.6 1.5L12 15l-1.9-4.5L5.5 9l4.6-1.5z"/>
              </svg>
            </span>
            <span>FindHope AI</span>
          </div>
          <button class="fh-ai-sidebar-close" id="chatSidebarCloseBtn" type="button" aria-label="Close sidebar">×</button>
        </div>

        <button class="fh-ai-new-chat-btn" id="chatSidebarNewBtn" type="button">+ New Chat</button>

        <div class="fh-ai-sidebar-scroll">
          <section>
            <div class="fh-ai-side-section-head">
              <span class="fh-ai-side-label">Recent Conversations</span>
              <button class="fh-ai-clear-link" id="chatClearBtn" type="button">Clear history</button>
            </div>
            <div class="fh-ai-history-list" id="chatConversationsList"></div>
          </section>

          <section>
            <div class="fh-ai-side-section-head">
              <span class="fh-ai-side-label">Suggested Questions</span>
            </div>
            <div class="fh-ai-side-suggestions" id="chatSidebarSuggestions"></div>
          </section>

          <section>
            <div class="fh-ai-side-section-head">
              <span class="fh-ai-side-label">Help &amp; Support</span>
            </div>
            <div class="fh-ai-support-card" id="chatSupportCard"></div>
          </section>
        </div>

        <div class="fh-ai-sidebar-profile" id="chatSidebarProfile"></div>
      </aside>

      <div class="fh-ai-main">
        <header class="fh-ai-header">
          <div class="fh-ai-header-left">
            <button class="fh-ai-hdr-btn" id="chatHistoryToggleBtn" type="button" aria-label="Toggle chat history sidebar">
              ☰ <span class="fh-btn-hide-xs">Chat History</span>
            </button>
            <div class="fh-ai-brand-chip">
              <span class="fh-ai-logo-badge" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 3l1.9 4.5L18.5 9l-4.6 1.5L12 15l-1.9-4.5L5.5 9l4.6-1.5z"/>
                </svg>
              </span>
              <div class="fh-ai-title-stack">
                <strong id="chatPageTitle">FindHope AI Assistant</strong>
                <div class="fh-ai-online-row">
                  <span class="fh-chat-status-dot" id="chatStatusDot"></span>
                  <span id="chatOnlineText">Online · English &amp; ಕನ್ನಡ</span>
                </div>
              </div>
            </div>
          </div>

          <div class="fh-ai-header-actions">
            <select id="chatLanguageSelect" class="fh-ai-lang-select" aria-label="Language selector">
              <option value="auto">Auto (EN/ಕನ್ನಡ/हिन्दी)</option>
              <option value="en">English</option>
              <option value="kn">ಕನ್ನಡ</option>
              <option value="hi">हिन्दी (Hindi)</option>
            </select>
            <button class="fh-ai-hdr-btn" id="chatHeaderNewBtn" type="button">+ New Chat</button>
            <a class="fh-ai-hdr-btn" id="chatNewTabLink" href="?view=chat" target="_blank" rel="noopener">Open in New Tab</a>
            <button class="fh-ai-hdr-btn" id="chatThemeToggleBtn" type="button" onclick="toggleTheme()" aria-label="Switch color theme" aria-pressed="false">
              <span id="chatThemeToggleLabel">Dark</span> Theme
            </button>
            <button class="fh-ai-hdr-btn primary" id="chatBackBtn" type="button" onclick="exitFindHopeChat()">Back to FindHope</button>
          </div>
        </header>

        <div class="fh-ai-safety-strip" id="chatSafetyStrip">
          Emergency? Call local police (112) immediately. AI chat guides you but does not file an official police complaint.
        </div>

        <div class="fh-ai-scroll-area" id="chatScrollArea">
          <div class="fh-ai-stream" id="chatStream"></div>
        </div>

        <div class="fh-ai-composer-outer">
          <div class="fh-ai-composer-inner">
            <div class="fh-chat-voice-notice hidden" id="chatVoiceNotice" role="status"></div>
            <form id="chatPageForm" class="fh-ai-composer-box">
              <textarea id="chatPageInput" rows="2" maxlength="1500" placeholder="Ask FindHope AI anything..." aria-label="Message FindHope AI Assistant"></textarea>
              <div class="fh-ai-composer-toolbar">
                <div class="fh-ai-composer-tools-left">
                  <button class="fh-chat-tool-btn" id="chatMicBtn" type="button" title="Voice input (English / ಕನ್ನಡ)" aria-label="Voice input">
                    🎤 <span class="fh-btn-hide-xs">Voice</span>
                  </button>
                  <button class="fh-chat-tool-btn" id="chatTtsBtn" type="button" title="Toggle voice readout" aria-pressed="false">
                    🔊 <span class="fh-btn-hide-xs" id="chatTtsLabel">Read Replies</span>
                  </button>
                </div>
                <div style="display:flex;align-items:center;gap:12px;margin-left:auto;flex-shrink:0">
                  <span class="fh-ai-input-hint">Enter to send · Shift+Enter for new line</span>
                  <button class="fh-chat-send-btn" id="chatPageSendBtn" type="submit">Send</button>
                </div>
              </div>
            </form>
          </div>
        </div>
      </div>
    `;

    $("chatSidebarBackdrop").addEventListener("click", closeMobileSidebar);
    $("chatSidebarCloseBtn").addEventListener("click", closeMobileSidebar);
    $("chatSidebarNewBtn").addEventListener("click", startNewConversation);
    $("chatHeaderNewBtn").addEventListener("click", startNewConversation);
    $("chatClearBtn").addEventListener("click", clearChatbotConversation);
    $("chatMicBtn").addEventListener("click", toggleVoiceRecognition);
    $("chatTtsBtn").addEventListener("click", toggleAutoSpeak);

    $("chatHistoryToggleBtn").addEventListener("click", () => {
      if (window.innerWidth <= 960) {
        state.sidebarOpenMobile = !state.sidebarOpenMobile;
      } else {
        state.sidebarCollapsedDesktop = !state.sidebarCollapsedDesktop;
      }
      applySidebarState();
    });

    $("chatLanguageSelect").addEventListener("change", event => {
      state.language = event.target.value;
      safeStorageSet(CHAT_LANG_STORAGE, state.language);
      renderAllChatViews();
    });

    const input = $("chatPageInput");
    input.addEventListener("input", autoSizeInput);
    input.addEventListener("focus", () => {
      setTimeout(() => {
        syncChatViewportHeight();
        scrollStreamToBottom();
      }, 120);
    });
    input.addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        if (!state.sending) $("chatPageForm").requestSubmit();
      }
    });

    $("chatPageForm").addEventListener("submit", async event => {
      event.preventDefault();
      if (state.sending) return;
      const text = $("chatPageInput").value.trim();
      if (!text) {
        $("chatPageInput").value = "";
        autoSizeInput();
        return;
      }
      $("chatPageInput").value = "";
      autoSizeInput();
      hideVoiceNotice();
      await sendChatbotMessage(text);
    });

    if (typeof applyTheme === "function" && typeof getCurrentTheme === "function") {
      applyTheme(getCurrentTheme(), false);
    }
  }

  function applySidebarState() {
    const page = $("aiChatPage");
    if (!page) return;
    page.classList.toggle("sidebar-open", state.sidebarOpenMobile);
    page.classList.toggle("sidebar-collapsed", state.sidebarCollapsedDesktop);
  }

  function closeMobileSidebar() {
    state.sidebarOpenMobile = false;
    applySidebarState();
  }

  function autoSizeInput() {
    const input = $("chatPageInput");
    if (!input) return;
    const compact = document.body?.classList.contains("chat-compact-viewport");
    const minHeight = compact ? 36 : 44;
    const maxHeight = compact ? 88 : 150;
    input.style.height = "auto";
    input.style.height = `${Math.min(maxHeight, Math.max(minHeight, input.scrollHeight))}px`;
  }

  /** Syncs the full-screen chat container with the live visual viewport (mobile keyboards & safe areas). */
  function syncChatViewportHeight() {
    const root = document.documentElement;
    const body = document.body;
    if (!root || !body) return;
    if (!body.classList.contains("chat-page-active")) {
      root.style.removeProperty("--fh-chat-vh");
      body.classList.remove("chat-compact-viewport");
      return;
    }
    const vv = window.visualViewport;
    const rawHeight = vv ? vv.height : window.innerHeight;
    const viewportHeight = Math.max(280, Math.round(rawHeight || window.innerHeight || 0));
    if (viewportHeight > 0) {
      root.style.setProperty("--fh-chat-vh", `${viewportHeight}px`);
      body.classList.toggle("chat-compact-viewport", viewportHeight <= 560);
    }
    if (vv && vv.offsetTop > 0) {
      window.scrollTo(0, 0);
    }
    autoSizeInput();
  }

  function bindViewportListeners() {
    if (viewportListenersBound) return;
    viewportListenersBound = true;
    window.addEventListener("resize", syncChatViewportHeight);
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", syncChatViewportHeight);
      window.visualViewport.addEventListener("scroll", syncChatViewportHeight);
    }
  }

  function openChatbotPage() {
    ensureLauncherDom();
    ensureFullPageDom();
    showPage("aiChat");
  }

  function onOpenFindHopeChatPage() {
    ensureFullPageDom();
    bindViewportListeners();
    applySidebarState();
    renderAllChatViews();
    syncChatViewportHeight();
    setTimeout(() => {
      syncChatViewportHeight();
      $("chatPageInput")?.focus();
      scrollStreamToBottom();
    }, 50);
  }

  function scrollStreamToBottom() {
    const area = $("chatScrollArea");
    if (area) area.scrollTop = area.scrollHeight;
  }

  function renderHeaderAndSafety() {
    const role = currentUser?.role || "public";
    const isPolice = role === "police" || role === "sp";
    const isKannada = state.language === "kn";

    if ($("chatbotLauncherLabel")) {
      $("chatbotLauncherLabel").textContent = isPolice ? "Police AI" : "Chat with AI";
    }
    if ($("chatPageTitle")) {
      $("chatPageTitle").textContent = isPolice
        ? (isKannada ? "FindHope ಪೊಲೀಸ್ AI ಸಹಾಯಕ" : "FindHope Police AI Assistant")
        : (isKannada ? "FindHope AI ಸಹಾಯಕ" : "FindHope AI Assistant");
    }
    if ($("chatOnlineText")) {
      const providerLabel = state.aiConfigured
        ? `Online · AI Ready${state.aiProvider ? ` (${state.aiProvider.toUpperCase()})` : ""}`
        : "Setup Required · Add API Key";
      $("chatOnlineText").textContent = isPolice ? `${providerLabel} · Officer Portal` : `${providerLabel} · English & ಕನ್ನಡ`;
    }
    if ($("chatStatusDot")) {
      $("chatStatusDot").classList.toggle("fallback", !state.aiConfigured);
    }
    if ($("chatLanguageSelect")) {
      $("chatLanguageSelect").value = state.language;
    }
    if ($("chatSafetyStrip")) {
      $("chatSafetyStrip").textContent = isPolice
        ? (isKannada
          ? "ಅಧಿಕೃತ ಪೊಲೀಸ್ ಸಹಾಯಕ (ಓದಲು-ಮಾತ್ರ): AI ಸ್ವಯಂಚಾಲಿತವಾಗಿ ಪ್ರಕರಣಗಳನ್ನು ಬದಲಾಯಿಸುವುದಿಲ್ಲ ಅಥವಾ ಮುಚ್ಚುವುದಿಲ್ಲ."
          : "Authorized Police Read-Only Assistant: AI never modifies or closes cases automatically. Use Manage Cases for explicit closure.")
        : (isKannada
          ? "ತುರ್ತು ಸೂಚನೆ: ಯಾರಾದರೂ ಈಗ ಕಾಣೆಯಾಗಿದ್ದರೆ ತಕ್ಷಣ ಪೊಲೀಸರಿಗೆ (112) ಕರೆ ಮಾಡಿ. ಈ ಚಾಟ್ ಅಧಿಕೃತ ದೂರು ದಾಖಲಿಸುವುದಿಲ್ಲ."
          : "Emergency? Call local police (112) immediately. AI chat guides you but does not file an official police complaint.");
    }
    if ($("chatTtsBtn")) {
      $("chatTtsBtn").classList.toggle("active", state.autoSpeak);
      $("chatTtsBtn").setAttribute("aria-pressed", String(state.autoSpeak));
    }
    if ($("chatPageInput")) {
      $("chatPageInput").placeholder = state.language === "kn"
        ? "FindHope AI ಗೆ ಕನ್ನಡ ಅಥವಾ ಇಂಗ್ಲಿಷ್‌ನಲ್ಲಿ ಕೇಳಿ..."
        : state.language === "hi"
          ? "FindHope AI से हिन्दी या अंग्रेज़ी में पूछें..."
          : "Ask FindHope AI anything...";
    }
  }

  function renderSidebar() {
    const role = currentUser?.role || "public";
    const isPolice = role === "police" || role === "sp";
    const langKey = state.language === "kn" ? "kn" : state.language === "hi" ? "hi" : "en";

    const listEl = $("chatConversationsList");
    if (listEl) {
      if (!state.conversations.length) {
        listEl.innerHTML = `<div class="muted" style="font-size:12px;padding:4px">No previous conversations yet.</div>`;
      } else {
        listEl.innerHTML = state.conversations.map(conv => `
          <button class="fh-ai-history-item ${conv.conversationId === state.conversationId ? "active" : ""}" type="button" data-conv-id="${escapeHTML(conv.conversationId)}">
            <span class="fh-ai-history-title">${escapeHTML(conv.title)}</span>
            <span class="fh-ai-history-count">${escapeHTML(conv.messageCount)}</span>
          </button>
        `).join("");
        listEl.querySelectorAll("[data-conv-id]").forEach(btn => {
          btn.addEventListener("click", () => switchConversation(btn.dataset.convId));
        });
      }
    }

    const sideSuggEl = $("chatSidebarSuggestions");
    if (sideSuggEl) {
      const suggestions = defaultSuggestionsForRole(role, langKey);
      sideSuggEl.innerHTML = suggestions.map(q =>
        `<button class="fh-ai-side-prompt" type="button">${escapeHTML(q)}</button>`
      ).join("");
      sideSuggEl.querySelectorAll(".fh-ai-side-prompt").forEach(btn => {
        btn.addEventListener("click", () => {
          closeMobileSidebar();
          sendChatbotMessage(btn.textContent.trim());
        });
      });
    }

    const supportEl = $("chatSupportCard");
    if (supportEl) {
      if (isPolice) {
        supportEl.innerHTML = `
          <div>Authorized case guidance for police workflows. Always perform verification and closure explicitly inside FindHope.</div>
          <div class="fh-ai-support-links">
            <button class="fh-ai-mini-link" type="button" onclick="showPage('police')">Police Dashboard</button>
            <button class="fh-ai-mini-link" type="button" onclick="showPage('policeManageCases')">Manage Cases</button>
          </div>
        `;
      } else {
        supportEl.innerHTML = `
          <div>Immediate danger or missing person? Call <strong>112</strong> or your nearest police station immediately.</div>
          <div class="fh-ai-support-links">
            <button class="fh-ai-mini-link" type="button" onclick="${currentUser ? "showPage('report')" : "requireCitizen('report')"}">Report Missing</button>
            <button class="fh-ai-mini-link" type="button" onclick="${currentUser ? "showPage('citizenDashboard')" : "requireCitizen('citizenDashboard')"}">Track My Case</button>
            <button class="fh-ai-mini-link" type="button" onclick="showPage('search')">Search Reports</button>
          </div>
        `;
      }
    }

    const profileEl = $("chatSidebarProfile");
    if (profileEl) {
      if (currentUser) {
        const initials = String(currentUser.name || "FH").trim().slice(0, 2).toUpperCase();
        const roleSub = isPolice ? `${currentUser.policeId} · Police` : (currentUser.email || "Citizen Account");
        profileEl.innerHTML = `
          <div class="fh-ai-user-info">
            <span class="fh-ai-user-avatar">${escapeHTML(initials)}</span>
            <div class="fh-ai-user-meta">
              <strong>${escapeHTML(currentUser.name)}</strong>
              <small>${escapeHTML(roleSub)}</small>
            </div>
          </div>
          <button class="fh-ai-mini-link" type="button" onclick="logout()">Logout</button>
        `;
      } else {
        profileEl.innerHTML = `
          <div class="fh-ai-user-info">
            <span class="fh-ai-user-avatar">FH</span>
            <div class="fh-ai-user-meta">
              <strong>Guest Visitor</strong>
              <small>Sign in to save &amp; track cases</small>
            </div>
          </div>
          <button class="fh-ai-mini-link" type="button" onclick="showPage('login')">Login</button>
        `;
      }
    }
  }

  function renderWelcomeView() {
    const role = currentUser?.role || "public";
    const isKannada = state.language === "kn";
    const isHindi = state.language === "hi";
    const suggestions = defaultSuggestionsForRole(role, isKannada ? "kn" : isHindi ? "hi" : "en");

    const rolePill = role === "sp"
      ? "SUPERINTENDENT OF POLICE (SP) AI ASSISTANT"
      : role === "police"
        ? "AUTHORIZED POLICE AI ASSISTANT"
        : role === "citizen"
          ? "CITIZEN CASE & REPORTING ASSISTANT · EN · ಕನ್ನಡ · हिन्दी"
          : "FINDHOPE AI ASSISTANT · ENGLISH · ಕನ್ನಡ · हिन्दी";

    const heading = isKannada
      ? "ನಾನು ನಿಮಗೆ ಇಂದು ಹೇಗೆ ಸಹಾಯ ಮಾಡಬಹುದು?"
      : isHindi
        ? "मैं आज आपकी क्या सहायता कर सकता हूँ?"
        : "How can I help you today?";
    const subtitle = (role === "police" || role === "sp")
      ? (isKannada
        ? "ಬಾಕಿ ಇರುವ ಪ್ರಕರಣಗಳು, ಪ್ರಕರಣ ಪರಿಶೀಲನೆ, Manage Cases ಮತ್ತು ಮುಚ್ಚಿದ ಪ್ರಕರಣಗಳ ಸಾರಾಂಶವನ್ನು ಇಲ್ಲಿ ಪಡೆಯಿರಿ."
        : isHindi
          ? "लंबित केस, केस सत्यापन, Manage Cases और बंद किए गए केस का सारांश यहाँ प्राप्त करें।"
          : "Ask for pending verification reports, active, closed, or authorized case summaries, or step-by-step guidance for verifying and closing cases.")
      : (isKannada
        ? "ಕಾಣೆಯಾದ ವ್ಯಕ್ತಿಯ ದೂರು ನೀಡುವುದು, ಫೋಟೋ ಅಪ್‌ಲೋಡ್, ಅಥವಾ ನಿಮ್ಮ ಪ್ರಕರಣದ ಸ್ಥಿತಿಯನ್ನು ಕನ್ನಡ ಅಥವಾ ಇಂಗ್ಲಿಷ್‌ನಲ್ಲಿ ಕೇಳಿ."
        : isHindi
          ? "लापता व्यक्ति की रिपोर्ट दर्ज करने, फ़ोटो अपलोड करने, या अपने केस की स्थिति हिन्दी, कन्नड़ या अंग्रेज़ी में पूछें।"
          : "Ask how to report a missing or found person, upload photographs, contact police, or securely check your submitted complaint status in English, ಕನ್ನಡ, or हिन्दी.");

    return `
      <div class="fh-ai-welcome-view" id="chatWelcomeView">
        <div class="fh-ai-welcome-emblem" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 3l1.9 4.5L18.5 9l-4.6 1.5L12 15l-1.9-4.5L5.5 9l4.6-1.5z"/>
            <path d="M5 18l.9 2.1L8 21l-2.1.9L5 24l-.9-2.1L2 21l2.1-.9z"/>
          </svg>
        </div>
        <span class="fh-ai-role-pill">${rolePill}</span>
        <h1>${heading}</h1>
        <p>${subtitle}</p>
        <div class="fh-ai-welcome-cards">
          ${suggestions.map(q => `
            <button class="fh-ai-welcome-card" type="button" data-welcome-q="${escapeHTML(q)}">
              <strong>${escapeHTML(q)}</strong>
              <span>Ask FindHope AI →</span>
            </button>
          `).join("")}
        </div>
      </div>
    `;
  }

  function renderConversationStream() {
    const stream = $("chatStream");
    if (!stream) return;

    const pendingMarkup = (state.sending && state.pendingUserMessage)
      ? `<div class="fh-chat-msg-row user"><div class="fh-chat-bubble">${escapeHTML(state.pendingUserMessage)}</div></div>`
      : "";
    const typingMarkup = state.sending
      ? `${pendingMarkup}<div class="fh-chat-typing" id="chatTypingIndicator" aria-label="Assistant is typing"><div class="fh-chat-dots"><span></span><span></span><span></span></div><span>FindHope AI is thinking…</span></div>`
      : "";

    if (!state.messages.length && !state.sending) {
      stream.innerHTML = renderWelcomeView();
      stream.querySelectorAll("[data-welcome-q]").forEach(card => {
        card.addEventListener("click", () => sendChatbotMessage(card.dataset.welcomeQ));
      });
    } else {
      const msgHtml = state.messages.map((item, idx) => `
        <div class="fh-chat-msg-row user">
          <div class="fh-chat-bubble">${escapeHTML(item.message)}</div>
        </div>
        <div class="fh-chat-msg-row ai ${item.isError ? "error" : ""} ${item.urgent ? "urgent" : ""}">
          <div class="fh-chat-bubble">${formatChatMarkdown(item.response)}</div>
          ${Array.isArray(item.actions) && item.actions.length ? `
            <div class="fh-chat-actions">
              ${item.actions.map((act, aIdx) => `<button class="fh-chat-action-btn" type="button" data-msg-idx="${idx}" data-act-idx="${aIdx}">${escapeHTML(act.label)}</button>`).join("")}
            </div>
          ` : ""}
          <div class="fh-chat-msg-meta">
            <span>${escapeHTML(item.createdAt ? new Date(item.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "")}</span>
            ${item.isError
              ? `<span class="fh-chat-error-tag">AI Service Error</span><button class="fh-chat-speak-btn" type="button" data-retry-idx="${idx}">↻ Retry</button>`
              : `<span>FindHope AI${item.model ? ` · ${escapeHTML(item.model)}` : ""}</span><button class="fh-chat-speak-btn" type="button" data-copy-idx="${idx}">⧉ Copy</button><button class="fh-chat-speak-btn" type="button" data-speak-idx="${idx}">🔊 Listen</button>`}
          </div>
        </div>
      `).join("");
      stream.innerHTML = `${msgHtml}${typingMarkup}`;

      stream.querySelectorAll("[data-copy-idx]").forEach(btn => {
        btn.addEventListener("click", async () => {
          const msg = state.messages[Number(btn.dataset.copyIdx)];
          if (!msg) return;
          try {
            await navigator.clipboard.writeText(String(msg.response || ""));
            btn.textContent = "✓ Copied";
            setTimeout(() => { btn.textContent = "⧉ Copy"; }, 1800);
          } catch {
            showToast("Copy unavailable in this browser context.");
          }
        });
      });

      stream.querySelectorAll("[data-retry-idx]").forEach(btn => {
        btn.addEventListener("click", () => {
          const failed = state.messages[Number(btn.dataset.retryIdx)];
          if (!failed || state.sending) return;
          state.messages = state.messages.filter((_, i) => i !== Number(btn.dataset.retryIdx));
          sendChatbotMessage(failed.message);
        });
      });

      stream.querySelectorAll("[data-act-idx]").forEach(btn => {
        btn.addEventListener("click", () => {
          const msg = state.messages[Number(btn.dataset.msgIdx)];
          const act = msg?.actions?.[Number(btn.dataset.actIdx)];
          if (!act) return;
          if (act.requiresAuth && !currentUser) {
            requireCitizen(act.targetPage || act.page);
          } else {
            showPage(act.page);
          }
        });
      });

      stream.querySelectorAll("[data-speak-idx]").forEach(btn => {
        btn.addEventListener("click", () => {
          const msg = state.messages[Number(btn.dataset.speakIdx)];
          if (msg) speakText(msg.response, msg.language);
        });
      });
    }

    scrollStreamToBottom();
  }

  function renderAllChatViews() {
    ensureFullPageDom();
    renderHeaderAndSafety();
    renderSidebar();
    renderConversationStream();
  }

  function detectTargetEndpoint(messageText) {
    if (isLawEnforcementUser(currentUser)) return "/api/chat/police-assistant";
    if (currentUser?.role === "citizen" && /\b(FH-\d{4}-\d{3}|track|my case|complaint status|ಸ್ಥಿತಿ|ನನ್ನ ದೂರು)\b/i.test(messageText)) {
      return "/api/chat/case-status";
    }
    return "/api/chat";
  }

  async function sendChatbotMessage(messageText) {
    const cleanText = String(messageText || "").trim();
    if (!cleanText || state.sending) return;
    ensureFullPageDom();
    if (!state.conversationId) state.conversationId = getOrCreateConversationId();

    state.sending = true;
    state.pendingUserMessage = cleanText;
    if ($("chatPageSendBtn")) $("chatPageSendBtn").disabled = true;
    renderConversationStream();

    try {
      const endpoint = detectTargetEndpoint(cleanText);
      const validHistory = state.messages
        .filter(item => !item.isError && item.message && item.response)
        .slice(-10)
        .map(item => ({ message: item.message, response: item.response }));
      const payload = {
        message: cleanText,
        language: state.language,
        conversationId: state.conversationId,
        history: currentUser ? undefined : validHistory
      };
      const result = await apiPost(endpoint, payload);
      if (result.conversationId) {
        state.conversationId = result.conversationId;
        safeStorageSet(`${CHAT_CONV_STORAGE}:${roleStorageSuffix()}`, state.conversationId);
      }
      const entry = {
        message: cleanText,
        response: result.reply,
        language: result.language || state.language,
        mode: result.mode,
        model: result.model || "",
        isError: false,
        urgent: Boolean(result.urgent),
        actions: result.actions || [],
        createdAt: result.timestamp || new Date().toISOString()
      };
      state.messages.push(entry);

      if (currentUser) {
        await refreshAuthenticatedConversations();
      } else {
        const threads = readGuestThreads();
        threads[state.conversationId] = state.messages.filter(item => !item.isError);
        writeGuestThreads(threads);
        state.conversations = summarizeGuestConversations(threads);
      }

      if (state.autoSpeak) speakText(entry.response, entry.language);
    } catch (error) {
      state.messages.push({
        message: cleanText,
        response: error.message || "The AI service could not respond right now. For emergencies, call local police (112) immediately.",
        language: error.data?.language || state.language,
        isError: true,
        urgent: Boolean(error.data?.urgent),
        actions: [],
        createdAt: new Date().toISOString()
      });
    } finally {
      state.sending = false;
      state.pendingUserMessage = "";
      if ($("chatPageSendBtn")) $("chatPageSendBtn").disabled = false;
      renderAllChatViews();
      scrollStreamToBottom();
    }
  }

  async function refreshAuthenticatedConversations() {
    if (!currentUser) return;
    try {
      const res = await apiGet(`/api/chat/history?conversationId=${encodeURIComponent(state.conversationId)}`);
      state.conversations = Array.isArray(res.conversations) ? res.conversations : [];
    } catch {}
  }

  async function startNewConversation() {
    stopSpeaking();
    closeMobileSidebar();
    const newId = generateUuid();
    state.conversationId = newId;
    safeStorageSet(`${CHAT_CONV_STORAGE}:${roleStorageSuffix()}`, newId);
    state.messages = [];
    renderAllChatViews();
    $("chatPageInput")?.focus();
  }

  async function switchConversation(conversationId) {
    if (!conversationId) return;
    stopSpeaking();
    closeMobileSidebar();
    state.conversationId = conversationId;
    safeStorageSet(`${CHAT_CONV_STORAGE}:${roleStorageSuffix()}`, conversationId);

    if (currentUser) {
      try {
        const res = await apiGet(`/api/chat/history?conversationId=${encodeURIComponent(conversationId)}`);
        state.messages = Array.isArray(res.messages) ? res.messages : [];
        state.conversations = Array.isArray(res.conversations) ? res.conversations : state.conversations;
      } catch {
        state.messages = [];
      }
    } else {
      const threads = readGuestThreads();
      state.messages = Array.isArray(threads[conversationId]) ? threads[conversationId] : [];
      state.conversations = summarizeGuestConversations(threads);
    }
    renderAllChatViews();
  }

  async function clearChatbotConversation() {
    stopSpeaking();
    closeMobileSidebar();
    const prevConv = state.conversationId;
    state.messages = [];

    if (currentUser) {
      try {
        await apiPost("/api/chat/clear", { conversationId: prevConv });
        const freshId = generateUuid();
        state.conversationId = freshId;
        safeStorageSet(`${CHAT_CONV_STORAGE}:${roleStorageSuffix()}`, freshId);
        await refreshAuthenticatedConversations();
      } catch {}
    } else {
      const threads = readGuestThreads();
      delete threads[prevConv];
      writeGuestThreads(threads);
      state.conversations = summarizeGuestConversations(threads);
      const freshId = generateUuid();
      state.conversationId = freshId;
      safeStorageSet(`${CHAT_CONV_STORAGE}:${roleStorageSuffix()}`, freshId);
    }
    renderAllChatViews();
    showToast("Chat history cleared.");
  }

  async function loadChatConfigAndHistory() {
    try {
      const config = await apiGet("/api/chat/config");
      state.aiConfigured = Boolean(config.configured);
      state.aiProvider = config.provider || null;
    } catch {
      state.aiConfigured = false;
    }

    if (currentUser) {
      try {
        const res = await apiGet(`/api/chat/history?conversationId=${encodeURIComponent(state.conversationId)}`);
        if (res.conversationId) {
          state.conversationId = res.conversationId;
          safeStorageSet(`${CHAT_CONV_STORAGE}:${roleStorageSuffix()}`, state.conversationId);
        }
        state.messages = Array.isArray(res.messages) ? res.messages : [];
        state.conversations = Array.isArray(res.conversations) ? res.conversations : [];
      } catch {
        state.messages = [];
        state.conversations = [];
      }
    } else {
      const threads = readGuestThreads();
      state.conversations = summarizeGuestConversations(threads);
      state.messages = Array.isArray(threads[state.conversationId]) ? threads[state.conversationId] : [];
    }

    renderAllChatViews();
  }

  function showVoiceNotice(text) {
    const el = $("chatVoiceNotice");
    if (!el) return;
    el.textContent = text;
    el.classList.remove("hidden");
  }

  function hideVoiceNotice() {
    const el = $("chatVoiceNotice");
    if (!el) return;
    el.textContent = "";
    el.classList.add("hidden");
  }

  function stopVoiceRecognition() {
    if (state.recognition) {
      try {
        state.recognition.stop();
      } catch {}
    }
    state.listening = false;
    if ($("chatMicBtn")) {
      $("chatMicBtn").classList.remove("listening");
      $("chatMicBtn").setAttribute("aria-label", "Voice input");
    }
  }

  function toggleVoiceRecognition() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      showVoiceNotice("Voice recognition is not supported in this browser. Type your message in English or ಕನ್ನಡ.");
      return;
    }
    if (state.listening) {
      stopVoiceRecognition();
      showVoiceNotice("Voice input stopped. Review or edit your message before sending.");
      return;
    }

    stopSpeaking();
    const recognition = new SpeechRec();
    const langCode = state.language === "kn" ? "kn-IN" : state.language === "hi" ? "hi-IN" : "en-IN";
    recognition.lang = langCode;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognition.continuous = false;

    const baseDraft = $("chatPageInput").value.trim();
    state.recognition = recognition;
    state.listening = true;
    $("chatMicBtn").classList.add("listening");
    $("chatMicBtn").setAttribute("aria-label", "Stop voice input");
    const langLabel = langCode === "kn-IN" ? "ಕನ್ನಡ kn-IN" : langCode === "hi-IN" ? "हिन्दी hi-IN" : "English en-IN";
    showVoiceNotice(`Listening (${langLabel})… Speak now, then edit before sending.`);

    recognition.onresult = event => {
      let transcript = "";
      for (let i = 0; i < event.results.length; i += 1) {
        transcript += event.results[i][0].transcript;
      }
      const clean = transcript.trim();
      if ($("chatPageInput")) {
        $("chatPageInput").value = baseDraft ? `${baseDraft} ${clean}` : clean;
        autoSizeInput();
      }
    };

    recognition.onerror = event => {
      stopVoiceRecognition();
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        showVoiceNotice("Microphone permission was denied. Allow mic access or type your message.");
      } else {
        showVoiceNotice("Could not capture speech clearly. Please try again or type your message.");
      }
    };

    recognition.onend = () => {
      if (state.listening) {
        stopVoiceRecognition();
        showVoiceNotice("Speech captured. You can edit the text above before pressing Send.");
        $("chatPageInput")?.focus();
      }
    };

    try {
      recognition.start();
    } catch {
      stopVoiceRecognition();
      showVoiceNotice("Microphone could not be started in this browser environment.");
    }
  }

  function stopSpeaking() {
    if (window.speechSynthesis && typeof window.speechSynthesis.cancel === "function") {
      try {
        window.speechSynthesis.cancel();
      } catch {}
    }
  }

  function speakText(rawText, langHint = "en") {
    if (!window.speechSynthesis || typeof window.SpeechSynthesisUtterance !== "function") {
      showVoiceNotice("Voice readout (Text-to-Speech) is unavailable in this browser.");
      return;
    }
    stopSpeaking();
    const utterance = new SpeechSynthesisUtterance(String(rawText || "").replace(/\*\*/g, ""));
    const useKannada = /[\u0C80-\u0CFF]/.test(rawText) || langHint === "kn";
    const useHindi = /[\u0900-\u097F]/.test(rawText) || langHint === "hi";
    utterance.lang = useKannada ? "kn-IN" : useHindi ? "hi-IN" : "en-IN";
    const prefix = useKannada ? "kn" : useHindi ? "hi" : "en";
    const voices = window.speechSynthesis.getVoices?.() || [];
    const matched = voices.find(v => v.lang && v.lang.toLowerCase().startsWith(`${prefix}-in`))
      || voices.find(v => v.lang && v.lang.toLowerCase().startsWith(prefix));
    if (matched) utterance.voice = matched;
    try {
      window.speechSynthesis.speak(utterance);
    } catch {
      showVoiceNotice("Unable to play voice readout on this device.");
    }
  }

  function toggleAutoSpeak() {
    state.autoSpeak = !state.autoSpeak;
    safeStorageSet(CHAT_TTS_STORAGE, state.autoSpeak ? "1" : "0");
    if (!state.autoSpeak) stopSpeaking();
    renderHeaderAndSafety();
  }

  async function syncChatbotContext() {
    ensureLauncherDom();
    ensureFullPageDom();
    const nextRoleKey = roleStorageSuffix();
    const changed = nextRoleKey !== state.roleKey;
    state.roleKey = nextRoleKey;
    state.conversationId = getOrCreateConversationId();
    if (changed) {
      stopSpeaking();
      stopVoiceRecognition();
      state.sending = false;
      state.pendingUserMessage = "";
      state.messages = [];
      state.conversations = [];
      if ($("chatPageInput")) {
        $("chatPageInput").value = "";
        autoSizeInput();
      }
      renderAllChatViews();
    }
    if (changed || !state.messages.length) {
      await loadChatConfigAndHistory();
    } else {
      renderHeaderAndSafety();
      renderSidebar();
    }
  }

  function initChatbot() {
    state.language = safeStorageGet(CHAT_LANG_STORAGE, "auto");
    state.autoSpeak = safeStorageGet(CHAT_TTS_STORAGE, "0") === "1";
    state.roleKey = roleStorageSuffix();
    state.conversationId = getOrCreateConversationId();
    ensureLauncherDom();
    ensureFullPageDom();
    bindViewportListeners();
    syncChatViewportHeight();
    loadChatConfigAndHistory();
  }

  window.syncChatbotContext = syncChatbotContext;
  window.syncChatViewportHeight = syncChatViewportHeight;
  window.openFindHopeChat = openChatbotPage;
  window.onOpenFindHopeChatPage = onOpenFindHopeChatPage;
  window.addEventListener("load", initChatbot);
})();
