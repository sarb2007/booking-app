/* =====================================================================
   app.js: everything the browser does on the customer page.

   1.  State: what the page remembers
   2.  Small helpers (dates, messages, building elements)
   3.  Talking to the server (api) and the logged-in state (updateView)
   4.  Log in / sign up pop-up
   5.  Services
   6.  Day chips and the time grid
   7.  Confirming a booking
   8.  My bookings and cancelling
   9.  Owner tools (rebuilt as a dashboard in a later step)
   10. Start-up

   Security reminder: this page only decides what to SHOW.
   The server (main.py) is the one that enforces every rule.
   ===================================================================== */


/* ---------- 1. State ---------- */
let selectedService = null;      // id of the service the visitor tapped
let selectedDate = null;         // "YYYY-MM-DD" of the chosen day
let selectedSlot = null;         // "YYYY-MM-DD HH:MM" of the chosen time (customers only)
let slotsRequest = 0;            // counts slot requests so a slow old answer can't overwrite a newer one
const servicesById = new Map();  // id -> service, so the confirm bar can show name and price


/* ---------- 2. Small helpers ---------- */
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

// Smooth scroll, unless the visitor's device asks for less motion
function scrollToId(id) {
  const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  document.getElementById(id).scrollIntoView({ behavior: calm ? "auto" : "smooth" });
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

// Only logged-in CUSTOMERS can book. Owners and visitors just look.
function canBook() {
  return !!localStorage.getItem("token") && localStorage.getItem("role") === "customer";
}


/* ---------- 3. Talking to the server and the logged-in state ---------- */

// fetch() that adds the login token. If the server says 401 while we had a token,
// the token has expired (they last one hour), so we clear it and ask for a new login.
async function api(url, options = {}) {
  const token = localStorage.getItem("token");
  const headers = { ...(options.headers || {}) };
  if (token) headers["Authorization"] = "Bearer " + token;
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401 && token) {
    clearSession();
    openAuth("login", "Your session expired. Please log in again.");
  }
  return res;
}

// Show or hide things depending on who is looking.
// Call this whenever someone logs in or out.
function updateView() {
  const token = localStorage.getItem("token");
  const role = localStorage.getItem("role");
  const name = localStorage.getItem("name") || "";

  document.getElementById("nav-out").hidden = !!token;
  document.getElementById("nav-in").hidden = !token;
  document.getElementById("hello").textContent = name ? "Hi, " + name : "Hi";

  // "Choose" and "pick" wording only for people who can actually book
  document.getElementById("hero-btn").textContent = canBook() ? "Book now" : "See availability";
  document.getElementById("services-title").textContent = canBook() ? "Choose a service" : "Our services";
  document.getElementById("slots-title").textContent = canBook() ? "Pick a day and time" : "Availability";

  document.getElementById("login-hint").hidden = !!token;                 // "Log in to book" only for visitors
  document.getElementById("owner-tools").hidden = !token || role !== "owner";
  document.getElementById("bookings-card").hidden = !token;               // My bookings only when logged in
  document.getElementById("bookings-title").textContent = role === "owner" ? "Bookings" : "My bookings";
}

// Forget the login (used by Log out and when a token expires)
function clearSession() {
  ["token", "role", "name"].forEach((key) => localStorage.removeItem(key));
  clearSelection();
  setMsg("book-msg", "");
  document.getElementById("bookings").replaceChildren();
  updateView();
  loadSlots();   // redraw the times as look-only
}

function logout() { clearSession(); }


/* ---------- 4. Log in / sign up pop-up ---------- */

// Open the pop-up on "login" or "signup". An optional notice shows as an error line.
function openAuth(mode, notice = "") {
  const dialog = document.getElementById("auth");
  setAuthMode(mode);
  setMsg("auth-msg", notice, notice ? "error" : "");
  if (!dialog.open) dialog.showModal();
}

// Show the log in form or the sign up form
function setAuthMode(mode) {
  const isLogin = mode === "login";
  document.getElementById("login-form").hidden = !isLogin;
  document.getElementById("signup-form").hidden = isLogin;
  document.getElementById("auth-title").textContent = isLogin ? "Log in" : "Create an account";
}

// The "Create an account" / "Log in" links inside the pop-up
function switchAuth(mode) {
  setAuthMode(mode);
  setMsg("auth-msg", "");
}

