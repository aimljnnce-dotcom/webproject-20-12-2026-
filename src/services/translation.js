const { httpError } = require("../utils/http");
const { text } = require("../utils/validation");
const { generateAiCompletion } = require("./aiProvider");

const LANG_NAMES = {
  en: "English",
  kn: "Kannada (ಕನ್ನಡ)",
  hi: "Hindi (हिन्दी)"
};

async function translateContent(body = {}, options = {}) {
  const input = text(body.text, "Text to translate", 1500, true);
  const targetLang = text(body.targetLanguage, "Target language", 10, true).toLowerCase();
  if (!LANG_NAMES[targetLang]) {
    throw httpError(400, "Target language must be en (English), kn (Kannada), or hi (Hindi).");
  }
  const sourceLang = text(body.sourceLanguage || "auto", "Source language", 10).toLowerCase();

  if (options.aiClient && typeof options.aiClient.translate === "function") {
    const mockRes = await options.aiClient.translate({ text: input, targetLanguage: targetLang, sourceLanguage: sourceLang });
    return {
      ok: true,
      targetLanguage: targetLang,
      translatedText: String(mockRes.translatedText || ""),
      provider: "mock-translator"
    };
  }

  const systemPrompt = [
    `Translate the user's text faithfully into ${LANG_NAMES[targetLang]}.`,
    sourceLang !== "auto" && LANG_NAMES[sourceLang] ? `Source language hint: ${LANG_NAMES[sourceLang]}.` : "",
    "Preserve Case IDs (FH-YYYY-NNN), dates, times, numbers, and phone formats accurately.",
    "Respond ONLY with the translated text, no extra commentary."
  ].filter(Boolean).join("\n");

  const aiResult = await generateAiCompletion(
    { systemPrompt, history: [], userMessage: input },
    options
  );

  if (!aiResult.ok) {
    const code = aiResult.reason === "api_key_missing" ? 503 : 502;
    throw httpError(code, "Translation service is unavailable until an AI API key is configured on the server.");
  }

  return {
    ok: true,
    targetLanguage: targetLang,
    translatedText: aiResult.text,
    provider: aiResult.provider,
    model: aiResult.model
  };
}

module.exports = {
  LANG_NAMES,
  translateContent
};
