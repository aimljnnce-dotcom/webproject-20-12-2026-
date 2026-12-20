function escapeHtml(text) {
  return String(text || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function maskDestination(channel, destination) {
  const val = String(destination || "").trim();
  if (!val) return "";
  if (channel === "email") {
    const [local, domain] = val.split("@");
    if (!domain) return "***";
    const visible = local.length <= 2 ? local[0] || "*" : `${local.slice(0, 2)}${"*".repeat(Math.min(5, local.length - 2))}`;
    return `${visible}@${domain}`;
  }
  if (val.length >= 6) {
    return `${val.slice(0, 3)}${"*".repeat(Math.max(4, val.length - 7))}${val.slice(-4)}`;
  }
  return "******";
}

function wrapEmailLayout({ heading, badge = "FINDHOPE SECURITY", bodyHtml, footerNote }) {
  return `
    <div style="font-family:'DM Sans',Segoe UI,Arial,sans-serif;background:#F4F7FB;padding:24px;color:#172B3A;">
      <div style="max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:16px;overflow:hidden;">
        <div style="background:#123B5D;padding:20px 24px;color:#FFFFFF;">
          <div style="font-size:11px;font-weight:700;letter-spacing:1.4px;color:#5EEAD4;text-transform:uppercase;">${escapeHtml(badge)}</div>
          <h2 style="margin:6px 0 0;font-size:20px;color:#FFFFFF;">${escapeHtml(heading)}</h2>
        </div>
        <div style="padding:24px;font-size:14.5px;line-height:1.65;color:#172B3A;">
          ${bodyHtml}
        </div>
        <div style="padding:16px 24px;background:#EDF3F9;border-top:1px solid #E2E8F0;font-size:12px;color:#64748B;line-height:1.5;">
          ${escapeHtml(footerNote || "FindHope Platform Security · Never share verification codes with anyone. Police or FindHope staff will never ask for your OTP.")}
        </div>
      </div>
    </div>
  `.trim();
}

function buildEmailTemplates(type, payload = {}) {
  const safeName = escapeHtml(payload.name || "User");
  const codeBlock = payload.code
    ? `<div style="margin:18px 0;padding:16px;border-radius:12px;background:#EDF3F9;border:1px solid #0D9488;text-align:center;"><span style="display:block;font-size:11px;font-weight:700;color:#0F766E;letter-spacing:1.2px;text-transform:uppercase;">One-Time Verification Code</span><strong style="display:block;margin-top:6px;font-size:28px;letter-spacing:6px;color:#123B5D;font-family:monospace;">${escapeHtml(payload.code)}</strong><span style="display:block;margin-top:6px;font-size:12px;color:#64748B;">Valid for 5 minutes · Single use only</span></div>`
    : "";

  switch (type) {
    case "registration":
      return payload.role === "police"
        ? {
          subject: "FindHope Police Registration Submitted — Pending SP Approval",
          text: `Hello ${payload.name || "Officer"}, your police account registration (${payload.policeId || ""}) has been submitted and is Pending Approval from the Superintendent of Police.`,
          html: wrapEmailLayout({
            heading: "Police Registration Pending Approval",
            bodyHtml: `<p>Hello <strong>${safeName}</strong>,</p><p>Your police officer account registration (<strong>${escapeHtml(payload.policeId || "")}</strong>${payload.station ? `, Station: <strong>${escapeHtml(payload.station)}</strong>` : ""}) has been submitted with status <strong>Pending Approval</strong>.</p><p>Please wait for verification and approval from the Superintendent of Police before signing in.</p>`
          })
        }
        : {
          subject: "Welcome to FindHope — Complete Your Account Verification",
          text: `Hello ${payload.name || "User"}, your FindHope citizen account has been created. Complete email and mobile OTP verification to continue.`,
          html: wrapEmailLayout({
            heading: "Account Registration Created",
            bodyHtml: `<p>Hello <strong>${safeName}</strong>,</p><p>Thank you for registering on <strong>FindHope</strong>. Verify both your registered email address and Indian mobile number using the 6-digit OTP codes sent separately.</p>`
          })
        };

    case "email_otp":
      return {
        subject: "FindHope Email Verification Code (Valid 5 Minutes)",
        text: `Your FindHope email verification code is ${payload.code}. It expires in 5 minutes and allows at most 5 attempts. Do not share this code.`,
        html: wrapEmailLayout({
          heading: "Verify Your Email Address",
          bodyHtml: `<p>Hello <strong>${safeName}</strong>,</p><p>Use the verification code below to confirm ownership of this email address:</p>${codeBlock}`
        })
      };

    case "phone_verified":
      return {
        subject: "FindHope Mobile Number Verified",
        text: `Hello ${payload.name || "User"}, your mobile number (${payload.maskedPhone || ""}) has been successfully verified on FindHope.`,
        html: wrapEmailLayout({
          heading: "Mobile Number Verified",
          bodyHtml: `<p>Hello <strong>${safeName}</strong>,</p><p>Your registered Indian mobile number <strong>${escapeHtml(payload.maskedPhone || "")}</strong> has been confirmed via SMS OTP verification.</p>`
        })
      };

    case "login_2fa_otp":
      return {
        subject: "FindHope Two-Factor Sign-In Verification Code",
        text: `Your FindHope 2FA sign-in verification code is ${payload.code}. Valid for 5 minutes. If you did not attempt to sign in, change your password immediately.`,
        html: wrapEmailLayout({
          heading: "Two-Factor Authentication Code",
          badge: "TWO-FACTOR SECURITY",
          bodyHtml: `<p>Hello <strong>${safeName}</strong>,</p><p>Enter this verification code to complete your FindHope sign-in:</p>${codeBlock}<p style="color:#64748B;font-size:13px;">If you did not initiate this login, secure your account immediately.</p>`
        })
      };

    case "login_notification":
      return {
        subject: payload.suspicious ? "Security Alert: Unusual Sign-In Detected on FindHope" : "FindHope Account Sign-In Notification",
        text: `Hello ${payload.name || "User"}, a sign-in to your FindHope account occurred on ${payload.timestamp} from IP ${payload.ip || "unknown"}.${payload.suspicious ? " This login looked unfamiliar (new device/IP or prior failed attempts). Review active sessions immediately." : ""}`,
        html: wrapEmailLayout({
          heading: payload.suspicious ? "Unusual Sign-In Activity Detected" : "Successful Sign-In Notification",
          badge: payload.suspicious ? "SECURITY ALERT" : "ACCOUNT ACTIVITY",
          bodyHtml: `<p>Hello <strong>${safeName}</strong>,</p><p>Your FindHope account signed in at <strong>${escapeHtml(payload.timestamp)}</strong> (IP: <code>${escapeHtml(payload.ip || "unknown")}</code>).</p>${payload.suspicious ? '<p style="padding:12px;border-radius:10px;background:#FEE2E2;color:#B91C1C;font-weight:600;">Unrecognized connection or prior failed attempts detected. Open Account Security Settings and revoke unknown sessions immediately if this was not you.</p>' : ""}`
        })
      };

    case "password_reset_otp":
      return {
        subject: "FindHope Password Recovery Verification Code",
        text: `Your FindHope password recovery code is ${payload.code}. Valid for 5 minutes. Ignore this message if you did not request a password reset.`,
        html: wrapEmailLayout({
          heading: "Password Recovery Request",
          bodyHtml: `<p>Hello <strong>${safeName}</strong>,</p><p>Use the verification code below to reset your FindHope password:</p>${codeBlock}`
        })
      };

    case "password_changed":
      return {
        subject: "FindHope Password Updated — All Sessions Revoked",
        text: `Hello ${payload.name || "User"}, your FindHope password was changed at ${payload.timestamp}. Active sessions were signed out for your protection.`,
        html: wrapEmailLayout({
          heading: "Password Changed Successfully",
          badge: "SECURITY NOTICE",
          bodyHtml: `<p>Hello <strong>${safeName}</strong>,</p><p>Your FindHope account password was updated on <strong>${escapeHtml(payload.timestamp)}</strong>. Previous sessions have been invalidated.</p>`
        })
      };

    case "contact_change_otp":
      return {
        subject: "Confirm Your New FindHope Email Address",
        text: `Your FindHope email update verification code is ${payload.code}. Valid for 5 minutes.`,
        html: wrapEmailLayout({
          heading: "Verify New Email Address",
          bodyHtml: `<p>Hello <strong>${safeName}</strong>,</p><p>Enter this code to confirm updating your email address on FindHope:</p>${codeBlock}`
        })
      };

    case "contact_changed_alert":
      return {
        subject: `FindHope Security Notice: Registered ${payload.contactType === "phone" ? "Mobile Number" : "Email"} Updated`,
        text: `Hello ${payload.name || "User"}, the registered ${payload.contactType === "phone" ? "mobile number" : "email address"} on your FindHope account was changed on ${payload.timestamp}. If you did not authorize this change, contact FindHope administrators immediately.`,
        html: wrapEmailLayout({
          heading: "Account Contact Details Updated",
          badge: "SECURITY ALERT",
          bodyHtml: `<p>Hello <strong>${safeName}</strong>,</p><p>Your registered <strong>${escapeHtml(payload.contactType === "phone" ? "mobile number" : "email address")}</strong> was updated on <strong>${escapeHtml(payload.timestamp)}</strong>.</p>`
        })
      };

    case "police_approval":
      return {
        subject: `FindHope Police Account ${payload.approved ? "Approved" : "Rejected"}`,
        text: payload.approved
          ? `Hello ${payload.name}, your FindHope Police account (${payload.policeId}) for ${payload.station} has been approved by the Superintendent of Police. Sign in through the Police Login page using your Email or Police ID and password.`
          : `Hello ${payload.name}, your FindHope Police registration (${payload.policeId}) was rejected by the Superintendent of Police. ${payload.notes || ""}`,
        html: wrapEmailLayout({
          heading: payload.approved ? "Police Account Approved" : "Police Registration Rejected",
          badge: "SUPERINTENDENT OF POLICE DECISION",
          bodyHtml: payload.approved
            ? `<p>Hello <strong>${safeName}</strong>,</p><p>Your police officer credentials (<strong>${escapeHtml(payload.policeId)}</strong>${payload.designation ? `, ${escapeHtml(payload.designation)}` : ""}, Station: <strong>${escapeHtml(payload.station)}</strong>) have been approved by the Superintendent of Police.</p><p>You may now sign in through the Police Login page using your Email or Official Police ID and password (with Two-Factor Authentication).</p>`
            : `<p>Hello <strong>${safeName}</strong>,</p><p>Your police officer registration request (<strong>${escapeHtml(payload.policeId)}</strong>) was rejected by the Superintendent of Police.</p>${payload.notes ? `<p><strong>Rejection Reason:</strong> ${escapeHtml(payload.notes)}</p>` : ""}`
        })
      };

    case "police_access_revoked":
      return {
        subject: `FindHope Security Notice: ${payload.idOnly ? "Official Police ID Deactivated" : "Police Account Credentials Removed"}`,
        text: `Hello ${payload.name || "Officer"}, ${payload.idOnly ? `your Official Police ID (${payload.policeId || ""}) has been deactivated` : `your FindHope Police login access (${payload.policeId || ""}) has been removed`} by the Superintendent of Police${payload.spId ? ` (${payload.spId})` : ""} at ${payload.timestamp || ""}.${payload.reason ? ` Reason: ${payload.reason}` : ""} Active sessions have been signed out immediately. Submit a new police registration request for SP approval to regain access.`,
        html: wrapEmailLayout({
          heading: payload.idOnly ? "Official Police ID Deactivated" : "Police Login Credentials Removed",
          badge: "SP ACCOUNT GOVERNANCE NOTICE",
          bodyHtml: `<p>Hello <strong>${safeName}</strong>,</p><p>${payload.idOnly ? `Your Official Police ID (<strong>${escapeHtml(payload.policeId || "")}</strong>) has been deactivated from the active login system` : `Your FindHope Police account credentials (<strong>${escapeHtml(payload.policeId || "")}</strong>) have been removed`} by Superintendent of Police <strong>${escapeHtml(payload.spId || "")}</strong> on <strong>${escapeHtml(payload.timestamp || "")}</strong>.</p>${payload.reason ? `<p><strong>Recorded Reason:</strong> ${escapeHtml(payload.reason)}</p>` : ""}<p>All active sessions have been revoked immediately. Historical case records remain preserved. To regain access, submit a new Police Officer registration request for SP approval.</p>`
        })
      };

    case "police_profile_updated":
      return {
        subject: "FindHope Police Account Profile Updated by Superintendent of Police",
        text: `Hello ${payload.name || "Officer"}, your FindHope police profile (${payload.policeId || ""}, ${payload.designation || ""}, Station: ${payload.station || ""}) was updated by Superintendent of Police ${payload.spId || ""} on ${payload.timestamp || ""}.`,
        html: wrapEmailLayout({
          heading: "Police Officer Profile Updated",
          badge: "SP ACCOUNT GOVERNANCE NOTICE",
          bodyHtml: `<p>Hello <strong>${safeName}</strong>,</p><p>Your officer record has been updated by Superintendent of Police <strong>${escapeHtml(payload.spId || "")}</strong> on <strong>${escapeHtml(payload.timestamp || "")}</strong>.</p><p><strong>Official Police ID:</strong> ${escapeHtml(payload.policeId || "")}<br><strong>Designation:</strong> ${escapeHtml(payload.designation || "")}<br><strong>Police Station:</strong> ${escapeHtml(payload.station || "")}</p>`
        })
      };

    case "case_status_update":
      return {
        subject: `FindHope Case ${payload.caseId}: Status Updated to ${payload.status}`,
        text: `Case ${payload.caseId} status is now ${payload.status}. Sign in securely to FindHope Track My Case to view authorized updates.`,
        html: wrapEmailLayout({
          heading: `Case Status Update: ${payload.caseId}`,
          badge: "CASE STATUS NOTIFICATION",
          bodyHtml: `<p>Hello <strong>${safeName}</strong>,</p><p>The status of missing-person report <strong>${escapeHtml(payload.caseId)}</strong> has been updated to <strong>${escapeHtml(payload.status)}</strong>.</p><p>Sign in to your FindHope Citizen Dashboard (Track My Case) to view authorized progress and officer assignment details.</p>`,
          footerNote: "Sensitive investigation notes and personal contacts are omitted from email alerts for your privacy."
        })
      };

    case "police_case_alert":
      return {
        subject: `FindHope Station Alert: ${payload.caseId || "Report Update"}`,
        text: `Station alert for ${payload.caseId || "your station"}: ${payload.summary || "Action required in FindHope Police Dashboard."}`,
        html: wrapEmailLayout({
          heading: "Police Station Alert",
          badge: "POLICE CASE DISPATCH",
          bodyHtml: `<p>Officer <strong>${safeName}</strong>,</p><p>${escapeHtml(payload.summary || "A report or sighting alert requires station review in your Police Dashboard.")}</p><p>Case Reference: <strong>${escapeHtml(payload.caseId || "Pending Review")}</strong></p>`,
          footerNote: "Sign in to the FindHope Police Portal using 2FA to view authorized investigation details."
        })
      };

    default:
      return {
        subject: payload.subject || "FindHope Notification",
        text: payload.text || "",
        html: wrapEmailLayout({ heading: payload.subject || "Notification", bodyHtml: `<p>${escapeHtml(payload.text || "")}</p>` })
      };
  }
}

function buildSmsText(type, payload = {}) {
  switch (type) {
    case "mobile_otp":
      return `FindHope verification code: ${payload.code}. Valid for 5 minutes. Do not share this OTP with anyone.`;
    case "login_2fa_otp":
      return `FindHope 2FA sign-in code: ${payload.code}. Valid for 5 minutes. If not you, secure your account immediately.`;
    case "password_reset_otp":
      return `FindHope password recovery OTP: ${payload.code}. Valid for 5 minutes. Never share this code.`;
    case "contact_change_otp":
      return `FindHope mobile update verification OTP: ${payload.code}. Valid for 5 minutes.`;
    case "security_alert":
      return `FindHope Security Alert: ${payload.summary || "Important security change on your account."}`;
    case "case_status_sms":
      return `FindHope Update: Case ${payload.caseId || ""} status is now ${payload.status || "updated"}. Sign in securely to view details.`;
    case "police_alert_sms":
      return `FindHope Police Alert (${payload.caseId || "Station"}): ${payload.summary || "Review pending item in Police Portal."}`;
    default:
      return `FindHope Alert: ${payload.summary || ""}`;
  }
}

function resolveEmailProviderConfig() {
  // Email delivery dependency (SMTP / Resend) has been removed; keep email validation & storage only.
  return { configured: false, provider: "disabled" };
}

function resolveSmsProviderConfig(env = process.env) {
  const mode = String(env.SMS_PROVIDER || "auto").trim().toLowerCase();
  if (mode === "none" || mode === "disabled") return { configured: false, provider: "disabled" };

  const dltEntityId = (env.SMS_DLT_ENTITY_ID || env.MSG91_PE_ID || env.FAST2SMS_PE_ID || "").trim();
  const dltSenderId = (env.SMS_SENDER_ID || env.MSG91_SENDER_ID || env.FAST2SMS_SENDER_ID || "FNDHOP").trim();
  const dltOtpTemplateId = (env.SMS_DLT_TEMPLATE_OTP || env.MSG91_TEMPLATE_ID || env.FAST2SMS_TEMPLATE_ID || "").trim();

  if ((mode === "auto" || mode === "msg91") && env.MSG91_AUTH_KEY && dltOtpTemplateId) {
    return {
      configured: true,
      provider: "msg91",
      authKey: env.MSG91_AUTH_KEY.trim(),
      templateId: dltOtpTemplateId,
      senderId: dltSenderId,
      dltEntityId
    };
  }
  if ((mode === "auto" || mode === "fast2sms") && env.FAST2SMS_API_KEY) {
    return {
      configured: true,
      provider: "fast2sms",
      apiKey: env.FAST2SMS_API_KEY.trim(),
      senderId: dltSenderId,
      templateId: dltOtpTemplateId,
      dltEntityId,
      route: (env.FAST2SMS_ROUTE || (dltOtpTemplateId ? "dlt" : "otp")).trim()
    };
  }
  if ((mode === "auto" || mode === "twilio") && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM_NUMBER) {
    return {
      configured: true,
      provider: "twilio",
      accountSid: env.TWILIO_ACCOUNT_SID.trim(),
      authToken: env.TWILIO_AUTH_TOKEN.trim(),
      from: env.TWILIO_FROM_NUMBER.trim()
    };
  }
  if ((mode === "auto" || mode === "2factor") && env.TWOFACTOR_API_KEY) {
    return {
      configured: true,
      provider: "2factor",
      apiKey: env.TWOFACTOR_API_KEY.trim(),
      templateName: (env.TWOFACTOR_TEMPLATE_NAME || "FindHopeOTP").trim()
    };
  }
  if ((mode === "auto" || mode === "webhook") && env.SMS_WEBHOOK_URL) {
    return {
      configured: true,
      provider: "webhook",
      url: env.SMS_WEBHOOK_URL.trim(),
      token: (env.SMS_WEBHOOK_TOKEN || "").trim(),
      senderId: dltSenderId,
      dltEntityId,
      templateId: dltOtpTemplateId
    };
  }
  return { configured: false, provider: null };
}

function createMessagingService(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const emailConfig = options.emailConfig || resolveEmailProviderConfig(options.env || process.env);
  const smsConfig = options.smsConfig || resolveSmsProviderConfig(options.env || process.env);

  async function sendEmail({ to, type, payload = {} }) {
    const template = buildEmailTemplates(type, payload);
    if (typeof options.emailTransport === "function") {
      return options.emailTransport({ to, type, subject: template.subject, text: template.text, html: template.html, payload });
    }
    return { ok: false, reason: "verification_transport_not_configured", error: "Configure SMS verification or set DEMO_MODE=true for development OTP verification." };
  }

  async function sendSms({ to, type, payload = {} }) {
    const bodyText = buildSmsText(type, payload);
    if (typeof options.smsTransport === "function") {
      return options.smsTransport({ to, type, message: bodyText, payload });
    }
    if (!smsConfig.configured) {
      return { ok: false, reason: "sms_provider_not_configured", error: "Indian DLT / SMS delivery service is not configured on the server." };
    }

    const indianTen = String(to || "").replace(/^\+91/, "");
    try {
      if (smsConfig.provider === "msg91") {
        const res = await fetchImpl("https://control.msg91.com/api/v5/flow/", {
          method: "POST",
          headers: { authkey: smsConfig.authKey, "Content-Type": "application/json" },
          body: JSON.stringify({
            template_id: smsConfig.templateId,
            sender: smsConfig.senderId,
            short_url: "0",
            DLT_TE_ID: smsConfig.templateId,
            PE_ID: smsConfig.dltEntityId || undefined,
            recipients: [{ mobiles: `91${indianTen}`, var1: payload.code || payload.summary || "", otp: payload.code || "" }]
          })
        });
        if (!res.ok) throw new Error(`MSG91 HTTP ${res.status}`);
        return { ok: true, provider: "msg91" };
      }

      if (smsConfig.provider === "fast2sms") {
        const body = smsConfig.route === "dlt" && smsConfig.templateId
          ? {
              route: "dlt",
              sender_id: smsConfig.senderId,
              message: smsConfig.templateId,
              variables_values: payload.code || payload.summary || "",
              numbers: indianTen,
              entity_id: smsConfig.dltEntityId || undefined
            }
          : {
              route: "otp",
              variables_values: payload.code || "",
              numbers: indianTen
            };
        const res = await fetchImpl("https://www.fast2sms.com/dev/bulkV2", {
          method: "POST",
          headers: { authorization: smsConfig.apiKey, "Content-Type": "application/json" },
          body: JSON.stringify(body)
        });
        if (!res.ok) throw new Error(`Fast2SMS HTTP ${res.status}`);
        return { ok: true, provider: "fast2sms" };
      }

      if (smsConfig.provider === "twilio") {
        const form = new URLSearchParams({ To: to, From: smsConfig.from, Body: bodyText });
        const auth = Buffer.from(`${smsConfig.accountSid}:${smsConfig.authToken}`).toString("base64");
        const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(smsConfig.accountSid)}/Messages.json`, {
          method: "POST",
          headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
          body: form.toString()
        });
        if (!res.ok) throw new Error(`Twilio HTTP ${res.status}`);
        return { ok: true, provider: "twilio" };
      }

      if (smsConfig.provider === "2factor") {
        const codePart = payload.code ? `${encodeURIComponent(payload.code)}/${encodeURIComponent(smsConfig.templateName)}` : "AUTOGEN";
        const res = await fetchImpl(`https://2factor.in/API/V1/${encodeURIComponent(smsConfig.apiKey)}/SMS/${encodeURIComponent(to)}/${codePart}`, {
          method: "GET"
        });
        if (!res.ok) throw new Error(`2Factor HTTP ${res.status}`);
        return { ok: true, provider: "2factor" };
      }

      if (smsConfig.provider === "webhook") {
        const headers = { "Content-Type": "application/json" };
        if (smsConfig.token) headers.Authorization = `Bearer ${smsConfig.token}`;
        const res = await fetchImpl(smsConfig.url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            to,
            message: bodyText,
            purpose: type,
            senderId: smsConfig.senderId,
            dltEntityId: smsConfig.dltEntityId,
            dltTemplateId: smsConfig.templateId
          })
        });
        if (!res.ok) throw new Error(`SMS webhook HTTP ${res.status}`);
        return { ok: true, provider: "webhook" };
      }

      return { ok: false, reason: "sms_provider_not_configured", error: "SMS delivery service is not configured." };
    } catch (error) {
      console.error("[FindHope SMS] Delivery failed:", error.message);
      return { ok: false, reason: "sms_delivery_failed", error: "Unable to send SMS verification message right now." };
    }
  }

  function isDemoEnabled() {
    if (typeof options.demoMode === "boolean") return options.demoMode;
    if (typeof options.emailTransport === "function" || typeof options.smsTransport === "function") return false;
    return String(process.env.DEMO_MODE || "").trim().toLowerCase() === "true";
  }

  function getStatus() {
    return {
      demoMode: isDemoEnabled(),
      emailConfigured: typeof options.emailTransport === "function" || emailConfig.configured,
      emailProvider: typeof options.emailTransport === "function" ? "custom" : (emailConfig.provider || null),
      smsConfigured: typeof options.smsTransport === "function" || smsConfig.configured,
      smsProvider: typeof options.smsTransport === "function" ? "custom" : (smsConfig.provider || null)
    };
  }

  return { getStatus, sendEmail, sendSms };
}

module.exports = {
  buildEmailTemplates,
  buildSmsText,
  createMessagingService,
  maskDestination,
  resolveEmailProviderConfig,
  resolveSmsProviderConfig
};
