const { GoogleGenAI } = require("@google/genai");

const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";
const DEFAULT_TIMEOUT_MS = 25000;

const PLACEHOLDER_VALUES = new Set([
  "",
  "your_gemini_api_key_here",
  "your_openai_api_key_here",
  "replace_me",
  "changeme"
]);

function normalizeKey(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return PLACEHOLDER_VALUES.has(trimmed.toLowerCase()) ? "" : trimmed;
}

function getProviderConfig(overrides = {}) {
  const env = overrides.env || process.env;
  const requested = String(overrides.provider || env.AI_PROVIDER || "auto").trim().toLowerCase();
  const rawGemini = overrides.geminiApiKey !== undefined
    ? overrides.geminiApiKey
    : (env.GEMINI_API_KEY || env.GOOGLE_API_KEY);
  const rawOpenai = overrides.openaiApiKey !== undefined ? overrides.openaiApiKey : env.OPENAI_API_KEY;
  const geminiKey = normalizeKey(rawGemini);
  const openaiKey = normalizeKey(rawOpenai);
  const geminiModel = String(overrides.geminiModel || env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL;
  const openaiModel = String(overrides.openaiModel || env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL).trim() || DEFAULT_OPENAI_MODEL;
  const rawTimeout = Number(overrides.timeoutMs || env.AI_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.min(60000, Math.max(1000, rawTimeout)) : DEFAULT_TIMEOUT_MS;

  let provider = null;
  if (requested === "gemini" && geminiKey) provider = "gemini";
  else if (requested === "openai" && openaiKey) provider = "openai";
  else if (requested === "auto") {
    if (geminiKey) provider = "gemini";
    else if (openaiKey) provider = "openai";
  } else if (requested === "gemini") provider = "gemini";
  else if (requested === "openai") provider = "openai";

  return {
    configured: Boolean(
      (provider === "gemini" && geminiKey) ||
      (provider === "openai" && openaiKey)
    ),
    provider: provider || (openaiKey ? "openai" : "gemini"),
    geminiKey,
    openaiKey,
    geminiModel,
    openaiModel,
    timeoutMs,
    geminiBaseUrl: String(overrides.geminiBaseUrl || env.GEMINI_BASE_URL || "").replace(/\/+$/, ""),
    openaiBaseUrl: String(overrides.openaiBaseUrl || env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "")
  };
}

function classifyHttpError(status, detail = "") {
  const lower = String(detail || "").toLowerCase();
  if (status === 401 || status === 403 || (status === 400 && lower.includes("api key"))) {
    return "invalid_api_key";
  }
  if (status === 404 || lower.includes("not found for api version")) {
    return "model_not_found";
  }
  if (status === 429 || lower.includes("quota") || lower.includes("rate limit")) {
    return "rate_limited";
  }
  if (status >= 500) return "upstream_error";
  return "upstream_error";
}

function sanitizeErrorSummary(message) {
  return String(message || "Unknown AI error")
    .replace(/([?&]key=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1[REDACTED]")
    .replace(/\b(?:AIza|AQ\.)[0-9A-Za-z_-]{10,}/g, "[REDACTED_GEMINI_KEY]")
    .replace(/\bsk-[0-9A-Za-z_-]{10,}/g, "[REDACTED_OPENAI_KEY]");
}

function buildGeminiContents(history, userMessage) {
  const contents = [];
  for (const turn of history) {
    if (turn.message) {
      contents.push({ role: "user", parts: [{ text: turn.message }] });
    }
    if (turn.response) {
      contents.push({ role: "model", parts: [{ text: turn.response }] });
    }
  }
  contents.push({ role: "user", parts: [{ text: userMessage }] });
  return contents;
}

async function callGeminiSdk({ config, systemPrompt, history, userMessage }) {
  const ai = new GoogleGenAI({ apiKey: config.geminiKey });
  const contents = buildGeminiContents(history, userMessage);
  const requestConfig = {
    systemInstruction: systemPrompt,
    temperature: 0.55,
    maxOutputTokens: 2048,
    abortSignal: AbortSignal.timeout(config.timeoutMs)
  };
  if (config.geminiBaseUrl) {
    requestConfig.httpOptions = { baseUrl: config.geminiBaseUrl };
  }

  try {
    const response = await ai.models.generateContent({
      model: config.geminiModel,
      contents,
      config: requestConfig
    });

    const directText = typeof response?.text === "string" ? response.text.trim() : "";
    const partsText = (response?.candidates?.[0]?.content?.parts || [])
      .filter(part => !part?.thought && typeof part?.text === "string")
      .map(part => part.text)
      .join("")
      .trim();
    const replyText = directText || partsText;

    if (!replyText) {
      console.error("[FindHope AI] Gemini returned empty text response.", {
        model: config.geminiModel,
        finishReason: response?.candidates?.[0]?.finishReason || "unknown"
      });
      return { ok: false, provider: "gemini", model: config.geminiModel, reason: "invalid_response" };
    }

    return {
      ok: true,
      provider: "gemini",
      model: config.geminiModel,
      text: replyText
    };
  } catch (error) {
    const status = Number(error?.status || error?.code || 0);
    const detail = sanitizeErrorSummary(error?.message || "");
    const reason = status
      ? classifyHttpError(status, detail)
      : (/abort|timeout|fetch|network|econn|enotfound|etimedout/i.test(detail) ? "network_error" : "upstream_error");
    console.error("[FindHope AI] Gemini SDK request failed:", {
      model: config.geminiModel,
      status: status || "none",
      reason,
      detail
    });
    return { ok: false, provider: "gemini", model: config.geminiModel, reason };
  }
}

async function callGeminiRest({ config, systemPrompt, history, userMessage, fetchImpl }) {
  const baseUrl = config.geminiBaseUrl || "https://generativelanguage.googleapis.com/v1beta";
  const endpoint = `${baseUrl}/models/${encodeURIComponent(config.geminiModel)}:generateContent?key=${encodeURIComponent(config.geminiKey)}`;
  const contents = buildGeminiContents(history, userMessage);

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: systemPrompt }]
      },
      contents,
      generationConfig: {
        temperature: 0.55,
        maxOutputTokens: 2048
      }
    }),
    signal: AbortSignal.timeout(config.timeoutMs)
  });

  if (!response.ok) {
    let errDetail = "";
    try {
      const errJson = await response.json();
      errDetail = sanitizeErrorSummary(errJson?.error?.message || "");
    } catch {}
    const reason = classifyHttpError(response.status, errDetail);
    console.error("[FindHope AI] Gemini REST error:", {
      model: config.geminiModel,
      status: response.status,
      reason,
      detail: errDetail
    });
    return { ok: false, provider: "gemini", model: config.geminiModel, reason };
  }

  let data;
  try {
    data = await response.json();
  } catch {
    return { ok: false, provider: "gemini", model: config.geminiModel, reason: "invalid_response" };
  }

  const replyText = (data?.candidates?.[0]?.content?.parts || [])
    .filter(part => !part?.thought && typeof part?.text === "string")
    .map(part => part.text)
    .join("")
    .trim();

  if (!replyText) {
    return { ok: false, provider: "gemini", model: config.geminiModel, reason: "invalid_response" };
  }

  return {
    ok: true,
    provider: "gemini",
    model: config.geminiModel,
    text: replyText
  };
}

