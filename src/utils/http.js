const COOKIE_NAME = "findhope_session";

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 5 * 1024 * 1024) throw httpError(413, "Request body is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw httpError(400, "Request body must be valid JSON.");
  }
}

function setSessionCookie(response, token, ttlMs) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  response.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(ttlMs / 1000)}${secure}`
  );
}

function clearSessionCookie(response) {
  response.setHeader("Set-Cookie", `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
}

function getCookie(request, name) {
  const prefix = `${name}=`;
  const cookie = (request.headers.cookie || "")
    .split(";")
    .map(value => value.trim())
    .find(value => value.startsWith(prefix));
  return cookie ? cookie.slice(prefix.length) : "";
}

function enforceSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return;
  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    throw httpError(403, "Request origin is not allowed.");
  }
  if (parsedOrigin.host.toLowerCase() !== (request.headers.host || "").toLowerCase()) {
    throw httpError(403, "Request origin is not allowed.");
  }
}

module.exports = {
  COOKIE_NAME,
  clearSessionCookie,
  enforceSameOrigin,
  getCookie,
  httpError,
  readJson,
  sendJson,
  setSessionCookie
};
