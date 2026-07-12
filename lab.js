/* ================================================================
   SPOTR — Signal Lab (temporary test rig until hardware arrives)
   Replays a recorded sensor capture (t_ms, distance_m CSV) into the
   exact pipeline the real sensor will feed:
     sample → SpotrSignal.VelocityDetector → SpotrAssistant.handleHazard
              └→ SpotrSensors.motion() while the bar is moving,
                 so streaming also drives the idle/active dashboard.
   Scenarios come embedded from data/samples.js (fetch of local CSVs
   is blocked on file://); the file picker accepts any real capture.
   URL autostart for demos: index.html?lab=bench-drop&speed=4
   ================================================================ */
(() => {
"use strict";

const $ = id => document.getElementById(id);
const SAMPLES = window.SPOTR_SAMPLES || {};
const { VelocityDetector, CsvStreamer, parseCsv } = window.SpotrSignal;

const scenarioSel = $("labScenario"), speedSel = $("labSpeed");
const streamBtn = $("labStream"), fileInput = $("labFile");
const readout = $("labReadout"), progress = $("labProgress");
const stationSel = $("simStation");

let streamer = null, detector = null, customRows = null;

// ---------- Scenario list ----------
for (const [key, s] of Object.entries(SAMPLES)) {
  const opt = document.createElement("option");
  opt.value = key; opt.textContent = s.label;
  scenarioSel.appendChild(opt);
}
const customOpt = document.createElement("option");
customOpt.value = "__custom__"; customOpt.textContent = "Custom CSV…"; customOpt.hidden = true;
scenarioSel.appendChild(customOpt);

// Picking a scenario retargets the station select to a matching machine
scenarioSel.addEventListener("change", () => {
  const s = SAMPLES[scenarioSel.value];
  if (s && !stationSel.value.startsWith(s.group)) stationSel.value = s.group + "-1";
});

// ---------- Live readout ----------
const cells = {};
for (const k of ["v", "med", "mad", "z"]) cells[k] = readout.querySelector(`[data-cell="${k}"]`);
function paintReadout(last) {
  cells.v.textContent = last ? last.v.toFixed(2) : "–";
  cells.med.textContent = last ? last.med.toFixed(3) : "–";
  cells.mad.textContent = last ? last.mad.toFixed(3) : "–";
  cells.z.textContent = last ? last.z.toFixed(1) : "–";
  cells.z.classList.toggle("hot", !!last && Math.abs(last.z) >= 3);
}

// ---------- Streaming ----------
function setRunning(on) {
  streamBtn.textContent = on ? "Stop Stream" : "Stream to Station";
  streamBtn.classList.toggle("running", on);
  readout.hidden = !on;
  progress.hidden = !on;
}

function stopStream() {
  if (streamer) streamer.stop();
  streamer = null; detector = null;
  setRunning(false);
  paintReadout(null);
  progress.firstElementChild.style.width = "0%";
}

function startStream() {
  const stationId = stationSel.value;
  let rows;
  if (scenarioSel.value === "__custom__") {
    rows = customRows;
  } else {
    const s = SAMPLES[scenarioSel.value];
    rows = s ? parseCsv(s.csv) : null;
  }
  if (!rows || rows.length < 2) return;

  detector = new VelocityDetector(stationId);
  let lastMotionPing = 0;
  streamer = new CsvStreamer(rows, {
    speed: +speedSel.value || 1,
    onSample(t, d, frac) {
      const ev = detector.push(t, d);
      const last = detector.last;
      if (last && last.moving && t - lastMotionPing > 200) {
        lastMotionPing = t;
        window.SpotrSensors.setSource(stationId, "CSV REPLAY");
        window.SpotrSensors.motion(stationId);
      }
      paintReadout(last);
      progress.firstElementChild.style.width = (frac * 100).toFixed(1) + "%";
      if (ev) window.SpotrAssistant.handleHazard(ev);
    },
    onEnd() { setRunning(false); streamer = null; },
  });
  setRunning(true);
  streamer.start();
}

streamBtn.addEventListener("click", () => (streamer ? stopStream() : startStream()));

// ---------- Custom CSV upload ----------
fileInput.addEventListener("change", () => {
  const f = fileInput.files && fileInput.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => {
    customRows = parseCsv(String(reader.result));
    if (customRows.length < 2) { alert("Couldn't parse that file — expected t_ms,distance_m rows."); return; }
    customOpt.hidden = false;
    customOpt.textContent = `Custom: ${f.name} (${customRows.length} rows)`;
    scenarioSel.value = "__custom__";
  };
  reader.readAsText(f);
});

// ---------- URL autostart (?lab=<scenario>&station=<id>&speed=<n>) ----------
const params = new URLSearchParams(location.search);
const auto = params.get("lab");
if (auto && SAMPLES[auto]) {
  scenarioSel.value = auto;
  scenarioSel.dispatchEvent(new Event("change"));
  if (params.get("station")) stationSel.value = params.get("station");
  if (params.get("speed")) speedSel.value = params.get("speed");
  startStream();
}
})();
