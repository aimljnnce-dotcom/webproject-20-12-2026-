const crypto = require("node:crypto");
const { httpError } = require("./http");

const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
const ALLOWED_GENDERS = ["Female", "Male", "Other / Not known"];

function normalizeEmail(value) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase();
}

function normalizePhone(value) {
  if (typeof value !== "string") return "";
  const compact = value.trim().replace(/[\s()-]/g, "");
  const indian = compact.match(/^(?:\+?91)?([6-9]\d{9})$/);
  if (indian) return `+91${indian[1]}`;
  return compact;
}

function validEmail(value) {
  if (typeof value !== "string") return false;
  const email = value.trim().toLowerCase();
  if (!email || email.length > 254) return false;
  if (/\s/.test(email) || email.includes("..")) return false;
  const parts = email.split("@");
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || local.length > 64 || local.startsWith(".") || local.endsWith(".")) return false;
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)) return false;
  if (!domain || domain.length > 253 || domain.startsWith(".") || domain.endsWith(".") || !domain.includes(".")) {
    return false;
  }
  const labels = domain.split(".");
  if (labels.some(label => !label || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return false;
  }
  const tld = labels[labels.length - 1];
  return /^[a-z]{2,24}$/.test(tld);
}

function validIndianMobile(value) {
  if (typeof value !== "string") return false;
  const normalized = normalizePhone(value);
  return /^\+91[6-9]\d{9}$/.test(normalized);
}

function validPhone(value) {
  return validIndianMobile(value);
}

function validOtpCode(value) {
  return typeof value === "string" && /^\d{6}$/.test(value.trim());
}

function evaluatePasswordStrength(password) {
  const value = typeof password === "string" ? password : "";
  const checks = {
    length: value.length >= 8 && value.length <= 128,
    upper: /[A-Z]/.test(value),
    lower: /[a-z]/.test(value),
    digit: /[0-9]/.test(value),
    special: /[^A-Za-z0-9\s]/.test(value)
  };
  const passedCount = Object.values(checks).filter(Boolean).length;
  const label = (passedCount === 5 && value.length >= 10)
    ? "Strong"
    : (checks.length && passedCount >= 4)
      ? "Medium"
      : "Weak";
  return { score: passedCount, label, checks };
}

function validateStrongPassword(password, fieldName = "Password") {
  if (typeof password !== "string" || password.length < 8 || password.length > 128) {
    throw httpError(400, `${fieldName} must be between 8 and 128 characters.`);
  }
  const { checks } = evaluatePasswordStrength(password);
  const missing = [];
  if (!checks.upper) missing.push("one uppercase letter");
  if (!checks.lower) missing.push("one lowercase letter");
  if (!checks.digit) missing.push("one number");
  if (!checks.special) missing.push("one special character");
  if (missing.length) {
    throw httpError(400, `${fieldName} must include at least ${missing.join(", ")}.`);
  }
  return password;
}

function validatePoliceId(value) {
  const clean = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!clean || clean.length < 4 || clean.length > 32) {
    throw httpError(400, "Enter a valid Police ID / Badge Number (4 to 32 characters).");
  }
  const patternStr = process.env.POLICE_ID_REGEX || "^[A-Z]{2,6}-[A-Z0-9]{2,10}(?:-[A-Z0-9]{1,8})?$";
  const regex = new RegExp(patternStr);
  if (!regex.test(clean)) {
    throw httpError(400, "Police ID does not match the authorized department format (for example, FH-POLICE-11 or KA-BLR-104).");
  }
  const allowlistRaw = String(process.env.AUTHORIZED_POLICE_IDS || "").trim();
  if (allowlistRaw) {
    const allowed = new Set(allowlistRaw.split(",").map(s => s.trim().toUpperCase()).filter(Boolean));
    if (allowed.size && !allowed.has(clean)) {
      throw httpError(400, "This Police ID is not present in the configured station authorization list.");
    }
  }
  return clean;
}

