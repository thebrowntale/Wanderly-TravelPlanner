/* ---------- tiny helpers ---------- */
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (v) => parseFloat(String(v ?? "").replace(/[^0-9.]/g, "")) || 0;
const fmt = (n) => Math.round(n).toLocaleString();
const ico = (name) => `<svg class="ic"><use href="#i-${name}"/></svg>`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + "s"}`;
const shortName = (s) => String(s || "").split(",")[0].trim();

const CLIENT_ID = (() => {
  let id = null;
  try { id = localStorage.getItem("tp_client"); } catch (e) { /* storage blocked */ }
  if (!id) {
    id = crypto.randomUUID ? crypto.randomUUID() : "c" + Math.random().toString(36).slice(2) + Date.now();
    try { localStorage.setItem("tp_client", id); } catch (e) { /* ignore */ }
  }
  return id;
})();

async function api(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { "Content-Type": "application/json", "X-Client-Id": CLIENT_ID, ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Request failed");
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
let activeTab = "itinerary";
let map = null;
let mapPts = { place: [], home: null };
const form = { adults: 2, children: 0, infants: 0, days: 3, mode: "any", originCoords: null };
const LIMITS = { adults: [1, 20], children: [0, 20], infants: [0, 10], days: [1, 14] };

const STYLES = ["Beaches", "Food", "History", "Adventure", "Nightlife", "Nature", "Shopping", "Culture", "Relaxation"];
const POPULAR = [
  { n: "Goa, India", b: 25000, c: "INR" },
  { n: "Manali, India", b: 20000, c: "INR" },
  { n: "Paris, France", b: 2000, c: "EUR" },
  { n: "Bali, Indonesia", b: 1200, c: "USD" },
  { n: "Tokyo, Japan", b: 2500, c: "USD" },
  { n: "Dubai, UAE", b: 1800, c: "USD" },
];
const MODE_CHOICES = [["any", "Any, surprise me", "any"], ["flight", "Plane", "plane"], ["train", "Train", "train"], ["road", "Road", "car"]];
const MODE_META = {
  flight: { label: "Flight", icon: "plane" },
  train: { label: "Train", icon: "train" },
  bus: { label: "Bus", icon: "bus" },
  road: { label: "Road trip", icon: "car" },
};
const MSGS = ["Checking the timetables…", "Finding hidden gems…", "Tasting the local food…", "Mapping your routes…", "Counting every rupee…", "Packing your itinerary…"];
const COLORS = ["#A07E69", "#D9A99B", "#C4A47C", "#8E9A72", "#B4604A"];

/* ---------- form ---------- */
function initForm() {
  $("#popular").innerHTML = POPULAR.map((p, i) => `<button type="button" class="chip" onclick="pickPopular(${i})">${esc(p.n)}</button>`).join("");
  $("#styles").innerHTML = STYLES.map((s) => `<button type="button" class="chip" onclick="this.classList.toggle('active')">${s}</button>`).join("");
  $("#modes").innerHTML = MODE_CHOICES.map(([id, label, icon]) =>
    `<button type="button" class="chip ${id === form.mode ? "active" : ""}" data-mode="${id}" onclick="pickMode('${id}')">${ico(icon)} ${label}</button>`).join("");

  $("#budgetRange").addEventListener("input", (e) => { $("#budget").value = e.target.value; showBudget(); });
  $("#budget").addEventListener("input", (e) => { $("#budgetRange").value = e.target.value; showBudget(); });
  $("#currency").addEventListener("change", showBudget);
  $("#destination").addEventListener("keydown", (e) => { if (e.key === "Enter") generate(); });
  $("#origin").addEventListener("input", () => { form.originCoords = null; $("#locNote").textContent = ""; });

  const today = new Date();
  today.setMinutes(today.getMinutes() - today.getTimezoneOffset());
  $("#startDate").min = today.toISOString().slice(0, 10);

  showBudget();
  renderCounts();
  loadSaved();
}

function showBudget() {
  $("#budgetShow").textContent = fmt(num($("#budget").value)) + " " + $("#currency").value;
}

function step(key, d) {
  const [lo, hi] = LIMITS[key];
  form[key] = Math.max(lo, Math.min(hi, form[key] + d));
  renderCounts();
}

function renderCounts() {
  for (const k of ["adults", "children", "infants", "days"]) $("#" + k + "Val").textContent = form[k];
  const total = form.adults + form.children + form.infants;
  const bits = [plural(form.adults, "adult")];
  if (form.children) bits.push(plural(form.children, "child", "children"));
  if (form.infants) bits.push(plural(form.infants, "infant"));
  let note = `${plural(total, "traveller")}: ${bits.join(", ")}.`;
  if (form.children || form.infants) note += " We'll keep it kid-friendly, with gentler days and time to rest.";
  $("#groupNote").textContent = note;
}

function pickMode(id) {
  form.mode = id;
  document.querySelectorAll("#modes .chip").forEach((c) => c.classList.toggle("active", c.dataset.mode === id));
}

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
  form.days = 2 + Math.floor(Math.random() * 5);
  renderCounts();
  const chips = [...document.querySelectorAll("#styles .chip")];
  chips.forEach((c) => c.classList.remove("active"));
  chips.sort(() => Math.random() - 0.5).slice(0, 3).forEach((c) => c.classList.add("active"));
  generate();
}

/* ---------- "use my current location" ---------- */
function useMyLocation() {
  const btn = $("#locBtn");
  const note = $("#locNote");
  if (!navigator.geolocation) { note.textContent = "Your browser can't share a location. Please type your city."; return; }
  btn.disabled = true;
  note.textContent = "Looking for you…";
  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      const { latitude: lat, longitude: lng } = pos.coords;
      form.originCoords = { lat, lng };
      let name = "";
      try {
        const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&addressdetails=1&lat=${lat}&lon=${lng}`);
        const j = await r.json();
        const a = j.address || {};
        const place = a.city || a.town || a.village || a.municipality || a.county || a.state_district || "";
        name = [place, a.state, a.country].filter(Boolean).join(", ");
      } catch (e) { /* fall back to coordinates below */ }
      $("#origin").value = name || `${lat.toFixed(3)}, ${lng.toFixed(3)}`;
      form.originCoords = { lat, lng }; // the input handler clears this when typing, so set it after
      note.textContent = name ? "Found you! Change it if you're leaving from somewhere else." : "Got your coordinates. You can type a city name too.";
      btn.disabled = false;
    },
    (err) => {
      note.textContent = err.code === 1
        ? "Location is blocked in your browser. No problem, just type your city."
        : "Couldn't find your location. Please type your city.";
      btn.disabled = false;
    },
    { enableHighAccuracy: false, timeout: 12000, maximumAge: 600000 }
  );
}

