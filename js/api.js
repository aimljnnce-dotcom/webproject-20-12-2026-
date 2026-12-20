const CASE_STATUSES = [
  "Report Submitted",
  "Under Verification",
  "FIR Registered",
  "Investigation Started",
  "Person Found",
  "Case Closed"
];

const FOUND_STATUSES = [
  "Found information",
  "Under review",
  "Referred to police",
  "Matched to case",
  "Resolved"
];

const TIP_STATUSES = [
  "New",
  "Reviewed",
  "Follow-up Required",
  "Dismissed"
];

let currentUser = null;
let loginRole = "citizen";
let policeTab = "missing";
let pendingPage = "";
let searchRequest = 0;
let unreadNotificationsCount = 0;

function isSpUser(user = currentUser) {
  return Boolean(user && user.role === "sp");
}

function isLawEnforcementUser(user = currentUser) {
  return Boolean(user && (user.role === "police" || user.role === "sp"));
}

const $ = id => document.getElementById(id);

const escapeHTML = value => String(value ?? "").replace(/[&<>"']/g, character => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;"
}[character]));

function safePhotoSrc(value) {
  if (typeof value !== "string") return "";
  return /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(value) ? value : "";
}

function showToast(message) {
  const toast = $("toast");
  toast.textContent = message;
  toast.classList.add("show");
  setTimeout(() => toast.classList.remove("show"), 3600);
}

function formatDateTime(value) {
  if (!value) return "Time unavailable";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function statusBadge(status) {
  const className = `status-${String(status || "").toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  return `<span class="status-badge ${className}">${escapeHTML(status || "Unknown")}</span>`;
}

function setButtonBusy(button, busy, busyLabel = "Saving...") {
  if (!button) return;
  if (busy) {
    button.dataset.originalText = button.textContent;
    button.disabled = true;
    button.textContent = busyLabel;
  } else {
    button.disabled = false;
    if (button.dataset.originalText) {
      button.textContent = button.dataset.originalText;
      delete button.dataset.originalText;
    }
  }
}

async function requestApi(url, method, payload) {
  let response;
  try {
    response = await fetch(url, {
      method,
      credentials: "same-origin",
      headers: payload === undefined ? {} : { "Content-Type": "application/json" },
      body: payload === undefined ? undefined : JSON.stringify(payload)
    });
  } catch {
    throw new Error("Cannot connect to FindHope. Start it with `npm start` and open http://localhost:3000.");
  }
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error("The FindHope server returned an invalid response.");
  }
  if (!response.ok) {
    const error = new Error(result.error || "The request could not be completed.");
    error.status = response.status;
    error.data = result;
    throw error;
  }
  return result;
}

const apiGet = url => requestApi(url, "GET");
const apiPost = (url, payload = {}) => requestApi(url, "POST", payload);

function previewFile(inputId, previewId) {
  const input = $(inputId);
  if (!input) return;
  input.addEventListener("change", event => {
    const file = event.target.files[0];
    const image = $(previewId);
    if (!file) {
      image.classList.add("hidden");
      image.removeAttribute("src");
      return;
    }
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      showToast("Choose a JPEG, PNG, or WebP image.");
      event.target.value = "";
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      showToast("Please choose an image smaller than 2 MB.");
      event.target.value = "";
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      image.src = reader.result;
      image.classList.remove("hidden");
    };
    reader.onerror = () => showToast("The selected image could not be read.");
    reader.readAsDataURL(file);
  });
}