// Send the email and password. Returns "" on success, or an error message to show.
async function doLogin(email, password) {
  let res;
  try {
    res = await fetch("/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
  } catch (e) {
    return "Network problem. Please try again.";
  }
  if (res.status === 401) return "Invalid email or password.";
  if (!res.ok) return "Something went wrong. Please try again.";

  const data = await res.json();
  localStorage.setItem("token", data.access_token);
  localStorage.setItem("role", data.role);
  localStorage.setItem("name", data.name);

  document.getElementById("login-form").reset();
  document.getElementById("auth").close();
  updateView();
  loadSlots();      // times become tappable for customers
  loadBookings();
  return "";
}

async function handleLogin(event) {
  event.preventDefault();   // stop the browser reloading the page
  setMsg("auth-msg", "Logging in…");
  const error = await doLogin(
    document.getElementById("email").value.trim(),
    document.getElementById("password").value
  );
  setMsg("auth-msg", error, error ? "error" : "");
}

async function handleSignup(event) {
  event.preventDefault();
  const name = document.getElementById("su-name").value.trim();
  const email = document.getElementById("su-email").value.trim();
  const password = document.getElementById("su-password").value;
  const role = document.getElementById("su-role").value;

  setMsg("auth-msg", "Creating your account…");
  let res;
  try {
    res = await fetch("/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, email, password, role }),
    });
  } catch (e) {
    setMsg("auth-msg", "Network problem. Please try again.", "error");
    return;
  }

  if (res.status === 201) {
    // Log them in straight away so they don't have to type it all again
    const error = await doLogin(email, password);
    if (error) {
      setAuthMode("login");
      setMsg("auth-msg", "Account created. Please log in.", "ok");
    } else {
      document.getElementById("signup-form").reset();
      setMsg("auth-msg", "");
    }
  } else if (res.status === 409) {
    setMsg("auth-msg", "That email is already registered. Try logging in.", "error");
  } else if (res.status === 422) {
    setMsg("auth-msg", "Check your email address, and use a password with at least 8 characters.", "error");
  } else {
    setMsg("auth-msg", "Something went wrong. Please try again.", "error");
  }
}

// Clicking the dark area outside the pop-up closes it
document.getElementById("auth").addEventListener("click", (event) => {
  if (event.target === event.currentTarget) event.currentTarget.close();
});


/* ---------- 5. Services ---------- */

// Fetch the services (public, no login needed) and draw one tappable card each
async function loadServices() {
  const box = document.getElementById("services");
  let res;
  try {
    res = await fetch("/services");
  } catch (e) {
    setMsg("services-msg", "Couldn't load services. Check your connection.", "error");
    return;
  }
  if (!res.ok) {
    setMsg("services-msg", "Couldn't load services. Try again.", "error");
    return;
  }

  const services = await res.json();
  setMsg("services-msg", services.length ? "" : "No services yet. Check back soon.");
  servicesById.clear();
  box.replaceChildren();

  for (const s of services) {
    servicesById.set(s.id, s);
    // A real <button>: reachable with the keyboard, announced properly by screen readers
    const card = el("button", "service");
    card.type = "button";
    card.setAttribute("aria-pressed", "false");
    card.append(
      el("span", "service-name", s.name),
      el("span", "meta", `${s.duration_min} min`),
      el("span", "meta", `£${Number(s.price).toFixed(2)}`)
    );
    card.onclick = () => selectService(s.id, card);
    if (s.id === selectedService) {
      card.classList.add("selected");
      card.setAttribute("aria-pressed", "true");
    }
    box.appendChild(card);
  }

  // Start with the first service selected so the page never looks empty
  if (!selectedService && services.length) selectService(services[0].id, box.firstChild);
}

function selectService(id, card) {
  selectedService = id;
  document.querySelectorAll(".service").forEach((c) => {
    c.classList.remove("selected");
    c.setAttribute("aria-pressed", "false");
  });
  card.classList.add("selected");
  card.setAttribute("aria-pressed", "true");
  clearSelection();
  setMsg("book-msg", "");
  loadSlots();
}


/* ---------- 6. Day chips and the time grid ---------- */

// Draw chips for today and the next 6 days
function renderDays() {
  const box = document.getElementById("days");
  box.replaceChildren();
  const today = new Date();

  for (let i = 0; i < 7; i++) {
    const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
    const value = dateToStr(day);

    const chip = el("button", "day");
    chip.type = "button";
    chip.append(
      el("span", "day-name", i === 0 ? "Today" : DAYS[day.getDay()]),
      el("span", "day-num", String(day.getDate()))
    );
    chip.setAttribute("aria-pressed", i === 0 ? "true" : "false");
    if (i === 0) {
      chip.classList.add("selected");
      selectedDate = value;
    }
    chip.onclick = () => selectDate(value, chip);
    box.appendChild(chip);
  }
}

