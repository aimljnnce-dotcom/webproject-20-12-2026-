(function (global) {
  const POLICE_ID_DEFAULT_RE = /^[A-Z]{2,6}-[A-Z0-9]{2,10}(?:-[A-Z0-9]{1,8})?$/;

  function normalizeEmailInput(value) {
    return typeof value === "string" ? value.trim().toLowerCase() : "";
  }

  function isValidEmailFormat(value) {
    if (typeof value !== "string") return false;
    const email = value.trim().toLowerCase();
    if (!email || email.length > 254 || /\s/.test(email) || email.includes("..")) return false;
    const parts = email.split("@");
    if (parts.length !== 2) return false;
    const [local, domain] = parts;
    if (!local || local.length > 64 || local.startsWith(".") || local.endsWith(".")) return false;
    if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)) return false;
    if (!domain || domain.length > 253 || domain.startsWith(".") || domain.endsWith(".") || !domain.includes(".")) return false;
    const labels = domain.split(".");
    if (labels.some(label => !label || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false;
    return /^[a-z]{2,24}$/.test(labels[labels.length - 1]);
  }

  function normalizeIndianMobileInput(value) {
    if (typeof value !== "string") return "";
    const compact = value.trim().replace(/[\s()-]/g, "");
    const match = compact.match(/^(?:\+?91)?([6-9]\d{9})$/);
    return match ? `+91${match[1]}` : compact;
  }

  function isValidIndianMobileFormat(value) {
    return /^\+91[6-9]\d{9}$/.test(normalizeIndianMobileInput(value));
  }

  function scorePasswordStrength(password) {
    const val = typeof password === "string" ? password : "";
    const checks = {
      length: val.length >= 8 && val.length <= 128,
      upper: /[A-Z]/.test(val),
      lower: /[a-z]/.test(val),
      digit: /[0-9]/.test(val),
      special: /[^A-Za-z0-9\s]/.test(val)
    };
    const score = Object.values(checks).filter(Boolean).length;
    const label = (score === 5 && val.length >= 10)
      ? "Strong"
      : (checks.length && score >= 4)
        ? "Medium"
        : "Weak";
    return { score, label, checks };
  }

  function isStrongPassword(password) {
    const { score } = scorePasswordStrength(password);
    return score === 5;
  }

  function isValidPoliceIdFormat(value) {
    const clean = typeof value === "string" ? value.trim().toUpperCase() : "";
    return clean.length >= 4 && clean.length <= 32 && POLICE_ID_DEFAULT_RE.test(clean);
  }

  function setFieldStatus(inputEl, feedbackEl, state, message) {
    if (inputEl) {
      inputEl.classList.toggle("fh-input-valid", state === "valid");
      inputEl.classList.toggle("fh-input-invalid", state === "invalid");
    }
    if (feedbackEl) {
      feedbackEl.textContent = message || "";
      feedbackEl.classList.remove("valid", "invalid", "muted");
      if (state === "valid") feedbackEl.classList.add("valid");
      else if (state === "invalid") feedbackEl.classList.add("invalid");
      else feedbackEl.classList.add("muted");
    }
  }

  function bindLiveFieldValidator(inputEl, feedbackEl, validatorFn, idleHelperText = "") {
    if (!inputEl) return () => true;
    const evaluate = (showEmptyError = false) => {
      const raw = inputEl.value;
      if (!raw.trim() && !showEmptyError) {
        setFieldStatus(inputEl, feedbackEl, "idle", idleHelperText);
        return false;
      }
      const res = validatorFn(raw);
      setFieldStatus(inputEl, feedbackEl, res.valid ? "valid" : "invalid", res.valid ? `✓ ${res.message}` : `✕ ${res.message}`);
      return res.valid;
    };
    inputEl.addEventListener("input", () => evaluate(false));
    inputEl.addEventListener("blur", () => evaluate(true));
    return () => evaluate(true);
  }

  function renderPasswordMeter(password, meterEl) {
    if (!meterEl) return;
    if (!password) {
      meterEl.innerHTML = '<div class="pwd-meter-bar"><span></span></div><small class="muted">Use 8+ characters with uppercase, lowercase, number, and special character.</small>';
      meterEl.dataset.strength = "";
      return;
    }
    const { label, checks } = scorePasswordStrength(password);
    const tier = label.toLowerCase();
    const pills = [
      ["8+ chars", checks.length],
      ["A-Z", checks.upper],
      ["a-z", checks.lower],
      ["0-9", checks.digit],
      ["Special", checks.special]
    ].map(([text, ok]) => `<span class="pwd-rule ${ok ? "met" : ""}">${ok ? "✓" : "○"} ${text}</span>`).join("");

    meterEl.dataset.strength = tier;
    meterEl.innerHTML = `
      <div class="pwd-meter-head">
        <div class="pwd-meter-bar ${tier}"><span></span></div>
        <strong class="pwd-strength-label ${tier}">${label}</strong>
      </div>
      <div class="pwd-rules-row">${pills}</div>
    `;
  }

  function mountOtpBoxes(containerId, { onChange, onComplete } = {}) {
    const container = document.getElementById(containerId);
    if (!container) return null;
    container.classList.add("otp-boxes-row");
    container.innerHTML = "";
    const inputs = [];
    for (let i = 0; i < 6; i += 1) {
      const box = document.createElement("input");
      box.type = "text";
      box.inputMode = "numeric";
      box.maxLength = 1;
      box.autocomplete = i === 0 ? "one-time-code" : "off";
      box.className = "otp-digit-box";
      box.setAttribute("aria-label", `OTP digit ${i + 1} of 6`);
      container.appendChild(box);
      inputs.push(box);

      box.addEventListener("input", event => {
        const digits = String(event.target.value || "").replace(/\D/g, "");
        if (digits.length > 1) {
          for (let j = 0; j < 6; j += 1) {
            inputs[j].value = digits[j] || "";
          }
          const focusIdx = Math.min(digits.length, 5);
          inputs[focusIdx].focus();
        } else {
          event.target.value = digits;
          if (digits && i < 5) inputs[i + 1].focus();
        }
        const full = inputs.map(x => x.value).join("");
        onChange?.(full);
        if (full.length === 6) onComplete?.(full);
      });

      box.addEventListener("keydown", event => {
        if (event.key === "Backspace" && !box.value && i > 0) {
          inputs[i - 1].value = "";
          inputs[i - 1].focus();
          onChange?.(inputs.map(x => x.value).join(""));
        } else if (event.key === "ArrowLeft" && i > 0) {
          event.preventDefault();
          inputs[i - 1].focus();
        } else if (event.key === "ArrowRight" && i < 5) {
          event.preventDefault();
          inputs[i + 1].focus();
        }
      });

      box.addEventListener("paste", event => {
        const text = (event.clipboardData || window.clipboardData)?.getData("text") || "";
        const digits = text.replace(/\D/g, "").slice(0, 6);
        if (!digits) return;
        event.preventDefault();
        for (let j = 0; j < 6; j += 1) {
          inputs[j].value = digits[j] || "";
        }
        inputs[Math.min(digits.length, 5)].focus();
        onChange?.(digits);
        if (digits.length === 6) onComplete?.(digits);
      });
    }

    return {
      getValue: () => inputs.map(x => x.value).join(""),
      clear: () => {
        inputs.forEach(x => { x.value = ""; });
        inputs[0]?.focus();
        onChange?.("");
      },
      focus: () => inputs[0]?.focus()
    };
  }

  global.FindHopeValidation = {
    bindLiveFieldValidator,
    isStrongPassword,
    isValidEmailFormat,
    isValidIndianMobileFormat,
    isValidPoliceIdFormat,
    mountOtpBoxes,
    normalizeEmailInput,
    normalizeIndianMobileInput,
    renderPasswordMeter,
    scorePasswordStrength,
    setFieldStatus
  };
})(window);