async function generate() {
  const err = $("#formError");
  err.style.display = "none";
  const payload = {
    origin: $("#origin").value.trim(),
    origin_lat: form.originCoords ? form.originCoords.lat : null,
    origin_lng: form.originCoords ? form.originCoords.lng : null,
    destination: $("#destination").value.trim(),
    budget: $("#budget").value,
    currency: $("#currency").value,
    days: form.days,
    adults: form.adults,
    children: form.children,
    infants: form.infants,
    mode: form.mode,
    start_date: $("#startDate").value,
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
    editing = false;
    activeTab = defaultTab();
    render();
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

/* ---------- destination photo from Wikipedia ---------- */
async function loadBanner() {
  const t = trip;
  if (!t || t.image) return;
  try {
    const q = encodeURIComponent(t.destination);
    const r = await fetch(`https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*&generator=search&gsrsearch=${q}&gsrlimit=1&prop=pageimages&piprop=thumbnail&pithumbsize=1400`);
    const j = await r.json();
    const page = j.query && Object.values(j.query.pages)[0];
    const url = page && page.thumbnail && page.thumbnail.source;
    if (url && trip === t) { t.image = url; applyBanner(); }
  } catch (e) { /* the map-paper placeholder is fine without it */ }
}

function applyBanner() {
  const b = $("#photo");
  if (b && trip && trip.image) b.style.backgroundImage = `url("${trip.image}")`;
}

/* ---------- rendering ---------- */
const f = (path, val, cls = "") =>
  editing ? `<input class="edit ${cls}" data-path="${path}" value="${esc(val)}">` : esc(val);

const mapLink = (name) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name + " " + (trip.destination || ""))}`;

const hasWay = () => !!(trip && trip.getting_there && Array.isArray(trip.getting_there.options) && trip.getting_there.options.length);
const defaultTab = () => (hasWay() ? "getting" : "itinerary");

function tabList() {
  const tabs = [];
  if (hasWay()) tabs.push(["getting", "Getting there", "plane"]);
  tabs.push(["itinerary", "Itinerary", "cal"], ["places", "Places", "pin"], ["food", "Food", "fork"], ["map", "Map", "map"], ["tips", "Tips", "bulb"]);
  return tabs;
}

function travellers() {
  const tv = (trip && trip.travellers) || null;
  return tv ? { adults: tv.adults || 0, children: tv.children || 0, infants: tv.infants || 0, known: true } : { adults: 1, children: 0, infants: 0, known: false };
}

function peopleText(tv) {
  const bits = [plural(tv.adults, "adult")];
  if (tv.children) bits.push(plural(tv.children, "child", "children"));
  if (tv.infants) bits.push(plural(tv.infants, "infant"));
  return bits.join(" · ");
}

function dateText() {
  if (!trip.start_date) return "";
  const s = new Date(trip.start_date + "T00:00:00");
  if (isNaN(s)) return "";
  const e = new Date(s);
  e.setDate(e.getDate() + Math.max(0, (trip.days || 1) - 1));
  const d = { day: "numeric", month: "short" };
  return `${s.toLocaleDateString(undefined, d)} to ${e.toLocaleDateString(undefined, { ...d, year: "numeric" })}`;
}

function render() {
  if (!trip) { $("#result").innerHTML = ""; return; }
  const t = trip;
  const tv = travellers();
  const heads = tv.adults + tv.children;
  const total = num(t.estimated_total);
  const bd = Object.entries(t.budget_breakdown || {}).map(([k, v]) => [k, num(v)]);
  const sum = bd.reduce((a, [, v]) => a + v, 0) || 1;
  const tabs = tabList();
  if (!tabs.some((x) => x[0] === activeTab)) activeTab = tabs[0][0];

  $("#result").innerHTML = `
  <div id="tripDoc">
    <div class="polaroid" id="banner">
      <span class="tape t-l"></span><span class="tape t-r"></span>
      <div class="photo" id="photo"></div>
      <div class="cap">
        <h2>${f("title", t.title, "big")}</h2>
        <p>${f("summary", t.summary)}</p>
      </div>
    </div>

    <div class="actionbar" data-html2canvas-ignore>
      <button class="btn solid" onclick="saveTrip()">${ico("save")} ${t.id ? "Save changes" : "Save trip"}</button>
      <button class="btn" onclick="toggleEdit()">${ico("pencil")} ${editing ? "Done editing" : "Edit trip"}</button>
      <button class="btn" onclick="downloadPDF()">${ico("doc")} Download PDF</button>
    </div>

    ${journeyHTML(tv)}

    <div class="stats">
      <div class="stat"><b>${fmt(total)} ${esc(t.currency)}</b><span>Estimated total</span></div>
      <div class="stat"><b>${esc(t.days)} days</b><span>Duration</span></div>
      <div class="stat"><b>${fmt(total / (t.days || 1))} ${esc(t.currency)}</b><span>Per day</span></div>
      ${tv.known ? `<div class="stat"><b>${fmt(total / (heads || 1))} ${esc(t.currency)}</b><span>Per person${tv.infants ? " (infants free)" : ""}</span></div>` : ""}
    </div>

    <div class="card">
      <h3 class="card-h">Where your money goes</h3>
      <div class="bar">${bd.map(([k, v], i) => `<div style="width:${(v / sum) * 100}%;background:${COLORS[i % 5]}" title="${esc(k)}"></div>`).join("")}</div>
      <div class="legend">${bd.map(([k, v], i) => `<span><i style="background:${COLORS[i % 5]}"></i>${esc(k)} · ${fmt(v)}</span>`).join("")}</div>
    </div>

    <div class="tabs" data-html2canvas-ignore>
      ${tabs.map(([id, label, icon]) => `<button class="tab ${activeTab === id ? "active" : ""}" data-tab="${id}" onclick="switchTab('${id}')">${ico(icon)} ${label}</button>`).join("")}
    </div>

    ${hasWay() ? `<section class="panel ${activeTab === "getting" ? "show" : ""}" id="panel-getting"><h2 class="panel-title">Getting there</h2>${gettingHTML(tv)}</section>` : ""}
    <section class="panel ${activeTab === "itinerary" ? "show" : ""}" id="panel-itinerary"><h2 class="panel-title">Itinerary</h2>${itineraryHTML()}</section>
    <section class="panel ${activeTab === "places" ? "show" : ""}" id="panel-places"><h2 class="panel-title">Places to visit</h2>${placesHTML()}</section>
    <section class="panel ${activeTab === "food" ? "show" : ""}" id="panel-food"><h2 class="panel-title">Where to eat</h2>${foodHTML()}</section>
    <section class="panel ${activeTab === "map" ? "show" : ""}" id="panel-map" data-html2canvas-ignore>${mapControls()}<div id="map"></div><p class="hand-note">Brown pins are places, pink are restaurants. Coordinates are AI-generated, so double-check before you travel.</p></section>
    <section class="panel ${activeTab === "tips" ? "show" : ""}" id="panel-tips"><h2 class="panel-title">Tips</h2>${tipsHTML()}</section>
  </div>`;

  applyBanner();
  if (activeTab === "map") initMap();
}

function journeyHTML(tv) {
  const t = trip;
  const g = hasWay() ? t.getting_there : null;
  const dist = g && num(g.distance_km) ? `${fmt(num(g.distance_km))} km apart` : "";
  const dt = dateText();
  const route = t.origin
    ? `<div class="jr-row">
         <div class="jr-end"><small>From</small><b>${esc(shortName(t.origin))}</b></div>
         <div class="jr-line">${ico("plane")}</div>
         <div class="jr-end to"><small>To</small><b>${esc(shortName(t.destination))}</b></div>
       </div>`
    : `<div class="jr-row"><div class="jr-end"><small>Destination</small><b>${esc(shortName(t.destination))}</b></div></div>`;
  return `<div class="journey">
    ${route}
    <div class="jr-meta">
      ${tv.known ? `<span>${ico("bag")} ${esc(peopleText(tv))}</span>` : ""}
      ${dt ? `<span>${ico("cal")} ${esc(dt)}</span>` : `<span>${ico("cal")} ${plural(t.days, "day")}, dates flexible</span>`}
      ${dist ? `<span>${ico("map")} ${esc(dist)}</span>` : ""}
    </div>
  </div>`;
}

/* ---------- getting there ---------- */
function wayLinks(o) {
  const t = trip;
  const from = t.origin, to = t.destination;
  const q = encodeURIComponent;
  const inr = t.currency === "INR";
  const a = (href, label) => `<a href="${esc(href)}" target="_blank" rel="noopener">${label} ${ico("link")}</a>`;
  const out = [];
  if (o.mode === "flight") {
    out.push(a(`https://www.google.com/travel/flights?q=${q(`Flights from ${from} to ${to}${t.start_date ? " on " + t.start_date : ""}`)}`, "Search flights"));
  } else if (o.mode === "train") {
    out.push(a(`https://www.google.com/search?q=${q(`trains from ${from} to ${to}`)}`, "Find trains"));
    if (inr) out.push(a("https://www.irctc.co.in/nget/train-search", "Book on IRCTC"));
  } else if (o.mode === "bus") {
    out.push(a(`https://www.google.com/search?q=${q(`bus from ${from} to ${to}`)}`, "Find buses"));
    if (inr) out.push(a("https://www.redbus.in/", "Book on redBus"));
  }
  const gm = (mode) => `https://www.google.com/maps/dir/?api=1&origin=${q(from)}&destination=${q(to)}&travelmode=${mode}`;
  if (o.mode === "road") out.push(a(gm("driving"), "Open driving directions"));
  else if (o.mode === "train" || o.mode === "bus") out.push(a(gm("transit"), "Transit directions"));
  return out.join("");
}

