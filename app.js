/* ---------- tiny helpers ---------- */
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (v) => parseFloat(String(v ?? "").replace(/[^0-9.]/g, "")) || 0;
const fmt = (n) => Math.round(n).toLocaleString();

async function api(url, opts = {}) {
  let res;
  try {
    res = await fetch(url, { ...opts, headers: { "Content-Type": "application/json", ...(opts.headers || {}) } });
  } catch (e) {
    throw new Error("The connection dropped while your trip was being planned. Check your internet and try again.");
  }
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch (e) { /* not JSON */ }
  if (!res.ok || data.error) throw new Error(data.error || (res.status === 504 ? "The AI took too long. Please try again." : "Request failed"));
  return data;
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  setTimeout(() => t.classList.remove("show"), 2600);
}

/* ---------- state ---------- */
let trip = null;
let editing = false;
let activeTab = "getting";
let mapView = "local";
let map = null;

const counts = { adults: 2, children: 0, infants: 0, days: 3 };
const LIMITS = { adults: [1, 10], children: [0, 10], infants: [0, 5], days: [1, 14] };

const STYLES = ["🏖️ Beaches", "🍜 Food", "🏛️ History", "🧗 Adventure", "🌃 Nightlife", "🌿 Nature", "🛍️ Shopping", "🎭 Culture", "🧘 Relaxation", "👨‍👩‍👧 Family fun"];
const MODES = [["Plane", "✈️ Plane"], ["Train", "🚆 Train"], ["Road", "🚗 Road"]];
const POPULAR = [
  { e: "🏖️", n: "Goa, India", b: 40000, c: "INR" },
  { e: "🏔️", n: "Manali, India", b: 35000, c: "INR" },
  { e: "🗼", n: "Paris, France", b: 4500, c: "EUR" },
  { e: "🌴", n: "Bali, Indonesia", b: 3000, c: "USD" },
  { e: "🏯", n: "Tokyo, Japan", b: 4000, c: "USD" },
  { e: "🏙️", n: "Dubai, UAE", b: 3500, c: "USD" },
];
const MSGS = ["Checking the timetables…", "Still working, big plans take a moment…", "Finding hidden gems…", "Tasting the local food…", "Folding the map…", "Packing your itinerary…"];
const LABELS = { travel: "Getting there", stay: "Stay", food: "Food", activities: "Activities", local_transport: "Getting around", misc: "Odds & ends" };

/* ---------- form ---------- */
function initForm() {
  $("#modes").innerHTML = MODES.map(([v, l]) => `<button type="button" class="chip" data-mode="${v}" onclick="this.classList.toggle('active')">${l}</button>`).join("");
  $("#styles").innerHTML = STYLES.map((s) => `<button type="button" class="chip" onclick="this.classList.toggle('active')">${s}</button>`).join("");
  $("#budgetRange").addEventListener("input", (e) => { $("#budget").value = e.target.value; showBudget(); });
  $("#budget").addEventListener("input", (e) => { $("#budgetRange").value = e.target.value; showBudget(); });
  $("#currency").addEventListener("change", showBudget);
  $("#destination").addEventListener("keydown", (e) => { if (e.key === "Enter") generate(); });
  showBudget();
  loadSaved();
}

function showBudget() {
  $("#budgetShow").textContent = fmt(num($("#budget").value)) + " " + $("#currency").value;
}

function step(key, d) {
  const [lo, hi] = LIMITS[key];
  counts[key] = Math.max(lo, Math.min(hi, counts[key] + d));
  $("#" + key + "Val").textContent = counts[key];
  if (key === "children") $("#agesRow").style.display = counts.children > 0 ? "block" : "none";
}

function setCount(key, v) { counts[key] = v; step(key, 0); }

function pickPopular(i) {
  const p = POPULAR[i];
  $("#destination").value = p.n;
  $("#budget").value = p.b;
  $("#budgetRange").value = p.b;
  $("#currency").value = p.c;
  showBudget();
}

function surprise() {
  pickPopular(Math.floor(Math.random() * POPULAR.length));
  setCount("days", 2 + Math.floor(Math.random() * 5));
  const chips = [...document.querySelectorAll("#styles .chip")];
  chips.forEach((c) => c.classList.remove("active"));
  chips.sort(() => Math.random() - 0.5).slice(0, 3).forEach((c) => c.classList.add("active"));
  generate();
}

