# spotr. — Facility Console

Admin-facing occupancy dashboard for gym staff. Monitors **3 bench press** and
**3 squat rack** stations: each station is **IDLE** until movement (a de-rack,
a rep in progress) is detected, becomes **ACTIVE LIFT**, and automatically
reverts to IDLE after **5 minutes with no movement**.

No gym-goer accounts, no check-ins — this screen is for gym admins/workers only.

## Run it

Open `index.html` in a browser. No build step, no dependencies.
Copy `config.example.js` to `config.js` and add your Gemini + ElevenLabs
keys to enable AI triage and voice (everything else works without it).

- **`index.html?demo=1`** — self-driving occupancy demo: Bench Press 1 keeps
  lifting, Squat Rack 2 does a few reps then stops so you can watch the
  auto-idle countdown, alert and toast fire end-to-end (auto-idle 30 s).
- **`index.html?lab=bench-drop&speed=4`** — self-driving hazard demo: streams
  the dropped-weight capture through the detector; Gemini triages it and the
  assistant announces it by voice. Other scenarios: `bench-normal`,
  `squat-normal`, `squat-fast-eccentric`.
- **`index.html?pi=ws://<pi-ip>:8765`** — auto-connect to a live Raspberry Pi
  sensor node (see **Live hardware** below).
- Tabs are deep-linkable: `#bench`, `#squat`, `#alerts`.

## Hazard detection → AI triage → voice

