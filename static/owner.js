/* =====================================================================
   owner.js: the owner dashboard (owner.html).
   Helpers (el, setMsg, api, sendJson ...) come from common.js, loaded first.

   1. Access check and session handling
   2. Bookings: today and coming up, with Cancel
   3. Services: list, edit, delete, add
   4. Working hours: list, delete, add
   5. Start-up

   Remember: this page only SHOWS the owner tools. The server checks that the
   logged-in user really is the owner on every single request.
   ===================================================================== */


/* ---------- 1. Access check and session handling ---------- */

// Only a logged-in owner belongs here. Anyone else goes back to the customer page.
const allowed = !!localStorage.getItem("token") && localStorage.getItem("role") === "owner";
if (!allowed) location.replace("index.html");

// Called by api() when the login token has expired (they last one hour)
function onSessionExpired() {
  clearLogin();
  location.replace("index.html?expired");
}

function logout() {
  clearLogin();
  location.href = "index.html";
}

// Show the result of an action. Returns true when it worked.
async function report(res, msgId, okText, fallback) {
  if (res.ok) {
    setMsg(msgId, okText, "ok");
    return true;
  }
  if (res.status === 401) return false;   // expired: onSessionExpired() is already redirecting
  setMsg(msgId, (await readDetail(res)) || fallback, "error");
  return false;
}


/* ---------- 2. Bookings ---------- */

// One booking: "10:00 to 10:30", "Haircut for Sam", and Cancel while it is still ahead
function bookingRow(b) {
  const row = el("div", "booking");
  const info = el("div", "booking-info");
  info.append(
    el("strong", "", `${b.start_time.slice(11)} to ${b.end_time.slice(11)}`),
    el("span", "meta", `${b.service} for ${b.customer}`)
  );
  row.append(info);

  if (toDate(b.end_time) >= new Date()) {
    const cancel = el("button", "", "Cancel");
    cancel.type = "button";
    cancel.onclick = () => cancelBooking(b.id);
    row.append(cancel);
  }
  return row;
}

async function loadBookings() {
  const res = await api("/bookings");   // for an owner the server returns every booking in their shop
  if (res.status === 401) return;
  if (!res.ok) {
    setMsg("page-msg", "Couldn't load bookings. Try again.", "error");
    return;
  }

  const confirmed = (await res.json()).filter((b) => b.status === "confirmed");
  const now = new Date();
  const todayKey = dateToStr(now);

  // Today
  document.getElementById("today-title").textContent = `Today, ${prettyDate(now)}`;
  const todayBox = document.getElementById("today");
  todayBox.replaceChildren();
  const today = confirmed.filter((b) => b.start_time.startsWith(todayKey));
  if (today.length === 0) todayBox.append(el("p", "hint", "No bookings today."));
  today.forEach((b) => todayBox.append(bookingRow(b)));

  // Coming up: every later day, with a small heading per day
  const upcomingBox = document.getElementById("upcoming");
  upcomingBox.replaceChildren();
  const upcoming = confirmed.filter((b) => b.start_time.slice(0, 10) > todayKey);
  if (upcoming.length === 0) upcomingBox.append(el("p", "hint", "Nothing booked yet."));
  let lastDay = "";
  for (const b of upcoming) {
    const day = b.start_time.slice(0, 10);
    if (day !== lastDay) {
      upcomingBox.append(el("h3", "", prettyDate(toDate(day + " 00:00"))));
      lastDay = day;
    }
    upcomingBox.append(bookingRow(b));
  }
}

async function cancelBooking(id) {
  if (!confirm("Cancel this booking? The customer is not emailed yet, so let them know.")) return;
  const res = await api(`/bookings/${id}/cancel`, { method: "PATCH" });
  if (await report(res, "page-msg", "Booking cancelled.", "Couldn't cancel. Please try again.")) {
    loadBookings();
  }
}


/* ---------- 3. Services ---------- */

// Check the three boxes of a service before sending them
function serviceLooksValid(name, minutes, price) {
  const ok = name.value.trim() !== "" && Number(minutes.value) > 0 && price.value !== "" && Number(price.value) >= 0;
  if (!ok) setMsg("services-msg", "Fill in a name, the minutes and a price.", "error");
  return ok;
}

