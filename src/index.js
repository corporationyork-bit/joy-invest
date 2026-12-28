const STATE_KEY = "bot:state";
const MAX_HISTORY = 120;
const MAX_LOGS = 80;

const ALLOWED_ORIGINS = [
  "https://corporationyork-bit.github.io",
  "http://localhost:3000",
  "http://127.0.0.1:5500",
];

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const allowOrigin = ALLOWED_ORIGINS.includes(origin)
    ? origin
    : "https://corporationyork-bit.github.io";

  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Bot-Password",
    "Access-Control-Max-Age": "86400",
  };
}

function jsonResponse(request, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(request),
    },
  });
}

function isAuthorized(request, env) {
  const requiredPassword = (env.BOT_PASSWORD || "").trim();
  if (!requiredPassword) return true;

  const headerPass = (request.headers.get("X-Bot-Password") || "").trim();
  const authHeader = (request.headers.get("Authorization") || "").trim();
  const bearerToken = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";

  return headerPass === requiredPassword || bearerToken === requiredPassword;
}

function parseModal(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 100000;
}

function normalizePair(raw) {
  return String(raw || "btcidr")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function appendLog(state, level, type, message, price = null, pnl = null) {
  const logs = Array.isArray(state.logs) ? state.logs : [];
  logs.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    time: new Date().toISOString(),
    level, // "info" | "buy" | "sell" | "close" | "warn"
    type,  // "TICK" | "BUY" | "SELL" | "CLOSE" | "OPEN" | "RESET"
    message,
    price,
    pnl,
  });
  state.logs = logs.slice(0, MAX_LOGS);
}

function pushNotification(state, title, body, kind = "info") {
  state.lastNotification = {
    id: `${Date.now()}`,
    time: new Date().toISOString(),
    title,
    body,
    kind, // "buy" | "sell" | "close" | "info"
  };
}

async function loadState(env) {
  const saved = await env.BOT.get(STATE_KEY, "json");
  const modal = parseModal(env.MODAL);
  const pair = normalizePair(env.PAIR || (saved && saved.pair) || "btcidr");

  if (saved) {
    return {
      marketClosed: false,
      history: [],
      trades: [],
      logs: [],
      lastNotification: null,
      ...saved,
      pair,
      modal,
    };
  }

  return {
    pair,
    modal,
    cash: modal,
    position: 0,
    avgEntry: 0,
    lastPrice: 0,
    lastAction: "HOLD",
    marketClosed: false,
    equity: modal,
    pnl: 0,
    updatedAt: new Date().toISOString(),
    ticks: 0,
    history: [],
    trades: [],
    logs: [],
    lastNotification: null,
  };
}

async function fetchPrice(pair) {
  const normalized = normalizePair(pair);

  if (normalized.endsWith("idr")) {
    const base = normalized.slice(0, -3);
    const indodaxUrl = `https://indodax.com/api/ticker/${base}idr`;
    const res = await fetch(indodaxUrl);
    if (res.ok) {
      const data = await res.json();
      const last = Number(data?.ticker?.last);
      if (Number.isFinite(last) && last > 0) return last;
    }
  }

  const symbol = normalized.toUpperCase().replace("IDR", "USDT");
  const binanceUrl = `https://api.binance.com/api/v3/ticker/price?symbol=${encodeURIComponent(
    symbol
  )}`;
  const res = await fetch(binanceUrl);
  if (!res.ok) {
    throw new Error(`Gagal ambil harga (${res.status})`);
  }

  const data = await res.json();
  const price = Number(data?.price);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("Harga tidak valid");
  }
  return price;
}

async function executeLiveOrder(_env, _side, _pair, _amount) {
  throw new Error("Order LIVE belum diimplementasikan");
}

function recordTradeAndHistory(state, price, action, note) {
  const now = new Date().toISOString();
  const equity = state.cash + state.position * price;
  const pnl = equity - state.modal;

  state.lastPrice = price;
  state.lastAction = action;
  state.equity = equity;
  state.pnl = pnl;
  state.updatedAt = now;

  const history = Array.isArray(state.history) ? state.history : [];
  history.push({
    time: now,
    price,
    action, // "HOLD" | "BUY" | "SELL" | "CLOSE"
    equity,
    pnl,
  });
  state.history = history.slice(-MAX_HISTORY);

  if (action === "BUY" || action === "SELL" || action === "CLOSE") {
    const trades = Array.isArray(state.trades) ? state.trades : [];
    trades.push({
      time: now,
      side: action,
      price,
      pnl,
      note,
    });
    state.trades = trades.slice(-MAX_HISTORY);
  }
}