function gettingHTML(tv) {
  const t = trip, g = t.getting_there;
  const from = t.origin, to = t.destination, q = encodeURIComponent;
  const km = num(g.distance_km);
  const cards = g.options.map((o, i) => {
    const meta = MODE_META[o.mode] || { label: String(o.mode || "Travel").replace(/^./, (c) => c.toUpperCase()), icon: "any" };
    const pa = `getting_there.options.${i}.cost_per_adult`, pc = `getting_there.options.${i}.cost_per_child`;
    const cpa = num(o.cost_per_adult), cpc = num(o.cost_per_child);
    const groupTotal = cpa * tv.adults + cpc * tv.children;
    const rec = g.recommended === o.mode;
    return `<div class="ticket ${rec ? "rec" : ""}">
      ${rec ? `<span class="stamp-rec">Recommended</span>` : ""}
      <div class="tk-main">
        <div class="tk-top">
          <span class="tk-mode">${ico(meta.icon)} ${esc(meta.label)}</span>
          <span class="tk-dur">${f(`getting_there.options.${i}.duration`, o.duration, "sm")}</span>
          ${editing ? `<button class="x" onclick="removeAt('getting_there.options',${i})" aria-label="Remove">✕</button>` : ""}
        </div>
        <div class="tk-route">${f(`getting_there.options.${i}.route`, o.route)}</div>
        <div class="tk-note">${f(`getting_there.options.${i}.notes`, o.notes)}</div>
        <div class="tk-links">${wayLinks(o)}</div>
      </div>
      <div class="tk-stub">
        <small>${tv.known ? "Whole group, round trip" : "Per person, round trip"}</small>
        <b>${fmt(tv.known ? groupTotal : cpa)} ${esc(t.currency)}</b>
        <span>Adult: ${editing ? f(pa, o.cost_per_adult, "sm") : `${fmt(cpa)}${tv.known && tv.adults > 1 ? ` × ${tv.adults}` : ""}`}</span>
        ${tv.children || editing ? `<span>Child: ${editing ? f(pc, o.cost_per_child, "sm") : `${fmt(cpc)} × ${tv.children}`}</span>` : ""}
        ${tv.infants ? `<span>Infants: usually free</span>` : ""}
      </div>
    </div>`;
  }).join("");

  const more = `<div class="more-ways">
    <a class="ghost" style="text-decoration:none" href="https://www.rome2rio.com/s/${q(from)}/${q(to)}" target="_blank" rel="noopener">See every way on Rome2Rio ${ico("link")}</a>
    <a class="ghost" style="text-decoration:none" href="https://www.google.com/maps/dir/?api=1&origin=${q(from)}&destination=${q(to)}" target="_blank" rel="noopener">Open in Google Maps ${ico("link")}</a>
  </div>`;
  const intro = `${km ? `About ${fmt(km)} km from ${esc(shortName(from))} to ${esc(shortName(to))}. ` : ""}Prices are AI estimates, so check live fares before booking.`;
  return `<p class="hand-note" style="margin:0 0 18px;font-size:22px">${intro}</p>${cards}${more}`;
}

