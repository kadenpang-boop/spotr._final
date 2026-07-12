/* ================================================================
   SPOTR — Facility Console
   Admin-facing occupancy monitor for 3 bench press + 3 squat rack
   stations. Stations are IDLE until movement (a de-rack, a rep in
   progress) is reported; with no movement for the inactivity
   window (5 min in production) they revert to IDLE automatically.

   ── SENSOR INTEGRATION (hardware team) ──────────────────────────
   The dashboard has no knowledge of the sensor transport. All
   ingestion goes through `window.SpotrSensors`:

     SpotrSensors.motion("bench-1")
         Call on EVERY detected movement event (de-rack, rep,
         bar re-rack). An idle station becomes ACTIVE; an active
         station's inactivity clock resets.

     SpotrSensors.setSource("bench-1", "CAM-04")
         Optional: label the feed powering a station. The card
         shows the label instead of "AWAITING SENSOR".

     SpotrSensors.setInactivityTimeout(ms)
         Override the 5-minute auto-idle window globally.

     SpotrSensors.stations()
         Snapshot of every station's id, label, group and state.

     SpotrSensors.onChange((station, prev, next, reason) => {})
         Subscribe to state transitions. Returns an unsubscribe fn.

   Station ids: bench-1..3, squat-1..3.
   Example bridge (WebSocket firmware → dashboard):
     ws.onmessage = e => SpotrSensors.motion(JSON.parse(e.data).station);
   ================================================================ */
(() => {
"use strict";

const CONFIG = {
  inactivityMs: 5 * 60 * 1000,   // no movement for this long → auto-idle
  longSessionMs: 45 * 60 * 1000, // continuously active this long → staff alert
  tickMs: 250,
};

const STATIONS = [
  { id: "bench-1", label: "Bench Press 1", group: "bench" },
  { id: "bench-2", label: "Bench Press 2", group: "bench" },
  { id: "bench-3", label: "Bench Press 3", group: "bench" },
  { id: "squat-1", label: "Squat Rack 1",  group: "squat" },
  { id: "squat-2", label: "Squat Rack 2",  group: "squat" },
  { id: "squat-3", label: "Squat Rack 3",  group: "squat" },
].map(s => ({
  ...s,
  state: "idle",            // "idle" | "active"
  lastMotionAt: 0,
  activeSince: 0,
  idleSince: Date.now(),
  longSessionFired: false,
  sensorLabel: null,
  simTimer: null,
  els: null,
}));

const ALERT_TYPES = {
  "lift-start":   { label: "LIFT START",   cls: "t-start"  },
  "auto-idle":    { label: "AUTO-IDLE",    cls: "t-auto"   },
  "long-session": { label: "LONG SESSION", cls: "t-long"   },
  "manual":       { label: "STAFF RESET",  cls: "t-manual" },
  "sev-1":        { label: "SEVERITY 1",   cls: "t-sev1"   },
  "sev-2":        { label: "SEVERITY 2",   cls: "t-sev2"   },
  "sev-3":        { label: "SEVERITY 3",   cls: "t-sev3"   },
};

const STORAGE_KEY = "spotr.alerts.v1";
const changeListeners = [];

// ---------- DOM refs ----------
const $ = id => document.getElementById(id);
const logEl = $("log"), logEmpty = $("logEmpty"), logCount = $("logCount");
const alertBadge = $("alertBadge"), toastsEl = $("toasts");
const occEls = { bench: $("occBench"), squat: $("occSquat") };

// ---------- Helpers ----------
function mmss(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  return String(Math.floor(t / 60)).padStart(2, "0") + ":" + String(t % 60).padStart(2, "0");
}
function agoStr(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return s + "s ago";
  return Math.floor(s / 60) + "m " + (s % 60) + "s ago";
}
function durStr(ms) {
  return ms >= 60000 ? Math.round(ms / 60000) + " min" : Math.round(ms / 1000) + " s";
}
function alertTimeStr(ts) {
  const d = new Date(ts), now = new Date();
  const time = d.toLocaleTimeString("en-US", { hour12: false });
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay ? time : d.toLocaleDateString("en-US", { month: "short", day: "numeric" }) + " · " + time;
}

// ---------- Alerts (persisted) ----------
let alerts = [];
try { alerts = JSON.parse(localStorage.getItem(STORAGE_KEY)) || []; } catch (_) { alerts = []; }
function saveAlerts() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(alerts)); } catch (_) {}
}

let logFilter = "all";