1. **signal.js** computes velocity from raw sensor samples (bar height vs
   time) and applies rolling **median/MAD control limits** (robust z, k = 3,
   window ≈ 2 rep cycles) with directional rules: a **free-fall** rule
   (≈ 9.8 m/s² signature, fires mid-fall in ~250 ms), a **fast-eccentric**
   rule (descending far faster than the lifter's own baseline) and an
   upward **velocity-spike** rule. Median/MAD — not mean/SD — so the outlier
   can't mask itself; no smoothing on the raw signal, so no added lag.
2. **assistant.js** sends flagged events (station, machine type, peak v,
   est. acceleration, robust z, rolling stats, recent velocity window) to
   **Gemini** (`gemini-3.1-flash-lite`, JSON mode), which returns a severity
   level 1–3, a headline and a spoken line. The LLM is out of the sample
   loop on purpose — the detector runs per-sample locally; Gemini only
   triages events.
3. The alert lands in the log (SEVERITY 1/2/3 badge), the station card
   pulses amber/red, a toast fires, and **ElevenLabs** (voice "Sarah",
   `eleven_flash_v2_5`) speaks it through the SPOTR Assist dock —
   always naming the station and severity. If Gemini or ElevenLabs are
   unreachable, a local severity map and the browser's built-in voice
   keep the pipeline alive.

## Signal Lab (temporary test rig)

Until the hardware sensor exists, the simulator panel has a **Signal Lab**:
pick a recorded scenario (or **Load CSV…** with your own `t_ms,distance_m`
capture), pick a station and replay speed, and **Stream to Station**. The
replay feeds the exact pipeline the real sensor will: it drives the
idle/active dashboard via `SpotrSensors.motion()` and the hazard detector
in parallel, with a live v / median / MAD / robust-z readout while it runs.

Sample captures in `data/` (25 Hz synthetic ToF data, also embedded in
`data/samples.js` because `fetch()` of local files is blocked on `file://`):

| File | Contents |
|---|---|
| `bench-normal.csv` | 8 clean reps — raises no alerts |
| `bench-drop.csv` | 6 reps, then free-fall from lockout to the safeties |
| `squat-normal.csv` | 7 clean reps — raises no alerts |
| `squat-fast-eccentric.csv` | rep 4 descends ~3.5× faster than baseline |

## Tabs

| Tab | What it shows |
|---|---|
| **Bench Press** | Live status cards for Bench 1–3 (bench silhouette watermark) |
| **Squat Rack** | Live status cards for Squat 1–3 (squat silhouette watermark) |
| **Alert Log** | Every station event — lift starts, auto-idles, long sessions, staff resets — with per-row delete, All/Bench/Squat filters and Clear All. Persisted in `localStorage`. |

Active cards show elapsed lift time, time since last motion, and a countdown
bar to the auto-idle revert (turns amber when it's imminent). Staff can force
a station back to idle with **Mark idle**.

## Live hardware — Raspberry Pi sensor node

The **Pi Sensor Bridge** section of the simulator panel connects the console
to real hardware. Two transports, one NDJSON protocol:

| Node | Transport | File |
|---|---|---|
| Raspberry Pi (Raspberry Pi OS **or QNX**) | Wi-Fi / WebSocket | `pi/spotr_pi.py` |
| Raspberry Pi **Pico** + HC-SR04 (MicroPython) | USB serial (Web Serial, Chrome/Edge) | `pi/pico_main.py` |

`spotr_pi.py` is **pure stdlib** (built-in RFC 6455 WebSocket server) — no
`pip install` needed, so it runs on locked-down Pythons (QNX, PEP 668).

**Wrap an existing sensor program** (e.g. QNX `~/safety_spotter`) — pipe its
output in; bare numbers, `Distance: 23.4 cm` lines, `t_ms,d` CSV and native
protocol JSON are all accepted, and any line it prints containing
*alert/warning/danger/drop/fall* is raised as a dashboard alert:

```bash
./your_sensor_program | python3 spotr_pi.py --from-stdin --unit cm
```

**Or read the HC-SR04 directly** (Raspberry Pi OS; gpiozero preinstalled;
TRIG GPIO 15, ECHO GPIO 16 by default — override with `--trig/--echo`):

```bash
python3 spotr_pi.py --station bench-1        # ws://<pi-ip>:8765
```

**In the console**: open the Pi Sensor Bridge panel, enter `ws://<pi-ip>:8765`
(or `raspberrypi.local:8765`), Connect — or just open
`index.html?pi=<pi-ip>`. The address persists in `localStorage`.
For the Pico: flash `pi/pico_main.py` as `main.py`, pick **USB Serial (Pico)**
and choose the COM port when prompted.

Every sample flows through the **same robust-z pipeline as the Signal Lab**
(`VelocityDetector` → Gemini triage → ElevenLabs voice) and drives the
idle/active dashboard via `SpotrSensors.motion()`. The node also runs a tiny
**on-device guard** (free-fall g-signature + floor impact) so an alert
reaches the console even if the browser connected mid-event before its
rolling baseline warmed up; `bridge.js` de-duplicates the two paths with a
6 s per-station gate, mirroring the detector's own cooldown.

Protocol (one JSON object per WebSocket message / serial line — bare
`t_ms,distance_m` CSV lines are also accepted):

```json
{"type":"hello","station":"bench-1","source":"PI HC-SR04","rate":25}
{"type":"sample","t":123456,"d":0.482}
{"type":"alert","alert":"free-fall","v":-2.1,"accel":-9.2,"detail":"..."}
```

No hardware handy? `python3 pi/spotr_pi.py --mock` serves a synthetic lifter
(steady reps, then a bar drop) on `ws://127.0.0.1:8765` — connect the bridge
to it and watch both alert paths fire. `--mock --stdout` just prints the
NDJSON for eyeballing.

## Sensor integration (hardware team)

The dashboard is transport-agnostic. All ingestion goes through
`window.SpotrSensors`; the bottom-right **Sensor Simulator** panel and the
Pi bridge use the exact same API:

```js
SpotrSensors.motion("bench-1");            // call on EVERY movement event
SpotrSensors.setSource("bench-1", "CAM-04"); // label the feed on the card
SpotrSensors.setInactivityTimeout(ms);     // override the 5-min window
SpotrSensors.stations();                   // state snapshot of all stations
SpotrSensors.onChange((station, prev, next, reason) => { /* ... */ });
```

Station ids: `bench-1..3`, `squat-1..3`. Example WebSocket bridge:

```js
ws.onmessage = e => SpotrSensors.motion(JSON.parse(e.data).station);
```

## Files

- `index.html` — markup (three tabs, simulator + Signal Lab, assistant dock)
- `styles.css` — all styling, watermarks, falling-icon ambience
- `app.js` — state machine, alert log, `SpotrSensors` API, `SpotrConsole` bridge
- `signal.js` — velocity + rolling median/MAD hazard detector, CSV streamer
  (also runs under Node for offline testing)
- `assistant.js` — Gemini severity triage + ElevenLabs voice + assistant dock
- `lab.js` — Signal Lab test rig (scenario replay, custom CSV, URL autostart)
- `bridge.js` — Pi sensor bridge (WebSocket + Web Serial ingestion, alert de-dup)
- `pi/spotr_pi.py` — Raspberry Pi sensor node (HC-SR04 → WebSocket, mock mode)
- `pi/pico_main.py` — Pico/MicroPython sensor node (HC-SR04 → USB serial)
- `config.js` — API keys (**gitignored**; copy from `config.example.js`)
- `data/` — sample sensor captures (CSV + embedded `samples.js`)
- `assets/` — silhouettes (`chestbg`, `squatbg`) + equipment icons (`bg1–bg10`)
  used for the ambient falling-icon background
- `spotr-demo.html`, `spotr-dashboard.html` — earlier prototypes (superseded)