/* ---------- other panels ---------- */
function itineraryHTML() {
  return (trip.itinerary || []).map((d, i) => `
    <div class="day-card">
      <div class="day-head"><span class="day-num"><small>Day</small><b>${esc(d.day)}</b></span><h3>${f(`itinerary.${i}.theme`, d.theme, "big")}</h3></div>
      <div class="timeline">
        ${(d.activities || []).map((a, j) => `
          <div class="tl-item">
            <div class="tl-time">${f(`itinerary.${i}.activities.${j}.time`, a.time, "sm")}</div>
            <div class="tl-body">${f(`itinerary.${i}.activities.${j}.activity`, a.activity)}<div class="tl-cost">${f(`itinerary.${i}.activities.${j}.cost`, a.cost)}</div></div>
            ${editing ? `<button class="x" onclick="removeAt('itinerary.${i}.activities',${j})" aria-label="Remove">✕</button>` : ""}
          </div>`).join("")}
      </div>
      ${editing ? `<button class="ghost" onclick="addActivity(${i})">+ Add activity</button>` : ""}
      <div class="meals"><div>${ico("fork")}<span>Lunch: ${f(`itinerary.${i}.lunch`, d.lunch)}</span></div><div>${ico("fork")}<span>Dinner: ${f(`itinerary.${i}.dinner`, d.dinner)}</span></div></div>
    </div>`).join("");
}

