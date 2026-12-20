const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");

function migrateCheckConstraintIfMissing(db, tableName, requiredSubstring, tempSql, colsList, indexesSql = "") {
  const meta = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
  if (!meta || meta.sql.includes(requiredSubstring)) return;
  db.transaction(() => {
    db.pragma("foreign_keys = OFF");
    db.exec(`
      ${tempSql}
      INSERT INTO ${tableName}_next (${colsList}) SELECT ${colsList} FROM ${tableName};
      DROP TABLE ${tableName};
      ALTER TABLE ${tableName}_next RENAME TO ${tableName};
      ${indexesSql}
    `);
    db.pragma("foreign_keys = ON");
  })();
}

function migrateLegacyCaseIds(db) {
  const shortIdPattern = /^FH-\d{4}-\d{3}$/;
  const legacyCases = db.prepare(
    "SELECT id, case_id, created_at FROM cases WHERE case_id NOT GLOB 'FH-????-???' ORDER BY created_at ASC, id ASC"
  ).all();
  if (!legacyCases.length) return;

  db.transaction(() => {
    const updateCaseId = db.prepare("UPDATE cases SET case_id = ? WHERE id = ?");
    const usedByYear = new Map();
    for (const row of db.prepare("SELECT case_id FROM cases").all()) {
      if (!shortIdPattern.test(row.case_id)) continue;
      const match = row.case_id.match(/^FH-(\d{4})-(\d{3})$/);
      if (!match) continue;
      const numbers = usedByYear.get(match[1]) || new Set();
      numbers.add(Number(match[2]));
      usedByYear.set(match[1], numbers);
    }

    for (const row of legacyCases) {
      const year = String(row.created_at).slice(0, 4);
      const numbers = usedByYear.get(year) || new Set();
      let number = 1;
      while (numbers.has(number)) number += 1;
      numbers.add(number);
      usedByYear.set(year, numbers);
      const newId = `FH-${year}-${String(number).padStart(3, "0")}`;
      updateCaseId.run(newId, row.id);

      db.prepare("UPDATE notifications SET message = replace(message, ?, ?) WHERE message LIKE ?")
        .run(row.case_id, newId, `%${row.case_id}%`);
      db.prepare("UPDATE audit_log SET details = replace(details, ?, ?) WHERE details LIKE ?")
        .run(row.case_id, newId, `%${row.case_id}%`);
    }
  })();
}