// One editable row: name, minutes, price, Save and Delete
function serviceRow(s) {
  const row = el("div", "edit-row");

  const name = el("input", "grow");
  name.value = s.name;
  name.setAttribute("aria-label", "Service name");

  const minutes = el("input");
  minutes.type = "number";
  minutes.min = "1";
  minutes.value = s.duration_min;
  minutes.setAttribute("aria-label", "Minutes");

  const price = el("input");
  price.type = "number";
  price.min = "0";
  price.step = "0.01";
  price.value = Number(s.price).toFixed(2);
  price.setAttribute("aria-label", "Price");

  const save = el("button", "", "Save");
  save.type = "button";
  save.onclick = () => saveService(s.id, name, minutes, price);

  const remove = el("button", "", "Delete");
  remove.type = "button";
  remove.onclick = () => deleteService(s.id, s.name);

  row.append(name, minutes, price, save, remove);
  return row;
}

async function loadServices() {
  const rows = document.getElementById("service-rows");
  const res = await fetch("/services");   // public list, no login needed
  if (!res.ok) {
    setMsg("services-msg", "Couldn't load services. Try again.", "error");
    return;
  }
  const services = await res.json();
  rows.replaceChildren();
  if (services.length === 0) rows.append(el("p", "hint", "No services yet. Add your first one below."));
  services.forEach((s) => rows.append(serviceRow(s)));
}

async function saveService(id, name, minutes, price) {
  if (!serviceLooksValid(name, minutes, price)) return;
  const res = await sendJson("PUT", `/services/${id}`, {
    name: name.value.trim(),
    duration_min: Number(minutes.value),
    price: Number(price.value),
  });
  if (await report(res, "services-msg", "Service saved.", "Couldn't save. Check the details.")) loadServices();
}

async function deleteService(id, name) {
  if (!confirm(`Delete "${name}"?`)) return;
  const res = await api(`/services/${id}`, { method: "DELETE" });
  // A service that already has bookings is refused by the server, with the reason
  if (await report(res, "services-msg", "Service deleted.", "Couldn't delete. Please try again.")) loadServices();
}

async function addService() {
  const name = document.getElementById("svc-name");
  const minutes = document.getElementById("svc-duration");
  const price = document.getElementById("svc-price");
  if (!serviceLooksValid(name, minutes, price)) return;

  const res = await sendJson("POST", "/services", {
    name: name.value.trim(),
    duration_min: Number(minutes.value),
    price: Number(price.value),
  });
  if (await report(res, "services-msg", "Service added.", "Couldn't add. Check the details.")) {
    [name, minutes, price].forEach((box) => { box.value = ""; });
    loadServices();
  }
}


/* ---------- 4. Working hours ---------- */

async function loadHours() {
  const res = await api("/availability");
  if (res.status === 401) return;
  if (!res.ok) {
    setMsg("hours-msg", "Couldn't load working hours. Try again.", "error");
    return;
  }
  const hours = await res.json();   // the server sends them in week order, Monday first
  const rows = document.getElementById("hours-rows");
  rows.replaceChildren();
  if (hours.length === 0) {
    rows.append(el("p", "hint", "No working hours yet. Customers can't book until you add some."));
  }
  for (const h of hours) {
    const row = el("div", "edit-row");
    row.append(el("span", "grow", `${h.day_of_week}, ${h.start_time} to ${h.end_time}`));
    const remove = el("button", "", "Delete");
    remove.type = "button";
    remove.onclick = () => deleteHours(h.id);
    row.append(remove);
    rows.append(row);
  }
}

async function addHours() {
  const res = await sendJson("POST", "/availability", {
    day_of_week: document.getElementById("av-day").value,
    start_time: document.getElementById("av-start").value,
    end_time: document.getElementById("av-end").value,
  });
  if (await report(res, "hours-msg", "Working hours added.", "Check the times and try again.")) loadHours();
}

async function deleteHours(id) {
  if (!confirm("Delete these working hours? Bookings already made are kept.")) return;
  const res = await api(`/availability/${id}`, { method: "DELETE" });
  if (await report(res, "hours-msg", "Working hours deleted.", "Couldn't delete. Please try again.")) loadHours();
}


/* ---------- 5. Start-up ---------- */
if (allowed) {
  document.getElementById("hello").textContent = "Hi, " + (localStorage.getItem("name") || "");
  loadBookings();
  loadServices();
  loadHours();
}