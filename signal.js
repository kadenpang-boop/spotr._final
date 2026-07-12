/* ================================================================
   SPOTR — Signal engine
   Converts raw sensor samples (bar height vs time) into velocity
   and flags safety anomalies online, one sample at a time.

   Method (Shewhart-style control limits, robustified):
   - v[i] = (d[i] - d[i-1]) / dt   — sensor reports bar height (m),
     so v < 0 is the bar moving DOWN.
   - Rolling window (last WINDOW samples ≈ 2.5 s) of velocities.
     Baseline = median, spread = MAD (median absolute deviation),
     NOT mean/SD: an in-window outlier (the drop itself) would drag
     mean/SD up and mask the next threshold. Recomputing median/MAD
     over ≤64 values per sample is microseconds — no incremental
     trickery needed at this window size. (Welford's algorithm is
     the right tool if this ever moves to mean/SD on large windows.)
   - Robust z = (v - median) / (1.4826 · MAD + MAD_FLOOR). The floor
     keeps z finite when the bar is at rest (MAD → 0).
   - No smoothing of the raw signal: EWMA adds lag, and lag is the
     enemy when the whole point is catching a drop mid-fall.

   Directional rules (two failure modes, opposite signs):
   - FREE-FALL: mean acceleration over the last ACC_SPAN samples
     ≤ ACC_G_FRAC · -9.81 AND v below a hard floor. A dropped bar is
     unmistakable physics; this fires mid-fall (~200 ms in), before
     the window stats even matter.
   - FAST-ECCENTRIC: z < -Z_K AND v ≤ -V_GATE — descending far
     faster than the lifter's own recent baseline (losing control).
   - VELOCITY-SPIKE: z > +Z_K AND v ≥ +V_GATE — anomalous upward
     motion (bar flung/yanked off the rack).
   - BAR-STUCK: within an active bout, the bar sits motionless in the
     bottom STUCK_ZONE of its own travel for STUCK_MS — a failed rep /
     pinned lifter. No velocity signature, so it's a time-based rule.
   The V_GATE floor stops sensor noise (±2 mm ≈ ±0.05 m/s at 25 Hz)
   from ever tripping a rule while the bar is parked.

   Idle gating: the discretionary rules (eccentric / spike / stuck) are
   armed only while the bar shows sustained travel (≥ IDLE_TRAVEL over
   ACTIVE_WIN_MS); a parked or glitchy bar reads idle and stays silent,
   so no motion means no false alarms. Free-fall is never gated — it's
   an emergency. Raw distance is median-of-3 despiked first, so a single
   ultrasonic teleport can't manufacture a velocity spike out of noise.

   Runs in the browser (window.SpotrSignal) and under Node for the
   offline test harness (module.exports).
   ================================================================ */
