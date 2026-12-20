const { httpError } = require("../utils/http");
const { text, validatePhoto } = require("../utils/validation");
const { getProviderConfig } = require("./aiProvider");
const { parseDataUriPhoto } = require("./photoMatcher");
const { writeAudit } = require("./audit");

const NEXT_FIELD_LOOKAHEAD = "(?=(?:\\s+|,\\s*)(?:name|person\\s*name|missing\\s*person|age|gender|date|time|location|last\\s*seen(?:\\s*at)?|address|district|police\\s*station|station|fir|csr|complaint(?:\\s*(?:no|number|ref))?|clothing|wearing|ಹೆಸರು|ವಯಸ್ಸು|ಸ್ಥಳ|ಜಿಲ್ಲೆ|ಪೊಲೀಸ್\\s*ಠಾಣೆ|ಬಟ್ಟೆ|नाम|उम्र|स्थान|पता|जिला|थाना|कपड़े)\\s*[:\\-]|[\\n;]|$)";

function matchField(clean, labelRegex, maxLen = 120) {
  const re = new RegExp(`(?:${labelRegex})\\s*[:\\-]\\s*([^\\n]{1,${maxLen}}?)${NEXT_FIELD_LOOKAHEAD}`, "i");
  const m = clean.match(re);
  return m ? m[1].replace(/[,\s]+$/, "").trim() : "";
}

