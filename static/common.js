/* =====================================================================
   common.js: small helpers shared by the customer page (app.js)
   and the owner dashboard (owner.js). Load it BEFORE them.

   It only defines things. It never touches a page on its own.
   ===================================================================== */

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// 5 -> "05"
function pad(n) { return String(n).padStart(2, "0"); }

// Date object -> "YYYY-MM-DD" using the visitor's own calendar day
// (toISOString() would use UTC and can show the wrong day late at night).
function dateToStr(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }

// "YYYY-MM-DD HH:MM" (what the server sends) -> Date object
function toDate(text) {
  const [day, time] = text.split(" ");
  const [y, m, d] = day.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  return new Date(y, m - 1, d, hh, mm);
}

// Date -> "Mon 7 Dec"
function prettyDate(d) { return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`; }

// "2026-12-07 10:00" -> "Mon 7 Dec, 10:00"
function prettyDateTime(text) {
  const d = toDate(text);
  return `${prettyDate(d)}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Build an element in one line. We always use textContent (never innerHTML),
// so text from the server can't inject code into the page.
function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

// Show a message in a <p class="msg"> element. kind is "", "ok" or "error".
function setMsg(id, text, kind = "") {
  const node = document.getElementById(id);
  node.textContent = text;
  node.className = "msg " + kind;
}

// Read the server's error text, if it sent a simple one ("Outside working hours")
async function readDetail(res) {
  try {
    const data = await res.json();
    return typeof data.detail === "string" ? data.detail : "";
  } catch (e) {
    return "";
  }
}

// Forget the saved login (the token, the role and the name)
function clearLogin() {
  ["token", "role", "name"].forEach((key) => localStorage.removeItem(key));
}

// fetch() that adds the login token. If the server answers 401 while we had a token,
// the token has expired (they last one hour). Each page defines its own
// onSessionExpired() to decide what happens next.
async function api(url, options = {}) {
  const token = localStorage.getItem("token");
  const headers = { ...(options.headers || {}) };
  if (token) headers["Authorization"] = "Bearer " + token;
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401 && token && typeof onSessionExpired === "function") {
    onSessionExpired();
  }
  return res;
}

// Send JSON with a logged-in request: sendJson("PUT", "/services/3", {...})
function sendJson(method, url, body) {
  return api(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}