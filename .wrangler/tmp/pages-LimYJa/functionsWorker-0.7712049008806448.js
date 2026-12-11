var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// ../src/metrics-agg.mjs
var ALLOWED_APPS = /* @__PURE__ */ new Set(["hub", "luka-sim", "cockpit", "analytics", "beat-the-bot"]);
var ALLOWED_ENVS = /* @__PURE__ */ new Set(["pages", "local"]);
var ALLOWED_CATEGORIES = /* @__PURE__ */ new Set([
  "nav",
  "speech",
  "motion",
  "vision",
  "safety",
  "trellis",
  "media",
  "game",
  "perf",
  "error"
]);
var ALLOWED_EVENTS = /* @__PURE__ */ new Set([
  "app_view",
  "app_launch",
  "sim_boot",
  "gesture_play",
  "speech_turn",
  "voice_interrupt",
  "vision_session",
  "vision_guard",
  "safety_profile",
  "safety_hold",
  "safety_packet_inspect",
  "safety_snapshot",
  "trellis_event",
  "head_pad_use",
  "hand_preset",
  "hand_calibrate",
  "recording_play",
  "reel_interaction",
  "game_event",
  "camera_preset",
  "telemetry_connect",
  "runtime_error"
]);
var FORBIDDEN_META_KEYS = /* @__PURE__ */ new Set([
  "transcript",
  "text",
  "prompt",
  "reply",
  "message",
  "audio",
  "email",
  "ip",
  "token",
  "authorization",
  "cookie",
  "password",
  "secret"
]);
var MAX_BATCH_EVENTS = 40;
var MAX_META_BYTES = 1024;
function cleanStr(val, maxLen = 80) {
  if (typeof val !== "string") return "";
  return val.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, maxLen);
}
__name(cleanStr, "cleanStr");
function sanitizeMeta(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  let keys = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (keys >= 16) break;
    const key = cleanStr(k, 36);
    if (!key || FORBIDDEN_META_KEYS.has(key.toLowerCase())) continue;
    if (typeof v === "number" && Number.isFinite(v)) {
      out[key] = Math.round(v * 1e3) / 1e3;
      keys += 1;
    } else if (typeof v === "boolean") {
      out[key] = v;
      keys += 1;
    } else if (typeof v === "string") {
      out[key] = cleanStr(v, 96);
      keys += 1;
    } else if (Array.isArray(v)) {
      out[key] = v.slice(0, 8).map((item) => typeof item === "string" ? cleanStr(item, 48) : typeof item === "number" && Number.isFinite(item) ? item : null).filter((x) => x !== null);
      keys += 1;
    }
  }
  const encoded = JSON.stringify(out);
  if (encoded.length > MAX_META_BYTES) {
    return { truncated: true };
  }
  return out;
}
__name(sanitizeMeta, "sanitizeMeta");
function sanitizeEventBatch(body, { defaultEnv = "pages", nowMs = Date.now() } = {}) {
  const rawList = Array.isArray(body?.events) ? body.events : body && typeof body === "object" && body.event ? [body] : [];
  if (!rawList.length) {
    return { ok: false, error: "events array is required", events: [], rejected: 0 };
  }
  if (rawList.length > MAX_BATCH_EVENTS) {
    return { ok: false, error: `batch exceeds max ${MAX_BATCH_EVENTS} events`, events: [], rejected: rawList.length };
  }
  const minTs = nowMs - 7 * 86400 * 1e3;
  const maxTs = nowMs + 5 * 60 * 1e3;
  const events = [];
  let rejected = 0;
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object") {
      rejected += 1;
      continue;
    }
    const app = cleanStr(raw.app, 24);
    const event = cleanStr(raw.event, 40);
    const category = cleanStr(raw.category, 24);
    const env = ALLOWED_ENVS.has(raw.env) ? raw.env : defaultEnv;
    const sessionId = cleanStr(raw.session_id || raw.sessionId, 48);
    if (!ALLOWED_APPS.has(app) || !ALLOWED_EVENTS.has(event) || !ALLOWED_CATEGORIES.has(category) || !sessionId) {
      rejected += 1;
      continue;
    }
    const rawTs = Number(raw.ts);
    const ts = Number.isFinite(rawTs) && rawTs >= minTs && rawTs <= maxTs ? Math.round(rawTs) : nowMs;
    const label = cleanStr(raw.label ?? "", 80);
    const rawVal = raw.value;
    const value = typeof rawVal === "number" && Number.isFinite(rawVal) ? Math.round(rawVal * 1e3) / 1e3 : null;
    const meta = sanitizeMeta(raw.meta);
    events.push({
      ts,
      session_id: sessionId,
      env,
      app,
      event,
      category,
      label,
      value,
      meta_json: JSON.stringify(meta)
    });
  }
  return { ok: events.length > 0, events, rejected };
}
__name(sanitizeEventBatch, "sanitizeEventBatch");
function inc(map, key, by = 1) {
  if (!key) return;
  map.set(key, (map.get(key) || 0) + by);
}
__name(inc, "inc");
function topEntries(map, limit = 12) {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([name, count]) => ({ name, count }));
}
__name(topEntries, "topEntries");
function safeParseMeta(row) {
  if (row.meta && typeof row.meta === "object") return row.meta;
  try {
    return row.meta_json ? JSON.parse(row.meta_json) : {};
  } catch {
    return {};
  }
}
__name(safeParseMeta, "safeParseMeta");
function aggregateMetrics(rows, { days = 7, nowMs = Date.now() } = {}) {
  const safeDays = Math.max(1, Math.min(90, Math.round(Number(days) || 7)));
  const sinceMs = nowMs - safeDays * 86400 * 1e3;
  const filtered = (rows || []).filter((r) => Number(r.ts) >= sinceMs);
  const sessions = /* @__PURE__ */ new Set();
  const byApp = /* @__PURE__ */ new Map();
  const appLaunches = /* @__PURE__ */ new Map();
  const gestures = /* @__PURE__ */ new Map();
  const gestureSources = /* @__PURE__ */ new Map();
  const speechModes = /* @__PURE__ */ new Map();
  const llmProviders = /* @__PURE__ */ new Map();
  const ttsProviders = /* @__PURE__ */ new Map();
  const visionModes = /* @__PURE__ */ new Map();
  const visionGuardReasons = /* @__PURE__ */ new Map();
  const safetyProfiles = /* @__PURE__ */ new Map();
  const safetyClamps = /* @__PURE__ */ new Map();
  const trellisActions = /* @__PURE__ */ new Map();
  const recordings = /* @__PURE__ */ new Map();
  const renderers = /* @__PURE__ */ new Map();
  const dailyMap = /* @__PURE__ */ new Map();
  for (let i = safeDays - 1; i >= 0; i--) {
    const dayKey = new Date(nowMs - i * 86400 * 1e3).toISOString().slice(0, 10);
    dailyMap.set(dayKey, { day: dayKey, events: 0, sessions: /* @__PURE__ */ new Set(), turns: 0, gestures: 0 });
  }
  let speechTurns = 0;
  let asrMsSum = 0;
  let asrMsCount = 0;
  let llmMsSum = 0;
  let llmMsCount = 0;
  let totalClaimsExtracted = 0;
  let fpsSum = 0;
  let fpsCount = 0;
  let bootMsSum = 0;
  let bootMsCount = 0;
  let softHoldCount = 0;
  let dryRunInspectCount = 0;
  let peakSpeedMax = 0;
  let peakAccelMax = 0;
  let peakWristLoadMax = 0;
  let visionSessions = 0;
  let visionDurationSec = 0;
  let visionGuardEvents = 0;
  let errorCount = 0;
  for (const r of filtered) {
    const meta = safeParseMeta(r);
    sessions.add(r.session_id);
    inc(byApp, r.app);
    const dayKey = new Date(Number(r.ts)).toISOString().slice(0, 10);
    let bucket = dailyMap.get(dayKey);
    if (!bucket) {
      bucket = { day: dayKey, events: 0, sessions: /* @__PURE__ */ new Set(), turns: 0, gestures: 0 };
      dailyMap.set(dayKey, bucket);
    }
    bucket.events += 1;
    bucket.sessions.add(r.session_id);
    switch (r.event) {
      case "app_launch":
        inc(appLaunches, r.label || meta.target || "unknown");
        break;
      case "sim_boot":
        if (meta.renderer) inc(renderers, String(meta.renderer));
        if (typeof r.value === "number" && r.value > 0 && r.value < 6e4) {
          bootMsSum += r.value;
          bootMsCount += 1;
        }
        break;
      case "gesture_play":
        inc(gestures, r.label || "unknown");
        if (meta.source) inc(gestureSources, String(meta.source));
        bucket.gestures += 1;
        break;
      case "speech_turn":
        speechTurns += 1;
        bucket.turns += 1;
        inc(speechModes, r.label || meta.mode || "text");
        if (meta.llm) inc(llmProviders, String(meta.llm));
        if (meta.tts) inc(ttsProviders, String(meta.tts));
        if (meta.gesture) inc(gestures, String(meta.gesture));
        if (typeof meta.asrMs === "number" && meta.asrMs > 0) {
          asrMsSum += meta.asrMs;
          asrMsCount += 1;
        }
        if (typeof meta.llmMs === "number" && meta.llmMs > 0) {
          llmMsSum += meta.llmMs;
          llmMsCount += 1;
        }
        if (typeof meta.claims === "number" && meta.claims > 0) {
          totalClaimsExtracted += meta.claims;
        }
        break;
      case "vision_session":
        visionSessions += 1;
        inc(visionModes, r.label || meta.source || "camera");
        if (typeof r.value === "number" && r.value > 0) {
          visionDurationSec += r.value;
        }
        break;
      case "vision_guard":
        visionGuardEvents += 1;
        inc(visionGuardReasons, r.label || meta.reason || "unknown");
        break;
      case "safety_profile":
        inc(safetyProfiles, r.label || "hardware");
        break;
      case "safety_hold":
        if (meta.enabled !== false) softHoldCount += 1;
        break;
      case "safety_packet_inspect":
        dryRunInspectCount += 1;
        break;
      case "safety_snapshot":
        if (typeof meta.fps === "number" && meta.fps > 0 && meta.fps <= 240) {
          fpsSum += meta.fps;
          fpsCount += 1;
        }
        if (typeof meta.peakSpeed === "number") peakSpeedMax = Math.max(peakSpeedMax, meta.peakSpeed);
        if (typeof meta.peakAccel === "number") peakAccelMax = Math.max(peakAccelMax, meta.peakAccel);
        if (typeof meta.wristLoadMax === "number") peakWristLoadMax = Math.max(peakWristLoadMax, meta.wristLoadMax);
        if (Array.isArray(meta.clamps)) {
          for (const c of meta.clamps) inc(safetyClamps, String(c));
        }
        break;
      case "trellis_event":
        inc(trellisActions, r.label || "commit");
        break;
      case "recording_play":
        inc(recordings, r.label || "unknown");
        break;
      case "runtime_error":
        errorCount += 1;
        break;
      default:
        break;
    }
  }
  const timeline = [...dailyMap.values()].sort((a, b) => a.day.localeCompare(b.day)).map((b) => ({
    day: b.day,
    events: b.events,
    sessions: b.sessions.size,
    turns: b.turns,
    gestures: b.gestures
  }));
  const totalGestures = [...gestures.values()].reduce((acc, n) => acc + n, 0);
  return {
    windowDays: safeDays,
    sinceIso: new Date(sinceMs).toISOString(),
    generatedAt: new Date(nowMs).toISOString(),
    overview: {
      totalEvents: filtered.length,
      uniqueSessions: sessions.size,
      speechTurns,
      gesturesPlayed: totalGestures,
      visionSessions,
      visionDurationSec: Math.round(visionDurationSec),
      visionGuardEvents,
      softHoldCount,
      dryRunInspectCount,
      totalClaimsExtracted,
      avgFps: fpsCount ? Math.round(fpsSum / fpsCount) : null,
      avgBootMs: bootMsCount ? Math.round(bootMsSum / bootMsCount) : null,
      avgAsrMs: asrMsCount ? Math.round(asrMsSum / asrMsCount) : null,
      avgLlmMs: llmMsCount ? Math.round(llmMsSum / llmMsCount) : null,
      errorCount
    },
    timeline,
    apps: topEntries(byApp, 10),
    appLaunches: topEntries(appLaunches, 10),
    gestures: topEntries(gestures, 15),
    gestureSources: topEntries(gestureSources, 6),
    speech: {
      modes: topEntries(speechModes, 8),
      llmProviders: topEntries(llmProviders, 8),
      ttsProviders: topEntries(ttsProviders, 8),
      avgAsrMs: asrMsCount ? Math.round(asrMsSum / asrMsCount) : null,
      avgLlmMs: llmMsCount ? Math.round(llmMsSum / llmMsCount) : null
    },
    vision: {
      modes: topEntries(visionModes, 8),
      guardReasons: topEntries(visionGuardReasons, 10),
      sessions: visionSessions,
      totalDurationSec: Math.round(visionDurationSec),
      guardTriggers: visionGuardEvents
    },
    safety: {
      profiles: topEntries(safetyProfiles, 6),
      topClamps: topEntries(safetyClamps, 12),
      softHoldCount,
      dryRunInspectCount,
      peakSpeedRadS: Number(peakSpeedMax.toFixed(2)),
      peakAccelRadS2: Number(peakAccelMax.toFixed(2)),
      peakWristLoadPct: Math.round(peakWristLoadMax)
    },
    trellis: {
      actions: topEntries(trellisActions, 10),
      totalClaimsExtracted
    },
    perf: {
      renderers: topEntries(renderers, 4),
      avgFps: fpsCount ? Math.round(fpsSum / fpsCount) : null,
      avgBootMs: bootMsCount ? Math.round(bootMsSum / bootMsCount) : null,
      recordings: topEntries(recordings, 8)
    }
  };
}
__name(aggregateMetrics, "aggregateMetrics");
function csvCell(v) {
  const s = v === null || v === void 0 ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
__name(csvCell, "csvCell");
function eventsToCsv(rows) {
  const header = "ts,iso,session_id,env,app,event,category,label,value,meta_json";
  const lines = [header];
  for (const r of rows || []) {
    lines.push([
      r.ts,
      new Date(Number(r.ts)).toISOString(),
      r.session_id,
      r.env,
      r.app,
      r.event,
      r.category,
      r.label || "",
      r.value ?? "",
      r.meta_json || "{}"
    ].map(csvCell).join(","));
  }
  return `${lines.join("\n")}
`;
}
__name(eventsToCsv, "eventsToCsv");
function eventsToJsonl(rows) {
  return (rows || []).map((r) => JSON.stringify(r)).join("\n") + ((rows || []).length ? "\n" : "");
}
__name(eventsToJsonl, "eventsToJsonl");

// api/metrics/export.js
var CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Cache-Control": "no-store"
};
async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}
__name(onRequestOptions, "onRequestOptions");
async function onRequestGet(context) {
  const db = context.env?.LUKA_METRICS_DB;
  if (!db) {
    return new Response(JSON.stringify({ ok: false, error: "metrics_db_unbound" }), {
      status: 503,
      headers: { "Content-Type": "application/json", ...CORS }
    });
  }
  const url = new URL(context.request.url);
  const days = Math.max(1, Math.min(90, Math.round(Number(url.searchParams.get("days")) || 30)));
  const format = url.searchParams.get("format") === "csv" ? "csv" : "jsonl";
  const sinceMs = Date.now() - days * 86400 * 1e3;
  const { results } = await db.prepare(
    "SELECT ts, session_id, env, app, event, category, label, value, meta_json FROM events WHERE ts >= ? ORDER BY ts ASC LIMIT 50000"
  ).bind(sinceMs).all();
  const stamp = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
  if (format === "csv") {
    return new Response(eventsToCsv(results || []), {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="luka-metrics-${stamp}.csv"`,
        ...CORS
      }
    });
  }
  return new Response(eventsToJsonl(results || []), {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Content-Disposition": `attachment; filename="luka-metrics-${stamp}.jsonl"`,
      ...CORS
    }
  });
}
__name(onRequestGet, "onRequestGet");

// api/metrics/summary.js
var CORS2 = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store"
};
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS2 }
  });
}
__name(json, "json");
async function onRequestOptions2() {
  return new Response(null, { status: 204, headers: CORS2 });
}
__name(onRequestOptions2, "onRequestOptions");
async function onRequestGet2(context) {
  const db = context.env?.LUKA_METRICS_DB;
  if (!db) {
    return json({ ok: false, error: "metrics_db_unbound" }, 503);
  }
  const url = new URL(context.request.url);
  const days = Math.max(1, Math.min(90, Math.round(Number(url.searchParams.get("days")) || 7)));
  const nowMs = Date.now();
  const sinceMs = nowMs - days * 86400 * 1e3;
  const { results } = await db.prepare(
    "SELECT ts, session_id, env, app, event, category, label, value, meta_json FROM events WHERE ts >= ? ORDER BY ts DESC LIMIT 25000"
  ).bind(sinceMs).all();
  const summary = aggregateMetrics(results || [], { days, nowMs });
  return json({ ok: true, storage: "cloudflare-d1", ...summary });
}
__name(onRequestGet2, "onRequestGet");

// ../src/scenario-packs.js
var SCENARIO_PACKS = [
  {
    id: "earth-space-trivia",
    name: "Beat the Bot: Earth vs. Space",
    subtitle: "Sea & Space Mission Control \xB7 NASA & NOAA Inspired",
    badge: "MISSION EARTH & BEYOND",
    durationLabel: "5\u20138 min \xB7 10 Rounds",
    openingLine: "Welcome, humans. I have been informed that you are the most intelligent species on this planet. Tonight, we test that theory.",
    openingGesture: "wave",
    perfectRoundLine: "I request a firmware upgrade. Apparently the humans have become competitive.",
    crowdMissLine: "Interesting. Your species built the James Webb Space Telescope, yet that answer escaped you.",
    lukaWinsFinale: "Scoreboard logged in Trellis. Humans put up a noble fight, though silicon still holds the orbit tonight.",
    humansWinFinale: "I request an immediate firmware upgrade and a VITA Compute Dock. The humans officially beat the bot tonight!",
    approvedGestures: ["wave", "explain", "nod", "shake_no", "look_around", "think", "celebrate", "inspect", "guard"],
    qaPrompts: [
      "Who explores the unknown better \u2014 humans or robots?",
      "Is the deep ocean actually harder to explore than outer space?",
      "Should a robot always go first into an extreme environment?",
      "How does pairing you with Steadwell VITA help on a real mission?"
    ],
    questions: [
      {
        id: "es-1",
        category: "DEEP OCEAN",
        prompt: "Which of these is the deepest known point on Earth?",
        timeSec: 15,
        options: [
          { id: "A", shape: "triangle", label: "The Mariana Trench" },
          { id: "B", shape: "diamond", label: "The Grand Canyon" },
          { id: "C", shape: "circle", label: "Lake Superior" },
          { id: "D", shape: "square", label: "The Red Sea" }
        ],
        correctIndex: 0,
        lukaAccuracy: 0.96,
        fact: "Challenger Deep in the Mariana Trench plunges roughly 10,984 meters \u2014 deeper than Mount Everest is tall.",
        lukaRightQuip: "Nearly eleven kilometers down and over a thousand atmospheres of pressure. Even my servos respect Challenger Deep.",
        lukaWrongQuip: "Interesting. Your species built the James Webb Space Telescope, yet the Mariana Trench escaped you."
      },
      {
        id: "es-2",
        category: "PLANETARY SCIENCE",
        prompt: "Where is Olympus Mons, the tallest known volcano in our solar system?",
        timeSec: 15,
        options: [
          { id: "A", shape: "triangle", label: "Venus" },
          { id: "B", shape: "diamond", label: "Mars" },
          { id: "C", shape: "circle", label: "Jupiter\u2019s moon Io" },
          { id: "D", shape: "square", label: "Earth\u2019s Pacific Rim" }
        ],
        correctIndex: 1,
        lukaAccuracy: 0.92,
        fact: "Olympus Mons on Mars rises nearly 22 kilometers high \u2014 about two and a half times Mount Everest.",
        lukaRightQuip: "Mars takes the crown. Twenty-two kilometers tall \u2014 my knees hurt just simulating that climb.",
        lukaWrongQuip: "Mars, humans! Twenty-two kilometers of shield volcano and you still glanced past the red planet."
      },
      {
        id: "es-3",
        category: "OCEAN EXPLORATION",
        prompt: "Roughly what share of Earth\u2019s oxygen comes from marine phytoplankton in the ocean?",
        timeSec: 16,
        options: [
          { id: "A", shape: "triangle", label: "About 5 to 10 percent" },
          { id: "B", shape: "diamond", label: "About 20 percent" },
          { id: "C", shape: "circle", label: "At least 50 percent" },
          { id: "D", shape: "square", label: "Less than 2 percent" }
        ],
        correctIndex: 2,
        lukaAccuracy: 0.88,
        fact: "NOAA estimates oceanic plankton produces at least 50% of Earth\u2019s oxygen \u2014 every second breath you take comes from the sea.",
        lukaRightQuip: "Every second breath you take comes from microscopic ocean plankton. Personally I run on lithium, so you need them more than I do.",
        lukaWrongQuip: "At least half of the air you are breathing right now comes from the ocean. Give phytoplankton some credit!"
      },
      {
        id: "es-4",
        category: "DEEP SPACE",
        prompt: "Which human-made spacecraft has traveled farthest from Earth into interstellar space?",
        timeSec: 15,
        options: [
          { id: "A", shape: "triangle", label: "New Horizons" },
          { id: "B", shape: "diamond", label: "Voyager 1" },
          { id: "C", shape: "circle", label: "Pioneer 10" },
          { id: "D", shape: "square", label: "Cassini" }
        ],
        correctIndex: 1,
        lukaAccuracy: 0.94,
        fact: "Launched in 1977, Voyager 1 is more than 24 billion kilometers away and still whispers telemetry back to NASA.",
        lukaRightQuip: "Voyager 1 has been running since 1977 on kilobytes of memory. That is my kind of uptime.",
        lukaWrongQuip: "Voyager 1! Still phoning home from interstellar space while some Wi-Fi routers struggle across a hallway."
      },
      {
        id: "es-5",
        category: "OCEAN WORLDS",
        prompt: "NASA\u2019s Europa Clipper mission investigates a salty subsurface ocean beneath the ice of which moon?",
        timeSec: 16,
        options: [
          { id: "A", shape: "triangle", label: "Saturn\u2019s moon Titan" },
          { id: "B", shape: "diamond", label: "Neptune\u2019s moon Triton" },
          { id: "C", shape: "circle", label: "Jupiter\u2019s moon Europa" },
          { id: "D", shape: "square", label: "Mars\u2019s moon Phobos" }
        ],
        correctIndex: 2,
        lukaAccuracy: 0.9,
        fact: "Europa is thought to hide a global saltwater ocean holding roughly twice the water of all Earth\u2019s oceans combined.",
        lukaRightQuip: "Europa holds roughly twice as much liquid water as Earth. Sea and space literally meet under that ice crust.",
        lukaWrongQuip: "Hint: the spacecraft is literally named Europa Clipper. My natural language parser noticed immediately."
      },
      {
        id: "es-6",
        category: "ORBITAL MECHANICS",
        prompt: "How fast does the International Space Station travel as it orbits Earth?",
        timeSec: 16,
        options: [
          { id: "A", shape: "triangle", label: "About 2,800 km/h (1,750 mph)" },
          { id: "B", shape: "diamond", label: "About 12,000 km/h (7,500 mph)" },
          { id: "C", shape: "circle", label: "About 28,000 km/h (17,500 mph)" },
          { id: "D", shape: "square", label: "About 120,000 km/h (75,000 mph)" }
        ],
        correctIndex: 2,
        lukaAccuracy: 0.84,
        fact: "At ~28,000 km/h, ISS astronauts complete an orbit every 90 minutes and witness 16 sunrises every single day.",
        lukaRightQuip: "Twenty-eight thousand kilometers an hour \u2014 sixteen sunrises a day, and zero traffic lights.",
        lukaWrongQuip: "Twenty-eight thousand kilometers per hour! Fast enough to cross the United States in about ten minutes."
      },
      {
        id: "es-7",
        category: "ABYSSAL SCIENCE",
        prompt: "How do deep-sea hydrothermal vent ecosystems survive miles below where sunlight disappears?",
        timeSec: 17,
        options: [
          { id: "A", shape: "triangle", label: "Bioluminescent photosynthesis" },
          { id: "B", shape: "diamond", label: "Chemosynthesis from volcanic minerals" },
          { id: "C", shape: "circle", label: "Geothermal tidal breathing" },
          { id: "D", shape: "square", label: "Falling cosmic radiation" }
        ],
        correctIndex: 1,
        lukaAccuracy: 0.87,
        fact: "Microbes convert hydrogen sulfide and methane from volcanic vents into chemical energy \u2014 a blueprint for ocean worlds like Enceladus.",
        lukaRightQuip: "Chemosynthesis! Life thriving on volcanic chemistry in pitch darkness \u2014 which is why astrobiologists study deep-sea vents.",
        lukaWrongQuip: "Chemosynthesis from volcanic minerals! No sunlight required, just heat, chemistry, and stubborn biology."
      },
      {
        id: "es-8",
        category: "OBSERVATORIES",
        prompt: "Where does the James Webb Space Telescope orbit to stay shielded from Earth and Sun heat?",
        timeSec: 16,
        options: [
          { id: "A", shape: "triangle", label: "Low Earth Orbit beside Hubble" },
          { id: "B", shape: "diamond", label: "Geostationary equatorial orbit" },
          { id: "C", shape: "circle", label: "Sun-Earth Lagrange Point L2" },
          { id: "D", shape: "square", label: "Polar lunar orbit" }
        ],
        correctIndex: 2,
        lukaAccuracy: 0.91,
        fact: "Webb orbits Sun-Earth L2 about 1.5 million kilometers away, keeping its infrared mirrors chilled below minus 220 degrees Celsius.",
        lukaRightQuip: "Lagrange Point L2, one point five million kilometers out \u2014 cooler than my obsidian visor after a reboot.",
        lukaWrongQuip: "Lagrange Point L2! Your species parked an eighteen-segment gold mirror a million miles out and nailed the orbit."
      },
      {
        id: "es-9",
        category: "EARTH OBSERVATION",
        prompt: "Why is mapping the deep ocean floor often harder than mapping the surface of Mars?",
        timeSec: 17,
        options: [
          { id: "A", shape: "triangle", label: "Seawater blocks radar & light, forcing slow sonar scans" },
          { id: "B", shape: "diamond", label: "Satellites cannot fly over international oceans" },
          { id: "C", shape: "circle", label: "Mars has more water than Earth" },
          { id: "D", shape: "square", label: "Gravity stops working below 4,000 meters" }
        ],
        correctIndex: 0,
        lukaAccuracy: 0.93,
        fact: "Electromagnetic waves attenuate rapidly in saltwater, so high-resolution bathymetry requires shipboard or autonomous underwater sonar.",
        lukaRightQuip: "Saltwater swallows radio and light almost instantly. That is why autonomous underwater vehicles and sonar remain essential.",
        lukaWrongQuip: "Seawater absorbs light and radar \u2014 we literally have sharper maps of Mars than of our own abyssal seafloor."
      },
      {
        id: "es-10",
        category: "EMBODIED ROBOTICS",
        prompt: "In mission-critical sea and space robotics, what must ALWAYS retain final authority over physical actuators?",
        timeSec: 16,
        options: [
          { id: "A", shape: "triangle", label: "A cloud chat prompt" },
          { id: "B", shape: "diamond", label: "Audience vote totals" },
          { id: "C", shape: "circle", label: "Deterministic local safety governors & operator bounds" },
          { id: "D", shape: "square", label: "Random exploration noise" }
        ],
        correctIndex: 2,
        lukaAccuracy: 0.99,
        fact: "At Steadwell, CoRa can improvise charismatic dialogue, while deterministic local controllers and Keystone permissions enforce hard hardware safety envelopes.",
        lukaRightQuip: "Spot on! Improvise the banter, lock down the physics. Deterministic safety governors keep my arms courteous and your venue intact.",
        lukaWrongQuip: "Always deterministic local safety governors! Trust me, nobody wants an unfiltered cloud prompt driving a humanoid arm."
      }
    ]
  },
  {
    id: "steadwell-embodied-ai",
    name: "Beat the Bot: Edge AI & Robotics",
    subtitle: "Steadwell VITA, CoRa, Trellis & Embodied Autonomy",
    badge: "STEADWELL EDGE EDITION",
    durationLabel: "4\u20135 min \xB7 6 Rounds",
    openingLine: "Ready to test your edge-AI instincts? Local hardware, private memory, and bounded actuators \u2014 let us see who knows Steadwell best.",
    openingGesture: "wave",
    perfectRoundLine: "Clean sweep! Somebody has been studying Steadwell architecture.",
    crowdMissLine: "Close call \u2014 good thing my CoRa memory bank has the specs memorized to the gigabyte.",
    lukaWinsFinale: "Edge intelligence wins the round. Come check out VITA Edge and LukaSim at the station!",
    humansWinFinale: "Impressive! You beat the bot on my own home turf \u2014 I owe you a firm RH56 handshake.",
    approvedGestures: ["wave", "explain", "nod", "shake_no", "think", "celebrate", "inspect"],
    qaPrompts: [
      "Why pair a robot with Steadwell VITA instead of relying only on the cloud?",
      "What is the difference between Trellis and Keystone?",
      "How does Kameyoko webcam mirroring keep your arms smooth?"
    ],
    questions: [
      {
        id: "sw-1",
        category: "STEADWELL STACK",
        prompt: "In the Steadwell architecture, what is the core division of labor between Trellis and Keystone?",
        timeSec: 15,
        options: [
          { id: "A", shape: "triangle", label: "Trellis remembers; Keystone decides permissions" },
          { id: "B", shape: "diamond", label: "Keystone renders 3D; Trellis drives motors" },
          { id: "C", shape: "circle", label: "Both are cloud ad networks" },
          { id: "D", shape: "square", label: "Trellis is Wi-Fi; Keystone is Bluetooth" }
        ],
        correctIndex: 0,
        lukaAccuracy: 0.97,
        fact: "Trellis maintains your private relationship and context graph, while Keystone enforces narrow, expiring task permissions.",
        lukaRightQuip: "Trellis remembers, Keystone decides. Memory and authority stay cleanly separated by design.",
        lukaWrongQuip: "Remember the golden line: Trellis remembers, Keystone decides who may act and for how long."
      },
      {
        id: "sw-2",
        category: "EDGE HARDWARE",
        prompt: "How do Steadwell VITA and Steadwell Foundry differ in their scaling philosophy?",
        timeSec: 16,
        options: [
          { id: "A", shape: "triangle", label: "VITA is cloud-only; Foundry is mobile-only" },
          { id: "B", shape: "diamond", label: "VITA scales UP with GPU docks; Foundry scales OUT into clusters" },
          { id: "C", shape: "circle", label: "Foundry has no memory; VITA has no Ethernet" },
          { id: "D", shape: "square", label: "They are identical stickers on the same laptop" }
        ],
        correctIndex: 1,
        lukaAccuracy: 0.95,
        fact: "VITA scales up by adding a dedicated NVIDIA Compute Dock over PCIe Gen4 x4, while Foundry scales out by linking GB10 nodes via ConnectX-7.",
        lukaRightQuip: "VITA scales up, Foundry scales out. Pair me with VITA Edge over 10GbE and cloud latency vanishes.",
        lukaWrongQuip: "Easy rule of thumb: VITA scales up with NVIDIA Compute Docks, while Foundry scales out across Grace Blackwell nodes."
      },
      {
        id: "sw-3",
        category: "LUKA HARDWARE",
        prompt: "How many degrees of freedom does each of Luka\u2019s AgiBot A2 Ultra arms have?",
        timeSec: 15,
        options: [
          { id: "A", shape: "triangle", label: "3 DoF per arm" },
          { id: "B", shape: "diamond", label: "5 DoF per arm" },
          { id: "C", shape: "circle", label: "7 DoF per arm plus RH56 dexterous hands" },
          { id: "D", shape: "square", label: "14 DoF per finger" }
        ],
        correctIndex: 2,
        lukaAccuracy: 0.98,
        fact: "Each A2 Ultra arm features 7 DoF paired with articulated Inspire RH56 dexterous hands and a rhombic parallel wrist envelope.",
        lukaRightQuip: "Seven degrees of freedom per arm plus Inspire RH56 fingers \u2014 plenty of articulation for a victory wave.",
        lukaWrongQuip: "Seven degrees of freedom per arm! Just like a human shoulder, elbow, and wrist working in concert."
      },
      {
        id: "sw-4",
        category: "STEADWELL ACADEMY",
        prompt: "In Steadwell Academy\u2019s MIT 6.186 MASLab course, why do robots filter everything above the 2-inch blue wall line?",
        timeSec: 16,
        options: [
          { id: "A", shape: "triangle", label: "To save battery on wheel encoders" },
          { id: "B", shape: "diamond", label: "To eliminate false positives from crowd clothing above the arena" },
          { id: "C", shape: "circle", label: "Because cameras cannot see red indoors" },
          { id: "D", shape: "square", label: "To boost Wi-Fi range" }
        ],
        correctIndex: 1,
        lukaAccuracy: 0.9,
        fact: "Blue-Line Horizon Filtering slices out spectators wearing red hoodies outside the arena walls, dropping vision false positives cleanly to zero.",
        lukaRightQuip: "Blue-line horizon filtering! Without it, one spectator in a red jacket becomes the world\u2019s largest target ball.",
        lukaWrongQuip: "Blue-line horizon filtering stops autonomous vision from chasing red hoodies in the audience!"
      },
      {
        id: "sw-5",
        category: "COMMONWARE",
        prompt: "What is Steadwell QUACK (Commonware No. 001)?",
        timeSec: 15,
        options: [
          { id: "A", shape: "triangle", label: "An open-hardware ~25 cm autonomous bipedal robot with zero-cloud boot" },
          { id: "B", shape: "diamond", label: "A closed-source cloud database" },
          { id: "C", shape: "circle", label: "A 10GbE fiber optic transceiver" },
          { id: "D", shape: "square", label: "A submarine sonar buoy" }
        ],
        correctIndex: 0,
        lukaAccuracy: 0.94,
        fact: "QUACK is an open-hardware 15-servo autonomous biped with free CAD/STL/firmware files, running CoRa, Trellis, and SIF locally on-device.",
        lukaRightQuip: "QUACK is my little open-hardware cousin \u2014 fifteen servos, free design files, and zero cloud required to waddle.",
        lukaWrongQuip: "QUACK is Steadwell Works\u2019 open-hardware autonomous biped \u2014 twenty-five centimeters of zero-cloud personality."
      },
      {
        id: "sw-6",
        category: "CONVERSATIONAL HARDWARE",
        prompt: "Which Steadwell appliance sits on a desk or counter with a 12.1-inch rotating touch display and 6-element speakers?",
        timeSec: 15,
        options: [
          { id: "A", shape: "triangle", label: "Foundry GX4" },
          { id: "B", shape: "diamond", label: "Steadwell CoRa TH-01" },
          { id: "C", shape: "circle", label: "VITA Dock 1200" },
          { id: "D", shape: "square", label: "Steadwell Sound S0" }
        ],
        correctIndex: 1,
        lukaAccuracy: 0.96,
        fact: "CoRa TH-01 is Steadwell\u2019s room-ready conversational appliance that runs local CoRa presence while routing heavy tasks to VITA or Foundry over Mesh.",
        lukaRightQuip: "CoRa TH-01! The front door to your private intelligence, paired over Steadwell Mesh with VITA and Foundry.",
        lukaWrongQuip: "That is CoRa TH-01 \u2014 twelve-inch rotating display, six-element speaker chamber, and in stock now."
      }
    ]
  }
];
function getScenarioPack(id) {
  return SCENARIO_PACKS.find((p) => p.id === id) || SCENARIO_PACKS[0];
}
__name(getScenarioPack, "getScenarioPack");

// ../src/beat-the-bot-engine.mjs
var LUKA_PLAYER_ID = "__luka__";
var ROOM_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function generateRoomCode(len = 4) {
  let code = "";
  for (let i = 0; i < len; i++) {
    code += ROOM_ALPHABET[Math.floor(Math.random() * ROOM_ALPHABET.length)];
  }
  return code;
}
__name(generateRoomCode, "generateRoomCode");
function normalizeRoomCode(code) {
  return String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
}
__name(normalizeRoomCode, "normalizeRoomCode");
function sanitizeCallsign(name) {
  const clean = String(name || "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 22);
  return clean || `Explorer-${Math.floor(100 + Math.random() * 900)}`;
}
__name(sanitizeCallsign, "sanitizeCallsign");
function seededUnit(seedStr) {
  let h = 2166136261;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 1e4 / 1e4;
}
__name(seededUnit, "seededUnit");
function computePoints({ correct, remainingMs, totalMs, streak }) {
  if (!correct) return 0;
  const ratio = Math.max(0, Math.min(1, Number(remainingMs || 0) / Math.max(1, Number(totalMs || 15e3))));
  const speedBonus = Math.round(ratio * 500);
  const streakBonus = Math.min(Math.max(0, (streak || 1) - 1), 4) * 150;
  return 1e3 + speedBonus + streakBonus;
}
__name(computePoints, "computePoints");
function createRoomState({ code, packId = "earth-space-trivia", hostName = "Mission Control", now = Date.now() } = {}) {
  const pack = getScenarioPack(packId);
  const roomCode = normalizeRoomCode(code) || generateRoomCode(4);
  return {
    code: roomCode,
    packId: pack.id,
    hostName: sanitizeCallsign(hostName),
    phase: "lobby",
    questionIndex: -1,
    questionStartedAt: 0,
    questionEndsAt: 0,
    createdAt: now,
    updatedAt: now,
    version: 1,
    players: {
      [LUKA_PLAYER_ID]: {
        id: LUKA_PLAYER_ID,
        name: "LUKA v. A2U",
        isBot: true,
        avatar: "luka",
        score: 0,
        streak: 0,
        bestStreak: 0,
        correctCount: 0,
        answeredCount: 0,
        joinedAt: now
      }
    },
    answers: {},
    // { [questionIndex]: { [playerId]: { optionIndex, at, msElapsed, correct, points } } }
    askQueue: [],
    // [{ id, author, text, at, status: 'pending' | 'active' | 'answered', reply? }]
    activeQaId: null,
    lukaSpeech: {
      text: pack.openingLine,
      gesture: pack.openingGesture || "wave",
      mood: "happy",
      seq: 1,
      at: now
    }
  };
}
__name(createRoomState, "createRoomState");
function joinRoom(room, { playerId, name, avatar = "astronaut", now = Date.now() }) {
  const pid = String(playerId || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 36) || `p_${Math.random().toString(36).slice(2, 10)}`;
  if (pid === LUKA_PLAYER_ID) return { room, player: room.players[LUKA_PLAYER_ID] };
  const existing = room.players[pid];
  const cleanName = sanitizeCallsign(name);
  const player = existing ? { ...existing, name: name ? cleanName : existing.name, avatar: avatar || existing.avatar } : {
    id: pid,
    name: cleanName,
    isBot: false,
    avatar: String(avatar || "astronaut").slice(0, 20),
    score: 0,
    streak: 0,
    bestStreak: 0,
    correctCount: 0,
    answeredCount: 0,
    joinedAt: now
  };
  room.players[pid] = player;
  room.updatedAt = now;
  room.version += 1;
  return { room, player };
}
__name(joinRoom, "joinRoom");
function planLukaAnswer(room, qIndex, question) {
  const roll = seededUnit(`${room.code}:${room.packId}:${qIndex}`);
  const isRight = roll < (question.lukaAccuracy ?? 0.88);
  let optionIndex = question.correctIndex;
  if (!isRight) {
    const wrongChoices = question.options.map((_, i) => i).filter((i) => i !== question.correctIndex);
    optionIndex = wrongChoices[Math.floor(seededUnit(`${room.code}:wrong:${qIndex}`) * wrongChoices.length)] ?? 0;
  }
  const totalMs = (question.timeSec || 15) * 1e3;
  const msElapsed = Math.round(1600 + seededUnit(`${room.code}:lat:${qIndex}`) * 3400);
  const remainingMs = Math.max(1e3, totalMs - msElapsed);
  return { optionIndex, isRight, msElapsed, remainingMs };
}
__name(planLukaAnswer, "planLukaAnswer");
function startIntro(room, now = Date.now()) {
  const pack = getScenarioPack(room.packId);
  room.phase = "intro";
  room.questionIndex = -1;
  room.lukaSpeech = {
    text: pack.openingLine,
    gesture: pack.openingGesture || "wave",
    mood: "happy",
    seq: (room.lukaSpeech?.seq || 0) + 1,
    at: now
  };
  room.updatedAt = now;
  room.version += 1;
  return room;
}
__name(startIntro, "startIntro");
function startQuestion(room, nextIndex = null, now = Date.now()) {
  const pack = getScenarioPack(room.packId);
  const idx = nextIndex === null ? room.questionIndex + 1 : Number(nextIndex);
  if (idx < 0 || idx >= pack.questions.length) {
    return finishMission(room, now);
  }
  const q = pack.questions[idx];
  const totalMs = (q.timeSec || 15) * 1e3;
  room.phase = "question";
  room.questionIndex = idx;
  room.questionStartedAt = now;
  room.questionEndsAt = now + totalMs;
  if (!room.answers[idx]) room.answers[idx] = {};
  const plan = planLukaAnswer(room, idx, q);
  room.answers[idx][LUKA_PLAYER_ID] = {
    optionIndex: plan.optionIndex,
    at: now + plan.msElapsed,
    msElapsed: plan.msElapsed,
    correct: plan.isRight,
    points: 0,
    // tallied deterministically on reveal
    scored: false
  };
  room.lukaSpeech = {
    text: `Round ${idx + 1}: ${q.prompt}`,
    gesture: idx % 2 === 0 ? "explain" : "look_around",
    mood: "curious",
    seq: (room.lukaSpeech?.seq || 0) + 1,
    at: now
  };
  room.updatedAt = now;
  room.version += 1;
  return room;
}
__name(startQuestion, "startQuestion");
function submitAnswer(room, { playerId, optionIndex, now = Date.now() }) {
  if (room.phase !== "question") return { accepted: false, reason: "not_in_question" };
  const pack = getScenarioPack(room.packId);
  const idx = room.questionIndex;
  const q = pack.questions[idx];
  if (!q) return { accepted: false, reason: "invalid_question" };
  const opt = Number(optionIndex);
  if (!Number.isInteger(opt) || opt < 0 || opt >= q.options.length) {
    return { accepted: false, reason: "invalid_option" };
  }
  if (!room.players[playerId] || playerId === LUKA_PLAYER_ID) {
    return { accepted: false, reason: "unknown_player" };
  }
  if (!room.answers[idx]) room.answers[idx] = {};
  if (room.answers[idx][playerId]) {
    return { accepted: false, reason: "already_answered" };
  }
  const totalMs = Math.max(1e3, room.questionEndsAt - room.questionStartedAt);
  const msElapsed = Math.max(0, now - room.questionStartedAt);
  const remainingMs = Math.max(0, room.questionEndsAt - now);
  const correct = opt === q.correctIndex;
  room.answers[idx][playerId] = {
    optionIndex: opt,
    at: now,
    msElapsed,
    remainingMs,
    totalMs,
    correct,
    points: 0,
    scored: false
  };
  room.updatedAt = now;
  room.version += 1;
  return { accepted: true, correct };
}
__name(submitAnswer, "submitAnswer");
function revealQuestion(room, { customReply = null, customGesture = null, now = Date.now() } = {}) {
  const pack = getScenarioPack(room.packId);
  const idx = room.questionIndex;
  const q = pack.questions[idx];
  if (!q) return room;
  const roundAnswers = room.answers[idx] || {};
  const totalMs = Math.max(1e3, (q.timeSec || 15) * 1e3);
  let humanAnswered = 0;
  let humanCorrect = 0;
  for (const [pid, player] of Object.entries(room.players)) {
    const ans = roundAnswers[pid];
    if (ans && !ans.scored) {
      const rem = ans.remainingMs ?? Math.max(0, totalMs - (ans.msElapsed || 0));
      const nextStreak = ans.correct ? (player.streak || 0) + 1 : 0;
      const pts = computePoints({
        correct: ans.correct,
        remainingMs: rem,
        totalMs,
        streak: nextStreak
      });
      player.score = (player.score || 0) + pts;
      player.streak = nextStreak;
      player.bestStreak = Math.max(player.bestStreak || 0, nextStreak);
      player.answeredCount = (player.answeredCount || 0) + 1;
      if (ans.correct) player.correctCount = (player.correctCount || 0) + 1;
      ans.points = pts;
      ans.scored = true;
    } else if (!ans && !player.isBot) {
      player.streak = 0;
    }
    if (!player.isBot && ans) {
      humanAnswered += 1;
      if (ans.correct) humanCorrect += 1;
    }
  }
  room.phase = "reveal";
  const humanAcc = humanAnswered > 0 ? humanCorrect / humanAnswered : 0;
  let speechText = customReply;
  let gesture = customGesture;
  let mood = "happy";
  if (!speechText) {
    if (humanAnswered > 0 && humanAcc === 1) {
      speechText = `${pack.perfectRoundLine} ${q.lukaRightQuip}`;
      gesture = "celebrate";
      mood = "celebrate";
    } else if (humanAnswered > 0 && humanAcc < 0.45) {
      speechText = q.lukaWrongQuip || pack.crowdMissLine;
      gesture = "shake_no";
      mood = "curious";
    } else {
      speechText = q.lukaRightQuip;
      gesture = "nod";
      mood = "happy";
    }
  }
  room.lukaSpeech = {
    text: speechText,
    gesture: gesture || "explain",
    mood,
    seq: (room.lukaSpeech?.seq || 0) + 1,
    at: now
  };
  room.updatedAt = now;
  room.version += 1;
  return room;
}
__name(revealQuestion, "revealQuestion");
function showLeaderboard(room, now = Date.now()) {
  const board = buildLeaderboard(room);
  const topHuman = board.find((p) => !p.isBot);
  const luka = board.find((p) => p.isBot);
  room.phase = "leaderboard";
  let text = "Checking mission telemetry and updating the leaderboard.";
  let gesture = "explain";
  let mood = "curious";
  if (topHuman && luka) {
    if (topHuman.score > luka.score) {
      text = `${topHuman.name} is ahead of me with ${topHuman.score} points! Requesting higher clock speed immediately.`;
      gesture = "celebrate";
      mood = "happy";
    } else if (luka.score > topHuman.score) {
      text = `I currently hold the lead at ${luka.score} points, with ${topHuman.name} right behind at ${topHuman.score}. Keep pushing, humans!`;
      gesture = "nod";
      mood = "happy";
    } else {
      text = `Dead heat at ${luka.score} points between ${topHuman.name} and me! Next round breaks the tie.`;
      gesture = "think";
      mood = "curious";
    }
  }
  room.lukaSpeech = { text, gesture, mood, seq: (room.lukaSpeech?.seq || 0) + 1, at: now };
  room.updatedAt = now;
  room.version += 1;
  return room;
}
__name(showLeaderboard, "showLeaderboard");
function openQaMode(room, now = Date.now()) {
  room.phase = "qa";
  room.lukaSpeech = {
    text: "Ask Luka Anything is live! Beam your Ocean vs. Orbit questions from your phones, or interrupt me on the stage mic anytime.",
    gesture: "open_hands",
    mood: "happy",
    seq: (room.lukaSpeech?.seq || 0) + 1,
    at: now
  };
  room.updatedAt = now;
  room.version += 1;
  return room;
}
__name(openQaMode, "openQaMode");
function finishMission(room, now = Date.now()) {
  const pack = getScenarioPack(room.packId);
  const board = buildLeaderboard(room);
  const topHuman = board.find((p) => !p.isBot);
  const luka = board.find((p) => p.isBot);
  const humansBeatBot = Boolean(topHuman && luka && topHuman.score >= luka.score);
  room.phase = "finale";
  room.lukaSpeech = {
    text: humansBeatBot ? `${pack.humansWinFinale} Shout-out to ${topHuman.name} with ${topHuman.score} points!` : pack.lukaWinsFinale,
    gesture: humansBeatBot ? "celebrate" : "wave",
    mood: humansBeatBot ? "celebrate" : "happy",
    seq: (room.lukaSpeech?.seq || 0) + 1,
    at: now
  };
  room.updatedAt = now;
  room.version += 1;
  return room;
}
__name(finishMission, "finishMission");
function submitAudienceQuestion(room, { author, text, now = Date.now() }) {
  const cleanText = String(text || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 220);
  if (!cleanText) return null;
  const item = {
    id: `qa_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    author: sanitizeCallsign(author || "Audience"),
    text: cleanText,
    at: now,
    status: "pending",
    reply: null
  };
  room.askQueue.unshift(item);
  room.askQueue = room.askQueue.slice(0, 30);
  room.updatedAt = now;
  room.version += 1;
  return item;
}
__name(submitAudienceQuestion, "submitAudienceQuestion");
function markAudienceQuestionAnswered(room, qaId, reply, gesture = "explain", now = Date.now()) {
  const item = room.askQueue.find((q) => q.id === qaId);
  if (item) {
    item.status = "answered";
    item.reply = String(reply || "").slice(0, 500);
    room.activeQaId = qaId;
  }
  room.lukaSpeech = {
    text: String(reply || ""),
    gesture,
    mood: "happy",
    seq: (room.lukaSpeech?.seq || 0) + 1,
    at: now
  };
  room.updatedAt = now;
  room.version += 1;
  return room;
}
__name(markAudienceQuestionAnswered, "markAudienceQuestionAnswered");
function resetRoom(room, { packId = null, now = Date.now() } = {}) {
  const nextPackId = packId || room.packId;
  const pack = getScenarioPack(nextPackId);
  room.packId = pack.id;
  room.phase = "lobby";
  room.questionIndex = -1;
  room.questionStartedAt = 0;
  room.questionEndsAt = 0;
  room.answers = {};
  for (const p of Object.values(room.players)) {
    p.score = 0;
    p.streak = 0;
    p.bestStreak = 0;
    p.correctCount = 0;
    p.answeredCount = 0;
  }
  room.lukaSpeech = {
    text: pack.openingLine,
    gesture: pack.openingGesture || "wave",
    mood: "happy",
    seq: (room.lukaSpeech?.seq || 0) + 1,
    at: now
  };
  room.updatedAt = now;
  room.version += 1;
  return room;
}
__name(resetRoom, "resetRoom");
function buildLeaderboard(room) {
  return Object.values(room.players).map((p) => ({
    id: p.id,
    name: p.name,
    isBot: Boolean(p.isBot),
    avatar: p.avatar,
    score: p.score || 0,
    streak: p.streak || 0,
    bestStreak: p.bestStreak || 0,
    correctCount: p.correctCount || 0,
    answeredCount: p.answeredCount || 0
  })).sort((a, b) => b.score - a.score || b.correctCount - a.correctCount || (a.isBot ? 1 : -1));
}
__name(buildLeaderboard, "buildLeaderboard");
function buildPublicRoomView(room, { playerId = null, now = Date.now() } = {}) {
  const pack = getScenarioPack(room.packId);
  const idx = room.questionIndex;
  const rawQ = idx >= 0 && idx < pack.questions.length ? pack.questions[idx] : null;
  const roundAnswers = idx >= 0 ? room.answers[idx] || {} : {};
  const isRevealed = ["reveal", "leaderboard", "finale"].includes(room.phase);
  const humanPlayers = Object.values(room.players).filter((p) => !p.isBot);
  const humanAnsweredIds = Object.keys(roundAnswers).filter((id) => id !== LUKA_PLAYER_ID);
  const lukaAns = roundAnswers[LUKA_PLAYER_ID] || null;
  const lukaLockedIn = Boolean(lukaAns && now >= lukaAns.at);
  let voteCounts = null;
  if (rawQ && isRevealed) {
    voteCounts = rawQ.options.map(() => 0);
    for (const [pid, ans] of Object.entries(roundAnswers)) {
      if (pid === LUKA_PLAYER_ID) continue;
      if (ans.optionIndex >= 0 && ans.optionIndex < voteCounts.length) {
        voteCounts[ans.optionIndex] += 1;
      }
    }
  }
  const question = rawQ ? {
    id: rawQ.id,
    index: idx,
    total: pack.questions.length,
    category: rawQ.category,
    prompt: rawQ.prompt,
    timeSec: rawQ.timeSec,
    options: rawQ.options,
    ...isRevealed ? {
      correctIndex: rawQ.correctIndex,
      fact: rawQ.fact,
      lukaChoiceIndex: lukaAns?.optionIndex ?? rawQ.correctIndex,
      lukaCorrect: Boolean(lukaAns?.correct),
      voteCounts
    } : {}
  } : null;
  const leaderboard = buildLeaderboard(room);
  const myAnswer = playerId && roundAnswers[playerId] ? {
    optionIndex: roundAnswers[playerId].optionIndex,
    ...isRevealed ? {
      correct: Boolean(roundAnswers[playerId].correct),
      points: roundAnswers[playerId].points || 0
    } : {}
  } : null;
  return {
    code: room.code,
    packId: pack.id,
    packName: pack.name,
    packSubtitle: pack.subtitle,
    packBadge: pack.badge,
    qaPrompts: pack.qaPrompts,
    phase: room.phase,
    version: room.version,
    serverNow: now,
    questionIndex: idx,
    totalQuestions: pack.questions.length,
    questionStartedAt: room.questionStartedAt,
    questionEndsAt: room.questionEndsAt,
    question,
    humanCount: humanPlayers.length,
    answeredCount: humanAnsweredIds.length,
    lukaLockedIn,
    lukaScore: room.players[LUKA_PLAYER_ID]?.score || 0,
    leaderboard,
    myAnswer,
    myRank: playerId ? leaderboard.findIndex((p) => p.id === playerId) + 1 : 0,
    askQueue: room.askQueue.slice(0, 16),
    activeQaId: room.activeQaId,
    lukaSpeech: room.lukaSpeech
  };
}
__name(buildPublicRoomView, "buildPublicRoomView");

// api/game.js
var CORS3 = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Cache-Control": "no-store"
};
function json2(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS3 }
  });
}
__name(json2, "json");
async function ensureTable(db) {
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS game_rooms (
      code TEXT PRIMARY KEY,
      pack_id TEXT NOT NULL,
      phase TEXT NOT NULL,
      state_json TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`
  ).run();
}
__name(ensureTable, "ensureTable");
async function loadRoom(db, code) {
  const row = await db.prepare("SELECT state_json FROM game_rooms WHERE code = ?1").bind(code).first();
  if (!row?.state_json) return null;
  try {
    return JSON.parse(row.state_json);
  } catch {
    return null;
  }
}
__name(loadRoom, "loadRoom");
async function saveRoom(db, room) {
  await db.prepare(
    `INSERT INTO game_rooms (code, pack_id, phase, state_json, version, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(code) DO UPDATE SET
       pack_id = excluded.pack_id,
       phase = excluded.phase,
       state_json = excluded.state_json,
       version = excluded.version,
       updated_at = excluded.updated_at`
  ).bind(
    room.code,
    room.packId,
    room.phase,
    JSON.stringify(room),
    room.version,
    room.createdAt,
    room.updatedAt
  ).run();
}
__name(saveRoom, "saveRoom");
async function onRequestOptions3() {
  return new Response(null, { status: 204, headers: CORS3 });
}
__name(onRequestOptions3, "onRequestOptions");
async function onRequestGet3({ request, env }) {
  const db = env?.LUKA_METRICS_DB;
  if (!db) return json2({ ok: false, error: "D1 binding unavailable" }, 503);
  await ensureTable(db);
  const url = new URL(request.url);
  const code = normalizeRoomCode(url.searchParams.get("code"));
  const playerId = url.searchParams.get("playerId") || null;
  if (!code) return json2({ ok: false, error: "code is required" }, 400);
  const room = await loadRoom(db, code);
  if (!room) return json2({ ok: false, error: `Room ${code} not found` }, 404);
  return json2({ ok: true, transport: "cloudflare-d1", state: buildPublicRoomView(room, { playerId }) });
}
__name(onRequestGet3, "onRequestGet");
async function onRequestPost({ request, env }) {
  const db = env?.LUKA_METRICS_DB;
  if (!db) return json2({ ok: false, error: "D1 binding unavailable" }, 503);
  await ensureTable(db);
  let body = {};
  try {
    body = await request.json();
  } catch {
    return json2({ ok: false, error: "Invalid JSON body" }, 400);
  }
  const op = String(body.op || "").trim();
  if (op === "create") {
    const room2 = createRoomState({
      code: body.code,
      packId: body.packId || "earth-space-trivia",
      hostName: body.hostName || "Mission Control"
    });
    await saveRoom(db, room2);
    return json2({ ok: true, transport: "cloudflare-d1", state: buildPublicRoomView(room2) });
  }
  const code = normalizeRoomCode(body.code);
  if (!code) return json2({ ok: false, error: "code is required" }, 400);
  const room = await loadRoom(db, code);
  if (!room) return json2({ ok: false, error: `Room ${code} not found` }, 404);
  if (op === "join") {
    const { player } = joinRoom(room, { playerId: body.playerId, name: body.name, avatar: body.avatar });
    await saveRoom(db, room);
    return json2({ ok: true, player, state: buildPublicRoomView(room, { playerId: player.id }) });
  }
  if (op === "answer") {
    const resAns = submitAnswer(room, { playerId: body.playerId, optionIndex: body.optionIndex });
    if (resAns.accepted) await saveRoom(db, room);
    return json2({ ok: resAns.accepted, reason: resAns.reason || null, state: buildPublicRoomView(room, { playerId: body.playerId }) });
  }
  if (op === "ask") {
    const item = submitAudienceQuestion(room, { author: body.author, text: body.text });
    if (!item) return json2({ ok: false, error: "Question text is required" }, 400);
    await saveRoom(db, room);
    return json2({ ok: true, item, state: buildPublicRoomView(room) });
  }
  if (op === "action") {
    switch (body.action) {
      case "intro":
        startIntro(room);
        break;
      case "next":
        startQuestion(room, body.index ?? null);
        break;
      case "reveal":
        revealQuestion(room, { customReply: body.customReply || null, customGesture: body.customGesture || null });
        break;
      case "leaderboard":
        showLeaderboard(room);
        break;
      case "qa":
        openQaMode(room);
        break;
      case "finale":
        finishMission(room);
        break;
      case "reset":
        resetRoom(room, { packId: body.packId || null });
        break;
      case "answer_qa":
        markAudienceQuestionAnswered(room, body.qaId, body.reply, body.gesture || "explain");
        break;
      default:
        return json2({ ok: false, error: `Unknown action: ${body.action}` }, 400);
    }
    await saveRoom(db, room);
    return json2({ ok: true, state: buildPublicRoomView(room) });
  }
  return json2({ ok: false, error: `Unknown op: ${op}` }, 400);
}
__name(onRequestPost, "onRequestPost");

// api/metrics.js
var CORS4 = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store"
};
function json3(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS4 }
  });
}
__name(json3, "json");
async function onRequestOptions4() {
  return new Response(null, { status: 204, headers: CORS4 });
}
__name(onRequestOptions4, "onRequestOptions");
async function onRequestPost2(context) {
  const db = context.env?.LUKA_METRICS_DB;
  if (!db) {
    return json3({ ok: false, error: "metrics_db_unbound" }, 503);
  }
  const rawText = await context.request.text();
  if (rawText.length > 32768) {
    return json3({ ok: false, error: "payload_too_large" }, 413);
  }
  let body;
  try {
    body = JSON.parse(rawText || "{}");
  } catch {
    return json3({ ok: false, error: "invalid_json" }, 400);
  }
  const parsed = sanitizeEventBatch(body, { defaultEnv: "pages", nowMs: Date.now() });
  if (!parsed.ok) {
    return json3({ ok: false, error: parsed.error || "no_valid_events", rejected: parsed.rejected }, 400);
  }
  const stmt = db.prepare(
    "INSERT INTO events (ts, session_id, env, app, event, category, label, value, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  const stmts = parsed.events.map(
    (e) => stmt.bind(e.ts, e.session_id, e.env, e.app, e.event, e.category, e.label, e.value, e.meta_json)
  );
  await db.batch(stmts);
  return json3({ ok: true, accepted: parsed.events.length, rejected: parsed.rejected }, 202);
}
__name(onRequestPost2, "onRequestPost");

// ../.wrangler/tmp/pages-LimYJa/functionsRoutes-0.9308133445947329.mjs
var routes = [
  {
    routePath: "/api/metrics/export",
    mountPath: "/api/metrics",
    method: "GET",
    middlewares: [],
    modules: [onRequestGet]
  },
  {
    routePath: "/api/metrics/export",
    mountPath: "/api/metrics",
    method: "OPTIONS",
    middlewares: [],
    modules: [onRequestOptions]
  },
  {
    routePath: "/api/metrics/summary",
    mountPath: "/api/metrics",
    method: "GET",
    middlewares: [],
    modules: [onRequestGet2]
  },
  {
    routePath: "/api/metrics/summary",
    mountPath: "/api/metrics",
    method: "OPTIONS",
    middlewares: [],
    modules: [onRequestOptions2]
  },
  {
    routePath: "/api/game",
    mountPath: "/api",
    method: "GET",
    middlewares: [],
    modules: [onRequestGet3]
  },
  {
    routePath: "/api/game",
    mountPath: "/api",
    method: "OPTIONS",
    middlewares: [],
    modules: [onRequestOptions3]
  },
  {
    routePath: "/api/game",
    mountPath: "/api",
    method: "POST",
    middlewares: [],
    modules: [onRequestPost]
  },
  {
    routePath: "/api/metrics",
    mountPath: "/api",
    method: "OPTIONS",
    middlewares: [],
    modules: [onRequestOptions4]
  },
  {
    routePath: "/api/metrics",
    mountPath: "/api",
    method: "POST",
    middlewares: [],
    modules: [onRequestPost2]
  }
];

// ../../.npm/_npx/c943b712072b77c4/node_modules/path-to-regexp/dist.es2015/index.js
function lexer(str) {
  var tokens = [];
  var i = 0;
  while (i < str.length) {
    var char = str[i];
    if (char === "*" || char === "+" || char === "?") {
      tokens.push({ type: "MODIFIER", index: i, value: str[i++] });
      continue;
    }
    if (char === "\\") {
      tokens.push({ type: "ESCAPED_CHAR", index: i++, value: str[i++] });
      continue;
    }
    if (char === "{") {
      tokens.push({ type: "OPEN", index: i, value: str[i++] });
      continue;
    }
    if (char === "}") {
      tokens.push({ type: "CLOSE", index: i, value: str[i++] });
      continue;
    }
    if (char === ":") {
      var name = "";
      var j = i + 1;
      while (j < str.length) {
        var code = str.charCodeAt(j);
        if (
          // `0-9`
          code >= 48 && code <= 57 || // `A-Z`
          code >= 65 && code <= 90 || // `a-z`
          code >= 97 && code <= 122 || // `_`
          code === 95
        ) {
          name += str[j++];
          continue;
        }
        break;
      }
      if (!name)
        throw new TypeError("Missing parameter name at ".concat(i));
      tokens.push({ type: "NAME", index: i, value: name });
      i = j;
      continue;
    }
    if (char === "(") {
      var count = 1;
      var pattern = "";
      var j = i + 1;
      if (str[j] === "?") {
        throw new TypeError('Pattern cannot start with "?" at '.concat(j));
      }
      while (j < str.length) {
        if (str[j] === "\\") {
          pattern += str[j++] + str[j++];
          continue;
        }
        if (str[j] === ")") {
          count--;
          if (count === 0) {
            j++;
            break;
          }
        } else if (str[j] === "(") {
          count++;
          if (str[j + 1] !== "?") {
            throw new TypeError("Capturing groups are not allowed at ".concat(j));
          }
        }
        pattern += str[j++];
      }
      if (count)
        throw new TypeError("Unbalanced pattern at ".concat(i));
      if (!pattern)
        throw new TypeError("Missing pattern at ".concat(i));
      tokens.push({ type: "PATTERN", index: i, value: pattern });
      i = j;
      continue;
    }
    tokens.push({ type: "CHAR", index: i, value: str[i++] });
  }
  tokens.push({ type: "END", index: i, value: "" });
  return tokens;
}
__name(lexer, "lexer");
function parse(str, options) {
  if (options === void 0) {
    options = {};
  }
  var tokens = lexer(str);
  var _a = options.prefixes, prefixes = _a === void 0 ? "./" : _a, _b = options.delimiter, delimiter = _b === void 0 ? "/#?" : _b;
  var result = [];
  var key = 0;
  var i = 0;
  var path = "";
  var tryConsume = /* @__PURE__ */ __name(function(type) {
    if (i < tokens.length && tokens[i].type === type)
      return tokens[i++].value;
  }, "tryConsume");
  var mustConsume = /* @__PURE__ */ __name(function(type) {
    var value2 = tryConsume(type);
    if (value2 !== void 0)
      return value2;
    var _a2 = tokens[i], nextType = _a2.type, index = _a2.index;
    throw new TypeError("Unexpected ".concat(nextType, " at ").concat(index, ", expected ").concat(type));
  }, "mustConsume");
  var consumeText = /* @__PURE__ */ __name(function() {
    var result2 = "";
    var value2;
    while (value2 = tryConsume("CHAR") || tryConsume("ESCAPED_CHAR")) {
      result2 += value2;
    }
    return result2;
  }, "consumeText");
  var isSafe = /* @__PURE__ */ __name(function(value2) {
    for (var _i = 0, delimiter_1 = delimiter; _i < delimiter_1.length; _i++) {
      var char2 = delimiter_1[_i];
      if (value2.indexOf(char2) > -1)
        return true;
    }
    return false;
  }, "isSafe");
  var safePattern = /* @__PURE__ */ __name(function(prefix2) {
    var prev = result[result.length - 1];
    var prevText = prefix2 || (prev && typeof prev === "string" ? prev : "");
    if (prev && !prevText) {
      throw new TypeError('Must have text between two parameters, missing text after "'.concat(prev.name, '"'));
    }
    if (!prevText || isSafe(prevText))
      return "[^".concat(escapeString(delimiter), "]+?");
    return "(?:(?!".concat(escapeString(prevText), ")[^").concat(escapeString(delimiter), "])+?");
  }, "safePattern");
  while (i < tokens.length) {
    var char = tryConsume("CHAR");
    var name = tryConsume("NAME");
    var pattern = tryConsume("PATTERN");
    if (name || pattern) {
      var prefix = char || "";
      if (prefixes.indexOf(prefix) === -1) {
        path += prefix;
        prefix = "";
      }
      if (path) {
        result.push(path);
        path = "";
      }
      result.push({
        name: name || key++,
        prefix,
        suffix: "",
        pattern: pattern || safePattern(prefix),
        modifier: tryConsume("MODIFIER") || ""
      });
      continue;
    }
    var value = char || tryConsume("ESCAPED_CHAR");
    if (value) {
      path += value;
      continue;
    }
    if (path) {
      result.push(path);
      path = "";
    }
    var open = tryConsume("OPEN");
    if (open) {
      var prefix = consumeText();
      var name_1 = tryConsume("NAME") || "";
      var pattern_1 = tryConsume("PATTERN") || "";
      var suffix = consumeText();
      mustConsume("CLOSE");
      result.push({
        name: name_1 || (pattern_1 ? key++ : ""),
        pattern: name_1 && !pattern_1 ? safePattern(prefix) : pattern_1,
        prefix,
        suffix,
        modifier: tryConsume("MODIFIER") || ""
      });
      continue;
    }
    mustConsume("END");
  }
  return result;
}
__name(parse, "parse");
function match(str, options) {
  var keys = [];
  var re = pathToRegexp(str, keys, options);
  return regexpToFunction(re, keys, options);
}
__name(match, "match");
function regexpToFunction(re, keys, options) {
  if (options === void 0) {
    options = {};
  }
  var _a = options.decode, decode = _a === void 0 ? function(x) {
    return x;
  } : _a;
  return function(pathname) {
    var m = re.exec(pathname);
    if (!m)
      return false;
    var path = m[0], index = m.index;
    var params = /* @__PURE__ */ Object.create(null);
    var _loop_1 = /* @__PURE__ */ __name(function(i2) {
      if (m[i2] === void 0)
        return "continue";
      var key = keys[i2 - 1];
      if (key.modifier === "*" || key.modifier === "+") {
        params[key.name] = m[i2].split(key.prefix + key.suffix).map(function(value) {
          return decode(value, key);
        });
      } else {
        params[key.name] = decode(m[i2], key);
      }
    }, "_loop_1");
    for (var i = 1; i < m.length; i++) {
      _loop_1(i);
    }
    return { path, index, params };
  };
}
__name(regexpToFunction, "regexpToFunction");
function escapeString(str) {
  return str.replace(/([.+*?=^!:${}()[\]|/\\])/g, "\\$1");
}
__name(escapeString, "escapeString");
function flags(options) {
  return options && options.sensitive ? "" : "i";
}
__name(flags, "flags");
function regexpToRegexp(path, keys) {
  if (!keys)
    return path;
  var groupsRegex = /\((?:\?<(.*?)>)?(?!\?)/g;
  var index = 0;
  var execResult = groupsRegex.exec(path.source);
  while (execResult) {
    keys.push({
      // Use parenthesized substring match if available, index otherwise
      name: execResult[1] || index++,
      prefix: "",
      suffix: "",
      modifier: "",
      pattern: ""
    });
    execResult = groupsRegex.exec(path.source);
  }
  return path;
}
__name(regexpToRegexp, "regexpToRegexp");
function arrayToRegexp(paths, keys, options) {
  var parts = paths.map(function(path) {
    return pathToRegexp(path, keys, options).source;
  });
  return new RegExp("(?:".concat(parts.join("|"), ")"), flags(options));
}
__name(arrayToRegexp, "arrayToRegexp");
function stringToRegexp(path, keys, options) {
  return tokensToRegexp(parse(path, options), keys, options);
}
__name(stringToRegexp, "stringToRegexp");
function tokensToRegexp(tokens, keys, options) {
  if (options === void 0) {
    options = {};
  }
  var _a = options.strict, strict = _a === void 0 ? false : _a, _b = options.start, start = _b === void 0 ? true : _b, _c = options.end, end = _c === void 0 ? true : _c, _d = options.encode, encode = _d === void 0 ? function(x) {
    return x;
  } : _d, _e = options.delimiter, delimiter = _e === void 0 ? "/#?" : _e, _f = options.endsWith, endsWith = _f === void 0 ? "" : _f;
  var endsWithRe = "[".concat(escapeString(endsWith), "]|$");
  var delimiterRe = "[".concat(escapeString(delimiter), "]");
  var route = start ? "^" : "";
  for (var _i = 0, tokens_1 = tokens; _i < tokens_1.length; _i++) {
    var token = tokens_1[_i];
    if (typeof token === "string") {
      route += escapeString(encode(token));
    } else {
      var prefix = escapeString(encode(token.prefix));
      var suffix = escapeString(encode(token.suffix));
      if (token.pattern) {
        if (keys)
          keys.push(token);
        if (prefix || suffix) {
          if (token.modifier === "+" || token.modifier === "*") {
            var mod = token.modifier === "*" ? "?" : "";
            route += "(?:".concat(prefix, "((?:").concat(token.pattern, ")(?:").concat(suffix).concat(prefix, "(?:").concat(token.pattern, "))*)").concat(suffix, ")").concat(mod);
          } else {
            route += "(?:".concat(prefix, "(").concat(token.pattern, ")").concat(suffix, ")").concat(token.modifier);
          }
        } else {
          if (token.modifier === "+" || token.modifier === "*") {
            throw new TypeError('Can not repeat "'.concat(token.name, '" without a prefix and suffix'));
          }
          route += "(".concat(token.pattern, ")").concat(token.modifier);
        }
      } else {
        route += "(?:".concat(prefix).concat(suffix, ")").concat(token.modifier);
      }
    }
  }
  if (end) {
    if (!strict)
      route += "".concat(delimiterRe, "?");
    route += !options.endsWith ? "$" : "(?=".concat(endsWithRe, ")");
  } else {
    var endToken = tokens[tokens.length - 1];
    var isEndDelimited = typeof endToken === "string" ? delimiterRe.indexOf(endToken[endToken.length - 1]) > -1 : endToken === void 0;
    if (!strict) {
      route += "(?:".concat(delimiterRe, "(?=").concat(endsWithRe, "))?");
    }
    if (!isEndDelimited) {
      route += "(?=".concat(delimiterRe, "|").concat(endsWithRe, ")");
    }
  }
  return new RegExp(route, flags(options));
}
__name(tokensToRegexp, "tokensToRegexp");
function pathToRegexp(path, keys, options) {
  if (path instanceof RegExp)
    return regexpToRegexp(path, keys);
  if (Array.isArray(path))
    return arrayToRegexp(path, keys, options);
  return stringToRegexp(path, keys, options);
}
__name(pathToRegexp, "pathToRegexp");

// ../../.npm/_npx/c943b712072b77c4/node_modules/wrangler/templates/pages-template-worker.ts
var escapeRegex = /[.+?^${}()|[\]\\]/g;
function* executeRequest(request) {
  const requestPath = new URL(request.url).pathname;
  for (const route of [...routes].reverse()) {
    if (route.method && route.method !== request.method) {
      continue;
    }
    const routeMatcher = match(route.routePath.replace(escapeRegex, "\\$&"), {
      end: false
    });
    const mountMatcher = match(route.mountPath.replace(escapeRegex, "\\$&"), {
      end: false
    });
    const matchResult = routeMatcher(requestPath);
    const mountMatchResult = mountMatcher(requestPath);
    if (matchResult && mountMatchResult) {
      for (const handler of route.middlewares.flat()) {
        yield {
          handler,
          params: matchResult.params,
          path: mountMatchResult.path
        };
      }
    }
  }
  for (const route of routes) {
    if (route.method && route.method !== request.method) {
      continue;
    }
    const routeMatcher = match(route.routePath.replace(escapeRegex, "\\$&"), {
      end: true
    });
    const mountMatcher = match(route.mountPath.replace(escapeRegex, "\\$&"), {
      end: false
    });
    const matchResult = routeMatcher(requestPath);
    const mountMatchResult = mountMatcher(requestPath);
    if (matchResult && mountMatchResult && route.modules.length) {
      for (const handler of route.modules.flat()) {
        yield {
          handler,
          params: matchResult.params,
          path: matchResult.path
        };
      }
      break;
    }
  }
}
__name(executeRequest, "executeRequest");
var pages_template_worker_default = {
  async fetch(originalRequest, env, workerContext) {
    let request = originalRequest;
    const handlerIterator = executeRequest(request);
    let data = {};
    let isFailOpen = false;
    const next = /* @__PURE__ */ __name(async (input, init) => {
      if (input !== void 0) {
        let url = input;
        if (typeof input === "string") {
          url = new URL(input, request.url).toString();
        }
        request = new Request(url, init);
      }
      const result = handlerIterator.next();
      if (result.done === false) {
        const { handler, params, path } = result.value;
        const context = {
          request: new Request(request.clone()),
          functionPath: path,
          next,
          params,
          get data() {
            return data;
          },
          set data(value) {
            if (typeof value !== "object" || value === null) {
              throw new Error("context.data must be an object");
            }
            data = value;
          },
          env,
          waitUntil: workerContext.waitUntil.bind(workerContext),
          passThroughOnException: /* @__PURE__ */ __name(() => {
            isFailOpen = true;
          }, "passThroughOnException")
        };
        const response = await handler(context);
        if (!(response instanceof Response)) {
          throw new Error("Your Pages function should return a Response");
        }
        return cloneResponse(response);
      } else if ("ASSETS") {
        const response = await env["ASSETS"].fetch(request);
        return cloneResponse(response);
      } else {
        const response = await fetch(request);
        return cloneResponse(response);
      }
    }, "next");
    try {
      return await next();
    } catch (error) {
      if (isFailOpen) {
        const response = await env["ASSETS"].fetch(request);
        return cloneResponse(response);
      }
      throw error;
    }
  }
};
var cloneResponse = /* @__PURE__ */ __name((response) => (
  // https://fetch.spec.whatwg.org/#null-body-status
  new Response(
    [101, 204, 205, 304].includes(response.status) ? null : response.body,
    response
  )
), "cloneResponse");
export {
  pages_template_worker_default as default
};