function placesHTML() {
  const cards = (trip.places || []).map((p, i) => `
    <div class="pcard">
      ${editing ? `<button class="x" onclick="removeAt('places',${i})" aria-label="Remove">✕</button>` : ""}
      <h4>${f(`places.${i}.name`, p.name, "big")}</h4>
      <p>${f(`places.${i}.description`, p.description)}</p>
      <span class="tag">${f(`places.${i}.approx_cost`, p.approx_cost)}</span>
      ${editing ? "" : `<br><a href="${mapLink(p.name)}" target="_blank" rel="noopener">Open in Google Maps ${ico("link")}</a>`}
    </div>`).join("");
  return `<div class="cards">${cards}</div>${editing ? `<button class="ghost" onclick="addPlace()">+ Add place</button>` : ""}`;
}

function foodHTML() {
  const cards = (trip.restaurants || []).map((r, i) => `
    <div class="pcard">
      ${editing ? `<button class="x" onclick="removeAt('restaurants',${i})" aria-label="Remove">✕</button>` : ""}
      <h4>${f(`restaurants.${i}.name`, r.name, "big")}</h4>
      <p>${f(`restaurants.${i}.cuisine`, r.cuisine)}</p>
      <span class="tag">${f(`restaurants.${i}.price_range`, r.price_range)}</span>
      <p style="margin-top:10px">Try: ${f(`restaurants.${i}.must_try`, r.must_try)}</p>
      ${editing ? "" : `<a href="${mapLink(r.name)}" target="_blank" rel="noopener">Open in Google Maps ${ico("link")}</a>`}
    </div>`).join("");
  return `<div class="cards">${cards}</div>${editing ? `<button class="ghost" onclick="addRestaurant()">+ Add restaurant</button>` : ""}`;
}

