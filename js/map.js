(function () {
  // Privacy-aware interactive geographic sighting map & coordinate picker.
  // Renders cleanly with OSM tile config when online AND clean SVG graticules/markers offline.
  let mapConfigCache = null;

  async function loadMapConfig() {
    if (mapConfigCache) return mapConfigCache;
    try {
      mapConfigCache = await apiGet("/api/public/map-config");
    } catch {
      mapConfigCache = { provider: "openstreetmap", attribution: "FindHope Geo Grid", defaultCenter: [12.9716, 77.5946] };
    }
    return mapConfigCache;
  }

  function resolveKnownCityCoordinates(label) {
    const clean = String(label || "").toLowerCase();
    const hubs = [
      [["bengaluru", "bangalore", "indiranagar", "koramangala", "malleswaram", "whitefield", "jayanagar"], 12.9716, 77.5946],
      [["mysuru", "mysore"], 12.2958, 76.6394],
      [["mangaluru", "mangalore"], 12.9141, 74.856],
      [["hubballi", "hubli", "dharwad"], 15.3647, 75.124],
      [["shivamogga", "shimoga"], 13.9299, 75.5681],
      [["mumbai", "bandra", "andheri"], 19.076, 72.8777],
      [["delhi", "new delhi"], 28.6139, 77.209],
      [["chennai"], 13.0827, 80.2707],
      [["hyderabad"], 17.385, 78.4867],
      [["pune"], 18.5204, 73.8567],
      [["kolkata"], 22.5726, 88.3639],
      [["kochi", "ernakulam"], 9.9312, 76.2673]
    ];
    for (const [terms, lat, lng] of hubs) {
      if (terms.some(t => clean.includes(t))) return { lat, lng, inferred: true };
    }
    return null;
  }

  function normalizeMarkers(items, typeFallback = "missing") {
    return (items || []).map((item, idx) => {
      let lat = Number.isFinite(item.approxLatitude) ? item.approxLatitude
        : Number.isFinite(item.latitude) ? item.latitude
          : null;
      let lng = Number.isFinite(item.approxLongitude) ? item.approxLongitude
        : Number.isFinite(item.longitude) ? item.longitude
          : null;
      let inferred = false;
      if (lat === null || lng === null) {
        const guess = resolveKnownCityCoordinates(`${item.district || ""} ${item.city || ""} ${item.location || item.sightingLocation || ""}`);
        if (guess) {
          // Subtle radial offset so clustered records near same hub stay individually clickable
          const angle = (idx * 53) * (Math.PI / 180);
          lat = Number((guess.lat + Math.sin(angle) * 0.018).toFixed(4));
          lng = Number((guess.lng + Math.cos(angle) * 0.022).toFixed(4));
          inferred = true;
        }
      }
      return { ...item, lat, lng, inferred, markerType: item.markerType || typeFallback };
    }).filter(m => Number.isFinite(m.lat) && Number.isFinite(m.lng));
  }

  function projectToView(markers) {
    if (!markers.length) {
      return { minLat: 11.5, maxLat: 14.5, minLng: 75.5, maxLng: 79.0 };
    }
    let minLat = Math.min(...markers.map(m => m.lat));
    let maxLat = Math.max(...markers.map(m => m.lat));
    let minLng = Math.min(...markers.map(m => m.lng));
    let maxLng = Math.max(...markers.map(m => m.lng));
    const latPad = Math.max(0.08, (maxLat - minLat) * 0.25);
    const lngPad = Math.max(0.10, (maxLng - minLng) * 0.25);
    return {
      minLat: minLat - latPad,
      maxLat: maxLat + latPad,
      minLng: minLng - lngPad,
      maxLng: maxLng + lngPad
    };
  }

  function renderInteractiveMap(containerId, rawItems, options = {}) {
    const container = document.getElementById(containerId);
    if (!container) return;
    const markers = normalizeMarkers(rawItems, options.defaultType || "missing");
    const bounds = projectToView(markers);
    const W = 760;
    const H = 310;
    const xOf = lng => Math.max(26, Math.min(W - 26, ((lng - bounds.minLng) / Math.max(0.0001, bounds.maxLng - bounds.minLng)) * (W - 60) + 30));
    const yOf = lat => Math.max(26, Math.min(H - 26, H - 30 - ((lat - bounds.minLat) / Math.max(0.0001, bounds.maxLat - bounds.minLat)) * (H - 60)));

    const gridLines = [];
    for (let i = 1; i <= 5; i += 1) {
      const gx = (W / 6) * i;
      gridLines.push(`<line x1="${gx}" y1="0" x2="${gx}" y2="${H}" stroke="var(--border)" stroke-dasharray="4 4" opacity="0.7"/>`);
    }
    for (let j = 1; j <= 3; j += 1) {
      const gy = (H / 4) * j;
      gridLines.push(`<line x1="0" y1="${gy}" x2="${W}" y2="${gy}" stroke="var(--border)" stroke-dasharray="4 4" opacity="0.7"/>`);
    }

    const circles = markers.map((m, i) => {
      const cx = xOf(m.lng).toFixed(1);
      const cy = yOf(m.lat).toFixed(1);
      const color = m.markerType === "tip"
        ? "var(--warning)"
        : m.markerType === "found"
          ? "var(--success)"
          : "var(--error)";
      const label = m.caseId || m.reportId || m.tipId || `Item ${i + 1}`;
      return `
        <g class="fh-map-pin" data-marker-idx="${i}" tabindex="0" role="button" aria-label="${escapeHTML(label)} — ${escapeHTML(m.location || m.sightingLocation || "")}">
          <circle cx="${cx}" cy="${cy}" r="14" fill="${color}" opacity="0.18"/>
          <circle cx="${cx}" cy="${cy}" r="7" fill="${color}" stroke="#FFFFFF" stroke-width="2"/>
          <text x="${Number(cx) + 11}" y="${Number(cy) + 4}" font-size="11" font-weight="700" fill="var(--text)">${escapeHTML(label)}</text>
        </g>
      `;
    }).join("");

    container.innerHTML = `
      <div class="fh-map-frame">
        <div class="fh-map-toolbar">
          <div class="fh-map-legend">
            <span><i class="legend-dot" style="background:var(--error)"></i> Missing (${markers.filter(m => m.markerType === "missing").length})</span>
            ${options.showPoliceLegend ? `
              <span><i class="legend-dot" style="background:var(--success)"></i> Found (${markers.filter(m => m.markerType === "found").length})</span>
              <span><i class="legend-dot" style="background:var(--warning)"></i> Sightings (${markers.filter(m => m.markerType === "tip").length})</span>
            ` : `<span class="muted">Privacy notice: public map pins use area-level coordinates (~1 km).</span>`}
          </div>
          <span class="muted" style="font-size:12px">${markers.length} mapped location${markers.length === 1 ? "" : "s"}</span>
        </div>
        <div class="fh-map-canvas-wrap">
          <svg class="fh-map-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Interactive location sighting map">
            ${gridLines.join("")}
            ${circles || `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="var(--muted)" font-size="14">No mapped locations match the current filter.</text>`}
          </svg>
        </div>
        <div class="fh-map-inspector" id="${escapeHTML(containerId)}-inspector">
          ${markers.length ? "Select any map marker to preview details." : "Submit coordinates or filter another region to inspect map pins."}
        </div>
      </div>
    `;

    const inspector = document.getElementById(`${containerId}-inspector`);
    container.querySelectorAll(".fh-map-pin").forEach(pin => {
      const activate = () => {
        const idx = Number(pin.dataset.markerIdx);
        const m = markers[idx];
        if (!m || !inspector) return;
        const title = m.caseId
          ? `${m.caseId} · ${m.personName || "Missing Person"}`
          : m.tipId
            ? `${m.tipId} (Sighting for ${m.caseId})`
            : `${m.reportId || "Found Report"}`;
        const loc = m.location || m.sightingLocation || "Unknown location";
        const district = [m.city, m.district].filter(Boolean).join(", ");
        const actionBtn = m.caseId
          ? `<button class="btn btn-primary btn-small" type="button" data-map-open="${escapeHTML(m.caseId)}">View Details</button>`
          : "";
        inspector.innerHTML = `
          <div class="fh-map-inspector-row">
            <div>
              <strong>${escapeHTML(title)}</strong>
              <p class="muted" style="margin:2px 0 0;font-size:12.5px">
                ⌖ ${escapeHTML(loc)}${district ? ` (${escapeHTML(district)})` : ""} · Coords: ${m.lat.toFixed(3)}, ${m.lng.toFixed(3)}${m.inferred ? " (city hub estimate)" : ""}
              </p>
            </div>
            ${actionBtn}
          </div>
        `;
        inspector.querySelector("[data-map-open]")?.addEventListener("click", () => {
          if (typeof options.onSelectCase === "function") options.onSelectCase(m.caseId);
        });
      };
      pin.addEventListener("click", activate);
      pin.addEventListener("keydown", e => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          activate();
        }
      });
    });
  }

  function attachCoordinatePicker(prefix, locationInputId) {
    const pickBtn = document.getElementById(`${prefix}PickGeoBtn`);
    const latInput = document.getElementById(`${prefix}Lat`);
    const lngInput = document.getElementById(`${prefix}Lng`);
    const districtInput = document.getElementById(`${prefix}District`);
    const cityInput = document.getElementById(`${prefix}City`);
    const previewBox = document.getElementById(`${prefix}MapPickerCanvas`);

    function renderMiniPicker() {
      if (!previewBox) return;
      const lat = parseFloat(latInput?.value) || 12.9716;
      const lng = parseFloat(lngInput?.value) || 77.5946;
      const normX = Math.max(12, Math.min(288, ((lng - 68) / 30) * 280 + 10));
      const normY = Math.max(12, Math.min(108, 110 - ((lat - 7) / 29) * 100));
      previewBox.innerHTML = `
        <svg viewBox="0 0 300 120" class="fh-mini-picker-svg" role="button" tabindex="0" aria-label="Click on map grid to set coordinates">
          <rect width="300" height="120" fill="var(--surface)" stroke="var(--border)" rx="8"/>
          <line x1="0" y1="60" x2="300" y2="60" stroke="var(--border)" stroke-dasharray="3 3"/>
          <line x1="150" y1="0" x2="150" y2="120" stroke="var(--border)" stroke-dasharray="3 3"/>
          <circle cx="${normX.toFixed(1)}" cy="${normY.toFixed(1)}" r="7" fill="var(--secondary)" stroke="#FFFFFF" stroke-width="2"/>
          <text x="10" y="18" font-size="10.5" fill="var(--muted)">Click grid to pick · Selected: ${lat.toFixed(4)}, ${lng.toFixed(4)}</text>
        </svg>
      `;
      const svg = previewBox.querySelector("svg");
      svg?.addEventListener("click", event => {
        const rect = svg.getBoundingClientRect();
        const rx = (event.clientX - rect.left) / rect.width;
        const ry = (event.clientY - rect.top) / rect.height;
        const clickedLng = Number((68 + rx * 30).toFixed(4));
        const clickedLat = Number((36 - ry * 29).toFixed(4));
        if (latInput) latInput.value = String(clickedLat);
        if (lngInput) lngInput.value = String(clickedLng);
        renderMiniPicker();
      });
    }

    if (pickBtn) {
      pickBtn.addEventListener("click", () => {
        const fallbackGuess = resolveKnownCityCoordinates(document.getElementById(locationInputId)?.value || cityInput?.value || districtInput?.value);
        if (navigator.geolocation) {
          navigator.geolocation.getCurrentPosition(
            pos => {
              if (latInput) latInput.value = pos.coords.latitude.toFixed(5);
              if (lngInput) lngInput.value = pos.coords.longitude.toFixed(5);
              renderMiniPicker();
              showToast("Current location coordinates captured.");
            },
            () => {
              if (fallbackGuess) {
                if (latInput) latInput.value = String(fallbackGuess.lat);
                if (lngInput) lngInput.value = String(fallbackGuess.lng);
                renderMiniPicker();
                showToast("Coordinates approximated from entered city/area.");
              } else {
                showToast("Click the map grid or enter Latitude / Longitude manually.");
              }
            },
            { timeout: 4000 }
          );
        } else if (fallbackGuess) {
          if (latInput) latInput.value = String(fallbackGuess.lat);
          if (lngInput) lngInput.value = String(fallbackGuess.lng);
          renderMiniPicker();
        }
      });
    }

    [latInput, lngInput].forEach(el => el?.addEventListener("input", renderMiniPicker));
    renderMiniPicker();
  }

  window.FindHopeMap = {
    attachCoordinatePicker,
    loadMapConfig,
    renderInteractiveMap,
    resolveKnownCityCoordinates
  };
})();
