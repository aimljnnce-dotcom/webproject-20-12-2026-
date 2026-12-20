PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS citizens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phone TEXT NOT NULL UNIQUE,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  phone_verified INTEGER NOT NULL DEFAULT 0 CHECK (phone_verified IN (0, 1)),
  email_verified_at TEXT NOT NULL DEFAULT '',
  phone_verified_at TEXT NOT NULL DEFAULT '',
  two_factor_enabled INTEGER NOT NULL DEFAULT 0 CHECK (two_factor_enabled IN (0, 1)),
  two_factor_channel TEXT NOT NULL DEFAULT 'email' CHECK (two_factor_channel IN ('email', 'sms')),
  terms_accepted_at TEXT NOT NULL DEFAULT '',
  failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  last_login_at TEXT NOT NULL DEFAULT '',
  last_login_ip TEXT NOT NULL DEFAULT '',
  last_login_ua TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS police_officers (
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
  two_factor_channel TEXT NOT NULL DEFAULT 'email' CHECK (two_factor_channel IN ('email', 'sms')),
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
);

CREATE TABLE IF NOT EXISTS police_id_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  officer_id TEXT NOT NULL REFERENCES police_officers(id),
  police_id TEXT NOT NULL,
  officer_name TEXT NOT NULL DEFAULT '',
  officer_email TEXT NOT NULL DEFAULT '',
  station TEXT NOT NULL DEFAULT '',
  designation TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'superseded', 'deactivated', 'removed')),
  assigned_by_sp_id TEXT NOT NULL DEFAULT '',
  deactivated_by_sp_id TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  assigned_at TEXT NOT NULL,
  ended_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('citizen', 'police', 'sp', 'volunteer', 'family')),
  ip_address TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  last_seen_at TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS otp_challenges (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('citizen', 'police', 'sp', 'volunteer', 'family')),
  purpose TEXT NOT NULL CHECK (purpose IN (
    'verify_email', 'verify_phone', 'login_2fa',
    'password_reset', 'change_email', 'change_phone'
  )),
  channel TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
  destination TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  expires_at INTEGER NOT NULL,
  resend_available_at INTEGER NOT NULL,
  used_at TEXT,
  invalidated_at TEXT,
  created_ip TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS password_reset_codes (
  id TEXT PRIMARY KEY,
  citizen_id TEXT NOT NULL REFERENCES citizens(id),
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS missing_persons (
  id TEXT PRIMARY KEY,
  citizen_id TEXT NOT NULL REFERENCES citizens(id),
  name TEXT NOT NULL,
  age INTEGER NOT NULL CHECK (age BETWEEN 0 AND 120),
  gender TEXT NOT NULL DEFAULT '',
  height INTEGER,
  weight INTEGER,
  build TEXT NOT NULL DEFAULT '',
  identification_marks TEXT NOT NULL DEFAULT '',
  languages TEXT NOT NULL DEFAULT '',
  photo TEXT NOT NULL,
  last_seen_date TEXT NOT NULL,
  last_seen_time TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL,
  district TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  latitude REAL,
  longitude REAL,
  clothing TEXT NOT NULL DEFAULT '',
  belongings TEXT NOT NULL DEFAULT '',
  circumstances TEXT NOT NULL DEFAULT '',
  reporter_name TEXT NOT NULL,
  reporter_relation TEXT NOT NULL DEFAULT '',
  reporter_phone TEXT NOT NULL,
  reporter_email TEXT NOT NULL,
  police_station_contacted TEXT NOT NULL DEFAULT '',
  complaint_reference TEXT NOT NULL DEFAULT '',
  police_notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cases (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL UNIQUE,
  missing_person_id TEXT NOT NULL UNIQUE REFERENCES missing_persons(id),
  citizen_id TEXT NOT NULL REFERENCES citizens(id),
  assigned_officer_id TEXT REFERENCES police_officers(id),
  assigned_officer_name TEXT NOT NULL DEFAULT '',
  assigned_station TEXT NOT NULL DEFAULT '',
  current_remarks TEXT NOT NULL DEFAULT '',
  current_status TEXT NOT NULL CHECK (current_status IN (
    'Report Submitted',
    'Under Verification',
    'FIR Registered',
    'Investigation Started',
    'Person Found',
    'Case Closed'
  )),
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
  closed_at TEXT NOT NULL DEFAULT '',
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
  archived_at TEXT NOT NULL DEFAULT '',
  archived_by_sp_id TEXT NOT NULL DEFAULT '',
  archived_by_sp_name TEXT NOT NULL DEFAULT '',
  archive_remarks TEXT NOT NULL DEFAULT '',
  disaster_mode INTEGER NOT NULL DEFAULT 0 CHECK (disaster_mode IN (0, 1)),
  disaster_event TEXT NOT NULL DEFAULT '',
  data_quality_score INTEGER NOT NULL DEFAULT 100,
  data_quality_warnings TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('citizen', 'police', 'sp')),
  language TEXT NOT NULL DEFAULT 'en',
  assistant_type TEXT NOT NULL DEFAULT 'general' CHECK (assistant_type IN ('general', 'case_status', 'police_assistant')),
  message TEXT NOT NULL,
  response TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS case_status_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT NOT NULL REFERENCES cases(id),
  status TEXT NOT NULL CHECK (status IN (
    'Report Submitted',
    'Under Verification',
    'FIR Registered',
    'Investigation Started',
    'Person Found',
    'Case Closed'
  )),
  remarks TEXT NOT NULL DEFAULT '',
  actor_type TEXT NOT NULL CHECK (actor_type IN ('citizen', 'police', 'sp')),
  actor_id TEXT NOT NULL,
  officer_id TEXT REFERENCES police_officers(id),
  citizen_id TEXT REFERENCES citizens(id),
  officer_name TEXT NOT NULL DEFAULT '',
  officer_police_id TEXT NOT NULL DEFAULT '',
  police_station TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  citizen_id TEXT NOT NULL REFERENCES citizens(id),
  case_id TEXT NOT NULL REFERENCES cases(id),
  message TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  read_at TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('citizen', 'police', 'sp', 'volunteer', 'family', 'system', 'public')),
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS found_reports (
  id TEXT PRIMARY KEY,
  report_id TEXT NOT NULL UNIQUE,
  citizen_id TEXT NOT NULL REFERENCES citizens(id),
  age INTEGER CHECK (age IS NULL OR (age BETWEEN 0 AND 120)),
  gender TEXT NOT NULL DEFAULT '',
  height INTEGER CHECK (height IS NULL OR (height BETWEEN 30 AND 250)),
  clothing TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL,
  district TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  latitude REAL,
  longitude REAL,
  found_datetime TEXT NOT NULL,
  reporter_phone TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  photo TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Found information' CHECK (status IN (
    'Found information',
    'Under review',
    'Referred to police',
    'Matched to case',
    'Resolved'
  )),
  matched_case_id TEXT REFERENCES cases(id),
  assigned_officer_id TEXT REFERENCES police_officers(id),
  assigned_officer_name TEXT NOT NULL DEFAULT '',
  police_remarks TEXT NOT NULL DEFAULT '',
  verified_public INTEGER NOT NULL DEFAULT 0 CHECK (verified_public IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS case_tips (
  id TEXT PRIMARY KEY,
  tip_id TEXT NOT NULL UNIQUE,
  case_id TEXT NOT NULL REFERENCES cases(id),
  submitted_by_citizen_id TEXT REFERENCES citizens(id),
  sighting_location TEXT NOT NULL,
  district TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  latitude REAL,
  longitude REAL,
  sighting_datetime TEXT NOT NULL,
  description TEXT NOT NULL,
  photo TEXT NOT NULL DEFAULT '',
  reporter_name TEXT NOT NULL DEFAULT '',
  reporter_contact TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'New' CHECK (status IN (
    'New',
    'Reviewed',
    'Follow-up Required',
    'Dismissed'
  )),
  police_notes TEXT NOT NULL DEFAULT '',
  reviewed_by_officer_id TEXT REFERENCES police_officers(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user
  ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires
  ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_reset_codes_citizen
  ON password_reset_codes(citizen_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_otp_user_purpose
  ON otp_challenges(user_id, role, purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_otp_expires
  ON otp_challenges(expires_at);
CREATE INDEX IF NOT EXISTS idx_cases_citizen_updated
  ON cases(citizen_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_cases_status_verified
  ON cases(current_status, verified);
CREATE INDEX IF NOT EXISTS idx_missing_persons_name
  ON missing_persons(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_missing_persons_location
  ON missing_persons(location COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_case_history_case_created
  ON case_status_history(case_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_notifications_citizen_created
  ON notifications(citizen_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_created
  ON audit_log(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_found_reports_citizen
  ON found_reports(citizen_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_found_reports_status
  ON found_reports(status, verified_public);
CREATE INDEX IF NOT EXISTS idx_case_tips_case
  ON case_tips(case_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_case_tips_status
  ON case_tips(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_messages_owner
  ON chat_messages(user_id, role, conversation_id, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS match_reviews (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  found_report_id TEXT NOT NULL REFERENCES found_reports(id),
  score INTEGER NOT NULL,
  visual_score INTEGER NOT NULL DEFAULT 0,
  decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'under_review', 'accepted', 'rejected')),
  notes TEXT NOT NULL DEFAULT '',
  reviewed_by_officer_id TEXT REFERENCES police_officers(id),
  reviewed_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(case_id, found_report_id)
);

CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('citizen', 'police', 'sp', 'volunteer', 'family')),
  in_app_enabled INTEGER NOT NULL DEFAULT 1 CHECK (in_app_enabled IN (0, 1)),
  email_enabled INTEGER NOT NULL DEFAULT 1 CHECK (email_enabled IN (0, 1)),
  sms_enabled INTEGER NOT NULL DEFAULT 1 CHECK (sms_enabled IN (0, 1)),
  match_alerts INTEGER NOT NULL DEFAULT 1 CHECK (match_alerts IN (0, 1)),
  case_updates INTEGER NOT NULL DEFAULT 1 CHECK (case_updates IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, role)
);

CREATE TABLE IF NOT EXISTS police_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  officer_id TEXT REFERENCES police_officers(id),
  station TEXT NOT NULL DEFAULT '',
  case_code TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'case_alert',
  message TEXT NOT NULL,
  created_at TEXT NOT NULL,
  read_at TEXT
);

CREATE TABLE IF NOT EXISTS case_evidence (
  id TEXT PRIMARY KEY,
  evidence_id TEXT NOT NULL UNIQUE,
  case_id TEXT NOT NULL REFERENCES cases(id),
  uploader_type TEXT NOT NULL CHECK (uploader_type IN ('citizen', 'police', 'sp', 'family')),
  uploader_id TEXT NOT NULL,
  uploader_name TEXT NOT NULL DEFAULT '',
  original_filename TEXT NOT NULL,
  stored_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'supporting_document',
  notes TEXT NOT NULL DEFAULT '',
  reviewed_by_officer_id TEXT REFERENCES police_officers(id),
  reviewed_at TEXT NOT NULL DEFAULT '',
  review_notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS case_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT NOT NULL REFERENCES cases(id),
  event_type TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('citizen', 'police', 'sp', 'volunteer', 'family', 'system', 'public')),
  actor_id TEXT NOT NULL,
  actor_label TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  is_public INTEGER NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS duplicate_reviews (
  id TEXT PRIMARY KEY,
  primary_case_id TEXT NOT NULL REFERENCES cases(id),
  candidate_case_id TEXT NOT NULL REFERENCES cases(id),
  similarity_score INTEGER NOT NULL,
  reasons TEXT NOT NULL DEFAULT '[]',
  decision TEXT NOT NULL DEFAULT 'flagged' CHECK (decision IN ('flagged', 'confirmed_duplicate', 'dismissed')),
  notes TEXT NOT NULL DEFAULT '',
  reviewed_by_officer_id TEXT REFERENCES police_officers(id),
  reviewed_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(primary_case_id, candidate_case_id)
);

CREATE INDEX IF NOT EXISTS idx_police_notifications_station
  ON police_notifications(station, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_case_evidence_case
  ON case_evidence(case_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_case_activity_case
  ON case_activity(case_id, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_match_reviews_case
  ON match_reviews(case_id, decision);
CREATE INDEX IF NOT EXISTS idx_duplicate_reviews_case
  ON duplicate_reviews(primary_case_id, decision);

CREATE TABLE IF NOT EXISTS volunteers (
  id TEXT PRIMARY KEY,
  volunteer_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phone TEXT NOT NULL UNIQUE,
  city TEXT NOT NULL DEFAULT '',
  district TEXT NOT NULL DEFAULT '',
  skills TEXT NOT NULL DEFAULT '',
  availability TEXT NOT NULL DEFAULT 'Flexible',
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  phone_verified INTEGER NOT NULL DEFAULT 0 CHECK (phone_verified IN (0, 1)),
  approval_status TEXT NOT NULL DEFAULT 'pending_verification' CHECK (approval_status IN ('pending_verification', 'pending_approval', 'approved', 'rejected')),
  approved_by_officer_id TEXT DEFAULT '',
  approved_at TEXT NOT NULL DEFAULT '',
  approval_notes TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  two_factor_enabled INTEGER NOT NULL DEFAULT 0 CHECK (two_factor_enabled IN (0, 1)),
  two_factor_channel TEXT NOT NULL DEFAULT 'email',
  terms_accepted_at TEXT NOT NULL DEFAULT '',
  failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  last_login_at TEXT NOT NULL DEFAULT '',
  last_login_ip TEXT NOT NULL DEFAULT '',
  last_login_ua TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS volunteer_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT NOT NULL REFERENCES cases(id),
  station TEXT NOT NULL DEFAULT '',
  district TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  published_by_officer_id TEXT NOT NULL REFERENCES police_officers(id),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS police_tasks (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL UNIQUE,
  case_id TEXT NOT NULL REFERENCES cases(id),
  assigned_to_officer_id TEXT NOT NULL REFERENCES police_officers(id),
  assigned_by_officer_id TEXT NOT NULL,
  station TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'Medium' CHECK (priority IN ('Low', 'Medium', 'High', 'Urgent')),
  status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'In Progress', 'Completed', 'Reviewed')),
  due_at TEXT NOT NULL,
  completed_at TEXT NOT NULL DEFAULT '',
  supervisor_notes TEXT NOT NULL DEFAULT '',
  reviewed_by_officer_id TEXT REFERENCES police_officers(id),
  reviewed_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS police_task_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES police_tasks(id),
  actor_officer_id TEXT NOT NULL,
  action TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS family_accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phone TEXT NOT NULL UNIQUE,
  relationship TEXT NOT NULL DEFAULT 'Family Member',
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  phone_verified INTEGER NOT NULL DEFAULT 0 CHECK (phone_verified IN (0, 1)),
  two_factor_enabled INTEGER NOT NULL DEFAULT 0 CHECK (two_factor_enabled IN (0, 1)),
  two_factor_channel TEXT NOT NULL DEFAULT 'email',
  terms_accepted_at TEXT NOT NULL DEFAULT '',
  failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  last_login_at TEXT NOT NULL DEFAULT '',
  last_login_ip TEXT NOT NULL DEFAULT '',
  last_login_ua TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS family_case_access (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL REFERENCES family_accounts(id),
  case_id TEXT NOT NULL REFERENCES cases(id),
  relationship TEXT NOT NULL DEFAULT 'Family Member',
  granted_by_type TEXT NOT NULL CHECK (granted_by_type IN ('citizen', 'police')),
  granted_by_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at TEXT NOT NULL,
  UNIQUE(family_id, case_id)
);

CREATE TABLE IF NOT EXISTS family_messages (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  sender_role TEXT NOT NULL CHECK (sender_role IN ('citizen', 'family', 'police')),
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  message_encrypted TEXT NOT NULL,
  iv TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS family_feedback (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  author_role TEXT NOT NULL CHECK (author_role IN ('citizen', 'family')),
  author_id TEXT NOT NULL,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comments TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS case_risk_assessments (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL UNIQUE REFERENCES cases(id),
  risk_level TEXT NOT NULL CHECK (risk_level IN ('Low', 'Medium', 'High', 'Critical')),
  risk_score INTEGER NOT NULL,
  flags TEXT NOT NULL DEFAULT '[]',
  explanation TEXT NOT NULL,
  ai_summary TEXT NOT NULL DEFAULT '',
  officer_override_level TEXT NOT NULL DEFAULT '',
  override_notes TEXT NOT NULL DEFAULT '',
  reviewed_by_officer_id TEXT REFERENCES police_officers(id),
  reviewed_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS case_referrals (
  id TEXT PRIMARY KEY,
  referral_id TEXT NOT NULL UNIQUE,
  case_id TEXT NOT NULL REFERENCES cases(id),
  from_station TEXT NOT NULL,
  to_station TEXT NOT NULL,
  requested_by_officer_id TEXT NOT NULL,
  referral_type TEXT NOT NULL CHECK (referral_type IN ('assistance', 'transfer')),
  shared_scope TEXT NOT NULL DEFAULT 'summary' CHECK (shared_scope IN ('summary', 'full_authorized')),
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Approved', 'Declined', 'Completed')),
  approved_by_officer_id TEXT REFERENCES police_officers(id),
  decision_notes TEXT NOT NULL DEFAULT '',
  decided_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS disaster_incidents (
  id TEXT PRIMARY KEY,
  incident_code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  district TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'High' CHECK (severity IN ('Moderate', 'High', 'Critical')),
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Standdown', 'Resolved')),
  created_by_officer_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS investigation_reports (
  id TEXT PRIMARY KEY,
  report_code TEXT NOT NULL UNIQUE,
  report_type TEXT NOT NULL CHECK (report_type IN (
    'case_summary',
    'investigation_progress',
    'sighting_report',
    'evidence_activity',
    'monthly_station',
    'investigation_completion'
  )),
  case_id TEXT REFERENCES cases(id),
  station TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  verified_facts_json TEXT NOT NULL DEFAULT '{}',
  ai_suggestions TEXT NOT NULL DEFAULT '',
  edited_content TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'edited', 'approved')),
  created_by_officer_id TEXT NOT NULL,
  edited_by_officer_id TEXT REFERENCES police_officers(id),
  approved_by_officer_id TEXT REFERENCES police_officers(id),
  approved_at TEXT NOT NULL DEFAULT '',
  approval_notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS delay_alert_reviews (
  id TEXT PRIMARY KEY,
  alert_key TEXT NOT NULL UNIQUE,
  alert_type TEXT NOT NULL CHECK (alert_type IN ('stale_case', 'overdue_task')),
  entity_code TEXT NOT NULL,
  station TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'reviewed' CHECK (status IN ('reviewed', 'dismissed')),
  notes TEXT NOT NULL DEFAULT '',
  reviewed_by_officer_id TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sp_accounts (
  id TEXT PRIMARY KEY,
  sp_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  designation TEXT NOT NULL DEFAULT 'Superintendent of Police',
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phone TEXT NOT NULL UNIQUE,
  station TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  is_initial_sp INTEGER NOT NULL DEFAULT 0 CHECK (is_initial_sp IN (0, 1)),
  must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1)),
  email_verified INTEGER NOT NULL DEFAULT 1 CHECK (email_verified IN (0, 1)),
  phone_verified INTEGER NOT NULL DEFAULT 1 CHECK (phone_verified IN (0, 1)),
  email_verified_at TEXT NOT NULL DEFAULT '',
  phone_verified_at TEXT NOT NULL DEFAULT '',
  two_factor_enabled INTEGER NOT NULL DEFAULT 1 CHECK (two_factor_enabled IN (0, 1)),
  two_factor_channel TEXT NOT NULL DEFAULT 'email' CHECK (two_factor_channel IN ('email', 'sms')),
  approved_by_sp_id TEXT NOT NULL DEFAULT '',
  approved_at TEXT NOT NULL DEFAULT '',
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  terms_accepted_at TEXT NOT NULL DEFAULT '',
  failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  last_login_at TEXT NOT NULL DEFAULT '',
  last_login_ip TEXT NOT NULL DEFAULT '',
  last_login_ua TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sp_registration_requests (
  id TEXT PRIMARY KEY,
  request_code TEXT NOT NULL UNIQUE,
  sp_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  designation TEXT NOT NULL DEFAULT 'Superintendent of Police',
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phone TEXT NOT NULL UNIQUE,
  station TEXT NOT NULL,
  verification_doc_name TEXT NOT NULL DEFAULT '',
  verification_doc_mime TEXT NOT NULL DEFAULT '',
  verification_doc_data TEXT NOT NULL DEFAULT '',
  verification_notes TEXT NOT NULL DEFAULT '',
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  phone_verified INTEGER NOT NULL DEFAULT 0 CHECK (phone_verified IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_verification', 'pending_approval', 'approved', 'rejected')),
  reviewed_by_sp_id TEXT NOT NULL DEFAULT '',
  reviewed_by_sp_name TEXT NOT NULL DEFAULT '',
  review_notes TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT NOT NULL DEFAULT '',
  terms_accepted_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sp_approval_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL REFERENCES sp_registration_requests(id),
  request_code TEXT NOT NULL,
  applicant_sp_id TEXT NOT NULL,
  applicant_name TEXT NOT NULL,
  applicant_email TEXT NOT NULL,
  applicant_station TEXT NOT NULL,
  applicant_designation TEXT NOT NULL DEFAULT 'Superintendent of Police',
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  notes TEXT NOT NULL DEFAULT '',
  approved_by_sp_id TEXT NOT NULL REFERENCES sp_accounts(id),
  approved_by_sp_code TEXT NOT NULL,
  approved_by_sp_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_police_id_history_code ON police_id_history(police_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_police_id_history_officer ON police_id_history(officer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sp_requests_status ON sp_registration_requests(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sp_approval_history_created ON sp_approval_history(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_station_status ON police_tasks(station, status, due_at);
CREATE INDEX IF NOT EXISTS idx_referrals_stations ON case_referrals(to_station, status);
CREATE INDEX IF NOT EXISTS idx_family_messages_case ON family_messages(case_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_volunteers_status ON volunteers(approval_status, district);
CREATE INDEX IF NOT EXISTS idx_inv_reports_station ON investigation_reports(station, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_inv_reports_case ON investigation_reports(case_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_delay_reviews_station ON delay_alert_reviews(station, reviewed_at DESC);
