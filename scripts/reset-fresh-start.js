const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { initializeDatabase } = require("../server");
const { openDatabase } = require("../database");

const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, "data");
const DB_PATH = process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : path.join(DATA_DIR, "findhope.sqlite");
const USERS_FILE = path.join(DATA_DIR, "citizens.json");
const EVIDENCE_DIR = process.env.EVIDENCE_DIR ? path.resolve(process.env.EVIDENCE_DIR) : path.join(DATA_DIR, "evidence");
const ENV_FILE = path.join(ROOT, ".env");

function generateStrongInitialPassword(length = 16) {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const special = "!@#$%^&*_-";
  const all = upper + lower + digits + special;
  const pick = chars => chars[crypto.randomInt(chars.length)];
  const chars = [pick(upper), pick(lower), pick(digits), pick(special)];
  while (chars.length < length) {
    chars.push(pick(all));
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

function upsertEnvValue(envPath, key, value) {
  let content = "";
  try {
    content = fs.readFileSync(envPath, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const lines = content ? content.split(/\r?\n/) : [];
  let updated = false;
  const nextLines = lines.map(line => {
    if (/^\s*SP_INITIAL_PASSWORD\s*=/.test(line)) {
      updated = true;
      return `${key}=${value}`;
    }
    return line;
  });
  if (!updated) {
    if (nextLines.length && nextLines[nextLines.length - 1] !== "") nextLines.push("");
    nextLines.push(`${key}=${value}`);
  }
  fs.writeFileSync(envPath, `${nextLines.join("\n").replace(/\n+$/, "")}\n`, "utf8");
}

async function runFreshStartReset() {
  if (!process.argv.includes("--confirm-fresh-reset")) {
    console.error("Refusing to reset database without --confirm-fresh-reset flag.");
    process.exitCode = 1;
    return;
  }

  const backupDir = process.env.FINDHOPE_BACKUP_DIR
    ? path.resolve(process.env.FINDHOPE_BACKUP_DIR)
    : "";
  if (backupDir) {
    await fsp.mkdir(backupDir, { recursive: true });
    for (const file of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`, USERS_FILE]) {
      if (fs.existsSync(file)) {
        await fsp.copyFile(file, path.join(backupDir, path.basename(file)));
      }
    }
  }

  const db = openDatabase(DB_PATH);
  const tablesToClear = [
    "chat_messages",
    "audit_log",
    "notifications",
    "police_notifications",
    "notification_preferences",
    "otp_challenges",
    "sessions",
    "case_status_history",
    "case_activity",
    "case_evidence",
    "case_tips",
    "duplicate_reviews",
    "match_reviews",
    "case_risk_assessments",
    "police_task_history",
    "police_tasks",
    "case_referrals",
    "disaster_incidents",
    "investigation_reports",
    "delay_alert_reviews",
    "sp_approval_history",
    "sp_registration_requests",
    "found_reports",
    "cases",
    "missing_persons",
    "police_officers",
    "citizens",
    "sp_accounts"
  ];

  const resetTx = db.transaction(() => {
    for (const table of tablesToClear) {
      db.prepare(`DELETE FROM ${table}`).run();
    }
    try {
      db.prepare("DELETE FROM sqlite_sequence").run();
    } catch {}
  });
  resetTx();
  try {
    db.pragma("wal_checkpoint(TRUNCATE)");
  } catch {}
  db.close();

  if (fs.existsSync(EVIDENCE_DIR)) {
    await fsp.rm(EVIDENCE_DIR, { recursive: true, force: true });
  }
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(USERS_FILE, "[]\n", "utf8");

  const generatedSpPassword = generateStrongInitialPassword(16);
  upsertEnvValue(ENV_FILE, "SP_INITIAL_PASSWORD", generatedSpPassword);
  process.env.SP_INITIAL_PASSWORD = generatedSpPassword;

  const seededDb = await initializeDatabase(DB_PATH, USERS_FILE, {
    seedDemo: false,
    spInitialPassword: generatedSpPassword
  });

  const counts = {};
  for (const table of [
    "citizens",
    "police_officers",
    "sp_accounts",
    "sp_registration_requests",
    "sp_approval_history",
    "cases",
    "found_reports",
    "case_tips",
    "notifications",
    "police_notifications",
    "audit_log",
    "sessions"
  ]) {
    counts[table] = seededDb.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
  }
  const initialSp = seededDb.prepare(
    "SELECT id, sp_id, name, designation, email, phone, station, must_change_password, active FROM sp_accounts WHERE sp_id = 'SP-POLICE-01'"
  ).get();
  try {
    seededDb.pragma("wal_checkpoint(TRUNCATE)");
  } catch {}
  seededDb.close();

  console.log("=== FINDHOPE FRESH-START RESET COMPLETE ===");
  console.log("Database counts:", JSON.stringify(counts, null, 2));
  console.log("Initial SP account:", JSON.stringify(initialSp, null, 2));
  console.log("GENERATED_SP_PASSWORD:" + generatedSpPassword);
}

runFreshStartReset().catch(err => {
  console.error("Fresh-start reset failed:", err);
  process.exitCode = 1;
});