function buildLogRow(alert) {
  const t = ALERT_TYPES[alert.type] || ALERT_TYPES.manual;
  const row = document.createElement("div");
  row.className = "log-row";
  row.dataset.id = alert.id;
  row.dataset.group = alert.group;

  const time = document.createElement("span");
  time.className = "lg-time";
  time.textContent = alertTimeStr(alert.ts);

  const station = document.createElement("span");
  station.className = "lg-station";
  station.textContent = alert.stationLabel;

  const type = document.createElement("span");
  type.className = "lg-type " + t.cls;
  type.textContent = t.label;

  const detail = document.createElement("span");
  detail.className = "lg-detail";
  detail.textContent = alert.detail;

  const del = document.createElement("button");
  del.className = "lg-del";
  del.title = "Delete this alert";
  del.setAttribute("aria-label", "Delete alert");
  del.textContent = "✕";
  del.addEventListener("click", () => deleteAlert(alert.id, row));

  row.append(time, station, type, detail, del);
  return row;
}

function applyLogFilter() {
  let visible = 0;
  for (const row of logEl.querySelectorAll(".log-row")) {
    const show = logFilter === "all" || row.dataset.group === logFilter;
    row.style.display = show ? "" : "none";
    if (show) visible++;
  }
  logEmpty.style.display = visible ? "none" : "";
  logEmpty.textContent = alerts.length && !visible
    ? "No " + logFilter + " alerts."
    : "No alerts yet — station events will appear here as sensors report activity.";
  logCount.textContent = alerts.length ? alerts.length + (alerts.length === 1 ? " alert" : " alerts") : "";
  alertBadge.hidden = alerts.length === 0;
  alertBadge.textContent = alerts.length;
}

function addAlert(station, type, detail) {
  const alert = {
    id: Date.now() + "-" + Math.random().toString(36).slice(2, 7),
    ts: Date.now(),
    stationLabel: station.label,
    group: station.group,
    type, detail,
  };
  alerts.unshift(alert);
  saveAlerts();
  logEl.prepend(buildLogRow(alert));
  applyLogFilter();
}

function deleteAlert(id, row) {
  alerts = alerts.filter(a => a.id !== id);
  saveAlerts();
  row.classList.add("removing");
  setTimeout(() => { row.remove(); applyLogFilter(); }, 220);
}

$("clearLog").addEventListener("click", () => {
  if (!alerts.length) return;
  if (!confirm("Delete all " + alerts.length + " alerts? This cannot be undone.")) return;
  alerts = [];
  saveAlerts();
  logEl.querySelectorAll(".log-row").forEach(r => r.remove());
  applyLogFilter();
});

$("logFilters").addEventListener("click", e => {
  const chip = e.target.closest(".chip");
  if (!chip) return;
  logFilter = chip.dataset.filter;
  document.querySelectorAll("#logFilters .chip").forEach(c => c.classList.toggle("active", c === chip));
  applyLogFilter();
});

// restore persisted alerts (already newest-first)
for (const a of [...alerts].reverse()) logEl.prepend(buildLogRow(a));
applyLogFilter();

// ---------- Toasts ----------
function fireToast(kind, title, body) {
  const t = document.createElement("div");
  t.className = "toast toast-" + kind;
  const h = document.createElement("div");
  h.className = "toast-title"; h.textContent = title;
  const b = document.createElement("div");
  b.className = "toast-body"; b.textContent = body;
  t.append(h, b);
  const dismiss = () => { t.classList.add("out"); setTimeout(() => t.remove(), 300); };
  t.addEventListener("click", dismiss);
  setTimeout(dismiss, 6500);
  toastsEl.appendChild(t);
}

// ---------- Station cards ----------
function buildCard(st) {
  const card = document.createElement("div");
  card.className = "card s-idle";

  const head = document.createElement("div");
  head.className = "card-head";
  const nameWrap = document.createElement("div");
  const name = document.createElement("div");
  name.className = "card-name"; name.textContent = st.label;
  const sensor = document.createElement("span");
  sensor.className = "card-sensor"; sensor.textContent = "AWAITING SENSOR";
  nameWrap.append(name, sensor);
  const reset = document.createElement("button");
  reset.className = "card-reset"; reset.textContent = "Mark idle"; reset.hidden = true;
  reset.addEventListener("click", () => deactivate(st, "manual"));
  head.append(nameWrap, reset);

  const body = document.createElement("div");
  body.className = "card-body";
  const ind = document.createElement("div");
  ind.className = "card-ind";
  // machine glyph, drawn inside the status disc (see .card-ind::after)
  ind.style.setProperty("--ico", `url("assets/${st.group === "bench" ? "benchicon" : "squaticon"}.png")`);
  const info = document.createElement("div");
  info.className = "card-info";
  const state = document.createElement("div");
  state.className = "card-state"; state.textContent = "IDLE";
  const meta = document.createElement("div");
  meta.className = "card-meta";
  info.append(state, meta);
  body.append(ind, info);

  const timer = document.createElement("div");
  timer.className = "card-timer"; timer.hidden = true;
  const ctLabel = document.createElement("div");
  ctLabel.className = "ct-label";
  const ctText = document.createElement("span"); ctText.textContent = "auto-idle in";
  const ctVal = document.createElement("b");
  ctLabel.append(ctText, ctVal);
  const ctBar = document.createElement("div");
  ctBar.className = "ct-bar";
  const ctFill = document.createElement("div");
  ctFill.className = "ct-fill";
  ctBar.appendChild(ctFill);
  timer.append(ctLabel, ctBar);

  card.append(head, body, timer);
  st.els = { card, sensor, reset, state, meta, timer, ctVal, ctFill };
  return card;
}

