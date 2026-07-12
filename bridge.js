/* ================================================================
   SPOTR — Pi sensor bridge (live hardware ingestion)
   Connects the console to a real sensor node and feeds every
   distance sample through the SAME pipeline the Signal Lab uses:
     sample → SpotrSignal.VelocityDetector (robust z / MAD)
              ├→ SpotrSensors.motion() while the bar is moving
              └→ anomaly → SpotrAssistant.handleHazard (Gemini + voice)

   Two transports, one NDJSON protocol (see pi/spotr_pi.py):
     • WebSocket  — Raspberry Pi on the network (pi/spotr_pi.py)
     • Web Serial — Pico over USB (pi/pico_main.py), Chrome/Edge

   Pi-declared alerts ({"type":"alert"}) are announced too: known
   anomaly types go through Gemini triage like a locally-detected
   event (grafting the browser's rolling stats onto the Pi's v/accel);
   anything else takes the direct local-severity path. A per-station
   gate stops one physical event from being announced twice when both
   the on-device guard and the browser detector catch it.

   URL autoconnect: index.html?pi=ws://raspberrypi.local:8765
   (bare "host" / "host:port" also accepted)
   ================================================================ */
(() => {
"use strict";

const $ = id => document.getElementById(id);
const { VelocityDetector } = window.SpotrSignal;

const HAZARD_GATE_MS = 6000;              // matches signal.js COOLDOWN_MS
const LIVE_TIMEOUT_MS = 3000;             // stream is "live" if a sample landed this recently
const KNOWN_TYPES = ["free-fall", "fast-eccentric", "velocity-spike"];
const SEV_WORD = { 1: "one", 2: "two", 3: "three" };
const DEFAULT_ADDR = "ws://raspberrypi.local:8765";

const transportSel = $("brTransport"), addrInput = $("brAddr");
const connectBtn = $("brConnect"), statusDot = $("brDot"), statusText = $("brStatusText");
const stationSel = $("simStation");

// ---------- State ----------
let enabled = false;          // user wants a connection (drives reconnect)
let ws = null, wsTimer = null, wsAttempts = 0;
let serialPort = null, serialReader = null;
const detectors = new Map(); // stationId → VelocityDetector
const lastT = new Map();     // stationId → last sample timestamp (ms)
const hazardGate = new Map();// stationId → last announce (Date.now ms)
let helloStation = null;     // station declared by the node's hello frame
let sourceLabel = "PI SENSOR";
let lastMotionPing = 0, lastPaint = 0, rateEma = 0;
let lastSampleWall = 0;      // wall-clock arrival of the last sample

// ---------- Persisted address ----------
addrInput.value = localStorage.getItem("spotr.pi.addr") || DEFAULT_ADDR;
addrInput.addEventListener("change", () => localStorage.setItem("spotr.pi.addr", addrInput.value.trim()));

// Web Serial needs a Chromium browser; hide the option elsewhere
if (!("serial" in navigator)) {
  transportSel.querySelector('option[value="serial"]').disabled = true;
}

// ---------- Status line ----------
function setStatus(state, text) {           // state: off | wait | on
  statusDot.dataset.state = state;
  statusText.textContent = text;
  connectBtn.textContent = enabled ? "Disconnect" : "Connect Pi";
  connectBtn.classList.toggle("running", enabled);
}
setStatus("off", "disconnected");

// ---------- Station / detector helpers ----------
function targetStation(msgStation) {
  const id = msgStation || helloStation || stationSel.value;
  return window.SpotrConsole.station(id) ? id : stationSel.value;
}
function detectorFor(stationId) {
  if (!detectors.has(stationId)) detectors.set(stationId, new VelocityDetector(stationId));
  return detectors.get(stationId);
}
function gateOpen(stationId) {
  return Date.now() - (hazardGate.get(stationId) || 0) >= HAZARD_GATE_MS;
}
function closeGate(stationId) { hazardGate.set(stationId, Date.now()); }

// ---------- Message handling ----------
function handleLine(line) {
  let msg = null;
  if (line[0] === "{") {
    try { msg = JSON.parse(line); } catch (_) { return; }
  } else {                                   // bare "t,d" CSV fallback
    const [t, d] = line.split(",").map(Number);
    if (Number.isFinite(t) && Number.isFinite(d)) msg = { type: "sample", t, d };
  }
  if (!msg) return;
  if (msg.type === "hello") return handleHello(msg);
  if (msg.type === "sample") return handleSample(msg);
  if (msg.type === "alert") return handleAlert(msg);
}

function handleHello(msg) {
  helloStation = window.SpotrConsole.station(msg.station) ? msg.station : null;
  if (msg.source) sourceLabel = String(msg.source);
  const st = targetStation(null);
  window.SpotrSensors.setSource(st, sourceLabel);
  detectorFor(st).reset();                  // node (re)booted → fresh baseline
  lastT.delete(st);
  setStatus("on", "connected · " + sourceLabel.toLowerCase());
}

function handleSample(msg) {
  const t = +msg.t, d = +msg.d;
  if (!Number.isFinite(t) || !Number.isFinite(d)) return;
  const stationId = targetStation(msg.station);
  const det = detectorFor(stationId);

  // data resumed after an outage → the rolling baseline is stale; start a
  // fresh warmup so nothing can fire off cross-gap junk velocities
  const wall = Date.now();
  if (lastSampleWall && wall - lastSampleWall > LIVE_TIMEOUT_MS) {
    detectors.forEach(dd => dd.reset());
  }
  lastSampleWall = wall;

  // node rebooted mid-session (clock went backwards) → reset the baseline,
  // else detector.push sees dt ≤ 0 forever and the stream stalls
  if (lastT.has(stationId) && t < lastT.get(stationId) - 2000) { det.reset(); }
  lastT.set(stationId, t);

  const ev = det.push(t, d);
  const last = det.last;

  if (last && last.moving && t - lastMotionPing > 200) {
    lastMotionPing = t;
    window.SpotrSensors.setSource(stationId, sourceLabel);
    window.SpotrSensors.motion(stationId);
  }

  // live readout in the status line, throttled to ~4 Hz
  const now = performance.now();
  if (last && now - lastPaint > 250) {
    const dt = t - (handleSample.prevT ?? t);
    if (dt > 0) rateEma = rateEma ? rateEma * 0.8 + (1000 / dt) * 0.2 : 1000 / dt;
    lastPaint = now;
    setStatus("on", `${Math.round(rateEma)} Hz · d ${last.d.toFixed(2)} m · z ${last.z.toFixed(1)}`);
  }
  handleSample.prevT = t;

  if (ev && gateOpen(stationId)) {
    closeGate(stationId);
    window.SpotrAssistant.handleHazard(ev);
  }
}

function handleAlert(msg) {
  // alerts only ride a LIVE stream — a node that isn't producing samples
  // (program not running, sensor unplugged) must not drive the console
  if (Date.now() - lastSampleWall > LIVE_TIMEOUT_MS) return;
  const stationId = targetStation(msg.station);
  if (!gateOpen(stationId)) return;         // browser detector already spoke
  closeGate(stationId);

  const v = Number.isFinite(+msg.v) ? +msg.v : 0;
  const accel = Number.isFinite(+msg.accel) ? +msg.accel : 0;

  if (KNOWN_TYPES.includes(msg.alert)) {
    // Same anomaly vocabulary as the local detector → full Gemini triage.
    // Graft the browser's rolling stats (z/median/MAD/window) onto the
    // node's measured v/accel so the triage sees real context.
    const det = detectors.get(stationId), last = det && det.last;
    window.SpotrAssistant.handleHazard({
      stationId, type: msg.alert, t: Date.now(),
      v, accel,
      z: last ? last.z : 0,
      median: last ? last.med : 0,
      mad: last ? last.mad : 0,
      window: det ? det.velWin.slice(-20).map(x => +x.toFixed(2)) : [],
    });
    return;
  }

  // Unknown to the detector (e.g. "impact") → direct local announcement
  const station = window.SpotrConsole.station(stationId);
  const sev = Math.min(3, Math.max(1, Math.round(+msg.severity) || 2));
  const noun = String(msg.alert || "sensor alert").replace(/-/g, " ");
  const detail = `${noun} — ${msg.detail || "reported by sensor node"}` +
    (v ? `, v ${v.toFixed(2)} m/s` : "") + ` (pi: severity ${sev})`;
  window.SpotrConsole.addAlert(stationId, "sev-" + sev, detail);
  window.SpotrConsole.hazard(stationId, sev);
  window.SpotrConsole.toast(sev >= 3 ? "alarm" : "warn",
    `SEVERITY ${sev} · ${station.label}`, `Sensor node reports ${noun}`);
  window.SpotrAssistant.speak(
    `Attention. Severity level ${SEV_WORD[sev]} alert on ${station.label}. ` +
    `Sensor reports ${noun}. Please check the lifter now.`);
}

// ---------- WebSocket transport ----------
function normalizeAddr(raw) {
  let a = (raw || "").trim() || DEFAULT_ADDR;
  if (!/^wss?:\/\//i.test(a)) a = "ws://" + a;
  if (!/:\d+/.test(a.replace(/^wss?:\/\//i, ""))) a += ":8765";
  return a;
}

function wsConnect() {
  const addr = normalizeAddr(addrInput.value);
  setStatus("wait", "connecting to " + addr.replace(/^ws:\/\//, "") + "…");
  try { ws = new WebSocket(addr); }
  catch (e) { enabled = false; setStatus("off", "bad address"); return; }

  ws.onopen = () => { wsAttempts = 0; setStatus("on", "connected — waiting for data"); };
  ws.onmessage = e => { if (typeof e.data === "string") handleLine(e.data); };
  ws.onclose = () => {
    ws = null;
    if (!enabled) { setStatus("off", "disconnected"); return; }
    const delay = Math.min(15000, 1000 * 2 ** wsAttempts++);
    setStatus("wait", "retrying in " + Math.round(delay / 1000) + " s…");
    wsTimer = setTimeout(wsConnect, delay);
  };
  ws.onerror = () => {};                    // onclose handles the retry
}

function wsDisconnect() {
  if (wsTimer) { clearTimeout(wsTimer); wsTimer = null; }
  if (ws) { const s = ws; ws = null; s.onclose = null; s.close(); }
}

// ---------- Web Serial transport ----------
async function serialConnect() {
  try {
    serialPort = await navigator.serial.requestPort();
    await serialPort.open({ baudRate: 115200 });
  } catch (e) {
    enabled = false;
    setStatus("off", serialPort ? "port open failed" : "no port chosen");
    serialPort = null;
    return;
  }
  setStatus("on", "serial open — waiting for data");
  const dec = new TextDecoder();
  let buf = "";
  try {
    serialReader = serialPort.readable.getReader();
    for (;;) {
      const { value, done } = await serialReader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) handleLine(line);
      }
    }
  } catch (e) {
    console.warn("[SPOTR] serial read ended:", e.message);
  } finally {
    try { serialReader && serialReader.releaseLock(); } catch (_) {}
    try { serialPort && await serialPort.close(); } catch (_) {}
    serialReader = null; serialPort = null;
    if (enabled) { enabled = false; setStatus("off", "serial disconnected"); }
  }
}

async function serialDisconnect() {
  if (serialReader) { try { await serialReader.cancel(); } catch (_) {} }
}

// ---------- Connect / disconnect ----------
function connect() {
  enabled = true;
  helloStation = null;
  rateEma = 0;
  if (transportSel.value === "serial") serialConnect();
  else wsConnect();
}
function disconnect() {
  enabled = false;
  wsDisconnect();
  serialDisconnect();
  setStatus("off", "disconnected");
}
connectBtn.addEventListener("click", () => (enabled ? disconnect() : connect()));

// liveness watchdog: connected but silent → say so, and don't let a stale
// rate readout linger on the status line
setInterval(() => {
  if (enabled && (ws || serialPort) && lastSampleWall &&
      Date.now() - lastSampleWall > LIVE_TIMEOUT_MS) {
    rateEma = 0;
    setStatus("wait", "connected · waiting for data…");
  }
}, 1000);
transportSel.addEventListener("change", () => {
  if (enabled) disconnect();
  addrInput.hidden = transportSel.value === "serial";
});

// ---------- URL autoconnect (?pi=ws://host:port | host:port | host) ----------
const piParam = new URLSearchParams(location.search).get("pi");
if (piParam) {
  addrInput.value = normalizeAddr(piParam);
  localStorage.setItem("spotr.pi.addr", addrInput.value);
  connect();
}
})();