function tipsHTML() {
  const row = (path, x, i, list) => `<div class="tipli">${ico("bulb")}<div class="txt">${f(`${path}.${i}`, x)}</div>${editing ? `<button class="x" onclick="removeAt('${list}',${i})" aria-label="Remove">✕</button>` : ""}</div>`;
  const fam = trip.family_tips || [];
  return (trip.tips || []).map((x, i) => row("tips", x, i, "tips")).join("") +
    (editing ? `<button class="ghost" onclick="addTip()">+ Add tip</button>` : "") +
    (fam.length || editing ? `<h3 class="sub-h">For your crew</h3>` : "") +
    fam.map((x, i) => row("family_tips", x, i, "family_tips")).join("") +
    (editing ? `<button class="ghost" onclick="addFamilyTip()">+ Add tip for your group</button>` : "");
}

/* ---------- tabs + map ---------- */
function switchTab(id) {
  activeTab = id;
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === id));
  document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("show", p.id === "panel-" + id));
  if (id === "map") initMap();
}

const validLL = (lat, lng) => lat !== null && lat !== "" && lng !== null && lng !== "" && isFinite(parseFloat(lat)) && isFinite(parseFloat(lng));

function mapControls() {
  const g = trip.getting_there;
  if (!g || !validLL(g.origin_lat, g.origin_lng)) return "";
  return `<div class="actionbar" style="margin:0 0 14px">
    <button class="ghost" style="margin:0" onclick="mapView('dest')">Zoom to ${esc(shortName(trip.destination))}</button>
    <button class="ghost" style="margin:0" onclick="mapView('route')">Show the whole route</button>
  </div>`;
}

function mapView(which) {
  if (!map) return;
  const pts = which === "route" && mapPts.home ? [mapPts.home, ...mapPts.place] : mapPts.place;
  if (pts.length) map.fitBounds(pts, { padding: [30, 30] });
}

