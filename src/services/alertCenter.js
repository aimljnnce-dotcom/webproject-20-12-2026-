const { enforceLimit } = require("../utils/auth");
const { writeAudit } = require("./audit");

function getNotificationPreferences(db, user) {
  const row = db.prepare(`
    SELECT in_app_enabled, email_enabled, sms_enabled, match_alerts, case_updates, updated_at
    FROM notification_preferences
    WHERE user_id = ? AND role = ?
  `).get(user.id, user.role);
  if (!row) {
    return {
      inAppEnabled: true,
      emailEnabled: true,
      smsEnabled: true,
      matchAlerts: true,
      caseUpdates: true,
      updatedAt: ""
    };
  }
  return {
    inAppEnabled: Boolean(row.in_app_enabled),
    emailEnabled: Boolean(row.email_enabled),
    smsEnabled: Boolean(row.sms_enabled),
    matchAlerts: Boolean(row.match_alerts),
    caseUpdates: Boolean(row.case_updates),
    updatedAt: row.updated_at || ""
  };
}

function updateNotificationPreferences(db, user, body = {}) {
  const current = getNotificationPreferences(db, user);
  const inAppEnabled = typeof body.inAppEnabled === "boolean" ? body.inAppEnabled : current.inAppEnabled;
  const emailEnabled = typeof body.emailEnabled === "boolean" ? body.emailEnabled : current.emailEnabled;
  const smsEnabled = typeof body.smsEnabled === "boolean" ? body.smsEnabled : current.smsEnabled;
  const matchAlerts = typeof body.matchAlerts === "boolean" ? body.matchAlerts : current.matchAlerts;
  const caseUpdates = typeof body.caseUpdates === "boolean" ? body.caseUpdates : current.caseUpdates;
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO notification_preferences
      (user_id, role, in_app_enabled, email_enabled, sms_enabled, match_alerts, case_updates, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, role) DO UPDATE SET
      in_app_enabled = excluded.in_app_enabled,
      email_enabled = excluded.email_enabled,
      sms_enabled = excluded.sms_enabled,
      match_alerts = excluded.match_alerts,
      case_updates = excluded.case_updates,
      updated_at = excluded.updated_at
  `).run(
    user.id,
    user.role,
    inAppEnabled ? 1 : 0,
    emailEnabled ? 1 : 0,
    smsEnabled ? 1 : 0,
    matchAlerts ? 1 : 0,
    caseUpdates ? 1 : 0,
    now
  );

  writeAudit(db, user.role, user.id, "notifications.preferences_updated", user.role, user.id, {
    inAppEnabled,
    emailEnabled,
    smsEnabled,
    matchAlerts,
    caseUpdates
  }, now);

  return getNotificationPreferences(db, user);
}

function listUserNotifications(db, user) {
  if (user.role === "citizen") {
    return db.prepare(`
      SELECT notifications.id, cases.case_id AS caseId, notifications.message,
        notifications.status, notifications.created_at AS createdAt, notifications.read_at AS readAt,
        'case_update' AS category
      FROM notifications
      JOIN cases ON cases.id = notifications.case_id
      WHERE notifications.citizen_id = ?
      ORDER BY notifications.created_at DESC, notifications.id DESC
      LIMIT 100
    `).all(user.id);
  }
  if (user.role === "sp") {
    return db.prepare(`
      SELECT id, case_code AS caseId, category, message, created_at AS createdAt, read_at AS readAt,
        CASE category
          WHEN 'match_candidate' THEN 'AI Match Alert'
          WHEN 'police_registration_request' THEN 'Police Request'
          WHEN 'account_approval' THEN 'Account Approved'
          WHEN 'account_revoked' THEN 'Access Removed'
          WHEN 'officer_updated' THEN 'Profile Updated'
          ELSE 'Jurisdiction Alert'
        END AS status
      FROM police_notifications
      ORDER BY created_at DESC, id DESC
      LIMIT 100
    `).all();
  }
  if (user.role !== "police") return [];
  return db.prepare(`
    SELECT id, case_code AS caseId, category, message, created_at AS createdAt, read_at AS readAt,
      CASE category
        WHEN 'match_candidate' THEN 'AI Match Alert'
        WHEN 'account_approval' THEN 'Account Approved'
        WHEN 'account_revoked' THEN 'Access Removed'
        WHEN 'officer_updated' THEN 'Profile Updated'
        ELSE 'Station Alert'
      END AS status
    FROM police_notifications
    WHERE officer_id = ?
      OR (
        officer_id IS NULL
        AND station != '__SP_ONLY__'
        AND category != 'police_registration_request'
        AND (trim(station) = '' OR lower(trim(station)) = lower(trim(?)))
      )
    ORDER BY created_at DESC, id DESC
    LIMIT 100
  `).all(user.id, user.station || "");
}

function markUserNotificationsRead(db, user) {
  const now = new Date().toISOString();
  if (user.role === "citizen") {
    db.prepare("UPDATE notifications SET read_at = ? WHERE citizen_id = ? AND read_at IS NULL").run(now, user.id);
    return;
  }
  if (user.role === "sp") {
    db.prepare("UPDATE police_notifications SET read_at = ? WHERE read_at IS NULL").run(now);
    return;
  }
  if (user.role === "police") {
    db.prepare(`
      UPDATE police_notifications
      SET read_at = ?
      WHERE read_at IS NULL
        AND (
          officer_id = ?
          OR (officer_id IS NULL AND station != '__SP_ONLY__' AND category != 'police_registration_request' AND (trim(station) = '' OR lower(trim(station)) = lower(trim(?))))
        )
    `).run(now, user.id, user.station || "");
  }
}

function createPoliceNotification(db, { officerId = null, station = "", caseCode = "", category = "case_alert", message, createdAt = new Date().toISOString() }) {
  db.prepare(`
    INSERT INTO police_notifications (officer_id, station, case_code, category, message, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(officerId || null, station || "", caseCode || "", category, message, createdAt);
}

async function sendWithRetry(sendFn, payload, retries = 1) {
  let attempt = 0;
  let lastResult = { ok: false };
  while (attempt <= retries) {
    try {
      lastResult = await sendFn(payload);
      if (lastResult && lastResult.ok) return { ...lastResult, attempts: attempt + 1 };
    } catch (error) {
      lastResult = { ok: false, error: error.message };
    }
    attempt += 1;
  }
  return { ...(lastResult || { ok: false }), attempts: attempt };
}

async function dispatchSmartAlerts(db, messaging, rateLimits, {
  userId,
  role,
  email = "",
  phone = "",
  name = "",
  caseId = "",
  status = "",
  category = "case_updates",
  emailType = "case_status_update",
  smsType = "case_status_sms",
  smsSummary = ""
}) {
  if (!userId || !role) return { skipped: true };
  try {
    enforceLimit(rateLimits, `smart_alert:${role}:${userId}:${category}`, 15, 15 * 60 * 1000, "Alert rate limit reached.");
  } catch {
    return { rateLimited: true };
  }

  const prefs = getNotificationPreferences(db, { id: userId, role });
  if (category === "case_updates" && !prefs.caseUpdates) return { skipped: true, reason: "opted_out" };
  if (category === "match_candidate" && !prefs.matchAlerts) return { skipped: true, reason: "opted_out" };

  const results = {};
  if (prefs.emailEnabled && email) {
    results.email = await sendWithRetry(
      args => messaging.sendEmail(args),
      { to: email, type: emailType, payload: { name, caseId, status, summary: smsSummary } },
      1
    );
  }
  if (prefs.smsEnabled && phone) {
    results.sms = await sendWithRetry(
      args => messaging.sendSms(args),
      { to: phone, type: smsType, payload: { caseId, status, summary: smsSummary } },
      1
    );
  }
  return results;
}

module.exports = {
  createPoliceNotification,
  dispatchSmartAlerts,
  getNotificationPreferences,
  listUserNotifications,
  markUserNotificationsRead,
  sendWithRetry,
  updateNotificationPreferences
};