for (const st of STATIONS) $("grid-" + st.group).appendChild(buildCard(st));

// ---------- State machine ----------
function emit(st, prev, next, reason) {
  for (const fn of changeListeners) { try { fn(st, prev, next, reason); } catch (_) {} }
}

function activate(st) {
  if (st.state === "active") return;
  st.state = "active";
  st.activeSince = Date.now();
  st.longSessionFired = false;
  addAlert(st, "lift-start", "Movement detected — lift in progress.");
  emit(st, "idle", "active", "motion");
  paintState(st);
  updateOccupancy();
}

function deactivate(st, reason) {
  if (st.state === "idle") return;
  st.state = "idle";
  st.idleSince = Date.now();
  if (reason === "auto") {
    addAlert(st, "auto-idle", "No movement for " + durStr(CONFIG.inactivityMs) + " — station reverted to idle.");
    fireToast("warn", "AUTO-IDLE · " + st.label, "No movement for " + durStr(CONFIG.inactivityMs) + ". Check that the bar is racked and the station is clear.");
  } else {
    addAlert(st, "manual", "Marked idle by staff.");
  }
  emit(st, "active", "idle", reason);
  paintState(st);
  updateOccupancy();
}

function reportMotion(stationId) {
  const st = STATIONS.find(s => s.id === stationId);
  if (!st) { console.warn("[SPOTR] unknown station id:", stationId); return false; }
  st.lastMotionAt = Date.now();
  if (st.state === "idle") activate(st);
  return true;
}

// ---------- Painting ----------
function paintState(st) {
  const e = st.els;
  const hz = [...e.card.classList].find(c => c.startsWith("hz-"));
  e.card.className = "card s-" + st.state + (hz ? " " + hz : "");
  e.state.textContent = st.state === "active" ? "ACTIVE LIFT" : "IDLE";
  e.reset.hidden = st.state !== "active";
  e.timer.hidden = st.state !== "active";
}

function paintTick(st, now) {
  const e = st.els;
  if (st.state === "active") {
    const sinceMotion = now - st.lastMotionAt;
    const remaining = Math.max(0, CONFIG.inactivityMs - sinceMotion);
    e.meta.innerHTML = "";
    const b = document.createElement("b");
    b.textContent = mmss(now - st.activeSince);
    e.meta.append("active ", b, " · last motion " + agoStr(sinceMotion));
    e.ctVal.textContent = mmss(remaining);
    const frac = Math.min(1, sinceMotion / CONFIG.inactivityMs);
    e.ctFill.style.width = (frac * 100).toFixed(1) + "%";
    e.timer.classList.toggle("near", frac > 0.66);
  } else {
    e.meta.textContent = "idle for " + mmss(now - st.idleSince);
  }
}

function updateOccupancy() {
  for (const group of ["bench", "squat"]) {
    const n = STATIONS.filter(s => s.group === group && s.state === "active").length;
    const el = occEls[group];
    el.innerHTML = "";
    const b = document.createElement("b");
    b.textContent = n;
    el.append(group.toUpperCase() + " ", b, "/3 ACTIVE");
    el.classList.toggle("live", n > 0);
  }
}

// ---------- Watchdog / render loop ----------
// Timestamp-based, so it stays correct even when the browser
// throttles timers in a background tab.
setInterval(() => {
  const now = Date.now();
  for (const st of STATIONS) {
    if (st.state === "active") {
      if (now - st.lastMotionAt >= CONFIG.inactivityMs) {
        deactivate(st, "auto");
      } else if (!st.longSessionFired && now - st.activeSince >= CONFIG.longSessionMs) {
        st.longSessionFired = true;
        addAlert(st, "long-session", "Station continuously active for " + durStr(CONFIG.longSessionMs) + ".");
        fireToast("warn", "LONG SESSION · " + st.label, "Continuously active for " + durStr(CONFIG.longSessionMs) + ". A staff check-in may be warranted.");
      }
    }
    paintTick(st, now);
  }
}, CONFIG.tickMs);

