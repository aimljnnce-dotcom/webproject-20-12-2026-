(function initFindHopePickers() {
  const MONTH_NAMES = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];
  const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

  let activePopover = null;
  let activeInput = null;
  let clockState = {
    hour12: 12,
    minute: 0,
    period: "AM",
    mode: "hour"
  };
  let calendarState = {
    year: new Date().getFullYear(),
    month: new Date().getMonth()
  };

  function pad2(num) {
    return String(num).padStart(2, "0");
  }

  function formatIsoDate(year, monthIndex, day) {
    return `${year}-${pad2(monthIndex + 1)}-${pad2(day)}`;
  }

  function parseIsoDate(value) {
    const match = String(value || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    const check = new Date(Date.UTC(year, month, day));
    if (
      Number.isNaN(check.getTime()) ||
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month ||
      check.getUTCDate() !== day
    ) {
      return null;
    }
    return { year, month, day };
  }

  function parseTime24(value) {
    const match = String(value || "").trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
    if (!match) return null;
    const h24 = Number(match[1]);
    const minute = Number(match[2]);
    const period = h24 >= 12 ? "PM" : "AM";
    const hour12 = h24 % 12 === 0 ? 12 : h24 % 12;
    return { h24, hour12, minute, period };
  }

  function toTime24(hour12, minute, period) {
    let h24 = hour12 % 12;
    if (period === "PM") h24 += 12;
    return `${pad2(h24)}:${pad2(minute)}`;
  }

  function setInputValue(input, nextValue) {
    input.value = nextValue;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function ensurePopover() {
    if (activePopover) return activePopover;
    const el = document.createElement("div");
    el.id = "fhPickerPopover";
    el.className = "picker-popover hidden";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "false");
    document.body.appendChild(el);
    activePopover = el;
    return el;
  }

  function positionPopover(anchorEl) {
    const pop = ensurePopover();
    const rect = anchorEl.getBoundingClientRect();
    const margin = 8;
    const popWidth = pop.offsetWidth || 300;
    const popHeight = pop.offsetHeight || 340;
    let left = rect.left;
    let top = rect.bottom + margin;

    if (left + popWidth > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - popWidth - margin);
    }
    if (left < margin) left = margin;

    if (top + popHeight > window.innerHeight - margin) {
      const aboveTop = rect.top - popHeight - margin;
      top = aboveTop >= margin ? aboveTop : Math.max(margin, window.innerHeight - popHeight - margin);
    }

    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function closePicker() {
    if (activePopover) {
      activePopover.classList.add("hidden");
      activePopover.innerHTML = "";
    }
    activeInput = null;
  }

  function renderCalendar() {
    if (!activeInput) return;
    const pop = ensurePopover();
    const { year, month } = calendarState;
    const selected = parseIsoDate(activeInput.value);
    const today = new Date();
    const todayStr = formatIsoDate(today.getFullYear(), today.getMonth(), today.getDate());

    const firstWeekday = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const prevMonthDays = new Date(year, month, 0).getDate();

    const yearOptions = [];
    for (let y = today.getFullYear() + 1; y >= 1940; y -= 1) {
      yearOptions.push(`<option value="${y}" ${y === year ? "selected" : ""}>${y}</option>`);
    }

    const cells = [];
    for (let i = firstWeekday - 1; i >= 0; i -= 1) {
      const d = prevMonthDays - i;
      cells.push(`<button type="button" class="cal-day other-month" data-cal-nav="-1" data-day="${d}">${d}</button>`);
    }
    for (let d = 1; d <= daysInMonth; d += 1) {
      const iso = formatIsoDate(year, month, d);
      const isSelected = selected && selected.year === year && selected.month === month && selected.day === d;
      const isToday = iso === todayStr;
      cells.push(
        `<button type="button" class="cal-day${isSelected ? " selected" : ""}${isToday ? " today" : ""}" data-iso="${iso}">${d}</button>`
      );
    }
    const trailing = (7 - (cells.length % 7)) % 7;
    for (let d = 1; d <= trailing; d += 1) {
      cells.push(`<button type="button" class="cal-day other-month" data-cal-nav="1" data-day="${d}">${d}</button>`);
    }

    pop.innerHTML = `
      <div class="picker-head">
        <button type="button" class="picker-nav-btn" data-cal-step="-1" aria-label="Previous month">‹</button>
        <div class="picker-selects">
          <select id="fhCalMonth" aria-label="Select month">
            ${MONTH_NAMES.map((name, idx) => `<option value="${idx}" ${idx === month ? "selected" : ""}>${name}</option>`).join("")}
          </select>
          <select id="fhCalYear" aria-label="Select year">
            ${yearOptions.join("")}
          </select>
        </div>
        <button type="button" class="picker-nav-btn" data-cal-step="1" aria-label="Next month">›</button>
      </div>
      <div class="cal-weekdays">${WEEKDAYS.map(day => `<span>${day}</span>`).join("")}</div>
      <div class="cal-grid">${cells.join("")}</div>
      <div class="picker-foot">
        <button type="button" class="btn btn-outline btn-small" data-cal-action="today">Today</button>
        <div style="display:flex;gap:6px">
          ${activeInput.required ? "" : '<button type="button" class="btn btn-outline btn-small" data-cal-action="clear">Clear</button>'}
          <button type="button" class="btn btn-outline btn-small" data-cal-action="close">Close</button>
        </div>
      </div>
    `;

    pop.querySelector("#fhCalMonth").addEventListener("change", event => {
      calendarState.month = Number(event.target.value);
      renderCalendar();
    });
    pop.querySelector("#fhCalYear").addEventListener("change", event => {
      calendarState.year = Number(event.target.value);
      renderCalendar();
    });
    pop.querySelectorAll("[data-cal-step]").forEach(btn => {
      btn.addEventListener("click", () => {
        const delta = Number(btn.dataset.calStep);
        const next = new Date(calendarState.year, calendarState.month + delta, 1);
        calendarState.year = next.getFullYear();
        calendarState.month = next.getMonth();
        renderCalendar();
      });
    });
    pop.querySelectorAll("[data-iso]").forEach(btn => {
      btn.addEventListener("click", () => {
        setInputValue(activeInput, btn.dataset.iso);
        closePicker();
      });
    });
    pop.querySelectorAll("[data-cal-nav]").forEach(btn => {
      btn.addEventListener("click", () => {
        const delta = Number(btn.dataset.calNav);
        const next = new Date(calendarState.year, calendarState.month + delta, Number(btn.dataset.day));
        const iso = formatIsoDate(next.getFullYear(), next.getMonth(), next.getDate());
        setInputValue(activeInput, iso);
        closePicker();
      });
    });
    pop.querySelectorAll("[data-cal-action]").forEach(btn => {
      btn.addEventListener("click", () => {
        const action = btn.dataset.calAction;
        if (action === "today") {
          setInputValue(activeInput, todayStr);
          closePicker();
        } else if (action === "clear") {
          setInputValue(activeInput, "");
          closePicker();
        } else {
          closePicker();
        }
      });
    });

    positionPopover(activeInput.closest(".picker-field") || activeInput);
  }

  function renderClock() {
    if (!activeInput) return;
    const pop = ensurePopover();
    const { hour12, minute, period, mode } = clockState;

    const dialItems = mode === "hour"
      ? Array.from({ length: 12 }, (_, idx) => {
          const val = idx === 0 ? 12 : idx;
          return { label: String(val), value: val, angleDeg: idx * 30 };
        })
      : Array.from({ length: 12 }, (_, idx) => {
          const val = idx * 5;
          return { label: pad2(val), value: val, angleDeg: idx * 30 };
        });

    const activeAngle = mode === "hour" ? (hour12 % 12) * 30 : minute * 6;
    const rad = ((activeAngle - 90) * Math.PI) / 180;
    const handX = 110 + 76 * Math.cos(rad);
    const handY = 110 + 76 * Math.sin(rad);

    const dialButtons = dialItems.map(item => {
      const r = ((item.angleDeg - 90) * Math.PI) / 180;
      const x = 110 + 82 * Math.cos(r);
      const y = 110 + 82 * Math.sin(r);
      const isSelected = mode === "hour" ? item.value === hour12 : item.value === minute;
      return `<button type="button" class="clock-num${isSelected ? " selected" : ""}" style="left:${x.toFixed(1)}px;top:${y.toFixed(1)}px" data-clock-val="${item.value}">${item.label}</button>`;
    }).join("");

    pop.innerHTML = `
      <div class="clock-header">
        <div class="clock-readout">
          <button type="button" class="clock-unit${mode === "hour" ? " active" : ""}" data-clock-mode="hour">${pad2(hour12)}</button>
          <span class="clock-colon">:</span>
          <button type="button" class="clock-unit${mode === "minute" ? " active" : ""}" data-clock-mode="minute">${pad2(minute)}</button>
        </div>
        <div class="clock-ampm">
          <button type="button" class="ampm-btn${period === "AM" ? " active" : ""}" data-clock-period="AM">AM</button>
          <button type="button" class="ampm-btn${period === "PM" ? " active" : ""}" data-clock-period="PM">PM</button>
        </div>
      </div>
      <div class="clock-hint">${mode === "hour" ? "Select hour on clock face" : "Select or click any minute on clock face"}</div>
      <div class="clock-dial" id="fhClockDial">
        <svg class="clock-hand-svg" viewBox="0 0 220 220" aria-hidden="true">
          <circle cx="110" cy="110" r="102" fill="none" stroke="var(--border)" stroke-width="1"/>
          <line x1="110" y1="110" x2="${handX.toFixed(1)}" y2="${handY.toFixed(1)}" stroke="var(--secondary)" stroke-width="2.5" stroke-linecap="round"/>
          <circle cx="${handX.toFixed(1)}" cy="${handY.toFixed(1)}" r="15" fill="var(--secondary-soft)" stroke="var(--secondary)" stroke-width="1.5"/>
          <circle cx="110" cy="110" r="4.5" fill="var(--secondary)"/>
        </svg>
        ${dialButtons}
      </div>
      <div class="picker-foot">
        <button type="button" class="btn btn-outline btn-small" data-clock-action="now">Now</button>
        <div style="display:flex;gap:6px">
          ${activeInput.required ? "" : '<button type="button" class="btn btn-outline btn-small" data-clock-action="clear">Clear</button>'}
          <button type="button" class="btn btn-primary btn-small" data-clock-action="apply">Apply (${toTime24(hour12, minute, period)})</button>
        </div>
      </div>
    `;

    pop.querySelectorAll("[data-clock-mode]").forEach(btn => {
      btn.addEventListener("click", () => {
        clockState.mode = btn.dataset.clockMode;
        renderClock();
      });
    });

    pop.querySelectorAll("[data-clock-period]").forEach(btn => {
      btn.addEventListener("click", () => {
        clockState.period = btn.dataset.clockPeriod;
        setInputValue(activeInput, toTime24(clockState.hour12, clockState.minute, clockState.period));
        renderClock();
      });
    });

    pop.querySelectorAll("[data-clock-val]").forEach(btn => {
      btn.addEventListener("click", event => {
        event.stopPropagation();
        const val = Number(btn.dataset.clockVal);
        if (clockState.mode === "hour") {
          clockState.hour12 = val;
          clockState.mode = "minute";
          setInputValue(activeInput, toTime24(clockState.hour12, clockState.minute, clockState.period));
          renderClock();
        } else {
          clockState.minute = val;
          setInputValue(activeInput, toTime24(clockState.hour12, clockState.minute, clockState.period));
          renderClock();
        }
      });
    });

    const dial = pop.querySelector("#fhClockDial");
    dial.addEventListener("click", event => {
      if (event.target.closest("[data-clock-val]")) return;
      const rect = dial.getBoundingClientRect();
      const dx = event.clientX - (rect.left + rect.width / 2);
      const dy = event.clientY - (rect.top + rect.height / 2);
      let angle = Math.atan2(dy, dx) * (180 / Math.PI) + 90;
      if (angle < 0) angle += 360;
      if (clockState.mode === "hour") {
        let hour = Math.round(angle / 30) % 12;
        clockState.hour12 = hour === 0 ? 12 : hour;
        clockState.mode = "minute";
      } else {
        clockState.minute = Math.round(angle / 6) % 60;
      }
      setInputValue(activeInput, toTime24(clockState.hour12, clockState.minute, clockState.period));
      renderClock();
    });

    pop.querySelectorAll("[data-clock-action]").forEach(btn => {
      btn.addEventListener("click", () => {
        const action = btn.dataset.clockAction;
        if (action === "now") {
          const now = new Date();
          const h24 = now.getHours();
          clockState.period = h24 >= 12 ? "PM" : "AM";
          clockState.hour12 = h24 % 12 === 0 ? 12 : h24 % 12;
          clockState.minute = now.getMinutes();
          setInputValue(activeInput, toTime24(clockState.hour12, clockState.minute, clockState.period));
          closePicker();
        } else if (action === "clear") {
          setInputValue(activeInput, "");
          closePicker();
        } else {
          setInputValue(activeInput, toTime24(clockState.hour12, clockState.minute, clockState.period));
          closePicker();
        }
      });
    });

    positionPopover(activeInput.closest(".picker-field") || activeInput);
  }

  function openDatePicker(input) {
    activeInput = input;
    const parsed = parseIsoDate(input.value);
    const now = new Date();
    calendarState.year = parsed ? parsed.year : now.getFullYear();
    calendarState.month = parsed ? parsed.month : now.getMonth();
    const pop = ensurePopover();
    pop.classList.remove("hidden");
    renderCalendar();
  }

  function openTimePicker(input) {
    activeInput = input;
    const parsed = parseTime24(input.value);
    if (parsed) {
      clockState.hour12 = parsed.hour12;
      clockState.minute = parsed.minute;
      clockState.period = parsed.period;
    } else {
      const now = new Date();
      const h24 = now.getHours();
      clockState.period = h24 >= 12 ? "PM" : "AM";
      clockState.hour12 = h24 % 12 === 0 ? 12 : h24 % 12;
      clockState.minute = now.getMinutes();
    }
    clockState.mode = "hour";
    const pop = ensurePopover();
    pop.classList.remove("hidden");
    renderClock();
  }

  function attachPickers() {
    document.querySelectorAll("input[data-picker]").forEach(input => {
      if (input.dataset.pickerBound === "1") return;
      input.dataset.pickerBound = "1";
      const kind = input.dataset.picker;
      const openFn = () => (kind === "date" ? openDatePicker(input) : openTimePicker(input));
      input.addEventListener("click", openFn);
      const trigger = input.parentElement?.querySelector(".picker-trigger");
      if (trigger) trigger.addEventListener("click", openFn);
    });
  }

  document.addEventListener("mousedown", event => {
    if (!activePopover || activePopover.classList.contains("hidden")) return;
    if (activePopover.contains(event.target)) return;
    if (activeInput && (activeInput === event.target || event.target.closest(".picker-field")?.contains(activeInput))) return;
    closePicker();
  });

  document.addEventListener("keydown", event => {
    if (event.key === "Escape") closePicker();
  });

  window.addEventListener("resize", () => {
    if (activeInput && activePopover && !activePopover.classList.contains("hidden")) {
      positionPopover(activeInput.closest(".picker-field") || activeInput);
    }
  });

  window.closeDateTimePicker = closePicker;
  window.refreshDateTimePickers = attachPickers;
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", attachPickers);
  } else {
    attachPickers();
  }
})();