function parseExtractedTextFields(rawText = "") {
  const clean = String(rawText || "");
  const suggested = {};

  const name = matchField(clean, "name|person\\s*name|missing\\s*person|ಹೆಸರು|नाम", 80);
  if (name && name.length >= 2) suggested.name = name;

  const ageMatch = clean.match(/(?:age|ವಯಸ್ಸು|उम्र)\s*[:\-]?\s*(\d{1,3})\b/i);
  if (ageMatch && Number(ageMatch[1]) <= 120) suggested.age = Number(ageMatch[1]);

  if (/\b(?:female|woman|girl|lady|ಮಹಿಳೆ|ಬಾಲಕಿ|महिला|लड़की)\b/i.test(clean)) suggested.gender = "Female";
  else if (/\b(?:male|man|boy|ಪುರುಷ|ಬಾಲಕ|पुरुष|लड़का)\b/i.test(clean)) suggested.gender = "Male";

  const dateMatch = clean.match(/\b(\d{4}-\d{2}-\d{2})\b/) || clean.match(/\b(\d{2})[/-](\d{2})[/-](\d{4})\b/);
  if (dateMatch) {
    suggested.date = dateMatch.length === 4 ? `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}` : dateMatch[1];
  }

  const timeMatch = clean.match(/\b([01]\d|2[0-3]):([0-5]\d)\b/);
  if (timeMatch) suggested.time = `${timeMatch[1]}:${timeMatch[2]}`;

  const location = matchField(clean, "location|last\\s*seen(?:\\s*at)?|address|ಸ್ಥಳ|स्थान|पता", 160);
  if (location && location.length >= 3) suggested.location = location;

  const district = matchField(clean, "district|ಜಿಲ್ಲೆ|जिला", 80);
  if (district && district.length >= 2) suggested.district = district;

  const station = matchField(clean, "police\\s*station|station|ಪೊಲೀಸ್\\s*ಠಾಣೆ|थाना", 100);
  if (station && station.length >= 2) suggested.station = station;

  const complaintMatch = clean.match(/(?:fir|csr|complaint\s*(?:no|number|ref)?)\s*[:\-#]?\s*([A-Za-z0-9/-]{3,40})/i);
  if (complaintMatch) suggested.complaint = complaintMatch[1].trim();

  const clothing = matchField(clean, "clothing|wearing|ಬಟ್ಟೆ|कपड़े", 150);
  if (clothing && clothing.length >= 3) suggested.clothing = clothing;

  return suggested;
}

async function scanDocumentForFields(db, user, body = {}, options = {}) {
  if (!user) throw httpError(401, "Sign in to scan missing-person documents.");
  const rawFallbackText = text(body.rawText || body.text || "", "Document text", 4000);
  const imageUri = body.imageData || body.fileData || "";

  let parsedImage = null;
  if (imageUri) {
    validatePhoto(imageUri, { required: true });
    parsedImage = parseDataUriPhoto(imageUri);
  }
  if (!parsedImage && !rawFallbackText) {
    throw httpError(400, "Provide a valid document image (JPEG/PNG/WebP) or OCR text to scan.");
  }

  const aiClient = options.aiClient;
  const config = getProviderConfig(options.aiConfig || {});
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  let extractedText = rawFallbackText;
  let aiSuggestions = {};
  let ocrUsed = Boolean(rawFallbackText);
  let provider = rawFallbackText ? "text_parser" : null;
  let notice = "";

  if (parsedImage && aiClient && typeof aiClient.scanDocument === "function") {
    const mockRes = await aiClient.scanDocument({ imageUri, rawFallbackText });
    extractedText = String(mockRes.rawText || rawFallbackText || "").trim();
    aiSuggestions = (mockRes.suggestedFields && typeof mockRes.suggestedFields === "object") ? mockRes.suggestedFields : {};
    ocrUsed = true;
    provider = "mock-ocr";
  } else if (parsedImage && config.configured && config.provider === "gemini" && config.geminiKey && typeof fetchImpl === "function") {
    const prompt = [
      "Perform OCR on this document image (which may be in Kannada, Hindi, or English) related to a missing-person intake.",
      "Extract visible text faithfully without inventing unreadable details.",
      "Return valid JSON only with keys: rawText (string), language (kn|hi|en|mixed), suggestedFields (object containing only clearly visible fields among: name, age, gender, date, time, location, district, station, complaint, clothing, marks, circumstances)."
    ].join("\n");

    try {
      const endpoint = `${config.geminiBaseUrl || "https://generativelanguage.googleapis.com"}/v1beta/models/${encodeURIComponent(config.geminiModel)}:generateContent?key=${encodeURIComponent(config.geminiKey)}`;
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{
            role: "user",
            parts: [
              { text: prompt },
              { inlineData: { mimeType: parsedImage.mimeType, data: parsedImage.base64 } }
            ]
          }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 700 }
        })
      });
      const data = await res.json().catch(() => ({}));
      const rawOut = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join(" ").trim() || "";
      if (res.ok && rawOut) {
        const jsonMatch = rawOut.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsedJson = JSON.parse(jsonMatch[0]);
          extractedText = String(parsedJson.rawText || rawOut).slice(0, 4000);
          aiSuggestions = (parsedJson.suggestedFields && typeof parsedJson.suggestedFields === "object") ? parsedJson.suggestedFields : {};
        } else {
          extractedText = rawOut.slice(0, 4000);
        }
        ocrUsed = true;
        provider = "gemini-ocr";
      } else {
        notice = "AI Vision OCR service returned an invalid response; fill any remaining fields manually.";
      }
    } catch {
      notice = "AI Vision OCR service is temporarily unreachable; enter fields manually or paste document text.";
    }
  } else if (parsedImage && !rawFallbackText) {
    notice = "Multimodal image OCR requires a configured GEMINI_API_KEY on the server. Review and fill fields manually or paste text.";
  }

  const regexSuggestions = parseExtractedTextFields(extractedText);
  const merged = { ...regexSuggestions, ...aiSuggestions };
  // Strict validation/sanitization of suggested values before returning for user review
  const safeFields = {};
  if (typeof merged.name === "string" && merged.name.trim()) safeFields.name = merged.name.trim().slice(0, 100);
  if (merged.age !== undefined && merged.age !== null && /^\d{1,3}$/.test(String(merged.age)) && Number(merged.age) <= 120) {
    safeFields.age = Number(merged.age);
  }
  if (["Female", "Male", "Other / Not known"].includes(merged.gender)) safeFields.gender = merged.gender;
  if (typeof merged.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(merged.date.trim())) safeFields.date = merged.date.trim();
  if (typeof merged.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(merged.time.trim())) safeFields.time = merged.time.trim();
  if (typeof merged.location === "string" && merged.location.trim()) safeFields.location = merged.location.trim().slice(0, 250);
  if (typeof merged.district === "string" && merged.district.trim()) safeFields.district = merged.district.trim().slice(0, 100);
  if (typeof merged.station === "string" && merged.station.trim()) safeFields.station = merged.station.trim().slice(0, 120);
  if (typeof merged.complaint === "string" && merged.complaint.trim()) safeFields.complaint = merged.complaint.trim().slice(0, 100);
  if (typeof merged.clothing === "string" && merged.clothing.trim()) safeFields.clothing = merged.clothing.trim().slice(0, 250);
  if (typeof merged.marks === "string" && merged.marks.trim()) safeFields.marks = merged.marks.trim().slice(0, 250);
  if (typeof merged.circumstances === "string" && merged.circumstances.trim()) safeFields.circumstances = merged.circumstances.trim().slice(0, 1500);

  writeAudit(db, user.role, user.id, "document.ocr_scanned", user.role, user.id, {
    ocrUsed,
    provider,
    extractedFieldCount: Object.keys(safeFields).length
  });

  return {
    ok: true,
    ocrUsed,
    provider,
    notice,
    rawText: extractedText,
    suggestedFields: safeFields,
    requiresUserConfirmation: true
  };
}

module.exports = {
  parseExtractedTextFields,
  scanDocumentForFields
};