function selectDate(value, chip) {
  selectedDate = value;
  document.querySelectorAll(".day").forEach((c) => {
    c.classList.remove("selected");
    c.setAttribute("aria-pressed", "false");
  });
  chip.classList.add("selected");
  chip.setAttribute("aria-pressed", "true");
  clearSelection();
  setMsg("book-msg", "");
  loadSlots();
}

// Fetch the times for the chosen service and day, and draw them.
//   free + customer logged in -> tappable button
//   free + anyone else        -> plain "available" box (look only)
//   booked                    -> greyed and struck through
async function loadSlots() {
  const list = document.getElementById("slots");
  clearSelection();

  if (!selectedService || !selectedDate) {
    list.replaceChildren();
    setMsg("slots-msg", servicesById.size ? "Tap a service to see its times." : "");
    return;
  }

  const requestId = ++slotsRequest;
  setMsg("slots-msg", "Loading times…");

  let res;
  try {
    res = await fetch(`/services/${selectedService}/slots?date=${selectedDate}`);
  } catch (e) {
    if (requestId === slotsRequest) setMsg("slots-msg", "Couldn't load times. Check your connection.", "error");
    return;
  }
  if (requestId !== slotsRequest) return;   // a newer request has started, ignore this answer
  if (!res.ok) {
    list.replaceChildren();
    setMsg("slots-msg", "Couldn't load times. Try again.", "error");
    return;
  }

  const slots = await res.json();
  if (requestId !== slotsRequest) return;

  // Hide times that have already passed today
  const now = new Date();
  const visible = slots.filter((s) => toDate(s.start_time) > now);

  list.replaceChildren();
  if (visible.length === 0) {
    setMsg("slots-msg", slots.length ? "No more times today. Try another day." : "Nothing available on this day. Try another day.");
    return;
  }

  const bookable = canBook();
  for (const s of visible) {
    const time = s.start_time.slice(11);   // "2026-12-07 09:20" -> "09:20"
    let node;
    if (s.available && bookable) {
      node = el("button", "slot free", time);
      node.type = "button";
      node.setAttribute("aria-pressed", "false");
      node.onclick = () => selectSlot(s.start_time, node);
    } else {
      node = el("span", "slot " + (s.available ? "free" : "taken"), time);
      node.append(el("span", "sr-only", s.available ? " available" : " booked"));   // for screen readers
    }
    list.appendChild(node);
  }
  setMsg("slots-msg", "");
}

function selectSlot(startTime, button) {
  selectedSlot = startTime;
  document.querySelectorAll(".slot.selected").forEach((n) => {
    n.classList.remove("selected");
    n.setAttribute("aria-pressed", "false");
  });
  button.classList.add("selected");
  button.setAttribute("aria-pressed", "true");
  setMsg("book-msg", "");

  // Fill in and reveal the confirm bar
  const service = servicesById.get(selectedService);
  document.getElementById("confirm-title").textContent = service ? service.name : "Your booking";
  document.getElementById("confirm-sub").textContent =
    prettyDateTime(startTime) + (service ? `, £${Number(service.price).toFixed(2)}` : "");
  document.getElementById("confirm-bar").hidden = false;
}

// Forget the chosen time and hide the confirm bar
function clearSelection() {
  selectedSlot = null;
  document.getElementById("confirm-bar").hidden = true;
}


/* ---------- 7. Confirming a booking ---------- */
async function confirmBooking() {
  if (!selectedService || !selectedSlot) return;

  const button = document.getElementById("confirm-btn");
  button.disabled = true;   // stops an accidental double tap booking twice
  setMsg("book-msg", "");
  const when = prettyDateTime(selectedSlot);

  try {
    const res = await api("/bookings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ service_id: selectedService, start_time: selectedSlot }),
    });

    if (res.status === 201) {
      setMsg("book-msg", `You're booked for ${when}.`, "ok");
    } else if (res.status === 401) {
      return;   // session expired: api() already opened the log in pop-up
    } else if (res.status === 409) {
      setMsg("book-msg", "Sorry, that time was just taken. Please pick another.", "error");
    } else if (res.status === 403) {
      setMsg("book-msg", "Only customer accounts can book.", "error");
    } else {
      // e.g. "Outside working hours": show the server's own reason
      const detail = await readDetail(res);
      setMsg("book-msg", detail ? `Couldn't book: ${detail}` : "Couldn't book. Please try again.", "error");
    }
  } catch (e) {
    setMsg("book-msg", "Network problem. Please try again.", "error");
  } finally {
    button.disabled = false;
  }

  loadSlots();      // the time we just booked turns grey
  loadBookings();
}