/* ---------- current location ---------- */
function useMyLocation() {
  const note = $("#locNote");
  if (!navigator.geolocation) { note.textContent = "This browser can't share location. Please type your city."; return; }
  note.textContent = "finding you…";
  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      const { latitude: lat, longitude: lon } = pos.coords;
      try {
        const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&accept-language=en&lat=${lat}&lon=${lon}`);
        const j = await r.json();
        const a = j.address || {};
        const city = a.city || a.town || a.village || a.suburb || a.county || a.state_district || "";
        const name = [city, a.state, a.country].filter(Boolean).join(", ");
        $("#origin").value = name || `${lat.toFixed(3)}, ${lon.toFixed(3)}`;
        note.textContent = "Found you! Edit it if that's not quite right.";
      } catch (e) {
        $("#origin").value = `${lat.toFixed(3)}, ${lon.toFixed(3)}`;
        note.textContent = "Got your coordinates. You can type a city name instead.";
      }
    },
    (err) => { note.textContent = err.code === 1 ? "Location is blocked. Please type your city." : "Couldn't get your location. Please type your city."; },
    { timeout: 10000 }
  );
}

/* ---------- generate ---------- */
async function generate() {
  const err = $("#formError");
  err.style.display = "none";
  const payload = {
    destination: $("#destination").value.trim(),
    origin: $("#origin").value.trim(),
    budget: $("#budget").value,
    currency: $("#currency").value,
    days: counts.days,
    adults: counts.adults,
    children: counts.children,
    infants: counts.infants,
    child_ages: $("#childAges").value.trim(),
    modes: [...document.querySelectorAll("#modes .chip.active")].map((c) => c.dataset.mode),
    interests: [...document.querySelectorAll("#styles .chip.active")].map((c) => c.textContent).join(", "),
  };
  if (!payload.destination || !payload.budget) {
    err.textContent = "Please enter a destination and a budget.";
    err.style.display = "block";
    return;
  }

  $("#genBtn").disabled = true;
  $("#loader").classList.add("show");
  let k = 0;
  $("#loaderMsg").textContent = MSGS[0];
  const timer = setInterval(() => { $("#loaderMsg").textContent = MSGS[++k % MSGS.length]; }, 2800);

  try {
    trip = await api("/api/generate", { method: "POST", body: JSON.stringify(payload) });
    openFresh();
    loadBanner();
    $("#result").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    err.textContent = e.message;
    err.style.display = "block";
  } finally {
    clearInterval(timer);
    $("#loader").classList.remove("show");
    $("#genBtn").disabled = false;
  }
}

function openFresh() {
  editing = false;
  mapView = "local";
  activeTab = trip.getting_there && trip.getting_there.length ? "getting" : "itinerary";
  render();
}

/* ---------- destination photo from Wikipedia ---------- */
async function loadBanner() {
  const t = trip;
  if (!t || t.image) return;
  try {
    const q = encodeURIComponent(t.destination);
    const r = await fetch(`https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*&generator=search&gsrsearch=${q}&gsrlimit=1&prop=pageimages&piprop=thumbnail&pithumbsize=900`);
    const j = await r.json();
    const page = j.query && Object.values(j.query.pages)[0];
    const url = page && page.thumbnail && page.thumbnail.source;
    if (url && trip === t) { t.image = url; applyBanner(); }
  } catch (e) { /* the plain paper photo is fine without it */ }
}

function applyBanner() {
  const b = $("#banner");
  if (b && trip && trip.image) b.style.backgroundImage = `url("${trip.image}")`;
}

/* ---------- rendering ---------- */
const f = (path, val, cls = "") =>
  editing ? `<input class="edit ${cls}" data-path="${path}" value="${esc(val)}">` : esc(val);
const fm = (path, val) =>
  editing ? `<input class="edit sm" data-path="${path}" value="${esc(val)}">` : `${fmt(num(val))} ${esc(trip.currency || "")}`;
const mapLink = (name) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name + " " + (trip.destination || ""))}`;
const modeIcon = (m) => (/plane|flight|air/i.test(m) ? "✈️" : /train|rail/i.test(m) ? "🚆" : /bus/i.test(m) ? "🚌" : "🚗");

function crewText(t) {
  const a = t.adults || 1, c = t.children || 0, i = t.infants || 0;
  const parts = [`${a} adult${a > 1 ? "s" : ""}`];
  if (c) parts.push(`${c} child${c > 1 ? "ren" : ""}`);
  if (i) parts.push(`${i} infant${i > 1 ? "s" : ""}`);
  return parts.join(", ");
}

const TABS = [["getting", "🧭 Getting there"], ["itinerary", "🗓️ Itinerary"], ["places", "📍 Places"], ["food", "🍽️ Food"], ["map", "🗺️ Map"], ["tips", "💡 Tips"]];

function render() {
  if (!trip) { $("#result").innerHTML = ""; return; }
  const t = trip;
  const cur = esc(t.currency || "");
  const bd = Object.entries(t.budget_breakdown || {}).map(([k, v]) => [k, num(v)]);
  const sum = bd.reduce((a, [, v]) => a + v, 0);
  const total = sum || num(t.estimated_total);
  const budget = num(t.budget);
  const people = (t.adults || 1) + (t.children || 0);
  const left = budget - total;
  const today = new Date().toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

  $("#result").innerHTML = `
  <div id="tripDoc">
    <div class="trip-head">
      <div class="polaroid"><div class="photo" id="banner"></div><div class="caption hand">${esc(t.destination)}</div></div>
      <div class="head-text">
        <p class="kicker">our trip to ${esc(t.destination)}</p>
        <h2>${f("title", t.title, "big")}</h2>
        <p>${f("summary", t.summary)}</p>
      </div>
    </div>

    <div class="summary-grid">
      <div>
        <div class="pass">
          <div class="pass-main">
            <div class="pass-city"><small>FROM</small><b>${esc(t.origin_name || "Home")}</b></div>
            <div class="pass-path"><span>✈</span></div>
            <div class="pass-city right"><small>TO</small><b>${esc(t.destination)}</b></div>
          </div>
          <div class="pass-stub">
            <div><small>TRAVELLERS</small><b>${esc(crewText(t))}</b></div>
            <div><small>DAYS</small><b>${esc(t.days)}</b></div>
            <div><small>BUDGET</small><b>${fmt(budget)} ${cur}</b></div>
          </div>
        </div>
        ${t.budget_note ? `<div class="note-card hand">${f("budget_note", t.budget_note)}</div>` : ""}
        <div class="actionbar" data-html2canvas-ignore>
          <button class="btn-main sm" onclick="saveTrip()">💾 ${t.id ? "Save changes" : "Save trip"}</button>
          <button class="btn-ghost" onclick="toggleEdit()">${editing ? "✅ Done editing" : "✏️ Edit trip"}</button>
          <button class="btn-ghost" onclick="downloadPDF()">📄 Download PDF</button>
        </div>
      </div>

      <div class="receipt">
        <h3>Trip budget</h3>
        <div class="date">${esc(today)} · ${esc(crewText(t))}</div>
        ${bd.map(([k, v]) => `<div class="rline"><span>${esc(LABELS[k] || k)}</span><i></i><b>${fmt(v)}</b></div>`).join("")}
        <div class="rline total"><span>TOTAL</span><i></i><b>${fmt(total)} ${cur}</b></div>
        <div class="rline sub"><span>Per person</span><i></i><span>${fmt(total / Math.max(1, people))}</span></div>
        <div class="rline sub"><span>${left >= 0 ? "Left in pocket" : "Over budget by"}</span><i></i><span>${fmt(Math.abs(left))}</span></div>
        <div class="thanks">~ happy travels ~</div>
      </div>
    </div>

    <div class="tabs" data-html2canvas-ignore>
      ${TABS.map(([id, label]) => `<button class="tab ${activeTab === id ? "active" : ""}" onclick="switchTab('${id}')">${label}</button>`).join("")}
    </div>
    <div class="sheet">
      <section class="panel ${activeTab === "getting" ? "show" : ""}" id="panel-getting"><h2 class="panel-title">🧭 Getting there</h2>${gettingHTML()}</section>
      <section class="panel ${activeTab === "itinerary" ? "show" : ""}" id="panel-itinerary"><h2 class="panel-title">🗓️ Itinerary</h2>${itineraryHTML()}</section>
      <section class="panel ${activeTab === "places" ? "show" : ""}" id="panel-places"><h2 class="panel-title">📍 Places to visit</h2>${placesHTML()}</section>
      <section class="panel ${activeTab === "food" ? "show" : ""}" id="panel-food"><h2 class="panel-title">🍽️ Where to eat</h2>${foodHTML()}</section>
      <section class="panel ${activeTab === "map" ? "show" : ""}" id="panel-map" data-html2canvas-ignore>
        <div class="maptabs">
          <button class="chip ${mapView === "local" ? "active" : ""}" onclick="setMapView('local')">📍 Around town</button>
          <button class="chip ${mapView === "route" ? "active" : ""}" onclick="setMapView('route')">✈️ The journey</button>
        </div>
        <div id="map"></div>
        <p class="muted type" style="font-size:12px">📍 places · 🍴 restaurants · 🏠 home. Coordinates are AI-generated, so double-check before you go.</p>
      </section>
      <section class="panel ${activeTab === "tips" ? "show" : ""}" id="panel-tips"><h2 class="panel-title">💡 Tips</h2>${tipsHTML()}</section>
    </div>
  </div>`;

  applyBanner();
  if (activeTab === "map") initMap();
}

function gettingHTML() {
  const g = trip.getting_there || [];
  if (!g.length) {
    return `<p class="hand">You didn't tell me where you're starting from, so I skipped the travel part. Next time, add your city (or tap “use my location”) and I'll compare plane, train and road for you.</p>`;
  }
  return `<div class="cards">${g.map((m, i) => `
    <div class="pcard mode-card ${m.recommended ? "rec" : ""} ${m.available === false ? "off" : ""}">
      ${m.recommended ? '<span class="rec-stamp">BEST PICK</span>' : ""}
      ${editing ? `<button class="x" onclick="removeAt('getting_there',${i})">✕</button>` : ""}
      <div class="mode-icon">${modeIcon(m.mode)}</div>
      <h4>${esc(m.mode)}</h4>
      <p class="route-line">${f(`getting_there.${i}.route`, m.route)}</p>
      <div class="mode-meta">
        <span class="tag">⏱ ${f(`getting_there.${i}.duration`, m.duration)}</span>
        <span class="tag">per person ${fm(`getting_there.${i}.cost_per_person`, m.cost_per_person)}</span>
        <span class="tag">all of you ${fm(`getting_there.${i}.total_cost`, m.total_cost)}</span>
      </div>
      <p class="hand mode-tip">${f(`getting_there.${i}.tips`, m.tips)}</p>
      ${m.available === false ? '<p class="type" style="font-size:12px">Not very practical for this route</p>' : ""}
    </div>`).join("")}</div>`;
}

function itineraryHTML() {
  return (trip.itinerary || []).map((d, i) => `
    <div class="day-card">
      <div class="day-stamp"><small>DAY</small><b>${esc(d.day)}</b></div>
      <div class="day-body">
        <h3>${f(`itinerary.${i}.theme`, d.theme, "big")}</h3>
        ${(d.activities || []).map((a, j) => `
          <div class="tl-item">
            <div class="tl-time">${f(`itinerary.${i}.activities.${j}.time`, a.time, "sm")}</div>
            <div class="tl-body">${f(`itinerary.${i}.activities.${j}.activity`, a.activity)}<div class="tl-cost">${f(`itinerary.${i}.activities.${j}.cost`, a.cost)}</div></div>
            ${editing ? `<button class="x" onclick="removeAt('itinerary.${i}.activities',${j})">✕</button>` : ""}
          </div>`).join("")}
        ${editing ? `<button class="ghost" onclick="addActivity(${i})">+ add activity</button>` : ""}
        <div class="meals hand"><div>🥪 lunch: ${f(`itinerary.${i}.lunch`, d.lunch)}</div><div>🍛 dinner: ${f(`itinerary.${i}.dinner`, d.dinner)}</div></div>
      </div>
    </div>`).join("");
}

function placesHTML() {
  const kids = (trip.children || 0) + (trip.infants || 0) > 0;
  const cards = (trip.places || []).map((p, i) => `
    <div class="pcard">
      ${editing ? `<button class="x" onclick="removeAt('places',${i})">✕</button>` : ""}
      <h4>${f(`places.${i}.name`, p.name, "big")}</h4>
      <p>${f(`places.${i}.description`, p.description)}</p>
      <span class="tag">${f(`places.${i}.approx_cost`, p.approx_cost)}</span>
      ${kids && p.kid_friendly ? '<span class="tag kid">👨‍👩‍👧 kid-friendly</span>' : ""}
      ${editing ? "" : `<br><a href="${mapLink(p.name)}" target="_blank" rel="noopener">open in Google Maps ↗</a>`}
    </div>`).join("");
  return `<div class="cards">${cards}</div>${editing ? `<button class="ghost" onclick="addPlace()">+ add place</button>` : ""}`;
}

function foodHTML() {
  const cards = (trip.restaurants || []).map((r, i) => `
    <div class="pcard">
      ${editing ? `<button class="x" onclick="removeAt('restaurants',${i})">✕</button>` : ""}
      <h4>${f(`restaurants.${i}.name`, r.name, "big")}</h4>
      <p>${f(`restaurants.${i}.cuisine`, r.cuisine)}</p>
      <span class="tag">${f(`restaurants.${i}.price_range`, r.price_range)}</span>
      <p style="margin-top:8px">⭐ Try: ${f(`restaurants.${i}.must_try`, r.must_try)}</p>
      ${editing ? "" : `<a href="${mapLink(r.name)}" target="_blank" rel="noopener">open in Google Maps ↗</a>`}
    </div>`).join("");
  return `<div class="cards">${cards}</div>${editing ? `<button class="ghost" onclick="addRestaurant()">+ add restaurant</button>` : ""}`;
}

function tipsHTML() {
  return (trip.tips || []).map((x, i) => `<div class="tipli hand">💡 <div style="flex:1">${f(`tips.${i}`, x)}</div>${editing ? `<button class="x" onclick="removeAt('tips',${i})">✕</button>` : ""}</div>`).join("") +
    (editing ? `<button class="ghost" onclick="addTip()">+ add tip</button>` : "");
}

/* ---------- tabs + map ---------- */
function switchTab(id) {
  activeTab = id;
  document.querySelectorAll(".tab").forEach((b, i) => b.classList.toggle("active", TABS[i][0] === id));
  document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("show", p.id === "panel-" + id));
  if (id === "map") initMap();
}

function setMapView(v) { mapView = v; render(); }

const validPt = (la, ln) => la !== null && la !== undefined && ln !== null && ln !== undefined && isFinite(parseFloat(la)) && isFinite(parseFloat(ln));
const pin = (emoji) => L.divIcon({ className: "pin", html: emoji, iconSize: [32, 32], iconAnchor: [16, 30] });

function initMap() {
  const el = $("#map");
  if (!el) return;
  if (map) { map.remove(); map = null; }

  const bounds = [];
  const markers = [];
  let line = null;

  if (mapView === "route") {
    const o = trip.origin, d = trip.destination_coords;
    if (o && d && validPt(o.lat, o.lng) && validPt(d.lat, d.lng)) {
      const a = [parseFloat(o.lat), parseFloat(o.lng)], b = [parseFloat(d.lat), parseFloat(d.lng)];
      markers.push({ ll: a, icon: "🏠", html: `<b>${esc(trip.origin_name || "Home")}</b><br>where you start` });
      markers.push({ ll: b, icon: "📍", html: `<b>${esc(trip.destination)}</b><br>where you're going` });
      line = [a, b];
      bounds.push(a, b);
    } else {
      el.innerHTML = '<p class="muted pad type">Add where you start from to see your journey on the map.</p>';
      return;
    }
  } else {
    [...(trip.places || []).map((p) => ({ ...p, kind: "place" })), ...(trip.restaurants || []).map((r) => ({ ...r, kind: "food" }))]
      .filter((p) => validPt(p.lat, p.lng))
      .forEach((p) => {
        const ll = [parseFloat(p.lat), parseFloat(p.lng)];
        bounds.push(ll);
        markers.push({ ll, icon: p.kind === "food" ? "🍴" : "📍", html: `<b>${esc(p.name)}</b><br>${esc(p.description || p.cuisine || "")}` });
      });
    if (!bounds.length) { el.innerHTML = '<p class="muted pad type">No coordinates available for this trip.</p>'; return; }
  }

  map = L.map(el);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap contributors" }).addTo(map);
  markers.forEach((m) => L.marker(m.ll, { icon: pin(m.icon) }).addTo(map).bindPopup(m.html));
  if (line) L.polyline(line, { color: "#a4816b", weight: 3, dashArray: "4 10" }).addTo(map);
  map.fitBounds(bounds, { padding: [40, 40] });
  setTimeout(() => map && map.invalidateSize(), 120);
}

/* ---------- editing ---------- */
const getPath = (o, p) => p.split(".").reduce((a, k) => (a ? a[k] : undefined), o);
function setPath(o, p, v) {
  const ks = p.split(".");
  const last = ks.pop();
  ks.reduce((a, k) => a[k], o)[last] = v;
}

document.addEventListener("input", (e) => {
  if (e.target.classList && e.target.classList.contains("edit")) setPath(trip, e.target.dataset.path, e.target.value);
});

function toggleEdit() { editing = !editing; render(); }
function removeAt(path, idx) { getPath(trip, path).splice(idx, 1); render(); }
function addActivity(i) { trip.itinerary[i].activities.push({ time: "12:00 PM", activity: "New activity", cost: "" }); render(); }
function addPlace() { (trip.places = trip.places || []).push({ name: "New place", description: "", approx_cost: "", kid_friendly: false, lat: null, lng: null }); render(); }
function addRestaurant() { (trip.restaurants = trip.restaurants || []).push({ name: "New restaurant", cuisine: "", price_range: "", must_try: "", lat: null, lng: null }); render(); }
function addTip() { (trip.tips = trip.tips || []).push("New tip"); render(); }

/* ---------- save / load (kept in this browser's localStorage) ---------- */
const STORE_KEY = "wanderly_trips";

function readTrips() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY) || "[]"); } catch (e) { return []; }
}
function writeTrips(list) { localStorage.setItem(STORE_KEY, JSON.stringify(list)); }

