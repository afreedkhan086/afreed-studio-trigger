import http from "node:http";
import { URL } from "node:url";

const PORT = Number(process.env.PORT || 8080);
const SECRET = (process.env.TRIGGER_SECRET || "").trim();

// Catch-up window in minutes if phone reconnects slightly after trigger time
const CATCHUP_MINS = Number(process.env.CATCHUP_MINS || 120);

const SLOTS = [
  {
    slot: "facts_9am",
    startHourIST: Number(process.env.FACTS_START_HOUR_IST ?? 4),
    startMinIST: Number(process.env.FACTS_START_MIN_IST ?? 0),
    publishTimeIST: "09:00",
    pageName: "Afreed khan",
    pageId: "61597482512020",
    withoutThumbnail: false,
  },
  {
    slot: "stickman_130am",
    startHourIST: Number(process.env.STICKMAN_NIGHT_START_HOUR_IST ?? 0),
    startMinIST: Number(process.env.STICKMAN_NIGHT_START_MIN_IST ?? 0),
    publishTimeIST: "01:30",
    pageName: "afreedtoos",
    pageId: "61598186361397",
    withoutThumbnail: true,
  },
];

// Track acknowledged runs per IST date: key = "YYYY-MM-DD:slot"
const acked = new Map();
for (const entry of (process.env.INITIAL_ACKED || "").split(",").map((s) => s.trim()).filter(Boolean)) {
  acked.set(entry, { status: "pre_acked", at: new Date().toISOString() });
}

const manualQueue = [];
const history = [];

function getISTParts(date = new Date()) {
  const istMs = date.getTime() + 330 * 60 * 1000;
  const d = new Date(istMs);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  const second = d.getUTCSeconds();
  return {
    dateStr: `${year}-${month}-${day}`,
    hour,
    minute,
    second,
    totalMins: hour * 60 + minute,
    isoIST: `${year}-${month}-${day} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")} IST`,
  };
}

function getPendingTrigger() {
  if (manualQueue.length > 0) {
    return manualQueue[0];
  }
  const now = getISTParts();
  for (const s of SLOTS) {
    const startMins = s.startHourIST * 60 + s.startMinIST;
    const diff = now.totalMins - startMins;
    const key = `${now.dateStr}:${s.slot}`;
    if (diff >= 0 && diff <= CATCHUP_MINS && !acked.has(key)) {
      return {
        trigger: true,
        source: "schedule",
        runId: key,
        dateIST: now.dateStr,
        triggeredAtIST: now.isoIST,
        ...s,
      };
    }
  }
  return null;
}

function getNextScheduleInfo() {
  const now = getISTParts();
  let best = null;
  for (const s of SLOTS) {
    const startMins = s.startHourIST * 60 + s.startMinIST;
    const key = `${now.dateStr}:${s.slot}`;
    let deltaMins = startMins - now.totalMins;
    let dayLabel = "today";
    if (deltaMins < 0 || acked.has(key)) {
      deltaMins = 24 * 60 - now.totalMins + startMins;
      dayLabel = "tomorrow";
    }
    const secUntil = Math.max(0, deltaMins * 60 - now.second);
    if (!best || secUntil < best.secondsUntil) {
      best = {
        slot: s.slot,
        day: dayLabel,
        startTimeIST: `${String(s.startHourIST).padStart(2, "0")}:${String(s.startMinIST).padStart(2, "0")} IST`,
        publishTimeIST: `${s.publishTimeIST} IST`,
        pageName: s.pageName,
        secondsUntil: secUntil,
      };
    }
  }
  return best;
}

function isAuthorized(req, url) {
  if (!SECRET) return false;
  const qTok = url.searchParams.get("token") || "";
  const auth = req.headers["authorization"] || "";
  const bTok = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  return qTok === SECRET || bTok === SECRET;
}

function json(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const path = url.pathname;

  if (path === "/" || path === "/health") {
    const now = getISTParts();
    return json(res, 200, {
      ok: true,
      service: "afreed-studio-trigger",
      nowIST: now.isoIST,
      next: getNextScheduleInfo(),
      ackedToday: Array.from(acked.keys()).filter((k) => k.startsWith(now.dateStr)),
      pendingManual: manualQueue.length,
    });
  }

  if (!isAuthorized(req, url)) {
    return json(res, 401, { ok: false, error: "unauthorized" });
  }

  if (path === "/poll") {
    const pending = getPendingTrigger();
    const now = getISTParts();
    if (pending) {
      return json(res, 200, { ok: true, nowIST: now.isoIST, ...pending });
    }
    return json(res, 200, { ok: true, trigger: false, nowIST: now.isoIST, next: getNextScheduleInfo() });
  }

  if (path === "/wait") {
    const timeoutSec = Math.min(50, Math.max(5, Number(url.searchParams.get("timeout") || 25)));
    const deadline = Date.now() + timeoutSec * 1000;
    while (Date.now() < deadline) {
      const pending = getPendingTrigger();
      if (pending) {
        return json(res, 200, { ok: true, nowIST: getISTParts().isoIST, ...pending });
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    return json(res, 200, { ok: true, trigger: false, nowIST: getISTParts().isoIST, next: getNextScheduleInfo() });
  }

  if (path === "/ack") {
    const runId = url.searchParams.get("runId") || "";
    const status = url.searchParams.get("status") || "started";
    if (!runId) return json(res, 400, { ok: false, error: "missing runId" });

    const manualIdx = manualQueue.findIndex((m) => m.runId === runId);
    if (manualIdx !== -1) manualQueue.splice(manualIdx, 1);

    const rec = { runId, status, atIST: getISTParts().isoIST };
    acked.set(runId, rec);
    history.unshift(rec);
    if (history.length > 50) history.pop();
    return json(res, 200, { ok: true, acked: rec });
  }

  if (path === "/trigger-now") {
    const slotName = url.searchParams.get("slot") || "facts_9am";
    const slotObj = SLOTS.find((s) => s.slot === slotName);
    if (!slotObj) return json(res, 400, { ok: false, error: "unknown slot", valid: SLOTS.map((s) => s.slot) });
    const now = getISTParts();
    const runId = `manual:${now.dateStr}:${slotName}:${Date.now()}`;
    const item = {
      trigger: true,
      source: "manual",
      runId,
      dateIST: now.dateStr,
      triggeredAtIST: now.isoIST,
      ...slotObj,
    };
    manualQueue.push(item);
    return json(res, 200, { ok: true, queued: item });
  }

  if (path === "/history") {
    return json(res, 200, { ok: true, nowIST: getISTParts().isoIST, history, acked: Object.fromEntries(acked) });
  }

  return json(res, 404, { ok: false, error: "not_found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`afreed-studio-trigger listening on :${PORT} at ${getISTParts().isoIST}`);
});