function safeEqual(left, right) {
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validDateTime(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/.test(trimmed)) {
    return false;
  }
  const date = new Date(trimmed);
  return !Number.isNaN(date.getTime());
}

function text(value, field, maxLength, required = false) {
  if (typeof value !== "string") {
    if (required) throw httpError(400, `${field} is required.`);
    return "";
  }
  const result = value.trim();
  if (required && !result) throw httpError(400, `${field} is required.`);
  if (result.length > maxLength) throw httpError(400, `${field} is too long.`);
  return result;
}

function boundedInteger(value, field, minimum, maximum, required = false) {
  if (value === "" || value === null || value === undefined) {
    if (required) throw httpError(400, `${field} is required.`);
    return null;
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw httpError(400, `${field} must be a whole number between ${minimum} and ${maximum}.`);
  }
  return number;
}

function validateGender(value) {
  const gender = text(value, "Gender", 40);
  if (gender && !ALLOWED_GENDERS.includes(gender)) {
    throw httpError(400, "Choose a valid gender option.");
  }
  return gender;
}

function validatePhoto(value, { required = true } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw httpError(400, "A recent photograph is required.");
    return "";
  }
  if (typeof value !== "string") throw httpError(400, "A recent photograph is required.");
  const match = value.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) throw httpError(400, "Use a JPEG, PNG, or WebP photograph.");
  const photoBytes = Buffer.from(match[2], "base64");
  if (photoBytes.length === 0 || photoBytes.length > MAX_PHOTO_BYTES) {
    throw httpError(400, "Choose an image smaller than 2 MB.");
  }
  const validSignature = match[1] === "png"
    ? photoBytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : match[1] === "jpeg"
      ? photoBytes[0] === 255 && photoBytes[1] === 216 && photoBytes[2] === 255
      : photoBytes.toString("ascii", 0, 4) === "RIFF" && photoBytes.toString("ascii", 8, 12) === "WEBP";
  if (!validSignature) throw httpError(400, "The selected file is not a valid image of the specified type.");
  return value;
}

function parseCoordinate(value, field, min, max) {
  if (value === "" || value === null || value === undefined) return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < min || num > max) {
    throw httpError(400, `${field} must be a valid coordinate between ${min} and ${max}.`);
  }
  return Math.round(num * 1000000) / 1000000;
}

function parseGeoLocation(body = {}, fallbackLocation = "") {
  const district = text(body.district, "District", 100);
  const city = text(body.city, "City / Town", 100);
  const latitude = parseCoordinate(body.latitude, "Latitude", -90, 90);
  const longitude = parseCoordinate(body.longitude, "Longitude", -180, 180);
  if ((latitude === null) !== (longitude === null)) {
    throw httpError(400, "Provide both latitude and longitude coordinates or leave both blank.");
  }
  let inferredCity = city;
  let inferredDistrict = district;
  if ((!inferredCity || !inferredDistrict) && fallbackLocation) {
    const parts = String(fallbackLocation).split(",").map(s => s.trim()).filter(Boolean);
    if (!inferredCity && parts.length >= 1) inferredCity = parts[parts.length - 1].slice(0, 100);
    if (!inferredDistrict && parts.length >= 1) inferredDistrict = parts[parts.length - 1].slice(0, 100);
  }
  return { district: inferredDistrict, city: inferredCity, latitude, longitude };
}

function obfuscateCoordinate(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  // ~1.1 km neighborhood precision for public privacy protection
  return Math.round(value * 100) / 100;
}

module.exports = {
  ALLOWED_GENDERS,
  MAX_PHOTO_BYTES,
  boundedInteger,
  evaluatePasswordStrength,
  normalizeEmail,
  normalizePhone,
  obfuscateCoordinate,
  parseCoordinate,
  parseGeoLocation,
  safeEqual,
  text,
  validDate,
  validDateTime,
  validEmail,
  validIndianMobile,
  validOtpCode,
  validPhone,
  validateGender,
  validatePhoto,
  validatePoliceId,
  validateStrongPassword
};