function saveTrip() {
  try {
    const list = readTrips();
    if (trip.id) {
      const i = list.findIndex((t) => t.id === trip.id);
      if (i >= 0) list[i] = trip; else list.unshift(trip);
      toast("Changes saved ✅");
    } else {
      trip.id = Date.now();
      list.unshift(trip);
      toast("Trip saved 💾");
    }
    writeTrips(list);
    render();
    loadSaved();
  } catch (e) { toast("Couldn't save. Your browser storage may be full or blocked."); }
}

function loadSaved() {
  const list = readTrips();
  $("#saved").innerHTML = list.length
    ? list.map((t) => `
      <div class="saved-item" onclick="openTrip(${t.id})">
        <div class="thumb" style="${t.image ? `background-image:url('${esc(t.image)}')` : ""}"></div>
        <div class="info"><b>${esc(t.destination)}</b><small>${esc(t.title)}<br>${t.days} days · ${esc(crewText(t))}</small></div>
        <button class="x" onclick="deleteTrip(${t.id},event)">✕</button>
      </div>`).join("") +
      '<p class="type" style="font-size:12px;color:var(--brown-d)">Trips are saved in this browser on this device.</p>'
    : '<p class="hand">No saved trips yet. Make one and hit “Save trip”.</p>';
}

function openTrip(id) {
  const found = readTrips().find((t) => t.id === id);
  if (!found) { toast("Trip not found"); return; }
  trip = JSON.parse(JSON.stringify(found));
  openFresh();
  loadBanner();
  toggleDrawer(false);
  $("#result").scrollIntoView({ behavior: "smooth" });
}