function openDatabase(databasePath) {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new Database(databasePath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(fs.readFileSync(path.join(__dirname, "db", "schema.sql"), "utf8"));

  const citizenCols = db.pragma("table_info(citizens)");
  const citizenColumnDefs = [
    ["email_verified", "INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1))", true],
    ["phone_verified", "INTEGER NOT NULL DEFAULT 0 CHECK (phone_verified IN (0, 1))", true],
    ["email_verified_at", "TEXT NOT NULL DEFAULT ''", false],
    ["phone_verified_at", "TEXT NOT NULL DEFAULT ''", false],
    ["two_factor_enabled", "INTEGER NOT NULL DEFAULT 0 CHECK (two_factor_enabled IN (0, 1))", false],
    ["two_factor_channel", "TEXT NOT NULL DEFAULT 'email'", false],
    ["terms_accepted_at", "TEXT NOT NULL DEFAULT ''", false],
    ["failed_login_attempts", "INTEGER NOT NULL DEFAULT 0", false],
    ["locked_until", "INTEGER NOT NULL DEFAULT 0", false],
    ["last_login_at", "TEXT NOT NULL DEFAULT ''", false],
    ["last_login_ip", "TEXT NOT NULL DEFAULT ''", false],
    ["last_login_ua", "TEXT NOT NULL DEFAULT ''", false]
  ];
  let needCitizenBackfill = false;
  for (const [col, def, backfillVerified] of citizenColumnDefs) {
    if (!citizenCols.some(c => c.name === col)) {
      db.exec(`ALTER TABLE citizens ADD COLUMN ${col} ${def}`);
      if (backfillVerified) needCitizenBackfill = true;
    }
  }
  if (needCitizenBackfill) {
    db.exec("UPDATE citizens SET email_verified = 1, phone_verified = 1");
  }

  const policeCols = db.pragma("table_info(police_officers)");
  const policeColumnDefs = [
    ["phone", "TEXT NOT NULL DEFAULT ''", false],
    ["designation", "TEXT NOT NULL DEFAULT 'Police Officer'", false],
    ["email_verified", "INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1))", true],
    ["phone_verified", "INTEGER NOT NULL DEFAULT 0 CHECK (phone_verified IN (0, 1))", true],
    ["email_verified_at", "TEXT NOT NULL DEFAULT ''", false],
    ["phone_verified_at", "TEXT NOT NULL DEFAULT ''", false],
    ["two_factor_enabled", "INTEGER NOT NULL DEFAULT 1 CHECK (two_factor_enabled IN (0, 1))", false],
    ["two_factor_channel", "TEXT NOT NULL DEFAULT 'email'", false],
    ["account_approval_status", "TEXT NOT NULL DEFAULT 'approved'", false],
    ["approved_by_officer_id", "TEXT NOT NULL DEFAULT ''", false],
    ["approved_by_sp_id", "TEXT NOT NULL DEFAULT ''", false],
    ["approved_at", "TEXT NOT NULL DEFAULT ''", false],
    ["rejected_at", "TEXT NOT NULL DEFAULT ''", false],
    ["rejection_reason", "TEXT NOT NULL DEFAULT ''", false],
    ["approval_notes", "TEXT NOT NULL DEFAULT ''", false],
    ["police_id_status", "TEXT NOT NULL DEFAULT 'active'", false],
    ["police_id_deactivated_at", "TEXT NOT NULL DEFAULT ''", false],
    ["police_id_deactivated_by_sp_id", "TEXT NOT NULL DEFAULT ''", false],
    ["police_id_deactivation_reason", "TEXT NOT NULL DEFAULT ''", false],
    ["removed_at", "TEXT NOT NULL DEFAULT ''", false],
    ["removed_by_sp_id", "TEXT NOT NULL DEFAULT ''", false],
    ["removal_reason", "TEXT NOT NULL DEFAULT ''", false],
    ["officer_role", "TEXT NOT NULL DEFAULT 'supervisor'", false],
    ["terms_accepted_at", "TEXT NOT NULL DEFAULT ''", false],
    ["failed_login_attempts", "INTEGER NOT NULL DEFAULT 0", false],
    ["locked_until", "INTEGER NOT NULL DEFAULT 0", false],
    ["last_login_at", "TEXT NOT NULL DEFAULT ''", false],
    ["last_login_ip", "TEXT NOT NULL DEFAULT ''", false],
    ["last_login_ua", "TEXT NOT NULL DEFAULT ''", false],
    ["created_at", "TEXT NOT NULL DEFAULT ''", false],
    ["updated_at", "TEXT NOT NULL DEFAULT ''", false]
  ];
  let needPoliceBackfill = false;
  for (const [col, def, backfillVerified] of policeColumnDefs) {
    if (!policeCols.some(c => c.name === col)) {
      db.exec(`ALTER TABLE police_officers ADD COLUMN ${col} ${def}`);
      if (backfillVerified) needPoliceBackfill = true;
    }
  }
  if (needPoliceBackfill) {
    db.exec("UPDATE police_officers SET email_verified = 1, phone_verified = 1, two_factor_enabled = 1, account_approval_status = 'approved'");
  }

  migrateCheckConstraintIfMissing(
    db,
    "police_officers",
    "'removed'",
    `CREATE TABLE police_officers_next (
      id TEXT PRIMARY KEY,
      police_id TEXT NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL COLLATE NOCASE,
      phone TEXT NOT NULL DEFAULT '',
      designation TEXT NOT NULL DEFAULT 'Police Officer',
      station TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
      phone_verified INTEGER NOT NULL DEFAULT 0 CHECK (phone_verified IN (0, 1)),
      email_verified_at TEXT NOT NULL DEFAULT '',
      phone_verified_at TEXT NOT NULL DEFAULT '',
      two_factor_enabled INTEGER NOT NULL DEFAULT 1 CHECK (two_factor_enabled IN (0, 1)),
      two_factor_channel TEXT NOT NULL DEFAULT 'email',
      account_approval_status TEXT NOT NULL DEFAULT 'approved' CHECK (account_approval_status IN ('pending_verification', 'pending_approval', 'approved', 'rejected', 'removed')),
      approved_by_officer_id TEXT NOT NULL DEFAULT '',
      approved_by_sp_id TEXT NOT NULL DEFAULT '',
      approved_at TEXT NOT NULL DEFAULT '',
      rejected_at TEXT NOT NULL DEFAULT '',
      rejection_reason TEXT NOT NULL DEFAULT '',
      approval_notes TEXT NOT NULL DEFAULT '',
      police_id_status TEXT NOT NULL DEFAULT 'active' CHECK (police_id_status IN ('active', 'deactivated')),
      police_id_deactivated_at TEXT NOT NULL DEFAULT '',
      police_id_deactivated_by_sp_id TEXT NOT NULL DEFAULT '',
      police_id_deactivation_reason TEXT NOT NULL DEFAULT '',
      removed_at TEXT NOT NULL DEFAULT '',
      removed_by_sp_id TEXT NOT NULL DEFAULT '',
      removal_reason TEXT NOT NULL DEFAULT '',
      officer_role TEXT NOT NULL DEFAULT 'officer' CHECK (officer_role IN ('officer', 'supervisor', 'admin')),
      terms_accepted_at TEXT NOT NULL DEFAULT '',
      failed_login_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until INTEGER NOT NULL DEFAULT 0,
      last_login_at TEXT NOT NULL DEFAULT '',
      last_login_ip TEXT NOT NULL DEFAULT '',
      last_login_ua TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );`,
    "id, police_id, name, email, phone, designation, station, password_salt, password_hash, active, email_verified, phone_verified, email_verified_at, phone_verified_at, two_factor_enabled, two_factor_channel, account_approval_status, approved_by_officer_id, approved_by_sp_id, approved_at, rejected_at, rejection_reason, approval_notes, police_id_status, police_id_deactivated_at, police_id_deactivated_by_sp_id, police_id_deactivation_reason, removed_at, removed_by_sp_id, removal_reason, officer_role, terms_accepted_at, failed_login_attempts, locked_until, last_login_at, last_login_ip, last_login_ua, created_at, updated_at",
    `
      CREATE UNIQUE INDEX IF NOT EXISTS idx_police_active_police_id ON police_officers(police_id) WHERE account_approval_status != 'removed';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_police_active_email ON police_officers(email COLLATE NOCASE) WHERE account_approval_status != 'removed';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_police_active_phone ON police_officers(phone) WHERE account_approval_status != 'removed' AND phone != '';
    `
  );
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_police_active_police_id ON police_officers(police_id) WHERE account_approval_status != 'removed';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_police_active_email ON police_officers(email COLLATE NOCASE) WHERE account_approval_status != 'removed';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_police_active_phone ON police_officers(phone) WHERE account_approval_status != 'removed' AND phone != '';
  `);
  db.exec(`
    INSERT INTO police_id_history
      (officer_id, police_id, officer_name, officer_email, station, designation, status,
       assigned_by_sp_id, deactivated_by_sp_id, reason, assigned_at, ended_at, created_at)
    SELECT po.id, po.police_id, po.name, po.email, po.station, COALESCE(NULLIF(po.designation, ''), 'Police Officer'),
      CASE
        WHEN po.account_approval_status = 'removed' THEN 'removed'
        WHEN COALESCE(po.police_id_status, 'active') = 'deactivated' THEN 'deactivated'
        WHEN po.account_approval_status = 'approved' THEN 'active'
        ELSE 'pending'
      END,
      COALESCE(po.approved_by_sp_id, po.approved_by_officer_id, ''),
      COALESCE(NULLIF(po.removed_by_sp_id, ''), po.police_id_deactivated_by_sp_id, ''),
      COALESCE(NULLIF(po.removal_reason, ''), NULLIF(po.police_id_deactivation_reason, ''), po.rejection_reason, ''),
      COALESCE(NULLIF(po.approved_at, ''), NULLIF(po.created_at, ''), CURRENT_TIMESTAMP),
      COALESCE(NULLIF(po.removed_at, ''), po.police_id_deactivated_at, ''),
      COALESCE(NULLIF(po.created_at, ''), CURRENT_TIMESTAMP)
    FROM police_officers po
    WHERE NOT EXISTS (
      SELECT 1 FROM police_id_history h WHERE h.officer_id = po.id AND h.police_id = po.police_id
    );
  `);

  const sessionCols = db.pragma("table_info(sessions)");
  for (const [col, def] of [
    ["session_id", "TEXT NOT NULL DEFAULT ''"],
    ["ip_address", "TEXT NOT NULL DEFAULT ''"],
    ["user_agent", "TEXT NOT NULL DEFAULT ''"],
    ["last_seen_at", "TEXT NOT NULL DEFAULT ''"]
  ]) {
    if (!sessionCols.some(c => c.name === col)) {
      db.exec(`ALTER TABLE sessions ADD COLUMN ${col} ${def}`);
    }
  }

  const caseColumns = db.pragma("table_info(cases)");
  for (const [col, def] of [
    ["current_remarks", "TEXT NOT NULL DEFAULT ''"],
    ["assigned_officer_name", "TEXT NOT NULL DEFAULT ''"],
    ["closed_at", "TEXT NOT NULL DEFAULT ''"],
    ["is_archived", "INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1))"],
    ["archived_at", "TEXT NOT NULL DEFAULT ''"],
    ["archived_by_sp_id", "TEXT NOT NULL DEFAULT ''"],
    ["archived_by_sp_name", "TEXT NOT NULL DEFAULT ''"],
    ["archive_remarks", "TEXT NOT NULL DEFAULT ''"],
    ["disaster_mode", "INTEGER NOT NULL DEFAULT 0 CHECK (disaster_mode IN (0, 1))"],
    ["disaster_event", "TEXT NOT NULL DEFAULT ''"],
    ["data_quality_score", "INTEGER NOT NULL DEFAULT 100"],
    ["data_quality_warnings", "TEXT NOT NULL DEFAULT '[]'"]
  ]) {
    if (!caseColumns.some(column => column.name === col)) {
      db.exec(`ALTER TABLE cases ADD COLUMN ${col} ${def}`);
    }
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_cases_archived ON cases(is_archived, current_status);");
  db.exec(`
    UPDATE cases
    SET assigned_officer_name = COALESCE(
      (SELECT name FROM police_officers WHERE police_officers.id = cases.assigned_officer_id),
      ''
    )
    WHERE assigned_officer_id IS NOT NULL AND assigned_officer_name = ''
  `);
  db.exec(`
    UPDATE cases
    SET closed_at = COALESCE(
      (SELECT created_at FROM case_status_history
       WHERE case_status_history.case_id = cases.id AND case_status_history.status = 'Case Closed'
       ORDER BY created_at DESC, id DESC LIMIT 1),
      cases.updated_at
    )
    WHERE current_status = 'Case Closed' AND closed_at = ''
  `);

  const foundColumns = db.pragma("table_info(found_reports)");
  if (!foundColumns.some(column => column.name === "assigned_officer_name")) {
    db.exec("ALTER TABLE found_reports ADD COLUMN assigned_officer_name TEXT NOT NULL DEFAULT ''");
  }
  for (const [col, def] of [
    ["district", "TEXT NOT NULL DEFAULT ''"],
    ["city", "TEXT NOT NULL DEFAULT ''"],
    ["latitude", "REAL"],
    ["longitude", "REAL"]
  ]) {
    if (!foundColumns.some(column => column.name === col)) {
      db.exec(`ALTER TABLE found_reports ADD COLUMN ${col} ${def}`);
    }
  }
  db.exec(`
    UPDATE found_reports
    SET assigned_officer_name = COALESCE(
      (SELECT name FROM police_officers WHERE police_officers.id = found_reports.assigned_officer_id),
      ''
    )
    WHERE assigned_officer_id IS NOT NULL AND assigned_officer_name = ''
  `);

  const missingColumns = db.pragma("table_info(missing_persons)");
  for (const [col, def] of [
    ["district", "TEXT NOT NULL DEFAULT ''"],
    ["city", "TEXT NOT NULL DEFAULT ''"],
    ["latitude", "REAL"],
    ["longitude", "REAL"]
  ]) {
    if (!missingColumns.some(column => column.name === col)) {
      db.exec(`ALTER TABLE missing_persons ADD COLUMN ${col} ${def}`);
    }
  }

  const tipColumns = db.pragma("table_info(case_tips)");
  for (const [col, def] of [
    ["district", "TEXT NOT NULL DEFAULT ''"],
    ["city", "TEXT NOT NULL DEFAULT ''"],
    ["latitude", "REAL"],
    ["longitude", "REAL"],
    ["photo", "TEXT NOT NULL DEFAULT ''"]
  ]) {
    if (!tipColumns.some(column => column.name === col)) {
      db.exec(`ALTER TABLE case_tips ADD COLUMN ${col} ${def}`);
    }
  }

  migrateCheckConstraintIfMissing(
    db,
    "audit_log",
    "'sp'",
    `CREATE TABLE audit_log_next (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_type TEXT NOT NULL CHECK (actor_type IN ('citizen', 'police', 'sp', 'volunteer', 'family', 'system', 'public')),
      actor_id TEXT NOT NULL, action TEXT NOT NULL, entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL, details TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
    );`,
    "id, actor_type, actor_id, action, entity_type, entity_id, details, created_at",
    "CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at DESC, id DESC);"
  );
  migrateCheckConstraintIfMissing(
    db,
    "sessions",
    "'sp'",
    `CREATE TABLE sessions_next (
      token_hash TEXT PRIMARY KEY, session_id TEXT NOT NULL DEFAULT '', user_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('citizen', 'police', 'sp', 'volunteer', 'family')),
      ip_address TEXT NOT NULL DEFAULT '', user_agent TEXT NOT NULL DEFAULT '',
      last_seen_at TEXT NOT NULL DEFAULT '', expires_at INTEGER NOT NULL, created_at TEXT NOT NULL
    );`,
    "token_hash, session_id, user_id, role, ip_address, user_agent, last_seen_at, expires_at, created_at",
    "CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id); CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);"
  );
  migrateCheckConstraintIfMissing(
    db,
    "otp_challenges",
    "'sp'",
    `CREATE TABLE otp_challenges_next (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('citizen', 'police', 'sp', 'volunteer', 'family')),
      purpose TEXT NOT NULL CHECK (purpose IN ('verify_email', 'verify_phone', 'login_2fa', 'password_reset', 'change_email', 'change_phone')),
      channel TEXT NOT NULL CHECK (channel IN ('email', 'sms')), destination TEXT NOT NULL, code_hash TEXT NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}', attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 5,
      expires_at INTEGER NOT NULL, resend_available_at INTEGER NOT NULL, used_at TEXT, invalidated_at TEXT,
      created_ip TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
    );`,
    "id, user_id, role, purpose, channel, destination, code_hash, metadata, attempts, max_attempts, expires_at, resend_available_at, used_at, invalidated_at, created_ip, created_at",
    "CREATE INDEX IF NOT EXISTS idx_otp_user_purpose ON otp_challenges(user_id, role, purpose, created_at DESC); CREATE INDEX IF NOT EXISTS idx_otp_expires ON otp_challenges(expires_at);"
  );
  migrateCheckConstraintIfMissing(
    db,
    "notification_preferences",
    "'sp'",
    `CREATE TABLE notification_preferences_next (
      user_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('citizen', 'police', 'sp', 'volunteer', 'family')),
      in_app_enabled INTEGER NOT NULL DEFAULT 1 CHECK (in_app_enabled IN (0, 1)),
      email_enabled INTEGER NOT NULL DEFAULT 1 CHECK (email_enabled IN (0, 1)),
      sms_enabled INTEGER NOT NULL DEFAULT 1 CHECK (sms_enabled IN (0, 1)),
      match_alerts INTEGER NOT NULL DEFAULT 1 CHECK (match_alerts IN (0, 1)),
      case_updates INTEGER NOT NULL DEFAULT 1 CHECK (case_updates IN (0, 1)),
      updated_at TEXT NOT NULL, PRIMARY KEY (user_id, role)
    );`,
    "user_id, role, in_app_enabled, email_enabled, sms_enabled, match_alerts, case_updates, updated_at"
  );
  migrateCheckConstraintIfMissing(
    db,
    "case_evidence",
    "'sp'",
    `CREATE TABLE case_evidence_next (
      id TEXT PRIMARY KEY, evidence_id TEXT NOT NULL UNIQUE, case_id TEXT NOT NULL REFERENCES cases(id),
      uploader_type TEXT NOT NULL CHECK (uploader_type IN ('citizen', 'police', 'sp', 'family')),
      uploader_id TEXT NOT NULL, uploader_name TEXT NOT NULL DEFAULT '', original_filename TEXT NOT NULL,
      stored_filename TEXT NOT NULL, mime_type TEXT NOT NULL, file_size INTEGER NOT NULL, sha256 TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'supporting_document', notes TEXT NOT NULL DEFAULT '',
      reviewed_by_officer_id TEXT REFERENCES police_officers(id), reviewed_at TEXT NOT NULL DEFAULT '',
      review_notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
    );`,
    "id, evidence_id, case_id, uploader_type, uploader_id, uploader_name, original_filename, stored_filename, mime_type, file_size, sha256, category, notes, reviewed_by_officer_id, reviewed_at, review_notes, created_at",
    "CREATE INDEX IF NOT EXISTS idx_case_evidence_case ON case_evidence(case_id, created_at DESC);"
  );
  migrateCheckConstraintIfMissing(
    db,
    "case_activity",
    "'sp'",
    `CREATE TABLE case_activity_next (
      id INTEGER PRIMARY KEY AUTOINCREMENT, case_id TEXT NOT NULL REFERENCES cases(id), event_type TEXT NOT NULL,
      actor_type TEXT NOT NULL CHECK (actor_type IN ('citizen', 'police', 'sp', 'volunteer', 'family', 'system', 'public')),
      actor_id TEXT NOT NULL, actor_label TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}', is_public INTEGER NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1)), created_at TEXT NOT NULL
    );`,
    "id, case_id, event_type, actor_type, actor_id, actor_label, summary, metadata, is_public, created_at",
    "CREATE INDEX IF NOT EXISTS idx_case_activity_case ON case_activity(case_id, created_at ASC, id ASC);"
  );
  migrateCheckConstraintIfMissing(
    db,
    "case_status_history",
    "'sp'",
    `CREATE TABLE case_status_history_next (
      id INTEGER PRIMARY KEY AUTOINCREMENT, case_id TEXT NOT NULL REFERENCES cases(id),
      status TEXT NOT NULL CHECK (status IN ('Report Submitted', 'Under Verification', 'FIR Registered', 'Investigation Started', 'Person Found', 'Case Closed')),
      remarks TEXT NOT NULL DEFAULT '', actor_type TEXT NOT NULL CHECK (actor_type IN ('citizen', 'police', 'sp')),
      actor_id TEXT NOT NULL, officer_id TEXT REFERENCES police_officers(id), citizen_id TEXT REFERENCES citizens(id),
      officer_name TEXT NOT NULL DEFAULT '', officer_police_id TEXT NOT NULL DEFAULT '', police_station TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
    );`,
    "id, case_id, status, remarks, actor_type, actor_id, officer_id, citizen_id, officer_name, officer_police_id, police_station, created_at",
    "CREATE INDEX IF NOT EXISTS idx_case_history_case_created ON case_status_history(case_id, created_at, id);"
  );
  migrateCheckConstraintIfMissing(
    db,
    "chat_messages",
    "'sp'",
    `CREATE TABLE chat_messages_next (
      id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, user_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('citizen', 'police', 'sp')), language TEXT NOT NULL DEFAULT 'en',
      assistant_type TEXT NOT NULL DEFAULT 'general' CHECK (assistant_type IN ('general', 'case_status', 'police_assistant')),
      message TEXT NOT NULL, response TEXT NOT NULL, created_at TEXT NOT NULL
    );`,
    "id, conversation_id, user_id, role, language, assistant_type, message, response, created_at",
    "CREATE INDEX IF NOT EXISTS idx_chat_messages_owner ON chat_messages(user_id, role, conversation_id, created_at ASC, id ASC);"
  );

  // Relax strict NOT NULL police_officers(id) FK on actor columns so SP accounts can also create tasks, referrals, disasters, reports, and delay reviews.
  const relaxFkTables = [
    ["police_tasks", "assigned_by_officer_id TEXT NOT NULL REFERENCES", `CREATE TABLE police_tasks_next (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, case_id TEXT NOT NULL REFERENCES cases(id),
      assigned_to_officer_id TEXT NOT NULL REFERENCES police_officers(id), assigned_by_officer_id TEXT NOT NULL,
      station TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'Medium' CHECK (priority IN ('Low', 'Medium', 'High', 'Urgent')),
      status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'In Progress', 'Completed', 'Reviewed')),
      due_at TEXT NOT NULL, completed_at TEXT NOT NULL DEFAULT '', supervisor_notes TEXT NOT NULL DEFAULT '',
      reviewed_by_officer_id TEXT REFERENCES police_officers(id), reviewed_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );`, "id, task_id, case_id, assigned_to_officer_id, assigned_by_officer_id, station, title, description, priority, status, due_at, completed_at, supervisor_notes, reviewed_by_officer_id, reviewed_at, created_at, updated_at", "CREATE INDEX IF NOT EXISTS idx_tasks_station_status ON police_tasks(station, status, due_at);"],
    ["police_task_history", "actor_officer_id TEXT NOT NULL REFERENCES", `CREATE TABLE police_task_history_next (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES police_tasks(id),
      actor_officer_id TEXT NOT NULL, action TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
    );`, "id, task_id, actor_officer_id, action, notes, created_at", ""],
    ["case_referrals", "requested_by_officer_id TEXT NOT NULL REFERENCES", `CREATE TABLE case_referrals_next (
      id TEXT PRIMARY KEY, referral_id TEXT NOT NULL UNIQUE, case_id TEXT NOT NULL REFERENCES cases(id),
      from_station TEXT NOT NULL, to_station TEXT NOT NULL, requested_by_officer_id TEXT NOT NULL,
      referral_type TEXT NOT NULL CHECK (referral_type IN ('assistance', 'transfer')),
      shared_scope TEXT NOT NULL DEFAULT 'summary' CHECK (shared_scope IN ('summary', 'full_authorized')),
      notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Approved', 'Declined', 'Completed')),
      approved_by_officer_id TEXT REFERENCES police_officers(id), decision_notes TEXT NOT NULL DEFAULT '',
      decided_at TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );`, "id, referral_id, case_id, from_station, to_station, requested_by_officer_id, referral_type, shared_scope, notes, status, approved_by_officer_id, decision_notes, decided_at, created_at, updated_at", "CREATE INDEX IF NOT EXISTS idx_referrals_stations ON case_referrals(to_station, status);"],
    ["disaster_incidents", "created_by_officer_id TEXT NOT NULL REFERENCES", `CREATE TABLE disaster_incidents_next (
      id TEXT PRIMARY KEY, incident_code TEXT NOT NULL UNIQUE, title TEXT NOT NULL, district TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'High' CHECK (severity IN ('Moderate', 'High', 'Critical')),
      status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Standdown', 'Resolved')),
      created_by_officer_id TEXT NOT NULL, created_at TEXT NOT NULL
    );`, "id, incident_code, title, district, severity, status, created_by_officer_id, created_at", ""],
    ["investigation_reports", "created_by_officer_id TEXT NOT NULL REFERENCES", `CREATE TABLE investigation_reports_next (
      id TEXT PRIMARY KEY, report_code TEXT NOT NULL UNIQUE,
      report_type TEXT NOT NULL CHECK (report_type IN ('case_summary', 'investigation_progress', 'sighting_report', 'evidence_activity', 'monthly_station', 'investigation_completion')),
      case_id TEXT REFERENCES cases(id), station TEXT NOT NULL DEFAULT '', title TEXT NOT NULL,
      verified_facts_json TEXT NOT NULL DEFAULT '{}', ai_suggestions TEXT NOT NULL DEFAULT '', edited_content TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'edited', 'approved')),
      created_by_officer_id TEXT NOT NULL, edited_by_officer_id TEXT REFERENCES police_officers(id),
      approved_by_officer_id TEXT REFERENCES police_officers(id), approved_at TEXT NOT NULL DEFAULT '',
      approval_notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );`, "id, report_code, report_type, case_id, station, title, verified_facts_json, ai_suggestions, edited_content, status, created_by_officer_id, edited_by_officer_id, approved_by_officer_id, approved_at, approval_notes, created_at, updated_at", "CREATE INDEX IF NOT EXISTS idx_inv_reports_station ON investigation_reports(station, created_at DESC); CREATE INDEX IF NOT EXISTS idx_inv_reports_case ON investigation_reports(case_id, created_at DESC);"],
    ["delay_alert_reviews", "reviewed_by_officer_id TEXT NOT NULL REFERENCES", `CREATE TABLE delay_alert_reviews_next (
      id TEXT PRIMARY KEY, alert_key TEXT NOT NULL UNIQUE, alert_type TEXT NOT NULL CHECK (alert_type IN ('stale_case', 'overdue_task')),
      entity_code TEXT NOT NULL, station TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'reviewed' CHECK (status IN ('reviewed', 'dismissed')),
      notes TEXT NOT NULL DEFAULT '', reviewed_by_officer_id TEXT NOT NULL, reviewed_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );`, "id, alert_key, alert_type, entity_code, station, status, notes, reviewed_by_officer_id, reviewed_at, created_at, updated_at", "CREATE INDEX IF NOT EXISTS idx_delay_reviews_station ON delay_alert_reviews(station, reviewed_at DESC);"]
  ];
  for (const [tbl, fkNeedle, nextSql, cols, idxSql] of relaxFkTables) {
    const meta = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tbl);
    if (meta && meta.sql.includes(fkNeedle)) {
      db.transaction(() => {
        db.pragma("foreign_keys = OFF");
        db.exec(`
          ${nextSql}
          INSERT INTO ${tbl}_next (${cols}) SELECT ${cols} FROM ${tbl};
          DROP TABLE ${tbl};
          ALTER TABLE ${tbl}_next RENAME TO ${tbl};
          ${idxSql}
        `);
        db.pragma("foreign_keys = ON");
      })();
    }
  }
  // Normalize report_type CHECK constraints if investigation_reports pre-exists
  migrateLegacyCaseIds(db);
  return db;
}

module.exports = { openDatabase };