// ---------- Header clock ----------
const clockEl = $("clock");
function tickClock() { clockEl.textContent = new Date().toLocaleTimeString("en-US", { hour12: false }); }
tickClock();
setInterval(tickClock, 1000);

// ---------- Tabs (hash-linked: #bench / #squat / #alerts) ----------
const VIEWS = ["bench", "squat", "alerts"];
function showView(v) {
  if (!VIEWS.includes(v)) return;
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t.dataset.view === v));
  for (const name of VIEWS) $("view-" + name).classList.toggle("active", name === v);
}
document.querySelectorAll(".tab").forEach(tab => {
  tab.addEventListener("click", () => { location.hash = tab.dataset.view; showView(tab.dataset.view); });
});
window.addEventListener("hashchange", () => showView(location.hash.slice(1)));
showView(location.hash.slice(1));

// ---------- Ambient equipment particles ----------
// Three parallax layers. Far icons are small, dim, blurred and slow;
// near icons are large, brighter and quicker — reads as depth rather
// than confetti. Fall, sway and tilt run on separate nested elements
// with independent periods, so no two particles ever move in step.
// X positions are stratified per layer (one particle per column, with
// jitter) so coverage spans the full width; negative delays start
// every animation mid-cycle so the field is fully populated on load.
(function buildIconField() {
  const field = $("iconField");
  const rand = (lo, hi) => lo + Math.random() * (hi - lo);
  // Opacity ramps stay below the station watermark's 0.30 so the silhouette
  // reads as the brightest element back here and the icons stay ambient.
  const LAYERS = [
    { cls: "l-far",  count: 12, size: [18, 30], op: [0.05, 0.08], fall: [75, 100], sway: [14, 24], tilt: [6, 12]  },
    { cls: "l-mid",  count: 8,  size: [34, 50], op: [0.09, 0.13], fall: [52, 72],  sway: [20, 34], tilt: [8, 15]  },
    { cls: "l-near", count: 6,  size: [52, 78], op: [0.14, 0.19], fall: [36, 52],  sway: [26, 44], tilt: [10, 18] },
  ];
  // shuffled icon deck so neighbours rarely repeat
  const deck = [];
  const drawIcon = () => {
    if (!deck.length) {
      for (let n = 1; n <= 10; n++) deck.push("assets/bg" + n + ".png");
      for (let i = deck.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
      }
    }
    return deck.pop();
  };

  for (const L of LAYERS) {
    const col = 100 / L.count;
    for (let i = 0; i < L.count; i++) {
      const fall = rand(...L.fall), swayDur = rand(6, 12), tiltDur = rand(9, 17);

      const pt = document.createElement("div");
      pt.className = "pt " + L.cls;
      pt.style.setProperty("--x", (col * i + rand(col * 0.1, col * 0.9)).toFixed(1) + "vw");
      pt.style.setProperty("--dur", fall.toFixed(1) + "s");
      pt.style.setProperty("--delay", (-Math.random() * fall).toFixed(1) + "s");

      const ps = document.createElement("div");
      ps.className = "ps";
      ps.style.setProperty("--sway", rand(...L.sway).toFixed(0) + "px");
      ps.style.setProperty("--sdur", swayDur.toFixed(1) + "s");
      ps.style.setProperty("--sdelay", (-Math.random() * swayDur * 2).toFixed(1) + "s");

      const pi = document.createElement("img");
      pi.className = "pi";
      pi.src = drawIcon();
      pi.alt = "";
      pi.style.setProperty("--size", rand(...L.size).toFixed(0) + "px");
      pi.style.setProperty("--op", rand(...L.op).toFixed(3));
      pi.style.setProperty("--tilt", rand(...L.tilt).toFixed(0) + "deg");
      pi.style.setProperty("--rdur", tiltDur.toFixed(1) + "s");
      pi.style.setProperty("--rdelay", (-Math.random() * tiltDur).toFixed(1) + "s");

      ps.appendChild(pi);
      pt.appendChild(ps);
      field.appendChild(pt);
    }
  }
})();

