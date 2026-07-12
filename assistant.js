/* ================================================================
   SPOTR — Safety assistant
   Takes anomaly events from the signal engine, has Gemini triage a
   severity level (1–3) from the rolling-window telemetry, then
   announces it: dashboard alert + toast + station flash + spoken
   voice line via ElevenLabs (station name and severity included).

   The LLM is deliberately OUT of the sample loop — the local
   detector (signal.js) does the per-sample math; Gemini only sees
   flagged events, so latency and cost stay sane. If Gemini or
   ElevenLabs are unreachable, a local severity map and the
   browser's speechSynthesis keep the alert path alive.
   ================================================================ */
(() => {
"use strict";

const CFG = window.SPOTR_CONFIG || null;
const $ = id => document.getElementById(id);

const TYPE_INFO = {
  "free-fall":      { noun: "possible dropped bar",       hint: 3 },
  "fast-eccentric": { noun: "uncontrolled descent",       hint: 2 },
  "velocity-spike": { noun: "abnormal upward bar motion", hint: 2 },
};
const SEV_WORD = { 1: "one", 2: "two", 3: "three" };

// ---------- Dock UI ----------
const dock = $("assistant"), statusEl = $("asstStatus"), captionEl = $("asstCaption");
const muteBtn = $("asstMute"), testBtn = $("asstTest");

let muted = localStorage.getItem("spotr.voice.muted") === "1";

function setState(state, status) {
  dock.classList.remove("analyzing", "speaking", "offline");
  if (state !== "idle") dock.classList.add(state);
  statusEl.textContent = status;
}
function caption(text) { captionEl.textContent = text; }

function refreshMuteBtn() {
  muteBtn.textContent = muted ? "🔇" : "🔊";
  muteBtn.title = muted ? "Unmute voice" : "Mute voice";
  dock.classList.toggle("muted", muted);
}
muteBtn.addEventListener("click", () => {
  muted = !muted;
  localStorage.setItem("spotr.voice.muted", muted ? "1" : "0");
  if (muted) stopAudio();
  refreshMuteBtn();
});
testBtn.addEventListener("click", () => {
  speak("Voice check. spotr. assistant online and monitoring all six stations.");
});
refreshMuteBtn();
if (!CFG) setState("offline", "no config.js — local fallbacks only");
else setState("idle", "standing by");

// ---------- Voice (ElevenLabs → speechSynthesis fallback) ----------
const queue = [];
let currentAudio = null, speaking = false;

function stopAudio() {
  queue.length = 0;
  if (currentAudio) { currentAudio.pause(); currentAudio = null; }
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  speaking = false;
  setState("idle", "standing by");
}

/* The brand is written "spotr." but must be SPOKEN "spotter" — a TTS engine
   reads the literal string otherwise. Applied only on the way to the voice
   engines; the on-screen caption keeps the stylized brand.
   The trailing dot is usually part of the wordmark rather than a sentence
   end, so it's dropped ("spotr. assistant online" → "Spotter assistant
   online") — but it's KEPT when it genuinely closes a sentence, i.e. at end
   of string or before a capitalised next word, so the voice doesn't run two
   sentences together ("This is spotr. Severity level three…"). */
function voiceText(text) {
  return text.replace(/\bspotr\b(\.?)/gi, (m, dot, i) => {
    if (!dot) return "Spotter";
    const rest = text.slice(i + m.length);
    const endsSentence = /^\s*$/.test(rest) || /^\s+["'(]?[A-Z]/.test(rest);
    return endsSentence ? "Spotter." : "Spotter";
  });
}

async function ttsBlob(text) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 9000);
  try {
    const res = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${CFG.ELEVENLABS_VOICE_ID}?output_format=mp3_44100_64`,
      {
        method: "POST",
        headers: { "xi-api-key": CFG.ELEVENLABS_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ text, model_id: CFG.ELEVENLABS_MODEL }),
        signal: ctl.signal,
      });
    if (!res.ok) throw new Error("TTS HTTP " + res.status);
    return await res.blob();
  } finally { clearTimeout(timer); }
}

function speakFallback(text) {
  return new Promise(resolve => {
    if (!("speechSynthesis" in window)) return resolve();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.05;
    u.onend = u.onerror = () => resolve();
    speechSynthesis.speak(u);
  });
}

async function playNext() {
  if (speaking) return;
  const text = queue.shift();
  if (text === undefined) { setState("idle", "standing by"); return; }
  speaking = true;
  setState("speaking", "speaking");
  caption(text);                 // caption shows the brand as written
  const spoken = voiceText(text); // voice says "Spotter"
  try {
    if (!CFG) throw new Error("no config");
    const blob = await ttsBlob(spoken);
    await new Promise((resolve) => {
      const audio = new Audio(URL.createObjectURL(blob));
      currentAudio = audio;
      audio.onended = audio.onerror = () => { URL.revokeObjectURL(audio.src); resolve(); };
      audio.play().catch(() => resolve()); // autoplay blocked → caption still shown
    });
  } catch (err) {
    console.warn("[SPOTR] ElevenLabs unavailable, using browser voice:", err.message);
    if (!muted) await speakFallback(spoken);
  } finally {
    currentAudio = null;
    speaking = false;
    playNext();
  }
}

function speak(text) {
  if (muted) { caption(text); return; }
  if (queue.length >= 2) queue.shift(); // never build a backlog of stale alerts
  queue.push(text);
  playNext();
}

// ---------- Severity triage (Gemini) ----------
const SYSTEM_PROMPT =
  'You are the safety triage engine for spotr., a gym rack monitoring system. ' +
  'You receive telemetry for ONE anomaly flagged by a rolling median/MAD control-chart detector watching barbell velocity. ' +
  'Machine types: bench press or squat rack. Negative velocity = bar moving down. ' +
  'Severity guide: 3 = lifter likely in danger NOW (free-fall / dropped bar, acceleration near -9.8 m/s²); ' +
  '2 = losing control, staff should check immediately (descent far faster than their own baseline); ' +
  '1 = irregular but plausibly intentional (racking, unloading plates, minor spike). ' +
  'Weigh the z-score against the physics: a huge |z| with modest velocity is less urgent than a true g-signature. ' +
  'Reply ONLY with JSON: {"severity": 1|2|3, "headline": "<max 7 words>", ' +
  '"speech": "<max 28 words, calm professional spoken alert; MUST include the station name verbatim and the phrase severity level one/two/three>"}';

async function assessWithGemini(event, station) {
  const telemetry = {
    station: station.label,
    machine_type: station.group === "bench" ? "bench press" : "squat rack",
    anomaly_type: event.type,
    peak_velocity_mps: +event.v.toFixed(2),
    est_acceleration_mps2: +event.accel.toFixed(1),
    robust_z_score: +event.z.toFixed(1),
    rolling_median_mps: +event.median.toFixed(3),
    rolling_mad_mps: +event.mad.toFixed(3),
    recent_velocity_window_mps: event.window,
  };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 7000);
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${CFG.GEMINI_MODEL}:generateContent?key=${CFG.GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: JSON.stringify(telemetry) }] }],
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          generationConfig: { responseMimeType: "application/json", temperature: 0.2, maxOutputTokens: 300 },
        }),
        signal: ctl.signal,
      });
    if (!res.ok) throw new Error("Gemini HTTP " + res.status);
    const data = await res.json();
    const out = JSON.parse(data.candidates[0].content.parts[0].text);
    const severity = Math.min(3, Math.max(1, Math.round(+out.severity) || TYPE_INFO[event.type].hint));
    let speech = String(out.speech || "").trim();
    if (!speech.toLowerCase().includes(station.label.toLowerCase()))
      speech = `At ${station.label}: ` + speech;
    return { severity, headline: String(out.headline || "").trim() || localHeadline(event, severity), speech, source: "gemini" };
  } finally { clearTimeout(timer); }
}

function localHeadline(event, severity) {
  return `Severity ${severity} — ${TYPE_INFO[event.type].noun}`;
}
function localAssess(event, station) {
  const severity = TYPE_INFO[event.type].hint;
  return {
    severity,
    headline: localHeadline(event, severity),
    speech: `Attention. Severity level ${SEV_WORD[severity]} alert on ${station.label}. ` +
            `Detected ${TYPE_INFO[event.type].noun}. Please check the lifter now.`,
    source: "local",
  };
}

// ---------- Hazard pipeline ----------
async function handleHazard(event) {
  const station = window.SpotrConsole.station(event.stationId);
  if (!station) return;

  setState("analyzing", "analyzing telemetry");
  caption(`Analyzing ${TYPE_INFO[event.type].noun} on ${station.label} — v ${event.v.toFixed(2)} m/s, z ${event.z.toFixed(1)}…`);

  let result;
  try {
    if (!CFG) throw new Error("no config");
    result = await assessWithGemini(event, station);
  } catch (err) {
    console.warn("[SPOTR] Gemini unavailable, local severity map used:", err.message);
    result = localAssess(event, station);
  }

  const detail =
    `${TYPE_INFO[event.type].noun} — v ${event.v.toFixed(2)} m/s, ` +
    `a ${event.accel.toFixed(1)} m/s², z ${event.z.toFixed(1)}` +
    ` (${result.source === "gemini" ? "Gemini" : "local"}: severity ${result.severity})`;

  window.SpotrConsole.addAlert(event.stationId, "sev-" + result.severity, detail);
  window.SpotrConsole.hazard(event.stationId, result.severity);
  window.SpotrConsole.toast(
    result.severity >= 3 ? "alarm" : "warn",
    `SEVERITY ${result.severity} · ${station.label}`,
    result.headline
  );
  speak(result.speech);
}

window.SpotrAssistant = Object.freeze({ handleHazard, speak, get muted() { return muted; } });
})();