function deleteTrip(id, ev) {
  ev.stopPropagation();
  if (!confirm("Delete this trip?")) return;
  writeTrips(readTrips().filter((t) => t.id !== id));
  if (trip && trip.id === id) { delete trip.id; render(); }
  loadSaved();
}

/* ---------- PDF ---------- */
function downloadPDF() {
  if (editing) { editing = false; render(); }
  const el = $("#tripDoc");
  const name = (trip.title || "trip").replace(/[^a-z0-9]+/gi, "-").toLowerCase();
  document.body.classList.add("print-all");
  const done = () => document.body.classList.remove("print-all");
  toast("Creating your PDF…");
  html2pdf()
    .set({
      margin: 8,
      filename: name + ".pdf",
      image: { type: "jpeg", quality: 0.95 },
      html2canvas: { scale: 2, useCORS: true, backgroundColor: "#f9e8cc" },
      jsPDF: { unit: "mm", format: "a4", orientation: "portrait" },
      pagebreak: { mode: ["css", "legacy"], avoid: [".day-card", ".pcard", ".receipt", ".pass"] },
    })
    .from(el)
    .save()
    .then(done, done);
}

/* ---------- drawer ---------- */
function toggleDrawer(open) {
  $("#drawer").classList.toggle("show", open);
  $("#scrim").classList.toggle("show", open);
  if (open) loadSaved();
}

initForm();
