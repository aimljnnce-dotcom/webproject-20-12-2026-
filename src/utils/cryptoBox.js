const crypto = require("node:crypto");

function deriveKey() {
  const secret = process.env.DATA_ENCRYPTION_KEY
    || process.env.OTP_HASH_SECRET
    || process.env.SESSION_SECRET
    || "findhope-dev-field-encryption-key-2026";
  return crypto.createHash("sha256").update(String(secret)).digest();
}

function encryptSensitiveText(plainText) {
  const textVal = String(plainText ?? "");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveKey(), iv);
  const encrypted = Buffer.concat([cipher.update(textVal, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ciphertext: encrypted.toString("base64"),
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64")
  };
}

function decryptSensitiveText({ ciphertext, iv, authTag }) {
  if (!ciphertext || !iv || !authTag) return "";
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      deriveKey(),
      Buffer.from(iv, "base64")
    );
    decipher.setAuthTag(Buffer.from(authTag, "base64"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64")),
      decipher.final()
    ]);
    return decrypted.toString("utf8");
  } catch {
    return "[Unable to decrypt protected message]";
  }
}

module.exports = {
  decryptSensitiveText,
  encryptSensitiveText
};