/* ---------- 8. My bookings and cancelling ---------- */

// Draw one booking card. Customers get a Cancel button on upcoming confirmed bookings.
// Owners see the customer's name instead (the server adds "customer" only for owners).
function bookingCard(b, isPast) {
  const card = el("div", "booking" + (b.status === "cancelled" ? " cancelled" : ""));

  const info = el("div", "booking-info");
  info.append(el("strong", "", b.service), el("span", "meta", prettyDateTime(b.start_time)));
  if (b.customer) info.append(el("span", "meta", b.customer));

  const side = el("div", "booking-side");
  side.append(el("span", "badge " + b.status, b.status === "confirmed" ? "Confirmed" : "Cancelled"));
  if (b.status === "confirmed" && !b.customer && !isPast) {
    const cancel = el("button", "", "Cancel");
    cancel.type = "button";
    cancel.onclick = () => cancelBooking(b.id);
    side.append(cancel);
  }

  card.append(info, side);
  return card;
}

async function loadBookings() {
  if (!localStorage.getItem("token")) return;   // only for logged-in people

  let res;
  try {
    res = await api("/bookings");
  } catch (e) {
    setMsg("bookings-msg", "Couldn't load bookings. Check your connection.", "error");
    return;
  }
  if (res.status === 401) return;   // expired: api() already handled it
  if (!res.ok) {
    setMsg("bookings-msg", "Couldn't load bookings. Try again.", "error");
    return;
  }

  const bookings = await res.json();
  const box = document.getElementById("bookings");
  box.replaceChildren();

  if (bookings.length === 0) {
    const isOwner = localStorage.getItem("role") === "owner";
    setMsg("bookings-msg", isOwner ? "No bookings yet." : "No bookings yet. Pick a time above to get started.");
    return;
  }
  setMsg("bookings-msg", "");

  // Upcoming first (soonest at the top), then past ones (most recent first)
  const now = new Date();
  const upcoming = bookings.filter((b) => toDate(b.end_time) >= now);
  const past = bookings.filter((b) => toDate(b.end_time) < now).reverse();
  upcoming.forEach((b) => box.appendChild(bookingCard(b, false)));
  if (past.length) {
    box.appendChild(el("h3", "", "Past"));
    past.forEach((b) => box.appendChild(bookingCard(b, true)));
  }
}

async function cancelBooking(id) {
  if (!confirm("Cancel this booking?")) return;

  const res = await api(`/bookings/${id}/cancel`, { method: "PATCH" });
  if (res.status === 401) return;
  if (res.ok) {
    setMsg("bookings-msg", "Booking cancelled.", "ok");
  } else if (res.status === 409) {
    setMsg("bookings-msg", "That booking was already cancelled.", "error");
  } else {
    setMsg("bookings-msg", "Couldn't cancel. Please try again.", "error");
  }

  await loadBookings();
  loadSlots();   // the time is free again
}


/* ---------- 9. Owner tools ---------- */

// Send a POST as the logged-in owner and show the result in a message line.
// Returns true on success.
async function ownerPost(url, body, msgId, okText) {
  const res = await api(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 401) return false;   // expired: the log in pop-up is already open
  if (res.status === 201) {
    setMsg(msgId, okText, "ok");
    return true;
  }
  if (res.status === 403) {
    setMsg(msgId, "Only business owners can do this.", "error");
  } else {
    setMsg(msgId, (await readDetail(res)) || "Check your details and try again.", "error");
  }
  return false;
}

async function addService() {
  const ok = await ownerPost("/services", {
    name: document.getElementById("svc-name").value.trim(),
    duration_min: Number(document.getElementById("svc-duration").value),
    price: Number(document.getElementById("svc-price").value),
  }, "svc-msg", "Service added.");
  if (ok) {
    ["svc-name", "svc-duration", "svc-price"].forEach((id) => { document.getElementById(id).value = ""; });
    await loadServices();   // show the new service without reloading the page
  }
}

async function setHours() {
  const ok = await ownerPost("/availability", {
    day_of_week: document.getElementById("av-day").value,
    start_time: document.getElementById("av-start").value,
    end_time: document.getElementById("av-end").value,
  }, "av-msg", "Working hours saved.");
  if (ok) loadSlots();
}


/* ---------- 10. Start-up: runs once when the page loads ---------- */
updateView();    // correct header and sections straight away
renderDays();    // must run before services, because loading services loads times
loadServices();
loadBookings();  // does nothing unless someone is logged in