function initMap() {
  const el = $("#map");
  if (!el) return;
  if (map) { map.remove(); map = null; }
  const pts = [
    ...(trip.places || []).map((p) => ({ ...p, kind: "place" })),
    ...(trip.restaurants || []).map((r) => ({ ...r, kind: "food" })),
  ].filter((p) => validLL(p.lat, p.lng));

  const g = trip.getting_there;
  const home = g && validLL(g.origin_lat, g.origin_lng) ? [parseFloat(g.origin_lat), parseFloat(g.origin_lng)] : null;
  const dest = g && validLL(g.dest_lat, g.dest_lng) ? [parseFloat(g.dest_lat), parseFloat(g.dest_lng)] : null;

  if (!pts.length && !home) { el.innerHTML = '<p class="muted pad">No coordinates available for this trip.</p>'; return; }

  map = L.map(el);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap contributors" }).addTo(map);
  const icon = (kind) => L.divIcon({ className: `pin ${kind}`, html: "<i></i>", iconSize: [26, 26], iconAnchor: [13, 30], popupAnchor: [0, -30] });

  const bounds = [];
  pts.forEach((p) => {
    const ll = [parseFloat(p.lat), parseFloat(p.lng)];
    bounds.push(ll);
    L.marker(ll, { icon: icon(p.kind) }).addTo(map).bindPopup(`<b>${esc(p.name)}</b><br>${esc(p.description || p.cuisine || "")}`);
  });
  if (home) {
    L.marker(home, { icon: icon("home") }).addTo(map).bindPopup(`<b>You start here</b><br>${esc(trip.origin || "")}`);
    const end = dest || bounds[0];
    if (end) L.polyline([home, end], { color: "#7B5C49", weight: 2.5, dashArray: "6 9" }).addTo(map);
  }
  mapPts = { place: bounds.length ? bounds : (dest ? [dest] : []), home };
  const first = mapPts.place.length ? mapPts.place : [home];
  map.fitBounds(first.length === 1 ? [first[0], first[0]] : first, { padding: [30, 30], maxZoom: 14 });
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
function addPlace() { (trip.places = trip.places || []).push({ name: "New place", description: "", approx_cost: "", lat: null, lng: null }); render(); }
function addRestaurant() { (trip.restaurants = trip.restaurants || []).push({ name: "New restaurant", cuisine: "", price_range: "", must_try: "", lat: null, lng: null }); render(); }
function addTip() { (trip.tips = trip.tips || []).push("New tip"); render(); }
function addFamilyTip() { (trip.family_tips = trip.family_tips || []).push("New tip"); render(); }

/* ---------- save / load ---------- */
async function saveTrip() {
  try {
    if (trip.id) {
      await api("/api/trips/" + trip.id, { method: "PUT", body: JSON.stringify(trip) });
      toast("Changes saved");
    } else {
      const r = await api("/api/trips", { method: "POST", body: JSON.stringify(trip) });
      trip.id = r.id;
      toast("Trip saved to My Trips");
    }
    render();
    loadSaved();
  } catch (e) { toast(e.message); }
}

async function loadSaved() {
  try {
    const list = await api("/api/trips");
    $("#saved").innerHTML = list.length
      ? list.map((t) => {
          const tv = t.travellers;
          const people = tv ? ` · ${plural((tv.adults || 0) + (tv.children || 0) + (tv.infants || 0), "person", "people")}` : "";
          const from = t.origin ? `${esc(shortName(t.origin))} to ${esc(shortName(t.destination))}<br>` : "";
          return `
        <div class="saved-item" onclick="openTrip(${t.id})">
          <div class="thumb" style="${t.image ? `background-image:url('${esc(t.image)}')` : ""}"></div>
          <div class="info"><b>${esc(t.destination)}</b><small>${from}${esc(t.title)}<br>${t.days} days · ${esc(t.budget)} ${esc(t.currency)}${people}</small></div>
          <button class="x" onclick="deleteTrip(${t.id},event)" aria-label="Delete">✕</button>
        </div>`;
        }).join("")
      : '<p class="hand-note">No saved trips yet. Plan one and press “Save trip”.</p>';
  } catch (e) { $("#saved").innerHTML = '<p class="hand-note">Could not load trips.</p>'; }
}

async function openTrip(id) {
  try {
    trip = await api("/api/trips/" + id);
    editing = false;
    activeTab = defaultTab();
    render();
    loadBanner();
    toggleDrawer(false);
    $("#result").scrollIntoView({ behavior: "smooth" });
  } catch (e) { toast(e.message); }
}

async function deleteTrip(id, ev) {
  ev.stopPropagation();
  if (!confirm("Delete this trip?")) return;
  await api("/api/trips/" + id, { method: "DELETE" });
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
      html2canvas: { scale: 2, useCORS: true, backgroundColor: "#F8E6C8" },
      jsPDF: { unit: "mm", format: "a4", orientation: "portrait" },
      pagebreak: { mode: ["css", "legacy"], avoid: [".day-card", ".pcard", ".stat", ".ticket", ".journey"] },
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
