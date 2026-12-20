(function (global) {
  let regRole = "citizen";
  let pendingVerification = null;
  let pendingTwoFactor = null;
  let emailOtpWidget = null;
  let smsOtpWidget = null;
  let twoFactorOtpWidget = null;
  let forgotOtpWidget = null;
  let contactChangeOtpWidget = null;
  let forgotChannel = "email";
  let forgotRole = "citizen";
  let forgotOtpRequested = false;
  let contactChangePending = null;
  const activeIntervals = [];

  function registerCountdown(buttonEl, labelPrefix, seconds, onFinish) {
    if (!buttonEl) return;
    let remaining = seconds;
    buttonEl.disabled = true;
    buttonEl.textContent = `${labelPrefix} (${remaining}s)`;
    const timer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0 || !document.body.contains(buttonEl)) {
        clearInterval(timer);
        buttonEl.disabled = false;
        buttonEl.textContent = labelPrefix;
        onFinish?.();
        return;
      }
      buttonEl.textContent = `${labelPrefix} (${remaining}s)`;
    }, 1000);
    activeIntervals.push(timer);
  }

  function startExpiryClock(elId, totalSeconds) {
    const el = $(elId);
    if (!el) return;
    let sec = totalSeconds;
    const render = () => {
      const m = String(Math.floor(sec / 60)).padStart(2, "0");
      const s = String(sec % 60).padStart(2, "0");
      el.textContent = sec > 0 ? `Expires in ${m}:${s}` : "Code expired — click Resend";
      el.classList.toggle("expired", sec <= 0);
    };
    render();
    const timer = setInterval(() => {
      sec -= 1;
      if (sec < 0 || !document.body.contains(el)) {
        clearInterval(timer);
        return;
      }
      render();
    }, 1000);
    activeIntervals.push(timer);
  }

  function renderDemoOtpBanner(bannerId, demoMode, otpCode, label = "DEMO OTP – Development Mode") {
    const el = $(bannerId);
    if (!el) return;
    if (!demoMode || !/^\d{6}$/.test(String(otpCode || ""))) {
      el.innerHTML = "";
      el.classList.add("hidden");
      return;
    }
    const safeCode = escapeHTML(otpCode);
    el.innerHTML = `
      <div class="demo-otp-head">
        <span class="demo-otp-pill">${escapeHTML(label)}</span>
        <strong class="demo-otp-code">${safeCode}</strong>
      </div>
      <button class="btn btn-outline btn-small" type="button" onclick="FindHopeAuth.copyDemoOtp('${safeCode}', this)">Copy OTP</button>
    `;
    el.classList.remove("hidden");
  }

  async function copyDemoOtp(code, button) {
    try {
      await navigator.clipboard?.writeText(String(code));
      if (button) {
        const prev = button.textContent;
        button.textContent = "Copied ✓";
        setTimeout(() => { button.textContent = prev || "Copy OTP"; }, 1800);
      }
      showToast("Demo OTP copied to clipboard.");
    } catch {
      showToast(`Demo OTP code: ${code}`);
    }
  }

  function resetRegisterFormUi() {
    $("registerForm")?.classList.remove("hidden");
    $("policeRegSubmittedCard")?.classList.add("hidden");
  }

  function openPoliceRegistration() {
    resetRegisterFormUi();
    setRegisterRole("police");
    showPage("register");
  }

  function setRegisterRole(role) {
    regRole = role === "police" ? "police" : "citizen";
    resetRegisterFormUi();
    $("regCitizenRoleBtn")?.classList.toggle("selected", regRole === "citizen");
    $("regPoliceRoleBtn")?.classList.toggle("selected", regRole === "police");
    $("regPoliceFieldsWrap")?.classList.toggle("hidden", regRole !== "police");
    if ($("regStation")) $("regStation").required = regRole === "police";
    if ($("regPoliceId")) $("regPoliceId").required = regRole === "police";
    if ($("regDesignation")) $("regDesignation").required = regRole === "police";

    if ($("regRoleHeading")) {
      $("regRoleHeading").textContent = regRole === "police"
        ? "Create Police Account"
        : "Create your citizen account";
    }
    if ($("regSubmitBtn")) {
      $("regSubmitBtn").textContent = regRole === "police"
        ? "Submit Police Account Registration"
        : "Create Account & Generate OTPs";
    }
    if ($("regTermsLabel")) {
      $("regTermsLabel").textContent = regRole === "police"
        ? "I confirm that I am an authorized police officer, my Official Police ID, designation, and station are accurate, and I accept Superintendent of Police verification terms."
        : "I accept the FindHope Privacy Policy and Terms of Service and consent to account security notifications.";
    }
  }

  function showVerificationScreen(state) {
    pendingVerification = state;
    if ($("verifyRoleBadge")) {
      $("verifyRoleBadge").textContent = state.role === "police" ? "POLICE CREDENTIAL VERIFICATION" : "CITIZEN VERIFICATION";
    }
    if ($("verifyTitle")) {
      $("verifyTitle").textContent = state.role === "police"
        ? "Verify Official Email & Mobile Number"
        : "Verify Your Email & Mobile Number";
    }
    if ($("verifySubtitle")) {
      $("verifySubtitle").textContent = state.role === "police"
        ? "Both 6-digit OTP verifications are required before your account can be reviewed by a police administrator."
        : "Enter both 6-digit OTP verification codes to activate your account.";
    }
    if ($("verifyEmailTarget")) $("verifyEmailTarget").textContent = state.maskedEmail || state.email || "";
    if ($("verifyPhoneTarget")) $("verifyPhoneTarget").textContent = state.maskedPhone || "";

    updateVerificationCardsUi();

    if ($("verifyEmailOtpBoxes")) {
      emailOtpWidget = FindHopeValidation.mountOtpBoxes("verifyEmailOtpBoxes");
    }
    if ($("verifySmsOtpBoxes")) {
      smsOtpWidget = FindHopeValidation.mountOtpBoxes("verifySmsOtpBoxes");
    }

    renderDemoOtpBanner("verifyEmailDemoBanner", state.demoMode, state.demoEmailOtp, state.demoLabel);
    renderDemoOtpBanner("verifySmsDemoBanner", state.demoMode, state.demoSmsOtp, state.demoLabel);

    startExpiryClock("verifyEmailExpiry", state.expiresInSeconds || 300);
    startExpiryClock("verifyPhoneExpiry", state.expiresInSeconds || 300);
    registerCountdown($("resendEmailOtpBtn"), "Resend Email OTP", state.resendAfterSeconds || 30);
    registerCountdown($("resendSmsOtpBtn"), "Resend Mobile OTP", state.resendAfterSeconds || 30);
    showPage("verifyOtp");
  }

  function updateVerificationCardsUi() {
    if (!pendingVerification) return;
    const { emailVerified, phoneVerified, role, accountApprovalStatus } = pendingVerification;
    $("verifyEmailCard")?.classList.toggle("verified", Boolean(emailVerified));
    $("verifyPhoneCard")?.classList.toggle("verified", Boolean(phoneVerified));

    if ($("verifyEmailStatusPill")) {
      $("verifyEmailStatusPill").textContent = emailVerified ? "✓ Verified" : "Pending OTP";
      $("verifyEmailStatusPill").className = `status-badge ${emailVerified ? "status-person-found" : "status-report-submitted"}`;
    }
    if ($("verifyPhoneStatusPill")) {
      $("verifyPhoneStatusPill").textContent = phoneVerified ? "✓ Verified" : "Pending OTP";
      $("verifyPhoneStatusPill").className = `status-badge ${phoneVerified ? "status-person-found" : "status-report-submitted"}`;
    }
    $("verifyEmailFormWrap")?.classList.toggle("hidden", Boolean(emailVerified));
    $("verifyPhoneFormWrap")?.classList.toggle("hidden", Boolean(phoneVerified));

    const bothDone = Boolean(emailVerified && phoneVerified);
    $("verifyStepEmailCheck")?.classList.toggle("done", Boolean(emailVerified));
    $("verifyStepPhoneCheck")?.classList.toggle("done", Boolean(phoneVerified));
    $("verifyStepCompleteCheck")?.classList.toggle("done", bothDone);

    $("citizenActivatedCard")?.classList.toggle("hidden", !(bothDone && role === "citizen"));
    $("policePendingApprovalCard")?.classList.toggle("hidden", !(bothDone && role === "police"));
    if (bothDone && role === "police" && $("policeApprovalStateText")) {
      $("policeApprovalStateText").textContent = accountApprovalStatus === "approved"
        ? "Approved — ready to sign in."
        : "Pending Police Administrator Approval";
    }
  }

  function showTwoFactorChallengeScreen(data) {
    pendingTwoFactor = data;
    if ($("twoFactorChannelMsg")) {
      const ch = data.channel === "sms" ? "registered mobile number" : "verified email address";
      $("twoFactorChannelMsg").textContent = `Enter the 6-digit Two-Factor verification code for your ${ch} (${data.maskedDestination}).`;
    }
    if ($("twoFactorRoleLabel")) {
      $("twoFactorRoleLabel").textContent = data.role === "sp"
        ? "MANDATORY SUPERINTENDENT OF POLICE (SP) 2FA"
        : data.role === "police"
          ? "MANDATORY POLICE TWO-FACTOR AUTHENTICATION"
          : "CITIZEN TWO-FACTOR VERIFICATION";
    }
    if ($("twoFactorFeedback")) {
      $("twoFactorFeedback").textContent = "";
      $("twoFactorFeedback").classList.add("hidden");
    }
    twoFactorOtpWidget = FindHopeValidation.mountOtpBoxes("twoFactorOtpBoxes");
    renderDemoOtpBanner("twoFactorDemoBanner", data.demoMode, data.demoOtp, data.demoLabel);
    startExpiryClock("twoFactorExpiry", data.expiresInSeconds || 300);
    registerCountdown($("resendTwoFactorBtn"), "Resend 2FA Code", data.resendAfterSeconds || 30);
    showPage("twoFactor");
    twoFactorOtpWidget?.focus();
  }

  function showPoliceApprovalStatusNotice(meta) {
    const isSpReason = meta?.role === "sp";
    const isRejected = meta?.reason === "approval_rejected";
    const isRemoved = meta?.reason === "account_removed";
    const isIdDeactivated = meta?.reason === "police_id_deactivated";
    if ($("verifyRoleBadge")) {
      $("verifyRoleBadge").textContent = isSpReason ? "SP ACCOUNT APPROVAL STATUS" : "POLICE ACCOUNT STATUS";
    }
    if ($("verifyTitle")) {
      $("verifyTitle").textContent = isRemoved
        ? "Police Login Access Removed"
        : isIdDeactivated
          ? "Official Police ID Deactivated"
          : isRejected
            ? (isSpReason ? "SP Application Rejected" : "Police Registration Rejected")
            : (isSpReason ? "Awaiting Superintendent of Police Approval" : "Pending SP Approval");
    }
    if ($("verifySubtitle")) {
      $("verifySubtitle").textContent = isRemoved
        ? "Your police officer login credentials have been removed by the Superintendent of Police."
        : isIdDeactivated
          ? "Your Official Police ID has been deactivated from active sign-in by the Superintendent of Police."
          : isRejected
            ? (isSpReason
              ? "Your SP application was rejected or your SP account is inactive."
              : "Your police officer registration was rejected or deactivated by the Superintendent of Police.")
            : (isSpReason
              ? "Your SP application and verification document are queued for review by an active Superintendent of Police."
              : "Your police officer account is currently Pending Approval from the Superintendent of Police.");
    }
    if ($("policeApprovalHeading")) {
      $("policeApprovalHeading").textContent = isRemoved
        ? "✕ Credentials Removed"
        : isIdDeactivated
          ? "✕ Police ID Deactivated"
          : isRejected
            ? "✕ Registration Rejected"
            : "⏳ Pending Superintendent of Police Approval";
    }
    if ($("policeApprovalStateText")) {
      $("policeApprovalStateText").textContent = isRemoved
        ? "Removed"
        : isIdDeactivated
          ? "Police ID Deactivated"
          : isRejected
            ? "Rejected"
            : "Pending Approval";
    }
    const reasonEl = $("policeRejectionReasonDetail");
    const reasonCopy = meta?.removalReason || meta?.rejectionReason || "";
    if (reasonEl) {
      if ((isRejected || isRemoved || isIdDeactivated) && reasonCopy) {
        reasonEl.innerHTML = `<strong>${isRejected ? "Rejection Reason" : "Recorded Reason"}:</strong> ${escapeHTML(reasonCopy)}`;
        reasonEl.classList.remove("hidden");
      } else {
        reasonEl.textContent = "";
        reasonEl.classList.add("hidden");
      }
    }
    if ($("policeApprovalNoticeCopy")) {
      $("policeApprovalNoticeCopy").innerHTML = (isRemoved || isIdDeactivated)
        ? `Historical case records remain preserved. To regain access, submit a <button class="link-btn" type="button" onclick="FindHopeAuth.openPoliceRegistration()">New Police Registration Request</button> for SP approval.`
        : isRejected
          ? "Contact your Superintendent of Police if you believe this decision needs review."
          : "Once the Superintendent of Police approves your request, you may sign in via Police Officer Login.";
    }
    $("verifyEmailCard")?.classList.add("hidden");
    $("verifyPhoneCard")?.classList.add("hidden");
    $("citizenActivatedCard")?.classList.add("hidden");
    $("policePendingApprovalCard")?.classList.remove("hidden");
    showPage("verifyOtp");
  }

  function syncForgotPasswordUi() {
    $("forgotCitizenBtn")?.classList.toggle("selected", forgotRole === "citizen");
    $("forgotPoliceBtn")?.classList.toggle("selected", forgotRole === "police");
    $("forgotSpBtn")?.classList.toggle("selected", forgotRole === "sp");
    $("forgotEmailChannelBtn")?.classList.toggle("selected", forgotChannel === "email");
    $("forgotSmsChannelBtn")?.classList.toggle("selected", forgotChannel === "sms");

    if ($("changeIdentifierLabel")) {
      $("changeIdentifierLabel").textContent = forgotChannel === "sms"
        ? "Registered Indian mobile number"
        : "Registered email address";
    }
    if ($("changeIdentifier")) {
      $("changeIdentifier").type = forgotChannel === "sms" ? "tel" : "email";
      $("changeIdentifier").placeholder = forgotChannel === "sms" ? "+919876543210 or 9876543210" : "you@example.com";
    }
    $("forgotStep2Wrap")?.classList.toggle("hidden", !forgotOtpRequested);
  }

  function initRegistrationAndSecurityHandlers() {
    const emailCheckFn = value => FindHopeValidation.isValidEmailFormat(value)
      ? { valid: true, message: "Valid email format" }
      : { valid: false, message: "Enter a valid email (no spaces or consecutive dots, valid domain)" };
    const mobileCheckFn = value => FindHopeValidation.isValidIndianMobileFormat(value)
      ? { valid: true, message: `Valid Indian mobile (${FindHopeValidation.normalizeIndianMobileInput(value)})` }
      : { valid: false, message: "Enter a 10-digit Indian mobile starting with 6, 7, 8, or 9" };
    const policeIdCheckFn = value => FindHopeValidation.isValidPoliceIdFormat(value)
      ? { valid: true, message: `Valid Police ID format (${String(value).trim().toUpperCase()})` }
      : { valid: false, message: "Use department format (e.g. FH-POLICE-11 or KA-BLR-104)" };

    const regEmailCheck = FindHopeValidation.bindLiveFieldValidator($("regEmail"), $("regEmailFeedback"), emailCheckFn, "Normalized to lowercase on submit");
    const regPhoneCheck = FindHopeValidation.bindLiveFieldValidator($("regPhone"), $("regPhoneFeedback"), mobileCheckFn, "Supports 9876543210 or +919876543210");
    const regPoliceIdCheck = FindHopeValidation.bindLiveFieldValidator($("regPoliceId"), $("regPoliceIdFeedback"), policeIdCheckFn, "Verified by department administrator");

    const regPwd = $("regPassword");
    const regConfirm = $("regConfirmPassword");
    const updateRegPwdUi = () => {
      FindHopeValidation.renderPasswordMeter(regPwd?.value || "", $("regPasswordMeter"));
      if (regConfirm && (regConfirm.value || regPwd?.value)) {
        const match = regConfirm.value.length > 0 && regConfirm.value === (regPwd?.value || "");
        FindHopeValidation.setFieldStatus(
          regConfirm,
          $("regConfirmFeedback"),
          match ? "valid" : "invalid",
          match ? "✓ Passwords match" : "✕ Passwords must match exactly"
        );
      }
    };
    regPwd?.addEventListener("input", updateRegPwdUi);
    regConfirm?.addEventListener("input", updateRegPwdUi);

    $("registerForm")?.addEventListener("submit", async event => {
      event.preventDefault();
      const emailOk = regEmailCheck();
      const phoneOk = regPhoneCheck();
      const policeOk = regRole === "police" ? regPoliceIdCheck() : true;
      const pwdStrong = FindHopeValidation.isStrongPassword($("regPassword").value);
      const pwdMatch = $("regPassword").value === $("regConfirmPassword").value;
      updateRegPwdUi();

      if (!emailOk || !phoneOk || !policeOk) {
        showToast("Fix highlighted registration fields before continuing.");
        return;
      }
      if (!pwdStrong || !pwdMatch) {
        showToast("Create a strong password (8+ chars, upper, lower, number, special) and confirm it.");
        return;
      }
      if (!$("regAcceptTerms")?.checked) {
        showToast("Accept the privacy policy and terms to continue.");
        return;
      }

      const submitBtn = $("regSubmitBtn");
      setButtonBusy(submitBtn, true, regRole === "police" ? "Submitting registration..." : "Sending verification codes...");
      try {
        const payload = {
          name: $("regName").value.trim(),
          email: FindHopeValidation.normalizeEmailInput($("regEmail").value),
          phone: FindHopeValidation.normalizeIndianMobileInput($("regPhone").value),
          password: $("regPassword").value,
          confirmPassword: $("regConfirmPassword").value,
          acceptTerms: true
        };
        if (regRole === "police") {
          payload.policeId = $("regPoliceId").value.trim().toUpperCase();
          payload.designation = $("regDesignation")?.value.trim() || "";
          payload.station = $("regStation").value.trim();
          if (!payload.designation || !payload.station) {
            showToast("Enter your Official Police ID, Designation, and Police Station.");
            setButtonBusy(submitBtn, false);
            return;
          }
          const result = await apiPost("/api/police/register", payload);
          $("registerForm").reset();
          FindHopeValidation.renderPasswordMeter("", $("regPasswordMeter"));
          $("registerForm")?.classList.add("hidden");
          const card = $("policeRegSubmittedCard");
          if (card) {
            card.innerHTML = `
              <strong>✓ Registration Submitted — ${statusBadge("Pending Approval")}</strong>
              <p style="margin:10px 0 8px">${escapeHTML(result.message || "Your police account registration has been submitted successfully. Please wait for approval from the Superintendent of Police.")}</p>
              <div class="detail-grid" style="margin:10px 0 14px">
                <div class="detail-field"><small>Officer Name</small><strong>${escapeHTML(result.name)}</strong></div>
                <div class="detail-field"><small>Official Police ID</small><strong>${escapeHTML(result.policeId)}</strong></div>
                <div class="detail-field"><small>Designation</small><strong>${escapeHTML(result.designation)}</strong></div>
                <div class="detail-field"><small>Police Station</small><strong>${escapeHTML(result.station)}</strong></div>
              </div>
              <button class="btn btn-primary" type="button" onclick="showPage('login');setLoginRole('police');">Go to Police Login</button>
            `;
            card.classList.remove("hidden");
          }
          showToast("Police registration submitted (Pending Approval).");
          return;
        }
        const result = await apiPost("/api/citizens/register", payload);
        $("registerForm").reset();
        FindHopeValidation.renderPasswordMeter("", $("regPasswordMeter"));
        $("verifyEmailCard")?.classList.remove("hidden");
        $("verifyPhoneCard")?.classList.remove("hidden");
        showVerificationScreen(result);
        showToast(result.demoMode ? "Dynamic Demo OTPs generated on screen." : "Verification codes issued for your account.");
      } catch (error) {
        showToast(error.message || "Unable to complete registration.");
      } finally {
        setButtonBusy(submitBtn, false);
      }
    });

    $("verifyEmailOtpBtn")?.addEventListener("click", async () => {
      if (!pendingVerification) return;
      const code = emailOtpWidget?.getValue() || "";
      if (!/^\d{6}$/.test(code)) {
        $("verifyEmailError").textContent = "Enter all 6 numeric digits from your email.";
        return;
      }
      $("verifyEmailError").textContent = "";
      setButtonBusy($("verifyEmailOtpBtn"), true, "Verifying...");
      try {
        const res = await apiPost("/api/auth/otp/verify", {
          role: pendingVerification.role,
          email: pendingVerification.email,
          purpose: "verify_email",
          challengeId: pendingVerification.emailChallengeId,
          code
        });
        pendingVerification.emailVerified = true;
        pendingVerification.accountApprovalStatus = res.accountApprovalStatus || pendingVerification.accountApprovalStatus;
        updateVerificationCardsUi();
        showToast("Email address verified.");
      } catch (error) {
        $("verifyEmailError").textContent = error.message;
      } finally {
        setButtonBusy($("verifyEmailOtpBtn"), false);
      }
    });

    $("verifySmsOtpBtn")?.addEventListener("click", async () => {
      if (!pendingVerification) return;
      const code = smsOtpWidget?.getValue() || "";
      if (!/^\d{6}$/.test(code)) {
        $("verifyPhoneError").textContent = "Enter all 6 numeric digits for mobile verification.";
        return;
      }
      $("verifyPhoneError").textContent = "";
      setButtonBusy($("verifySmsOtpBtn"), true, "Verifying...");
      try {
        const res = await apiPost("/api/auth/otp/verify", {
          role: pendingVerification.role,
          email: pendingVerification.email,
          purpose: "verify_phone",
          challengeId: pendingVerification.smsChallengeId,
          code
        });
        pendingVerification.phoneVerified = true;
        pendingVerification.accountApprovalStatus = res.accountApprovalStatus || pendingVerification.accountApprovalStatus;
        updateVerificationCardsUi();
        showToast("Mobile number verified.");
      } catch (error) {
        $("verifyPhoneError").textContent = error.message;
      } finally {
        setButtonBusy($("verifySmsOtpBtn"), false);
      }
    });

    $("resendEmailOtpBtn")?.addEventListener("click", async () => {
      if (!pendingVerification) return;
      try {
        const res = await apiPost("/api/auth/otp/resend", {
          role: pendingVerification.role,
          email: pendingVerification.email,
          purpose: "verify_email"
        });
        pendingVerification.emailChallengeId = res.challengeId;
        renderDemoOtpBanner("verifyEmailDemoBanner", res.demoMode, res.demoOtp, res.demoLabel);
        startExpiryClock("verifyEmailExpiry", res.expiresInSeconds || 300);
        registerCountdown($("resendEmailOtpBtn"), "Resend Email OTP", res.resendAfterSeconds || 30);
        showToast("A new email verification code has been generated.");
      } catch (error) {
        $("verifyEmailError").textContent = error.message;
      }
    });

    $("resendSmsOtpBtn")?.addEventListener("click", async () => {
      if (!pendingVerification) return;
      try {
        const res = await apiPost("/api/auth/otp/resend", {
          role: pendingVerification.role,
          email: pendingVerification.email,
          purpose: "verify_phone"
        });
        pendingVerification.smsChallengeId = res.challengeId;
        renderDemoOtpBanner("verifySmsDemoBanner", res.demoMode, res.demoOtp, res.demoLabel);
        startExpiryClock("verifyPhoneExpiry", res.expiresInSeconds || 300);
        registerCountdown($("resendSmsOtpBtn"), "Resend Mobile OTP", res.resendAfterSeconds || 30);
        showToast("A new mobile verification code has been generated.");
      } catch (error) {
        $("verifyPhoneError").textContent = error.message;
      }
    });

    $("verifyTwoFactorBtn")?.addEventListener("click", async () => {
      if (!pendingTwoFactor) return;
      const code = twoFactorOtpWidget?.getValue() || "";
      if (!/^\d{6}$/.test(code)) {
        $("twoFactorFeedback").textContent = "Enter the 6-digit verification code.";
        $("twoFactorFeedback").classList.remove("hidden");
        return;
      }
      $("twoFactorFeedback").classList.add("hidden");
      setButtonBusy($("verifyTwoFactorBtn"), true, "Completing sign-in...");
      try {
        const res = await apiPost("/api/auth/verify-2fa", {
          challengeId: pendingTwoFactor.challengeId,
          code
        });
        pendingTwoFactor = null;
        await signIn(res.user);
      } catch (error) {
        $("twoFactorFeedback").textContent = error.message;
        $("twoFactorFeedback").classList.remove("hidden");
      } finally {
        setButtonBusy($("verifyTwoFactorBtn"), false);
      }
    });

    $("resendTwoFactorBtn")?.addEventListener("click", async () => {
      if (!pendingTwoFactor) return;
      try {
        const res = await apiPost("/api/auth/otp/resend", {
          purpose: "login_2fa",
          challengeId: pendingTwoFactor.challengeId
        });
        pendingTwoFactor.challengeId = res.challengeId;
        renderDemoOtpBanner("twoFactorDemoBanner", res.demoMode, res.demoOtp, res.demoLabel);
        startExpiryClock("twoFactorExpiry", res.expiresInSeconds || 300);
        registerCountdown($("resendTwoFactorBtn"), "Resend 2FA Code", res.resendAfterSeconds || 30);
        showToast("A fresh 2FA verification code has been generated.");
      } catch (error) {
        $("twoFactorFeedback").textContent = error.message;
        $("twoFactorFeedback").classList.remove("hidden");
      }
    });

    // Forgot Password / Account Recovery UI
    $("forgotCitizenBtn")?.addEventListener("click", () => {
      forgotRole = "citizen";
      forgotOtpRequested = false;
      syncForgotPasswordUi();
    });
    $("forgotPoliceBtn")?.addEventListener("click", () => {
      forgotRole = "police";
      forgotOtpRequested = false;
      syncForgotPasswordUi();
    });
    $("forgotSpBtn")?.addEventListener("click", () => {
      forgotRole = "sp";
      forgotOtpRequested = false;
      syncForgotPasswordUi();
    });
    $("forgotEmailChannelBtn")?.addEventListener("click", () => {
      forgotChannel = "email";
      forgotOtpRequested = false;
      syncForgotPasswordUi();
    });
    $("forgotSmsChannelBtn")?.addEventListener("click", () => {
      forgotChannel = "sms";
      forgotOtpRequested = false;
      syncForgotPasswordUi();
    });

    $("forgotNewPassword")?.addEventListener("input", () => {
      FindHopeValidation.renderPasswordMeter($("forgotNewPassword").value, $("forgotPasswordMeter"));
    });

    $("requestResetCodeBtn")?.addEventListener("click", async () => {
      const rawId = $("changeIdentifier").value;
      const valid = forgotChannel === "sms"
        ? FindHopeValidation.isValidIndianMobileFormat(rawId)
        : FindHopeValidation.isValidEmailFormat(rawId);
      if (!valid) {
        showToast(forgotChannel === "sms" ? "Enter a valid 10-digit Indian mobile number." : "Enter a valid email address.");
        return;
      }
      setButtonBusy($("requestResetCodeBtn"), true, "Sending recovery OTP...");
      try {
        const res = await apiPost("/api/auth/forgot-password/request", {
          role: forgotRole,
          channel: forgotChannel,
          identifier: forgotChannel === "sms"
            ? FindHopeValidation.normalizeIndianMobileInput(rawId)
            : FindHopeValidation.normalizeEmailInput(rawId)
        });
        forgotOtpRequested = true;
        syncForgotPasswordUi();
        forgotOtpWidget = FindHopeValidation.mountOtpBoxes("forgotOtpBoxes");
        renderDemoOtpBanner("forgotDemoBanner", res.demoMode, res.demoOtp, res.demoLabel);
        startExpiryClock("forgotOtpExpiry", res.expiresInSeconds || 300);
        registerCountdown($("requestResetCodeBtn"), "Resend Recovery OTP", 30);
        if ($("forgotRecoveryNotice")) {
          $("forgotRecoveryNotice").textContent = res.message || "If an account matches those details, a 6-digit verification code has been generated.";
          $("forgotRecoveryNotice").classList.remove("hidden");
        }
      } catch (error) {
        showToast(error.message);
        setButtonBusy($("requestResetCodeBtn"), false);
      }
    });

    $("changePasswordForm")?.addEventListener("submit", async event => {
      event.preventDefault();
      if (!forgotOtpRequested) {
        $("requestResetCodeBtn")?.click();
        return;
      }
      const code = forgotOtpWidget?.getValue() || "";
      const newPassword = $("forgotNewPassword").value;
      const confirmPassword = $("forgotConfirmPassword").value;
      if (!/^\d{6}$/.test(code)) {
        showToast("Enter the 6-digit recovery OTP.");
        return;
      }
      if (!FindHopeValidation.isStrongPassword(newPassword) || newPassword !== confirmPassword) {
        showToast("Enter a strong password matching confirmation.");
        return;
      }
      setButtonBusy($("savePasswordBtn"), true, "Updating password...");
      try {
        const rawId = $("changeIdentifier").value;
        await apiPost("/api/auth/forgot-password/reset", {
          role: forgotRole,
          channel: forgotChannel,
          identifier: forgotChannel === "sms"
            ? FindHopeValidation.normalizeIndianMobileInput(rawId)
            : FindHopeValidation.normalizeEmailInput(rawId),
          code,
          newPassword,
          confirmPassword
        });
        $("changePasswordForm").reset();
        forgotOtpRequested = false;
        syncForgotPasswordUi();
        showToast("Password updated and all previous sessions signed out.");
        showPage("login");
      } catch (error) {
        showToast(error.message);
      } finally {
        setButtonBusy($("savePasswordBtn"), false);
      }
    });

    syncForgotPasswordUi();
    setRegisterRole("citizen");
    initApplySpForm();
  }

  let applySpDocPayload = { dataUri: "", filename: "" };

  function resetApplySpUi() {
    applySpDocPayload = { dataUri: "", filename: "" };
    $("applySpForm")?.reset();
    $("applySpForm")?.classList.remove("hidden");
    $("applySpSubmittedCard")?.classList.add("hidden");
    if ($("applySpDesignation")) $("applySpDesignation").value = "Superintendent of Police";
    if ($("applySpDocInfo")) {
      $("applySpDocInfo").className = "field-feedback muted";
      $("applySpDocInfo").textContent = "Reviewed securely by an active Superintendent of Police";
    }
    FindHopeValidation.renderPasswordMeter("", $("applySpPasswordMeter"));
    if ($("applySpConfirmFeedback")) $("applySpConfirmFeedback").textContent = "";
  }

  function initApplySpForm() {
    const emailCheck = FindHopeValidation.bindLiveFieldValidator(
      $("applySpEmail"),
      $("applySpEmailFeedback"),
      v => FindHopeValidation.isValidEmailFormat(v)
        ? { valid: true, message: "Valid official email format" }
        : { valid: false, message: "Enter a valid official email address" },
      "Normalized to lowercase on submit"
    );
    const phoneCheck = FindHopeValidation.bindLiveFieldValidator(
      $("applySpPhone"),
      $("applySpPhoneFeedback"),
      v => FindHopeValidation.isValidIndianMobileFormat(v)
        ? { valid: true, message: `Valid mobile (${FindHopeValidation.normalizeIndianMobileInput(v)})` }
        : { valid: false, message: "Enter a 10-digit Indian mobile starting with 6, 7, 8, or 9" },
      "Normalized to +91XXXXXXXXXX"
    );
    const spIdCheck = FindHopeValidation.bindLiveFieldValidator(
      $("applySpId"),
      $("applySpIdFeedback"),
      v => /^[A-Z0-9-]{4,32}$/i.test(String(v || "").trim())
        ? { valid: true, message: `SP ID (${String(v).trim().toUpperCase()})` }
        : { valid: false, message: "Use 4-32 alphanumeric/hyphen characters (e.g. SP-POLICE-02)" },
      "Must be a unique alphanumeric SP identifier"
    );

    const spPwd = $("applySpPassword");
    const spConfirm = $("applySpConfirmPassword");
    const updateSpPwdUi = () => {
      FindHopeValidation.renderPasswordMeter(spPwd?.value || "", $("applySpPasswordMeter"));
      if (spConfirm && (spConfirm.value || spPwd?.value)) {
        const match = spConfirm.value.length > 0 && spConfirm.value === (spPwd?.value || "");
        FindHopeValidation.setFieldStatus(
          spConfirm,
          $("applySpConfirmFeedback"),
          match ? "valid" : "invalid",
          match ? "✓ Passwords match" : "✕ Passwords must match exactly"
        );
      }
    };
    spPwd?.addEventListener("input", updateSpPwdUi);
    spConfirm?.addEventListener("input", updateSpPwdUi);

    $("applySpDoc")?.addEventListener("change", event => {
      const file = event.target.files?.[0];
      applySpDocPayload = { dataUri: "", filename: "" };
      if (!file) {
        if ($("applySpDocInfo")) {
          $("applySpDocInfo").className = "field-feedback muted";
          $("applySpDocInfo").textContent = "Select an official ID or appointment document";
        }
        return;
      }
      if (!["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(file.type)) {
        showToast("Upload a JPG, PNG, WebP image or PDF verification document.");
        event.target.value = "";
        return;
      }
      if (file.size > 3 * 1024 * 1024) {
        showToast("Verification document must be 3 MB or smaller.");
        event.target.value = "";
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        applySpDocPayload = { dataUri: String(reader.result || ""), filename: file.name };
        if ($("applySpDocInfo")) {
          $("applySpDocInfo").className = "field-feedback valid";
          $("applySpDocInfo").textContent = `✓ Attached ${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)`;
        }
      };
      reader.onerror = () => showToast("Unable to read verification document.");
      reader.readAsDataURL(file);
    });

    $("applySpForm")?.addEventListener("submit", async event => {
      event.preventDefault();
      updateSpPwdUi();
      if (!emailCheck() || !phoneCheck() || !spIdCheck()) {
        showToast("Fix highlighted SP application fields first.");
        return;
      }
      if (!applySpDocPayload.dataUri) {
        showToast("Attach a verification document (JPG, PNG, WebP, or PDF).");
        return;
      }
      const password = $("applySpPassword").value;
      const confirmPassword = $("applySpConfirmPassword").value;
      if (!FindHopeValidation.isStrongPassword(password) || password !== confirmPassword) {
        showToast("Enter a strong password matching confirmation.");
        return;
      }
      if (!$("applySpAcceptTerms")?.checked) {
        showToast("Confirm the declaration checkbox to submit your SP application.");
        return;
      }
      const btn = $("applySpSubmitBtn");
      setButtonBusy(btn, true, "Submitting SP application...");
      try {
        const res = await apiPost("/api/sp/apply", {
          name: $("applySpName").value.trim(),
          spId: $("applySpId").value.trim().toUpperCase(),
          email: FindHopeValidation.normalizeEmailInput($("applySpEmail").value),
          phone: FindHopeValidation.normalizeIndianMobileInput($("applySpPhone").value),
          station: $("applySpStation").value.trim(),
          designation: $("applySpDesignation").value.trim() || "Superintendent of Police",
          notes: $("applySpNotes").value.trim(),
          verificationDocument: applySpDocPayload.dataUri,
          documentFilename: applySpDocPayload.filename,
          password,
          confirmPassword,
          acceptTerms: true
        });
        $("applySpForm")?.classList.add("hidden");
        const req = res.request || {};
        if ($("applySpSubmittedCard")) {
          $("applySpSubmittedCard").innerHTML = `
            <strong>✓ SP Account Application Submitted (${escapeHTML(req.requestCode || "Pending Review")})</strong>
            <p style="margin:8px 0">
              Applicant: <strong>${escapeHTML(req.name || "")}</strong> (${escapeHTML(req.spId || "")}) · Station: <strong>${escapeHTML(req.station || "")}</strong><br>
              Status: ${statusBadge("pending_approval")}
            </p>
            <p style="margin:0 0 12px">${escapeHTML(res.message || "Your application is pending Superintendent of Police verification and approval. Sign-in stays disabled until approved.")}</p>
            <button class="btn btn-outline" type="button" onclick="showPage('login')">Return to Sign In</button>
          `;
          $("applySpSubmittedCard").classList.remove("hidden");
        }
        $("applySpForm")?.reset();
        applySpDocPayload = { dataUri: "", filename: "" };
        showToast("SP application submitted for Superintendent of Police approval.");
      } catch (error) {
        showToast(error.message || "Unable to submit SP application.");
      } finally {
        setButtonBusy(btn, false);
      }
    });
  }

  async function renderAccountSecurityPanel(containerId) {
    const container = $(containerId);
    if (!container || !currentUser) return;
    container.innerHTML = '<div class="skeleton-card"><div class="skeleton-line"></div><div class="skeleton-line short"></div></div>';
    try {
      const [{ security }, { preferences }] = await Promise.all([
        apiGet("/api/account/security"),
        apiGet("/api/notifications/preferences").catch(() => ({ preferences: { inAppEnabled: true, emailEnabled: true, smsEnabled: true, matchAlerts: true, caseUpdates: true } }))
      ]);
      const sessionsMarkup = (security.activeSessions || []).map(sess => `
        <div class="security-session-row">
          <div>
            <strong>${sess.isCurrent ? "Current session" : "Active session"} · ${escapeHTML(sess.ipAddress)}</strong>
            <small>${escapeHTML((sess.userAgent || "Browser").slice(0, 72))} · Last active ${escapeHTML(formatDateTime(sess.lastSeenAt))}</small>
          </div>
          ${sess.isCurrent
            ? '<span class="status-badge status-person-found">Active now</span>'
            : `<button class="btn btn-outline btn-small" type="button" onclick="FindHopeAuth.revokeSingleSession('${escapeHTML(sess.sessionId)}', '${escapeHTML(containerId)}')">Revoke</button>`}
        </div>
      `).join("");

      container.innerHTML = `
        <div class="security-settings-grid">
          <div class="dashboard-panel">
            <div class="section-heading"><div><span class="eyebrow">IDENTITY &amp; CONTACTS</span><h2>Verification Status</h2></div></div>
            <div class="detail-grid" style="margin-top:8px">
              <div class="detail-field">
                <small>Registered Email</small>
                <strong>${escapeHTML(security.email)}</strong>
                <div style="margin-top:6px"><span class="status-badge ${security.emailVerified ? "status-person-found" : "status-report-submitted"}">${security.emailVerified ? "✓ Verified" : "Unverified"}</span></div>
              </div>
              <div class="detail-field">
                <small>Indian Mobile Number</small>
                <strong>${escapeHTML(security.phone || "Not set")}</strong>
                <div style="margin-top:6px"><span class="status-badge ${security.phoneVerified ? "status-person-found" : "status-report-submitted"}">${security.phoneVerified ? "✓ Verified" : "Unverified"}</span></div>
              </div>
              <div class="detail-field">
                <small>Last Sign-In</small>
                <strong>${security.lastLoginAt ? escapeHTML(formatDateTime(security.lastLoginAt)) : "Recorded on next login"}</strong>
                <small>${security.lastLoginIp ? `IP: ${escapeHTML(security.lastLoginIp)}` : ""}</small>
              </div>
              <div class="detail-field">
                <small>Two-Factor Authentication</small>
                <strong>${security.twoFactorMandatory ? "Mandatory (Police Policy)" : (security.twoFactorEnabled ? "Enabled" : "Disabled")}</strong>
                <div style="margin-top:8px;display:flex;flex-wrap:wrap;gap:8px;align-items:center">
                  ${security.twoFactorMandatory
                    ? '<span class="status-badge status-fir-registered">Enforced on Login</span>'
                    : `<label class="inline-check" style="margin:0"><input type="checkbox" id="${containerId}-2fa-toggle" ${security.twoFactorEnabled ? "checked" : ""}> Enable 2FA</label>`}
                  <select id="${containerId}-2fa-channel" style="width:auto;padding:5px 9px;font-size:12px">
                    <option value="email" ${security.twoFactorChannel === "email" ? "selected" : ""}>Email OTP</option>
                    <option value="sms" ${security.twoFactorChannel === "sms" ? "selected" : ""}>SMS OTP</option>
                  </select>
                  <button class="btn btn-outline btn-small" type="button" onclick="FindHopeAuth.saveTwoFactor('${escapeHTML(containerId)}')">Save 2FA</button>
                </div>
              </div>
            </div>

            <div class="security-subform">
              <h3>Update Email or Mobile (Requires OTP on New Contact)</h3>
              <div class="form-grid">
                <label>Current password<input type="password" id="${containerId}-contact-pwd" placeholder="Confirm current password"></label>
                <label>Update field<select id="${containerId}-contact-type"><option value="email">Email Address</option><option value="phone">Indian Mobile (+91)</option></select></label>
              </div>
              <label>New email or Indian mobile<div class="case-search-controls"><input id="${containerId}-contact-val" placeholder="new-email@example.com or +919876543210"><button class="btn btn-secondary" type="button" onclick="FindHopeAuth.requestContactUpdate('${escapeHTML(containerId)}')">Send OTP to New Contact</button></div></label>
              <div id="${containerId}-contact-otp-wrap" class="hidden" style="margin-top:12px">
                <div id="${containerId}-contact-otp-boxes"></div>
                <button class="btn btn-primary btn-small" style="margin-top:10px" type="button" onclick="FindHopeAuth.confirmContactUpdate('${escapeHTML(containerId)}')">Verify &amp; Apply Change</button>
              </div>
            </div>
          </div>

          <div class="dashboard-panel">
            <div class="section-heading"><div><span class="eyebrow">ACCESS &amp; SESSIONS</span><h2>Password &amp; Devices</h2></div></div>
            <form id="${containerId}-pwd-form">
              <label>Current password<input type="password" id="${containerId}-old-pwd" required placeholder="Current password"></label>
              <label>New strong password<input type="password" id="${containerId}-new-pwd" required placeholder="8+ chars, upper, lower, digit, special"></label>
              <div id="${containerId}-pwd-meter" class="pwd-meter"></div>
              <label>Confirm new password<input type="password" id="${containerId}-cfm-pwd" required placeholder="Repeat new password"></label>
              <button class="btn btn-primary" type="submit">Update Password</button>
            </form>

            <div class="security-subform" style="margin-top:22px">
              <div class="notification-heading">
                <h3 style="margin:0">Smart Notification Preferences</h3>
                <button class="btn btn-secondary btn-small" type="button" onclick="FindHopeAuth.saveNotificationPreferences('${escapeHTML(containerId)}')">Save Preferences</button>
              </div>
              <div class="detail-grid" style="margin-top:8px">
                <label class="inline-check"><input type="checkbox" id="${containerId}-pref-inapp" ${preferences.inAppEnabled ? "checked" : ""}> In-app dashboard notifications</label>
                <label class="inline-check"><input type="checkbox" id="${containerId}-pref-email" ${preferences.emailEnabled ? "checked" : ""}> Email status alerts (no sensitive PII)</label>
                <label class="inline-check"><input type="checkbox" id="${containerId}-pref-sms" ${preferences.smsEnabled ? "checked" : ""}> Indian Mobile SMS alerts</label>
                <label class="inline-check"><input type="checkbox" id="${containerId}-pref-updates" ${preferences.caseUpdates ? "checked" : ""}> Case status &amp; verification updates</label>
                <label class="inline-check"><input type="checkbox" id="${containerId}-pref-matches" ${preferences.matchAlerts ? "checked" : ""}> AI match / station alerts</label>
              </div>
            </div>

            <div class="security-subform" style="margin-top:22px">
              <div class="notification-heading">
                <h3 style="margin:0">Active Sessions (${(security.activeSessions || []).length})</h3>
                <button class="btn btn-outline btn-small" type="button" onclick="FindHopeAuth.revokeAllOthers('${escapeHTML(containerId)}')">Log Out Other Sessions</button>
              </div>
              ${sessionsMarkup || '<div class="empty-state">Only this current session is active.</div>'}
            </div>
          </div>
        </div>
      `;

      const pwdInput = $(`${containerId}-new-pwd`);
      pwdInput?.addEventListener("input", () => {
        FindHopeValidation.renderPasswordMeter(pwdInput.value, $(`${containerId}-pwd-meter`));
      });
      $(`${containerId}-pwd-form`)?.addEventListener("submit", async e => {
        e.preventDefault();
        const currentPassword = $(`${containerId}-old-pwd`).value;
        const newPassword = $(`${containerId}-new-pwd`).value;
        const confirmPassword = $(`${containerId}-cfm-pwd`).value;
        if (!FindHopeValidation.isStrongPassword(newPassword) || newPassword !== confirmPassword) {
          showToast("Ensure new password meets complexity rules and matches confirmation.");
          return;
        }
        try {
          await apiPost("/api/account/security/change-password", {
            currentPassword,
            newPassword,
            confirmPassword,
            keepCurrentSession: true
          });
          $(`${containerId}-pwd-form`).reset();
          if (currentUser && currentUser.mustChangePassword) {
            currentUser.mustChangePassword = false;
            $("spFirstLoginBanner")?.remove();
          }
          showToast("Password changed and other sessions revoked.");
          await renderAccountSecurityPanel(containerId);
        } catch (error) {
          showToast(error.message);
        }
      });
    } catch (error) {
      container.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
    }
  }

  async function saveTwoFactor(containerId) {
    const toggle = $(`${containerId}-2fa-toggle`);
    const channel = $(`${containerId}-2fa-channel`)?.value || "email";
    try {
      await apiPost("/api/account/security/2fa", {
        enabled: toggle ? toggle.checked : true,
        channel
      });
      showToast("Two-Factor Authentication settings updated.");
      await renderAccountSecurityPanel(containerId);
    } catch (error) {
      showToast(error.message);
    }
  }

  async function requestContactUpdate(containerId) {
    const type = $(`${containerId}-contact-type`).value;
    const currentPassword = $(`${containerId}-contact-pwd`).value;
    const newValue = $(`${containerId}-contact-val`).value;
    try {
      const res = await apiPost("/api/account/security/contact-change/request", { type, newValue, currentPassword });
      contactChangePending = { type, newValue, challengeId: res.challengeId };
      $(`${containerId}-contact-otp-wrap`)?.classList.remove("hidden");
      contactChangeOtpWidget = FindHopeValidation.mountOtpBoxes(`${containerId}-contact-otp-boxes`);
      showToast(res.demoMode && res.demoOtp ? `${res.demoLabel}: ${res.demoOtp}` : `Verification code issued for ${res.maskedDestination}.`);
    } catch (error) {
      showToast(error.message);
    }
  }

  async function confirmContactUpdate(containerId) {
    if (!contactChangePending) return;
    const code = contactChangeOtpWidget?.getValue() || "";
    try {
      const res = await apiPost("/api/account/security/contact-change/verify", {
        ...contactChangePending,
        code
      });
      currentUser = res.user;
      contactChangePending = null;
      if (typeof updateNav === "function") updateNav();
      showToast("Contact details verified and updated.");
      await renderAccountSecurityPanel(containerId);
    } catch (error) {
      showToast(error.message);
    }
  }

  async function revokeSingleSession(sessionId, containerId) {
    try {
      await apiPost("/api/account/security/sessions/revoke", { sessionId });
      showToast("Session revoked.");
      await renderAccountSecurityPanel(containerId);
    } catch (error) {
      showToast(error.message);
    }
  }

  async function revokeAllOthers(containerId) {
    try {
      const res = await apiPost("/api/account/security/sessions/revoke", {});
      showToast(`Signed out ${res.revokedCount || 0} other session(s).`);
      await renderAccountSecurityPanel(containerId);
    } catch (error) {
      showToast(error.message);
    }
  }

  async function saveNotificationPreferences(containerId) {
    try {
      await apiPost("/api/notifications/preferences", {
        inAppEnabled: Boolean($(`${containerId}-pref-inapp`)?.checked),
        emailEnabled: Boolean($(`${containerId}-pref-email`)?.checked),
        smsEnabled: Boolean($(`${containerId}-pref-sms`)?.checked),
        caseUpdates: Boolean($(`${containerId}-pref-updates`)?.checked),
        matchAlerts: Boolean($(`${containerId}-pref-matches`)?.checked)
      });
      showToast("Notification preferences saved.");
    } catch (error) {
      showToast(error.message);
    }
  }

  global.FindHopeAuth = {
    confirmContactUpdate,
    copyDemoOtp,
    initRegistrationAndSecurityHandlers,
    openPoliceRegistration,
    resetApplySpUi,
    resetRegisterFormUi,
    renderAccountSecurityPanel,
    requestContactUpdate,
    revokeAllOthers,
    revokeSingleSession,
    saveNotificationPreferences,
    saveTwoFactor,
    setRegisterRole,
    showPoliceApprovalStatusNotice,
    showTwoFactorChallengeScreen,
    showVerificationScreen
  };
})(window);