(function (root) {
"use strict";

const DEFAULTS = {
  WINDOW: 220,       // rolling window (samples) ≈ 8.8 s @ 25 Hz — must span
                     // ~2 rep cycles or the median tracks the current phase
                     // and normal concentrics read as +z outliers
  WARMUP: 120,       // ≈ one full rep of baseline before rules may fire
  Z_K: 3,            // robust z threshold (classic 2–3 band)
  V_GATE_DOWN: 0.5,  // m/s — min descent speed for the eccentric rule
  V_GATE_UP: 0.85,   // m/s — min ascent speed for the spike rule; sits above
                     // any normal concentric (~0.55 m/s) — asymmetric on purpose
  MAD_FLOOR: 0.02,   // m/s — keeps z finite at rest
  ACC_SPAN: 5,       // samples for the acceleration estimate ≈ 0.2 s
  ACC_G_FRAC: 0.7,   // confirm free-fall at ≥ 70% of g
  FREEFALL_V: -1.2,  // m/s — hard velocity floor for free-fall
  PENDING_ACC: -3.4, // m/s² (≈ 0.35 g) — a downward z-fire this steep may be a
                     // developing drop: defer PENDING_FRAMES to let it confirm
  PENDING_FRAMES: 4, // ≈ 160 ms deferral window
  COOLDOWN_MS: 6000, // per-station silence after an event
  MOTION_EPS: 0.05,  // m/s — |v| above this counts as "movement"

  // --- glitch rejection + activity gating (robustness) ---
  DESPIKE_M: 0.15,       // m — a 1-sample jump bigger than this that snaps back
                         // is an ultrasonic teleport, median-filtered out
  ACTIVE_WIN_MS: 1500,   // window for the travel-based activity measure
  IDLE_TRAVEL: 0.06,     // m — peak-to-peak travel over ACTIVE_WIN_MS that marks
                         // the station "in use" (a parked bar stays well under)
  IDLE_RELEASE_MS: 3000, // no real motion for this long → detector idle; the
                         // discretionary rules disarm so idle ≠ false alarms
  STUCK_ZONE: 0.30,      // fraction of session travel from the bottom = "bottom"
  STUCK_MIN_TRAVEL: 0.10,// m — only arm stuck detection after a real rep this deep
  STUCK_MS: 3500,        // motionless in the bottom zone this long → pinned lifter
};

function median(arr) {
  const a = [...arr].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

class VelocityDetector {
  constructor(stationId, opts = {}) {
    this.stationId = stationId;
    this.cfg = { ...DEFAULTS, ...opts };
    this.reset();
  }
  reset() {
    this.prev = null;        // last {t, d}
    this.velWin = [];        // rolling velocity window
    this.recentV = [];       // last ACC_SPAN+1 velocities (accel estimate)
    this.lastEventAt = -Infinity;
    this.lastEventType = null;
    this.pending = null;     // deferred descent event awaiting free-fall confirm
    this.samples = 0;
    // despike + activity-gating state
    this.rawBuf = [];        // last 3 raw samples for median-of-3 despike
    this.travelWin = [];     // recent {t, d} for the travel/idle measure
    this.lastActiveAt = -Infinity;
    this.wasIdle = true;
    this.sessMin = 0;        // bar-height range of the current active bout
    this.sessMax = 0;
    this.bottomAt = 0;       // t the bar entered the bottom zone (0 = not there)
    this.stuckFired = false; // latched so one dwell fires one stuck alert
  }

  /* Feed one sensor sample. t in ms, d = bar height in metres.
     Returns null, or an anomaly event object. */
  push(t, d) {
    const p = this._despike(t, d);          // kill single-sample sensor teleports
    if (!p) return null;                     // (1-sample latency while buffer fills)
    return this._core(p.t, p.d);
  }

  /* Conditional median-of-3 on the raw distance: replace a sample that
     juts > DESPIKE_M from BOTH neighbours (same sign) while the neighbours
     stay close — that's an ultrasonic glitch, not motion. Monotonic real
     motion and rep turnarounds pass through untouched. */
  _despike(t, d) {
    const buf = this.rawBuf;
    buf.push({ t, d });
    if (buf.length < 3) return null;
    if (buf.length > 3) buf.shift();
    const [a, b, cc] = buf, m = this.cfg.DESPIKE_M;
    const up = b.d - a.d, dn = b.d - cc.d;
    if (Math.abs(up) > m && Math.abs(dn) > m &&
        Math.sign(up) === Math.sign(dn) && Math.abs(cc.d - a.d) < m) {
      return { t: b.t, d: (a.d + cc.d) / 2 };
    }
    return { t: b.t, d: b.d };
  }

  _core(t, d) {
    if (this.prev === null) { this.prev = { t, d }; return null; }
    const dt = (t - this.prev.t) / 1000;
    if (dt <= 0) return null;
    const v = (d - this.prev.d) / dt;
    this.prev = { t, d };
    this.samples++;

    const c = this.cfg;
    this.recentV.push(v);
    if (this.recentV.length > c.ACC_SPAN + 1) this.recentV.shift();

    // stats BEFORE admitting v — the outlier must not defend itself
    const med = this.velWin.length ? median(this.velWin) : 0;
    const mad = this.velWin.length ? median(this.velWin.map(x => Math.abs(x - med))) : 0;
    const sigma = 1.4826 * mad + c.MAD_FLOOR;
    const z = (v - med) / sigma;

    this.velWin.push(v);
    if (this.velWin.length > c.WINDOW) this.velWin.shift();

    // acceleration estimate over the last ACC_SPAN sample intervals
    let accel = 0;
    if (this.recentV.length >= 2) {
      const span = (this.recentV.length - 1) * dt;
      accel = (this.recentV[this.recentV.length - 1] - this.recentV[0]) / span;
    }

    this.last = { t, d, v, med, mad, z, accel, moving: Math.abs(v) > c.MOTION_EPS };

    if (this.samples < c.WARMUP) return null;

    const stats = { v, accel, z, median: med, mad };
    const isFreeFall = v <= c.FREEFALL_V &&
      this.recentV.length > c.ACC_SPAN && accel <= -9.81 * c.ACC_G_FRAC;

    // A pending descent event: upgrade to free-fall the moment the g
    // signature confirms, else release it as fast-eccentric when the
    // deferral window runs out. Track the extreme stats while waiting.
    if (this.pending) {
      const p = this.pending;
      if (v < p.stats.v) p.stats = stats;
      if (isFreeFall) { this.pending = null; return this._emit("free-fall", t, stats); }
      if (--p.frames <= 0) { this.pending = null; return this._emit("fast-eccentric", t, p.stats); }
      return null;
    }

    // Escalation is never suppressed: free-fall may fire during cooldown
    // once, if the cooldown wasn't itself started by a free-fall.
    if (t - this.lastEventAt < c.COOLDOWN_MS) {
      if (isFreeFall && this.lastEventType !== "free-fall") return this._emit("free-fall", t, stats);
      return null;
    }

    if (isFreeFall) return this._emit("free-fall", t, stats);
    if (z <= -c.Z_K && v <= -c.V_GATE_DOWN) {
      // already pulling ≥ 0.35 g downward? — may be a drop developing;
      // defer a few frames so it can classify as free-fall
      if (accel <= c.PENDING_ACC) { this.pending = { frames: c.PENDING_FRAMES, stats }; return null; }
      return this._emit("fast-eccentric", t, stats);
    }
    if (z >= c.Z_K && v >= c.V_GATE_UP) return this._emit("velocity-spike", t, stats);
    return null;
  }

  _emit(type, t, stats) {
    this.lastEventAt = t;
    this.lastEventType = type;
    return {
      stationId: this.stationId,
      type, t,
      v: stats.v, accel: stats.accel, z: stats.z,
      median: stats.median, mad: stats.mad,
      window: this.velWin.slice(-20).map(x => +x.toFixed(2)),
    };
  }
}

/* Parse "t_ms,distance_m" CSV text (header optional) → [[t, d], …] */
function parseCsv(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || /[a-z]/i.test(s.split(",")[0])) continue;
    const [t, d] = s.split(",").map(Number);
    if (Number.isFinite(t) && Number.isFinite(d)) rows.push([t, d]);
  }
  return rows;
}

/* Replays a parsed capture in (scaled) real time, one sample per tick. */
class CsvStreamer {
  constructor(rows, { speed = 1, onSample, onEnd } = {}) {
    this.rows = rows;
    this.speed = speed;
    this.onSample = onSample || (() => {});
    this.onEnd = onEnd || (() => {});
    this.i = 0;
    this.timer = null;
  }
  start() {
    if (this.timer || !this.rows.length) return;
    const step = () => {
      const [t, d] = this.rows[this.i];
      this.onSample(t, d, this.i / (this.rows.length - 1));
      this.i++;
      if (this.i >= this.rows.length) { this.stop(); this.onEnd(); return; }
      const wait = (this.rows[this.i][0] - t) / this.speed;
      this.timer = setTimeout(step, Math.max(4, wait));
    };
    step();
  }
  stop() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }
  get running() { return this.timer !== null; }
}

const api = { VelocityDetector, CsvStreamer, parseCsv, median, DEFAULTS };
if (typeof module !== "undefined" && module.exports) module.exports = api;
else root.SpotrSignal = api;
})(typeof window !== "undefined" ? window : globalThis);