async function runTick(env) {
  const state = await loadState(env);
  const price = await fetchPrice(state.pair);
  const isLive = env.LIVE === "true";

  let action = "HOLD";

  if (state.marketClosed) {
    action = "HOLD";
    state.ticks += 1;
    recordTradeAndHistory(state, price, action, "Market tutup");
    appendLog(state, "warn", "TICK", `Market tutup — harga ${price}`, price, state.pnl);
  } else {
    if (state.position === 0 && state.cash > 0) {
      const spend = state.cash * 0.1;
      if (isLive) {
        await executeLiveOrder(env, "BUY", state.pair, spend);
      }
      state.position = spend / price;
      state.cash -= spend;
      state.avgEntry = price;
      action = "BUY";
      state.ticks += 1;
      recordTradeAndHistory(state, price, action, `Beli 10% cash (${spend.toFixed(0)})`);
      appendLog(state, "buy", "BUY", `BUY ${state.pair.toUpperCase()} @ ${price}`, price, state.pnl);
      pushNotification(
        state,
        `BUY ${state.pair.toUpperCase()}`,
        `Eksekusi beli di harga ${price.toLocaleString("id-ID")}`,
        "buy"
      );
    } else if (state.position > 0 && price >= state.avgEntry * 1.02) {
      const proceeds = state.position * price;
      if (isLive) {
        await executeLiveOrder(env, "SELL", state.pair, state.position);
      }
      state.cash += proceeds;
      state.position = 0;
      state.avgEntry = 0;
      action = "SELL";
      state.ticks += 1;
      recordTradeAndHistory(state, price, action, `Jual TP +2% (${proceeds.toFixed(0)})`);
      appendLog(state, "sell", "SELL", `SELL ${state.pair.toUpperCase()} @ ${price}`, price, state.pnl);
      pushNotification(
        state,
        `SELL ${state.pair.toUpperCase()}`,
        `Take profit di harga ${price.toLocaleString("id-ID")}`,
        "sell"
      );
    } else {
      state.ticks += 1;
      recordTradeAndHistory(state, price, "HOLD", "Menunggu sinyal");
      appendLog(state, "info", "TICK", `HOLD ${state.pair.toUpperCase()} @ ${price}`, price, state.pnl);
    }
  }

  await env.BOT.put(STATE_KEY, JSON.stringify(state));
  return state;
}

async function closeMarket(env) {
  const state = await loadState(env);
  const isLive = env.LIVE === "true";
  let price = state.lastPrice || 0;

  try {
    price = await fetchPrice(state.pair);
  } catch (_) {
    // Tetap lanjut close market walau gagal fetch harga terbaru
  }

  if (state.position > 0 && price > 0) {
    if (isLive) {
      await executeLiveOrder(env, "SELL", state.pair, state.position);
    }
    state.cash += state.position * price;
    state.position = 0;
    state.avgEntry = 0;
  }

  state.marketClosed = true;
  recordTradeAndHistory(state, price || state.lastPrice || 0, "CLOSE", "Close market manual");
  appendLog(state, "close", "CLOSE", "Market ditutup & posisi diratakan", state.lastPrice, state.pnl);
  pushNotification(
    state,
    "Market Ditutup",
    "Semua posisi ditutup & auto-tick dihentikan sementara.",
    "close"
  );

  await env.BOT.put(STATE_KEY, JSON.stringify(state));
  return state;
}

async function openMarket(env) {
  const state = await loadState(env);
  state.marketClosed = false;
  state.updatedAt = new Date().toISOString();
  appendLog(state, "info", "OPEN", "Market dibuka kembali", state.lastPrice, state.pnl);
  pushNotification(state, "Market Dibuka", "Bot siap menerima tick berikutnya.", "info");
  await env.BOT.put(STATE_KEY, JSON.stringify(state));
  return state;
}

function buildStatusPayload(env, state) {
  const pnl =
    typeof state.pnl === "number"
      ? state.pnl
      : state.cash + state.position * (state.lastPrice || 0) - state.modal;

  return {
    ok: true,
    connected: true,
    live: env.LIVE === "true",
    marketClosed: Boolean(state.marketClosed),
    state,
    lastPrice: state.lastPrice,
    position: state.position,
    simPnl: pnl,
    livePnl: null,
    updatedAt: state.updatedAt,
    history: state.history || [],
    trades: state.trades || [],
    logs: state.logs || [],
    notification: state.lastNotification || null,
  };
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if (!isAuthorized(request, env)) {
      return jsonResponse(request, { ok: false, error: "Unauthorized" }, 401);
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (
      request.method === "GET" &&
      (path === "/" || path === "/status" || path === "/state" || path === "/api/status")
    ) {
      const state = await loadState(env);
      return jsonResponse(request, buildStatusPayload(env, state));
    }

    if ((path === "/tick" || path === "/run" || path === "/api/tick") && (request.method === "POST" || request.method === "GET")) {
      try {
        const state = await runTick(env);
        return jsonResponse(request, buildStatusPayload(env, state));
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        return jsonResponse(request, { ok: false, error: message }, 500);
      }
    }

    if ((path === "/close" || path === "/market/close") && request.method === "POST") {
      try {
        const state = await closeMarket(env);
        return jsonResponse(request, buildStatusPayload(env, state));
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        return jsonResponse(request, { ok: false, error: message }, 500);
      }
    }

    if ((path === "/open" || path === "/market/open") && request.method === "POST") {
      const state = await openMarket(env);
      return jsonResponse(request, buildStatusPayload(env, state));
    }

    if ((path === "/reset" || path === "/api/reset") && request.method === "POST") {
      await env.BOT.delete(STATE_KEY);
      const state = await loadState(env);
      appendLog(state, "warn", "RESET", "State KV direset ke awal", 0, 0);
      await env.BOT.put(STATE_KEY, JSON.stringify(state));
      return jsonResponse(request, { ok: true, reset: true, ...buildStatusPayload(env, state) });
    }

    return jsonResponse(
      request,
      { ok: false, error: "Not Found", endpoints: ["GET /status", "POST /tick", "POST /close", "POST /open", "POST /reset"] },
      404
    );
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runTick(env));
  },
};
