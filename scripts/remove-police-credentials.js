const path = require("node:path");
const { openDatabase } = require("../database");
const { purgeExistingPoliceCredentials } = require("../src/services/accountSecurity");

const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, "data");
const DB_PATH = process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : path.join(DATA_DIR, "findhope.sqlite");

function main() {
  if (!process.argv.includes("--confirm")) {
    console.error("Refusing to purge existing police credentials without --confirm flag.");
    process.exitCode = 1;
    return;
  }

  const db = openDatabase(DB_PATH);
  const summary = purgeExistingPoliceCredentials(db, {
    actorId: "SP-GOVERNANCE-RESET",
    reason: "Removed pre-existing police login credentials under SP Officer Governance reset."
  });
  const counts = {
    policeOfficers: db.prepare("SELECT COUNT(*) AS c FROM police_officers").get().c,
    activePoliceOfficers: db.prepare("SELECT COUNT(*) AS c FROM police_officers WHERE active = 1 AND account_approval_status = 'approved'").get().c,
    spAccounts: db.prepare("SELECT COUNT(*) AS c FROM sp_accounts").get().c,
    citizens: db.prepare("SELECT COUNT(*) AS c FROM citizens").get().c,
    cases: db.prepare("SELECT COUNT(*) AS c FROM cases").get().c
  };
  try {
    db.pragma("wal_checkpoint(TRUNCATE)");
  } catch {}
  db.close();

  console.log("=== POLICE CREDENTIAL REMOVAL COMPLETE ===");
  console.log(JSON.stringify({ ...summary, counts }, null, 2));
}

main();
