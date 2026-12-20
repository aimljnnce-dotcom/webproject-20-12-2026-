function openModal(id) {
  const modal = $(id);
  if (modal) modal.classList.remove("hidden");
}

function closeModal(id) {
  window.closeDateTimePicker?.();
  const modal = $(id);
  if (modal) modal.classList.add("hidden");
}

function openMissingPoster(caseRecord) {
  if (!caseRecord) return;
  const photo = safePhotoSrc(caseRecord.photo);
  const facts = [
    ["Age", caseRecord.age !== null && caseRecord.age !== undefined ? `${caseRecord.age} years` : "Not known"],
    ["Gender", caseRecord.gender || "Not specified"],
    ["Height", caseRecord.height ? `${caseRecord.height} cm` : "Not provided"],
    ["Build", caseRecord.build || "Not provided"],
    ["Last Seen Date", [caseRecord.lastSeenDate, caseRecord.lastSeenTime].filter(Boolean).join(" ") || "Not provided"],
    ["Last Seen Location", caseRecord.location || "Not provided"],
    ["Clothing Worn", caseRecord.clothing || "Not provided"],
    ["Identification Marks", caseRecord.identificationMarks || "None noted"],
    ["Languages Spoken", caseRecord.languages || "Not provided"],
    ["Case Status", caseRecord.currentStatus || "Under Verification"]
  ];

  $("posterPrintable").innerHTML = `
    <div class="poster-sheet">
      <div class="poster-banner">
        <small>POLICE-VERIFIED COMMUNITY ALERT</small>
        <h2>MISSING PERSON</h2>
      </div>
      <div class="poster-body">
        ${photo
          ? `<img class="poster-photo" src="${photo}" alt="Missing person photograph">`
          : '<div class="poster-photo" style="display:grid;place-items:center;color:#64748B;font-weight:700">No Photo</div>'}
        <div class="poster-meta">
          <h3>${escapeHTML(caseRecord.personName || "Name not provided")}</h3>
          <p class="poster-case-id">Case ID: ${escapeHTML(caseRecord.caseId)}${caseRecord.assignedStation ? ` · ${escapeHTML(caseRecord.assignedStation)}` : ""}</p>
          <div class="poster-facts">
            ${facts.map(([label, value]) => `<div><small>${escapeHTML(label)}</small><strong>${escapeHTML(value)}</strong></div>`).join("")}
          </div>
        </div>
      </div>
      <div class="poster-footer">
        <strong>Have you seen this person?</strong><br>
        Do not approach or intervene if someone may be at risk. Contact local police or emergency services (112) immediately and reference <strong>Case ID ${escapeHTML(caseRecord.caseId)}</strong>.
      </div>
    </div>
  `;
  openModal("posterModal");
}

function printMissingPoster() {
  window.print();
}

document.addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  const picker = document.getElementById("fhPickerPopover");
  if (picker && !picker.classList.contains("hidden")) {
    window.closeDateTimePicker?.();
    return;
  }
  for (const id of ["posterModal", "tipModal", "linkFoundModal", "closeCaseModal"]) {
    const modal = $(id);
    if (modal && !modal.classList.contains("hidden")) closeModal(id);
  }
});

for (const id of ["posterModal", "tipModal", "linkFoundModal", "closeCaseModal"]) {
  const modal = $(id);
  if (modal) {
    modal.addEventListener("click", event => {
      if (event.target === modal) closeModal(id);
    });
  }
}
