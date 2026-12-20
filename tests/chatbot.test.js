const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { buildServer, initializeDatabase } = require("../server");
const { detectLanguage, isUrgentMissingScenario } = require("../src/services/chatbot");

const VALID_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2cAAAAASUVORK5CYII=";

let dbPath;
let noLegacyPath;
let db;
let temporaryDirectory;

before(async () => {
  temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "findhope-chat-test-"));
  dbPath = path.join(temporaryDirectory, "chat.sqlite");
  noLegacyPath = path.join(temporaryDirectory, "no-legacy-citizens.json");
  db = await initializeDatabase(dbPath, noLegacyPath, { seedDemo: true, spInitialPassword: "SpTestPassword@2026!" });
});

after(async () => {
  if (db) db.close();
  if (temporaryDirectory) await fs.rm(temporaryDirectory, { recursive: true, force: true });
});

const sentEmails = [];
const sentSms = [];

async function startTempServer(options = {}) {
  const srv = buildServer(db, {
    emailTransport: async msg => { sentEmails.push(msg); return { ok: true, provider: "mock" }; },
    smsTransport: async msg => { sentSms.push(msg); return { ok: true, provider: "mock" }; },
    ...options
  });
  await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${srv.address().port}`;
  return {
    server: srv,
    baseUrl: url,
    close: () => new Promise(resolve => srv.close(resolve))
  };
}

async function policeLogin(baseUrl, payload) {
  const res = await req(baseUrl, "/api/police/login", { method: "POST", payload });
  assert.equal(res.response.status, 200);
  if (res.result.requiresTwoFactor) {
    const mail = [...sentEmails].reverse().find(m => m.to === payload.email && m.payload?.code);
    const verified = await req(baseUrl, "/api/auth/verify-2fa", {
      method: "POST",
      payload: { challengeId: res.result.challengeId, code: mail.payload.code }
    });
    assert.equal(verified.response.status, 200);
    return verified.cookie;
  }
  return res.cookie;
}

async function req(baseUrl, pathname, { method = "GET", payload, cookie } = {}) {
  const headers = { Origin: baseUrl };
  if (payload !== undefined) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload)
  });
  const result = await response.json();
  return {
    response,
    result,
    cookie: response.headers.get("set-cookie")?.split(";")[0] || cookie
  };
}

test("detectLanguage and emergency detection handle English, Kannada, mixed, and urgent messages", () => {
  assert.equal(detectLanguage("How can I report a missing person?"), "en");
  assert.equal(detectLanguage("ಕಾಣೆಯಾದ ವ್ಯಕ್ತಿಯ ಬಗ್ಗೆ ದೂರು ನೀಡುವುದು ಹೇಗೆ?"), "kn");
  assert.equal(detectLanguage("Report Missing ವಿಭಾಗದ ಮೂಲಕ complaint ಹೇಗೆ submit ಮಾಡುವುದು?"), "mixed");
  assert.equal(isUrgentMissingScenario("My child is missing right now help!"), true);
  assert.equal(isUrgentMissingScenario("ನನ್ನ ಮಗು ಈಗ ಕಾಣೆಯಾಗಿದ್ದಾರೆ"), true);
  assert.equal(isUrgentMissingScenario("What does Person Found mean?"), false);
});

test("Gemini and OpenAI provider integrations maintain context and never expose keys", async () => {
  const capturedGeminiPayloads = [];
  const secretDummyKey = "AIzaSy-SecretTestKey-NeverExpose";

  const mockGeminiFetch = async (url, init) => {
    assert.ok(url.includes("generativelanguage.googleapis.com"));
    const body = JSON.parse(init.body);
    capturedGeminiPayloads.push(body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{
          content: {
            parts: [{ text: "Report Missing ವಿಭಾಗದ ಮೂಲಕ ಕಾಣೆಯಾದ ವ್ಯಕ್ತಿಯ ದೂರನ್ನು ಸಲ್ಲಿಸಬಹುದು." }]
          }
        }]
      })
    };
  };

  const inst = await startTempServer({
    aiConfig: { provider: "gemini", geminiApiKey: secretDummyKey, geminiModel: "gemini-3.5-flash-lite" },
    fetchImpl: mockGeminiFetch
  });

  try {
    const cfg = await req(inst.baseUrl, "/api/chat/config");
    assert.equal(cfg.response.status, 200);
    assert.equal(cfg.result.configured, true);
    assert.equal(cfg.result.provider, "gemini");
    assert.equal(JSON.stringify(cfg.result).includes(secretDummyKey), false);

    // Login citizen to persist DB context across turns
    const citizenLogin = await req(inst.baseUrl, "/api/citizens/login", {
      method: "POST",
      payload: { email: "citizen@example.com", password: "citizen123" }
    });
    assert.equal(citizenLogin.response.status, 200);
    const cookie = citizenLogin.cookie;

    const first = await req(inst.baseUrl, "/api/chat", {
      method: "POST",
      cookie,
      payload: { message: "ಕಾಣೆಯಾದ ವ್ಯಕ್ತಿಯ ಬಗ್ಗೆ ದೂರು ನೀಡುವುದು ಹೇಗೆ?" }
    });
    assert.equal(first.response.status, 200);
    assert.equal(first.result.mode, "ai");
    assert.equal(first.result.provider, "gemini");
    assert.equal(first.result.language, "kn");
    assert.ok(first.result.reply.includes("Report Missing ವಿಭಾಗ"));
    assert.equal(JSON.stringify(first.result).includes(secretDummyKey), false);

    const second = await req(inst.baseUrl, "/api/chat", {
      method: "POST",
      cookie,
      payload: {
        conversationId: first.result.conversationId,
        message: "How do I upload a photo?"
      }
    });
    assert.equal(second.response.status, 200);
    assert.equal(capturedGeminiPayloads.length, 2);
    // Second call receives first turn's DB conversation context
    assert.equal(capturedGeminiPayloads[1].contents.length, 3);
    assert.equal(capturedGeminiPayloads[1].contents[0].parts[0].text, "ಕಾಣೆಯಾದ ವ್ಯಕ್ತಿಯ ಬಗ್ಗೆ ದೂರು ನೀಡುವುದು ಹೇಗೆ?");
  } finally {
    await inst.close();
  }

  // Verify OpenAI provider path as well
  const openaiSecret = "sk-test-openai-secret-never-leak";
  const mockOpenAIFetch = async (url, init) => {
    assert.ok(url.endsWith("/chat/completions"));
    assert.equal(init.headers.Authorization, `Bearer ${openaiSecret}`);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: "You can submit a missing-person report through Report Missing." } }]
      })
    };
  };

  const openaiInst = await startTempServer({
    aiConfig: { provider: "openai", openaiApiKey: openaiSecret, openaiModel: "gpt-4o-mini" },
    fetchImpl: mockOpenAIFetch
  });
  try {
    const res = await req(openaiInst.baseUrl, "/api/chat", {
      method: "POST",
      payload: { message: "How can I report a missing person?" }
    });
    assert.equal(res.response.status, 200);
    assert.equal(res.result.mode, "ai");
    assert.equal(res.result.provider, "openai");
    assert.equal(JSON.stringify(res.result).includes(openaiSecret), false);
  } finally {
    await openaiInst.close();
  }
});

test("missing key, invalid API keys, and network failures return honest errors without silent FAQ fallback or key leaks", async () => {
  const secretInvalidKey = "invalid-key-secret-value-999";

  // 0. Unconfigured API key returns HTTP 503 (never silent FAQ text)
  const unconfiguredInst = await startTempServer({
    aiConfig: { geminiApiKey: "", openaiApiKey: "" }
  });
  try {
    const res = await req(unconfiguredInst.baseUrl, "/api/chat", {
      method: "POST",
      payload: { message: "Explain artificial intelligence." }
    });
    assert.equal(res.response.status, 503);
    assert.equal(res.result.reason, "api_key_missing");
    assert.match(res.result.error, /not configured/i);
  } finally {
    await unconfiguredInst.close();
  }

  // 1. Invalid API key (401 upstream -> 502 error, urgent alert preserved)
  const invalidKeyInst = await startTempServer({
    aiConfig: { provider: "gemini", geminiApiKey: secretInvalidKey },
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: { message: `API key ${secretInvalidKey} rejected` } })
    })
  });
  try {
    const res = await req(invalidKeyInst.baseUrl, "/api/chat", {
      method: "POST",
      payload: { message: "Help, my child is missing right now!" }
    });
    assert.equal(res.response.status, 502);
    assert.equal(res.result.reason, "invalid_api_key");
    assert.equal(res.result.urgent, true);
    assert.ok(res.result.error.includes("112"));
    assert.equal(JSON.stringify(res.result).includes(secretInvalidKey), false);
  } finally {
    await invalidKeyInst.close();
  }

  // 2. Network error / timeout -> 502 without leaking internal URL or key
  const netErrInst = await startTempServer({
    aiConfig: { provider: "gemini", geminiApiKey: secretInvalidKey },
    fetchImpl: async url => {
      throw new Error(`connect ECONNREFUSED ${url}`);
    }
  });
  try {
    const res = await req(netErrInst.baseUrl, "/api/chat", {
      method: "POST",
      payload: { message: "ಕಾಣೆಯಾದ ವ್ಯಕ್ತಿಯ ಬಗ್ಗೆ ದೂರು ನೀಡುವುದು ಹೇಗೆ?" }
    });
    assert.equal(res.response.status, 502);
    assert.equal(res.result.reason, "network_error");
    assert.equal(res.result.language, "kn");
    assert.equal(JSON.stringify(res.result).includes(secretInvalidKey), false);
    assert.equal(JSON.stringify(res.result).includes("ECONNREFUSED"), false);
  } finally {
    await netErrInst.close();
  }
});

test("case-status, police-assistant, chat history isolation, and rate limiting enforce strict authorization", async () => {
  const inst = await startTempServer({
    aiClient: async ({ systemPrompt }) => {
      const roleMatch = systemPrompt.match(/role=(public|citizen|police)/);
      const role = roleMatch ? roleMatch[1] : "public";
      return {
        ok: true,
        provider: "mock",
        text: `Authorized reply for ${role}`
      };
    }
  });

  try {
    // Register second citizen & verify both OTPs
    await req(inst.baseUrl, "/api/citizens/register", {
      method: "POST",
      payload: {
        name: "Second Citizen",
        email: "second-chat-citizen@example.com",
        phone: "+919866667777",
        password: "Password@1234!",
        confirmPassword: "Password@1234!",
        acceptTerms: true
      }
    });
    const emailCode = [...sentEmails].reverse().find(m => m.to === "second-chat-citizen@example.com" && m.type === "email_otp").payload.code;
    const smsCode = [...sentSms].reverse().find(m => m.to === "+919866667777" && m.type === "mobile_otp").payload.code;
    await req(inst.baseUrl, "/api/auth/otp/verify", {
      method: "POST",
      payload: { role: "citizen", email: "second-chat-citizen@example.com", purpose: "verify_email", code: emailCode }
    });
    await req(inst.baseUrl, "/api/auth/otp/verify", {
      method: "POST",
      payload: { role: "citizen", email: "second-chat-citizen@example.com", purpose: "verify_phone", code: smsCode }
    });

    const citizenACookie = (await req(inst.baseUrl, "/api/citizens/login", {
      method: "POST",
      payload: { email: "citizen@example.com", password: "citizen123" }
    })).cookie;
    const citizenBCookie = (await req(inst.baseUrl, "/api/citizens/login", {
      method: "POST",
      payload: { email: "second-chat-citizen@example.com", password: "Password@1234!" }
    })).cookie;
    const policeCookie = await policeLogin(inst.baseUrl, {
      email: "police01@example.com",
      policeId: "FH-POLICE-01",
      password: "police01"
    });

    // Citizen A and Citizen B create separate cases
    const caseARes = await req(inst.baseUrl, "/api/cases", {
      method: "POST",
      cookie: citizenACookie,
      payload: { name: "Ramesh Kumar", age: "40", gender: "Male", date: "2026-06-01", time: "10:00", location: "Jayanagar", photo: VALID_PNG }
    });
    const caseBRes = await req(inst.baseUrl, "/api/cases", {
      method: "POST",
      cookie: citizenBCookie,
      payload: { name: "Private Secret Name", age: "28", gender: "Female", date: "2026-06-02", time: "11:00", location: "Malleshwaram", photo: VALID_PNG }
    });
    const caseIdA = caseARes.result.caseId;
    const caseIdB = caseBRes.result.caseId;

    // Unauthenticated users blocked from private chat routes
    assert.equal((await req(inst.baseUrl, "/api/chat/case-status", { method: "POST", payload: { message: caseIdA } })).response.status, 401);
    assert.equal((await req(inst.baseUrl, "/api/chat/police-assistant", { method: "POST", payload: { message: "pending" } })).response.status, 401);
    assert.equal((await req(inst.baseUrl, "/api/chat/history")).response.status, 401);

    // Citizen A can query own caseIdA
    const ownStatus = await req(inst.baseUrl, "/api/chat/case-status", {
      method: "POST",
      cookie: citizenACookie,
      payload: { message: `Check ${caseIdA}` }
    });
    assert.equal(ownStatus.response.status, 200);
    assert.equal(ownStatus.result.authorizedCase.caseId, caseIdA);
    assert.equal(ownStatus.result.authorizedCase.personName, "Ramesh Kumar");

    // Citizen A CANNOT query Citizen B's caseIdB
    const crossCitizen = await req(inst.baseUrl, "/api/chat/case-status", {
      method: "POST",
      cookie: citizenACookie,
      payload: { message: `Check ${caseIdB}`, conversationId: ownStatus.result.conversationId }
    });
    assert.equal(crossCitizen.response.status, 200);
    assert.equal(crossCitizen.result.authorizedCase, null);
    assert.equal(JSON.stringify(crossCitizen.result).includes("Private Secret Name"), false);

    // Citizen cannot access Police Assistant directly or via mode flag
    assert.equal((await req(inst.baseUrl, "/api/chat/police-assistant", { method: "POST", cookie: citizenACookie, payload: { message: "Show pending cases" } })).response.status, 403);
    assert.equal((await req(inst.baseUrl, "/api/chat", { method: "POST", cookie: citizenACookie, payload: { mode: "police_assistant", message: "Show pending cases" } })).response.status, 403);

    // Chat history isolation: Citizen B cannot read Citizen A's conversationId or list Citizen A's conversations
    const crossHistory = await req(inst.baseUrl, `/api/chat/history?conversationId=${encodeURIComponent(ownStatus.result.conversationId)}`, {
      cookie: citizenBCookie
    });
    assert.equal(crossHistory.response.status, 200);
    assert.equal(crossHistory.result.messages.length, 0);
    assert.equal(crossHistory.result.conversations.length, 0);

    // Citizen A starts a second conversation and sees both in conversations summary list
    const secondConv = await req(inst.baseUrl, "/api/chat", {
      method: "POST",
      cookie: citizenACookie,
      payload: { message: "How do I contact local police?" }
    });
    assert.equal(secondConv.response.status, 200);

    const ownHistory = await req(inst.baseUrl, `/api/chat/history?conversationId=${encodeURIComponent(ownStatus.result.conversationId)}`, {
      cookie: citizenACookie
    });
    assert.equal(ownHistory.result.messages.length, 2);
    assert.ok(ownHistory.result.conversations.length >= 2);
    assert.equal(ownHistory.result.conversations[0].conversationId, secondConv.result.conversationId);

    // Police assistant works for police and remains strictly read-only
    const policeChat = await req(inst.baseUrl, "/api/chat/police-assistant", {
      method: "POST",
      cookie: policeCookie,
      payload: { message: `Summarize pending ${caseIdA} and explain closing` }
    });
    assert.equal(policeChat.response.status, 200);
    assert.equal(policeChat.result.authorizedCase.caseId, caseIdA);
    assert.equal(policeChat.result.authorizedCase.currentStatus, "Report Submitted");

    // Verify clear history deletes only caller's conversation
    const cleared = await req(inst.baseUrl, "/api/chat/clear", {
      method: "POST",
      cookie: citizenACookie,
      payload: { conversationId: ownStatus.result.conversationId }
    });
    assert.equal(cleared.response.status, 200);
    assert.ok(cleared.result.deletedCount >= 2);
    const afterClear = await req(inst.baseUrl, `/api/chat/history?conversationId=${encodeURIComponent(ownStatus.result.conversationId)}`, {
      cookie: citizenACookie
    });
    assert.equal(afterClear.result.messages.length, 0);
  } finally {
    await inst.close();
  }

  // Rate limit enforcement check
  const rateInst = await startTempServer({
    aiClient: async () => ({ ok: true, provider: "mock", text: "ok" })
  });
  try {
    let limitedStatus = 200;
    for (let i = 0; i < 31; i += 1) {
      const attempt = await req(rateInst.baseUrl, "/api/chat", {
        method: "POST",
        payload: { message: "How do I report?" }
      });
      limitedStatus = attempt.response.status;
    }
    assert.equal(limitedStatus, 429);
  } finally {
    await rateInst.close();
  }
});

test("22 natural-language, general, Kannada, mixed, typo, and follow-up questions reach AI with full context", async () => {
  const recordedPayloads = [];
  const mockFetch = async (_url, init) => {
    const parsed = JSON.parse(init.body);
    recordedPayloads.push(parsed);
    const sysText = parsed.systemInstruction?.parts?.[0]?.text || "";
    assert.ok(sysText.includes("You are not a restricted FAQ bot."));
    const lastUser = parsed.contents[parsed.contents.length - 1].parts[0].text;
    const prevCount = parsed.contents.length - 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{
          content: {
            parts: [{ text: `AI_GENERATED(history_items=${prevCount}): Answering -> ${lastUser}` }]
          }
        }]
      })
    };
  };

  const inst = await startTempServer({
    aiConfig: { provider: "gemini", geminiApiKey: "AIzaTestKey20Questions" },
    fetchImpl: mockFetch
  });

  try {
    const citizenCookie = (await req(inst.baseUrl, "/api/citizens/login", {
      method: "POST",
      payload: { email: "citizen@example.com", password: "citizen123" }
    })).cookie;

    // 1. Multi-turn conversational follow-up sequence (6 turns)
    const memoryPrompts = [
      "What is FindHope?",
      "What are its features?",
      "Explain the second feature.",
      "Explain your previous answer in more detail.",
      "Give me an example.",
      "Can you explain this in Kannada?"
    ];
    let memoryConvId = "";
    for (let i = 0; i < memoryPrompts.length; i += 1) {
      const res = await req(inst.baseUrl, "/api/chat", {
        method: "POST",
        cookie: citizenCookie,
        payload: { message: memoryPrompts[i], conversationId: memoryConvId || undefined }
      });
      assert.equal(res.response.status, 200);
      assert.equal(res.result.mode, "ai");
      assert.ok(res.result.reply.includes(`history_items=${i * 2}`));
      memoryConvId = res.result.conversationId;
    }

    // 2. General knowledge, unexpected, Kannada, mixed, typo & FindHope questions (16 more = 22 total)
    const diversePrompts = [
      { message: "Explain artificial intelligence.", expectLang: "en", expectActions: false },
      { message: "What is machine learning?", expectLang: "en", expectActions: false },
      { message: "How does a website work?", expectLang: "en", expectActions: false },
      { message: "Explain FindHope in simple words.", expectLang: "en", expectActions: true },
      { message: "What is the difference between missing and found reports?", expectLang: "en", expectActions: true },
      { message: "What is the purpose of this application?", expectLang: "en", expectActions: false },
      { message: "How can I find a missing person?", expectLang: "en", expectActions: true },
      { message: "ಕಾಣೆಯಾದ ವ್ಯಕ್ತಿಯನ್ನು ಹುಡುಕುವುದು ಹೇಗೆ?", expectLang: "kn", expectActions: true },
      { message: "Missing person report ಹೇಗೆ submit ಮಾಡಬೇಕು?", expectLang: "mixed", expectActions: true },
      { message: "hw do i uplod phto for missng persn plz?", expectLang: "en", expectActions: true },
      { message: "Tell me tips for staying safe while traveling alone.", expectLang: "en", expectActions: false },
      { message: "ಈ ಅಪ್ಲಿಕೇಶನ್‌ನ ಉಪಯೋಗ ಏನು?", expectLang: "kn", expectActions: false },
      { message: "nanna case status hegide?", expectLang: "mixed", expectActions: false },
      { message: "Who built the internet?", expectLang: "en", expectActions: false },
      { message: "Why is database security important?", expectLang: "en", expectActions: false },
      { message: "Summarize how community sighting tips stay confidential.", expectLang: "en", expectActions: true }
    ];

    for (const item of diversePrompts) {
      const res = await req(inst.baseUrl, "/api/chat", {
        method: "POST",
        payload: { message: item.message }
      });
      assert.equal(res.response.status, 200);
      assert.equal(res.result.mode, "ai");
      assert.equal(res.result.language, item.expectLang, `Language mismatch for: ${item.message}`);
      assert.ok(res.result.reply.startsWith("AI_GENERATED"));
      if (!item.expectActions) {
        assert.equal(res.result.actions.length, 0, `Unexpected action chips for general prompt: ${item.message}`);
      }
    }

    assert.equal(recordedPayloads.length, 22);
  } finally {
    await inst.close();
  }
});

test("police assistant retrieves complete DB case details, follows up across turns, enforces station isolation, and handles DB errors", async () => {
  const capturedContexts = [];
  const inst = await startTempServer({
    aiClient: async ({ systemPrompt, userMessage }) => {
      const marker = "Authorized verified database context";
      const idx = systemPrompt.indexOf(marker);
      const jsonStart = systemPrompt.indexOf("{", idx);
      const ctx = JSON.parse(systemPrompt.slice(jsonStart));
      capturedContexts.push({ userMessage, ctx, systemPrompt });
      if (ctx.requestedCaseDeniedOrMissing) {
        return { ok: true, provider: "mock", text: `Case ${ctx.requestedCaseDeniedOrMissing} could not be found in your authorized station records.` };
      }
      if (ctx.focusAmbiguityPrompt) {
        return { ok: true, provider: "mock", text: `AMBIGUOUS: ${ctx.focusAmbiguityPrompt}` };
      }
      const focus = ctx.detailedFocusedCases?.[0];
      if (focus) {
        return {
          ok: true,
          provider: "mock",
          text: `Case ${focus.caseInformation.caseId}: ${focus.caseInformation.personName} at ${focus.lastSeenInformation.location} [${focus.caseInformation.currentStatus}]`
        };
      }
      return {
        ok: true,
        provider: "mock",
        text: `Active cases count=${ctx.authorizedMetrics.activeCases} (${ctx.authorizedActiveCases.map(c => c.caseId).join(", ")})`
      };
    }
  });

  try {
    const citizenCookie = (await req(inst.baseUrl, "/api/citizens/login", {
      method: "POST",
      payload: { email: "citizen@example.com", password: "citizen123" }
    })).cookie;
    const police01Cookie = await policeLogin(inst.baseUrl, {
      email: "police01@example.com",
      policeId: "FH-POLICE-01",
      password: "police01"
    });
    const police02Cookie = await policeLogin(inst.baseUrl, {
      email: "police02@example.com",
      policeId: "FH-POLICE-02",
      password: "police02"
    });

    // Create a clean missing-person case with full descriptions and verify via police01
    const created = await req(inst.baseUrl, "/api/cases", {
      method: "POST",
      cookie: citizenCookie,
      payload: {
        name: "Suresh Gowda",
        age: "45",
        gender: "Male",
        height: "172",
        weight: "70",
        build: "Medium",
        marks: "Scar on left forearm",
        languages: "Kannada, Hindi",
        date: "2026-07-05",
        time: "19:45",
        location: "Majestic Bus Stand, Bengaluru",
        clothing: "White kurta and black trousers",
        belongings: "Leather wallet",
        circumstances: "Boarded evening bus and went missing",
        relation: "Brother",
        station: "Upparpet PS",
        complaint: "CR-2026-88",
        policeNotes: "Check platform CCTV camera 4",
        photo: VALID_PNG
      }
    });
    assert.equal(created.response.status, 201);
    const activeCaseId = created.result.caseId;

    await req(inst.baseUrl, `/api/cases/${activeCaseId}/verify`, {
      method: "POST",
      cookie: police01Cookie,
      payload: {}
    });
    await req(inst.baseUrl, `/api/cases/${activeCaseId}/status`, {
      method: "POST",
      cookie: police01Cookie,
      payload: { status: "FIR Registered", remarks: "FIR logged; CCTV footage requested from terminal." }
    });
    await req(inst.baseUrl, `/api/public/reports/${activeCaseId}/tips`, {
      method: "POST",
      payload: {
        sightingLocation: "KSR Railway Gate 2",
        sightingDateTime: "2026-07-06T09:15",
        description: "Seen near tea stall wearing white kurta."
      }
    });

    // Clear earlier chat messages for police01 to isolate test memory
    await req(inst.baseUrl, "/api/chat/clear", { method: "POST", cookie: police01Cookie, payload: {} });

    // 1. Direct query without typing Case ID retrieves FULL case details for single active case
    const fullReq = await req(inst.baseUrl, "/api/chat/police-assistant", {
      method: "POST",
      cookie: police01Cookie,
      payload: { message: "Give me the complete details of my active case" }
    });
    assert.equal(fullReq.response.status, 200);
    assert.equal(fullReq.result.authorizedCase.caseId, activeCaseId);
    const latestCtx = capturedContexts[capturedContexts.length - 1].ctx;
    const hydrated = latestCtx.detailedFocusedCases[0];
    assert.equal(hydrated.caseInformation.personName, "Suresh Gowda");
    assert.equal(hydrated.caseInformation.complaintReference, "CR-2026-88");
    assert.equal(hydrated.personDescription.heightCm, 172);
    assert.equal(hydrated.personDescription.identificationMarks, "Scar on left forearm");
    assert.equal(hydrated.lastSeenInformation.location, "Majestic Bus Stand, Bengaluru");
    assert.equal(hydrated.investigationInformation.assignedStation, "Demo Police Station 01");
    assert.ok(hydrated.investigationInformation.timeline.length >= 3);
    assert.equal(hydrated.relatedInformation.recentTips.length, 1);
    assert.equal(hydrated.relatedInformation.recentTips[0].sightingLocation, "KSR Railway Gate 2");
    assert.equal(JSON.stringify(hydrated).includes("data:image/png;base64"), false);

    // 2. Follow-up questions without Case ID retain full context of activeCaseId
    const convId = fullReq.result.conversationId;
    for (const q of ["Who is the missing person?", "Where was the person last seen?", "Show the investigation timeline"]) {
      const follow = await req(inst.baseUrl, "/api/chat/police-assistant", {
        method: "POST",
        cookie: police01Cookie,
        payload: { conversationId: convId, message: q }
      });
      assert.equal(follow.response.status, 200);
      assert.equal(follow.result.authorizedCase.caseId, activeCaseId);
      assert.ok(follow.result.reply.includes("Suresh Gowda"));
    }

    // 3. Unauthorized Station 02 officer CANNOT see Station 01's case details
    const crossStationReq = await req(inst.baseUrl, "/api/chat/police-assistant", {
      method: "POST",
      cookie: police02Cookie,
      payload: { message: `Show details of case ${activeCaseId}` }
    });
    assert.equal(crossStationReq.response.status, 200);
    assert.equal(crossStationReq.result.authorizedCase, null);
    assert.equal(JSON.stringify(capturedContexts[capturedContexts.length - 1].ctx).includes("Suresh Gowda"), false);
    assert.equal(capturedContexts[capturedContexts.length - 1].ctx.requestedCaseDeniedOrMissing, activeCaseId);

    // 4. Nonexistent Case ID returns clean unavailable marker
    const missingIdReq = await req(inst.baseUrl, "/api/chat/police-assistant", {
      method: "POST",
      cookie: police01Cookie,
      payload: { message: "Show details of case FH-2099-999" }
    });
    assert.equal(missingIdReq.response.status, 200);
    assert.equal(capturedContexts[capturedContexts.length - 1].ctx.requestedCaseDeniedOrMissing, "FH-2099-999");

    // 5. Multiple active cases triggers ambiguity check when detail asked without ID
    const secondCreated = await req(inst.baseUrl, "/api/cases", {
      method: "POST",
      cookie: citizenCookie,
      payload: {
        name: "Divya Bhat",
        age: "29",
        gender: "Female",
        date: "2026-07-07",
        time: "12:00",
        location: "Koramangala 4th Block",
        photo: VALID_PNG
      }
    });
    await req(inst.baseUrl, `/api/cases/${secondCreated.result.caseId}/verify`, {
      method: "POST",
      cookie: police01Cookie,
      payload: {}
    });

    const multiActive = await req(inst.baseUrl, "/api/chat/police-assistant", {
      method: "POST",
      cookie: police01Cookie,
      payload: { message: "Give me the complete details of my active case" }
    });
    assert.equal(multiActive.response.status, 200);
    assert.match(multiActive.result.reply, /^AMBIGUOUS:/);
  } finally {
    await inst.close();
  }

  // 6. Database failure returns clear 500 error (not silent FAQ)
  const brokenDb = {
    prepare() {
      throw new Error("Simulated SQLite read failure");
    }
  };
  const brokenSrv = buildServer(brokenDb, {
    aiClient: async () => ({ ok: true, text: "should not run" })
  });
  await new Promise(resolve => brokenSrv.listen(0, "127.0.0.1", resolve));
  const brokenUrl = `http://127.0.0.1:${brokenSrv.address().port}`;
  try {
    const brokenContextCall = () => {
      const { buildPoliceAuthorizedContext } = require("../src/services/policeChatContext");
      return buildPoliceAuthorizedContext(brokenDb, { id: "FH-POLICE-01", role: "police", station: "Demo Police Station 01" }, { message: "Show active cases" });
    };
    assert.throws(brokenContextCall, error => error.status === 500 && /Database retrieval error/i.test(error.message));
  } finally {
    await new Promise(resolve => brokenSrv.close(resolve));
  }
});