async function callOpenAI({ config, systemPrompt, history, userMessage, fetchImpl }) {
  const endpoint = `${config.openaiBaseUrl}/chat/completions`;
  const messages = [{ role: "system", content: systemPrompt }];

  for (const turn of history) {
    if (turn.message) messages.push({ role: "user", content: turn.message });
    if (turn.response) messages.push({ role: "assistant", content: turn.response });
  }
  messages.push({ role: "user", content: userMessage });

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.openaiKey}`
    },
    body: JSON.stringify({
      model: config.openaiModel,
      messages,
      temperature: 0.55,
      max_tokens: 1500
    }),
    signal: AbortSignal.timeout(config.timeoutMs)
  });

  if (!response.ok) {
    let errDetail = "";
    try {
      const errJson = await response.json();
      errDetail = sanitizeErrorSummary(errJson?.error?.message || "");
    } catch {}
    const reason = classifyHttpError(response.status, errDetail);
    console.error("[FindHope AI] OpenAI API error:", {
      model: config.openaiModel,
      status: response.status,
      reason,
      detail: errDetail
    });
    return { ok: false, provider: "openai", model: config.openaiModel, reason };
  }

  let data;
  try {
    data = await response.json();
  } catch {
    return { ok: false, provider: "openai", model: config.openaiModel, reason: "invalid_response" };
  }

  const replyText = typeof data?.choices?.[0]?.message?.content === "string"
    ? data.choices[0].message.content.trim()
    : "";

  if (!replyText) {
    return { ok: false, provider: "openai", model: config.openaiModel, reason: "invalid_response" };
  }

  return {
    ok: true,
    provider: "openai",
    model: config.openaiModel,
    text: replyText
  };
}

async function generateAiCompletion({ systemPrompt, history = [], userMessage }, options = {}) {
  if (typeof options.aiClient === "function") {
    try {
      const custom = await options.aiClient({ systemPrompt, history, userMessage });
      if (custom && custom.ok && typeof custom.text === "string" && custom.text.trim()) {
        return {
          ok: true,
          provider: custom.provider || "custom",
          model: custom.model || "custom",
          text: custom.text.trim()
        };
      }
      return {
        ok: false,
        provider: custom?.provider || "custom",
        model: custom?.model || "custom",
        reason: custom?.reason || "upstream_error"
      };
    } catch (error) {
      console.error("[FindHope AI] Custom provider failure:", sanitizeErrorSummary(error.message));
      return { ok: false, provider: "custom", model: "custom", reason: "network_error" };
    }
  }

  const config = getProviderConfig(options.aiConfig);
  if (!config.configured) {
    console.warn("[FindHope AI] AI request rejected: API key not configured.", { provider: config.provider });
    return {
      ok: false,
      provider: config.provider,
      model: config.provider === "openai" ? config.openaiModel : config.geminiModel,
      reason: "api_key_missing"
    };
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  try {
    if (config.provider === "openai" && config.openaiKey) {
      return await callOpenAI({ config, systemPrompt, history, userMessage, fetchImpl });
    }
    if (typeof options.fetchImpl === "function") {
      return await callGeminiRest({ config, systemPrompt, history, userMessage, fetchImpl: options.fetchImpl });
    }
    return await callGeminiSdk({ config, systemPrompt, history, userMessage });
  } catch (error) {
    console.error("[FindHope AI] Provider request failed:", sanitizeErrorSummary(error.message));
    return {
      ok: false,
      provider: config.provider,
      model: config.provider === "openai" ? config.openaiModel : config.geminiModel,
      reason: "network_error"
    };
  }
}

module.exports = {
  generateAiCompletion,
  getProviderConfig,
  sanitizeErrorSummary
};