// ---------- Hazard flash (driven by the safety assistant) ----------
function hazardFlash(stationId, level, ms = 10000) {
  const st = STATIONS.find(s => s.id === stationId);
  if (!st) return;
  const card = st.els.card;
  card.classList.remove("hz-1", "hz-2", "hz-3");
  card.classList.add("hz-" + Math.min(3, Math.max(1, level)));
  if (st.hazardTimer) clearTimeout(st.hazardTimer);
  st.hazardTimer = setTimeout(() => card.classList.remove("hz-1", "hz-2", "hz-3"), ms);
}

// ---------- Console bridge for assistant.js / lab.js ----------
window.SpotrConsole = Object.freeze({
  station(stationId) {
    const st = STATIONS.find(s => s.id === stationId);
    return st ? { id: st.id, label: st.label, group: st.group, state: st.state } : null;
  },
  addAlert(stationId, type, detail) {
    const st = STATIONS.find(s => s.id === stationId);
    if (st) addAlert(st, type, detail);
  },
  toast: fireToast,
  hazard: hazardFlash,
});

// ---------- Public sensor API ----------
window.SpotrSensors = Object.freeze({
  motion: (stationId) => reportMotion(stationId),
  setSource(stationId, label) {
    const st = STATIONS.find(s => s.id === stationId);
    if (!st) return false;
    st.sensorLabel = label || null;
    st.els.sensor.textContent = label ? String(label).toUpperCase() : "AWAITING SENSOR";
    st.els.sensor.classList.toggle("connected", !!label);
    return true;
  },
  setInactivityTimeout(ms) {
    if (Number.isFinite(ms) && ms > 0) CONFIG.inactivityMs = ms;
    return CONFIG.inactivityMs;
  },
  stations: () => STATIONS.map(s => ({
    id: s.id, label: s.label, group: s.group, state: s.state,
    lastMotionAt: s.lastMotionAt, activeSince: s.activeSince, idleSince: s.idleSince,
  })),
  onChange(fn) {
    if (typeof fn !== "function") return () => {};
    changeListeners.push(fn);
    return () => { const i = changeListeners.indexOf(fn); if (i >= 0) changeListeners.splice(i, 1); };
  },
});

// ---------- Sensor simulator (dev/demo stand-in for hardware) ----------
// Talks to the app only through window.SpotrSensors, mirroring what
// the real sensor bridge will do.
const simStation = $("simStation"), simAuto = $("simAuto");
for (const st of STATIONS) {
  const opt = document.createElement("option");
  opt.value = st.id; opt.textContent = st.label;
  simStation.appendChild(opt);
}

const selected = () => STATIONS.find(s => s.id === simStation.value);

$("simPulse").addEventListener("click", () => {
  const st = selected();
  SpotrSensors.setSource(st.id, "SIM FEED");
  SpotrSensors.motion(st.id);
});

function setAutoReps(st, on) {
  if (on && !st.simTimer) {
    SpotrSensors.setSource(st.id, "SIM FEED");
    SpotrSensors.motion(st.id);
    st.simTimer = setInterval(() => SpotrSensors.motion(st.id), 2400);
  } else if (!on && st.simTimer) {
    clearInterval(st.simTimer);
    st.simTimer = null;
  }
}
function refreshAutoBtn() {
  const st = selected();
  simAuto.textContent = st.simTimer ? "Stop Auto Reps" : "Start Auto Reps";
  simAuto.classList.toggle("running", !!st.simTimer);
}
simAuto.addEventListener("click", () => {
  const st = selected();
  setAutoReps(st, !st.simTimer);
  refreshAutoBtn();
});
simStation.addEventListener("change", refreshAutoBtn);
refreshAutoBtn();

$("simTimeout").addEventListener("change", e => {
  SpotrSensors.setInactivityTimeout(+e.target.value);
});

$("simToggle").addEventListener("click", () => $("sim").classList.toggle("collapsed"));

// ---------- Boot ----------
updateOccupancy();
for (const st of STATIONS) paintTick(st, Date.now());

// Demo boot: open index.html?demo=1 to auto-drive two stations with a
// 30 s auto-idle window (for judging/screenshots). Bench 1 keeps lifting;
// Squat 2 racks the bar after ~8 s so the auto-idle countdown, alert and
// toast can be watched end-to-end without touching the simulator.
if (new URLSearchParams(location.search).has("demo")) {
  SpotrSensors.setInactivityTimeout(30000);
  $("simTimeout").value = "30000";
  for (const id of ["bench-1", "squat-2"]) setAutoReps(STATIONS.find(s => s.id === id), true);
  setTimeout(() => setAutoReps(STATIONS.find(s => s.id === "squat-2"), false), 8000);
  refreshAutoBtn();
}
})();
