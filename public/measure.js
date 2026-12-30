const DEFAULTS = {
  wakeBudgetMs: 70000,
  healthAttemptMs: 70000,
  healthRetryMs: 1000,
  connectTimeoutMs: 15000,
  joinTimeoutMs: 10000,
  measureMs: 20000,
  pingIntervalMs: 250,
  replyTimeoutMs: 2500,
  playerCount: 10,
};

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return roundMs(sorted[idx]);
}

export function median(values) {
  return percentile(values, 50);
}

function roundMs(n) {
  return Math.round(n * 10) / 10;
}

export function normalizeBaseUrl(raw) {
  if (typeof raw !== "string") return null;
  let url = raw.trim();
  if (!url) return null;
  url = url.replace(/\/+$/, "");
  if (/^wss:\/\//i.test(url)) url = "https://" + url.slice(6);
  else if (/^ws:\/\//i.test(url)) url = "http://" + url.slice(5);
  if (!/^https?:\/\//i.test(url)) return null;
  return url.replace(/\/+$/, "");
}

export function toWsUrl(httpBase) {
  if (httpBase.startsWith("https://")) return "wss://" + httpBase.slice(8);
  if (httpBase.startsWith("http://")) return "ws://" + httpBase.slice(7);
  return httpBase;
}

export function normalizeServers(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item) continue;
    const url = normalizeBaseUrl(typeof item === "string" ? item : item.url);
    if (!url) continue;
    const name = typeof item === "object" && item.name ? String(item.name) : url;
    out.push({ name, url });
  }
  return out;
}

async function fetchWithTimeout(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, {
      method: "GET",
      cache: "no-store",
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function wakeServer(httpBase, opts = {}) {
  const budget = opts.wakeBudgetMs ?? DEFAULTS.wakeBudgetMs;
  const attemptMs = opts.healthAttemptMs ?? DEFAULTS.healthAttemptMs;
  const retryMs = opts.healthRetryMs ?? DEFAULTS.healthRetryMs;
  const start = Date.now();
  let lastError = new Error("唤醒失败");

  while (Date.now() - start < budget) {
    const remaining = budget - (Date.now() - start);
    try {
      const res = await fetchWithTimeout(httpBase + "/health", Math.min(attemptMs, remaining));
      if (res.ok) return Date.now() - start;
      lastError = new Error("health HTTP " + res.status);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
    const wait = Math.min(retryMs, budget - (Date.now() - start));
    if (wait > 0) await sleep(wait);
  }
  throw new Error(lastError.name === "AbortError" ? "服务器无响应，等待超时" : lastError.message === "Failed to fetch" || lastError.message === "fetch failed" ? "无法连接服务器" : lastError.message);
}

function randomRoomId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID().replace(/-/g, "").slice(0, 24);
  return "r" + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function closeSocket(ws) {
  if (!ws) return;
  try {
    ws.close();
  } catch {
    /* ignore */
  }
}

function messageText(data) {
  if (typeof data === "string") return Promise.resolve(data);
  if (data instanceof ArrayBuffer) return Promise.resolve(new TextDecoder().decode(data));
  if (typeof Blob !== "undefined" && data instanceof Blob) return data.text();
  return Promise.resolve(String(data));
}

function connectPlayer(wsUrl, roomId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(wsUrl);
    const pending = {
      pings: new Map(),
      teams: new Map(),
    };
    const player = {
      ws,
      id: null,
      team: null,
      pending,
      pingRtts: [],
      broadcastDelays: [],
      drops: 0,
      disconnects: 0,
      closing: false,
      failures: 0,
    };

    const timer = setTimeout(() => {
      fail(new Error("WebSocket 连接超时"));
    }, timeoutMs);

    function fail(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeSocket(ws);
      reject(err);
    }

    function succeed() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(player);
    }

    ws.addEventListener("open", () => {
      try {
        ws.send(JSON.stringify({ type: "join", room: roomId }));
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.addEventListener("message", async (ev) => {
      let msg;
      try {
        msg = JSON.parse(await messageText(ev.data));
      } catch {
        player.failures += 1;
        return;
      }
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "joined") {
        player.id = msg.id;
        player.team = msg.team;
        succeed();
        return;
      }
      if (msg.type === "error") {
        if (!settled) fail(new Error(msg.error || "服务器拒绝"));
        else player.failures += 1;
        return;
      }
      if (msg.type === "pong") {
        const key = String(msg.id);
        const sentAt = pending.pings.get(key);
        if (sentAt != null) {
          pending.pings.delete(key);
          player.pingRtts.push(Date.now() - sentAt);
        }
        return;
      }
      if (msg.type === "team") {
        if (msg.team !== player.team) {
          player.failures += 1;
          return;
        }
        const sentAt = typeof msg.t === "number" ? msg.t : pending.teams.get(String(msg.id));
        if (typeof sentAt === "number") {
          player.broadcastDelays.push(Date.now() - sentAt);
        }
      }
    });

    ws.addEventListener("error", () => {
      fail(new Error("WebSocket 连接失败"));
    });

    ws.addEventListener("close", () => {
      if (!settled) fail(new Error("WebSocket 已关闭"));
      else if (!player.closing) player.disconnects += 1;
    });
  });
}

function verifyTeams(players) {
  const counts = [0, 0];
  for (const p of players) {
    if (p.team !== 0 && p.team !== 1) return false;
    counts[p.team] += 1;
  }
  return counts[0] === 5 && counts[1] === 5;
}

function collectExpired(players, now, replyTimeoutMs) {
  let drops = 0;
  for (const p of players) {
    for (const [id, sentAt] of p.pending.pings) {
      if (now - sentAt > replyTimeoutMs) {
        p.pending.pings.delete(id);
        p.drops += 1;
        drops += 1;
      }
    }
  }
  return drops;
}

async function measureRoom(players, opts) {
  const measureMs = opts.measureMs ?? DEFAULTS.measureMs;
  const interval = opts.pingIntervalMs ?? DEFAULTS.pingIntervalMs;
  const replyTimeoutMs = opts.replyTimeoutMs ?? DEFAULTS.replyTimeoutMs;
  const end = Date.now() + measureMs;
  let seq = 0;
  const expectedBroadcasts = [];

  while (Date.now() < end) {
    const now = Date.now();
    collectExpired(players, now, replyTimeoutMs);

    for (const p of players) {
      if (p.ws.readyState !== 1) {
        p.failures += 1;
        continue;
      }
      seq += 1;
      const pingId = "p" + seq;
      p.pending.pings.set(pingId, now);
      try {
        p.ws.send(JSON.stringify({ type: "ping", id: pingId, t: now }));
      } catch {
        p.pending.pings.delete(pingId);
        p.failures += 1;
      }
    }

    for (const team of [0, 1]) {
      const members = players.filter((p) => p.team === team && p.ws.readyState === 1);
      if (members.length < 2) continue;
      const sender = members[seq % members.length];
      seq += 1;
      const msgId = "t" + seq;
      const t = Date.now();
      expectedBroadcasts.push({ id: msgId, team, senderId: sender.id, t, recipients: members.length - 1 });
      try {
        sender.ws.send(JSON.stringify({ type: "team", id: msgId, t, text: "bench" }));
      } catch {
        sender.failures += 1;
      }
    }

    const remain = end - Date.now();
    if (remain <= 0) break;
    await sleep(Math.min(interval, remain));
  }

  const waitUntil = Date.now() + replyTimeoutMs;
  while (Date.now() < waitUntil) {
    const outstanding = players.some((p) => p.pending.pings.size > 0);
    if (!outstanding) break;
    await sleep(50);
  }
  collectExpired(players, Date.now(), 0);

  const pingRtts = players.flatMap((p) => p.pingRtts);
  const broadcastDelays = players.flatMap((p) => p.broadcastDelays);
  const expectedDeliveries = expectedBroadcasts.reduce((n, b) => n + b.recipients, 0);
  const missingBroadcasts = Math.max(0, expectedDeliveries - broadcastDelays.length);
  const drops = players.reduce((n, p) => n + p.drops, 0) + missingBroadcasts;
  const failures = players.reduce((n, p) => n + p.failures, 0);
  const disconnects = players.reduce((n, p) => n + p.disconnects, 0);

  return {
    pingMedianMs: median(pingRtts),
    pingP95Ms: percentile(pingRtts, 95),
    broadcastMedianMs: median(broadcastDelays),
    broadcastP95Ms: percentile(broadcastDelays, 95),
    drops,
    disconnects,
    failures,
    pingSamples: pingRtts.length,
    broadcastSamples: broadcastDelays.length,
  };
}

function closePlayers(players) {
  for (const p of players) {
    p.closing = true;
    closeSocket(p.ws);
  }
}

export async function testServer(server, opts = {}) {
  const name = server.name || server.url;
  const httpBase = normalizeBaseUrl(server.url);
  const result = {
    name,
    url: server.url,
    ok: false,
    wakeMs: null,
    connectMs: null,
    teamsOk: false,
    pingMedianMs: null,
    pingP95Ms: null,
    broadcastMedianMs: null,
    broadcastP95Ms: null,
    drops: 0,
    disconnects: 0,
    failures: 0,
    pingSamples: 0,
    broadcastSamples: 0,
    error: null,
  };

  if (!httpBase) {
    result.error = "无效地址";
    result.failures = 1;
    return result;
  }

  result.url = httpBase;
  const players = [];

  try {
    result.wakeMs = await wakeServer(httpBase, opts);

    const wsUrl = toWsUrl(httpBase);
    const roomId = randomRoomId();
    const connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULTS.connectTimeoutMs;
    const joinTimeoutMs = opts.joinTimeoutMs ?? DEFAULTS.joinTimeoutMs;
    const playerCount = opts.playerCount ?? DEFAULTS.playerCount;
    const connectStart = Date.now();

    const connecting = [];
    for (let i = 0; i < playerCount; i++) {
      connecting.push(connectPlayer(wsUrl, roomId, Math.max(connectTimeoutMs, joinTimeoutMs)));
    }

    const settled = await withTimeout(
      Promise.allSettled(connecting),
      Math.max(connectTimeoutMs, joinTimeoutMs) + 1000,
      "建立连接"
    );

    for (const item of settled) {
      if (item.status === "fulfilled") players.push(item.value);
      else result.failures += 1;
    }

    result.connectMs = Date.now() - connectStart;

    if (players.length !== playerCount) {
      throw new Error(`仅连接成功 ${players.length}/${playerCount}`);
    }

    result.teamsOk = verifyTeams(players);
    if (!result.teamsOk) {
      throw new Error("队伍分配不是 2 队各 5 人");
    }

    const measured = await withTimeout(
      measureRoom(players, opts),
      (opts.measureMs ?? DEFAULTS.measureMs) + (opts.replyTimeoutMs ?? DEFAULTS.replyTimeoutMs) + 3000,
      "测量"
    );

    Object.assign(result, measured);
    result.ok = result.failures === 0 && result.disconnects === 0 && result.pingSamples > 0 && result.broadcastSamples > 0;
    if (!result.ok && !result.error) result.error = "测量过程出现失败";
    return result;
  } catch (err) {
    result.ok = false;
    result.failures = Math.max(result.failures, 1);
    result.error = err instanceof Error ? err.message : String(err);
    return result;
  } finally {
    closePlayers(players);
  }
}

export async function runBenchmark(servers, opts = {}) {
  const list = normalizeServers(servers);
  const results = [];
  for (const server of list) {
    if (typeof opts.onServerStart === "function") opts.onServerStart(server);
    const result = await testServer(server, opts);
    results.push(result);
    if (typeof opts.onServerDone === "function") opts.onServerDone(result);
  }
  return { results };
}

export { DEFAULTS };
