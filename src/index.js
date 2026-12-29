const STATE_KEY = "bot:state";
const MAX_HISTORY = 120;
const MAX_LOGS = 80;
const INDODAX_TAPI = "https://indodax.com/tapi";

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

function normalizePair(raw) {
  const s = String(raw || "xaut_idr").toLowerCase().replace(/[^a-z0-9_]/g, "");
  if (s.includes("_")) return s;
  if (s.endsWith("idr")) return `${s.slice(0, -3)}_idr`;
  return "xaut_idr";
}

function parseModal(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 100000;
}

async function hmacSha512Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function indodaxPrivate(env, method, extraParams = {}) {
  const apiKey = (env.API_KEY || "").trim();
  const apiSecret = (env.API_SECRET || "").trim();
  if (!apiKey || !apiSecret) {
    throw new Error("API_KEY atau API_SECRET belum diset di Worker");
  }

  const params = new URLSearchParams({
    method,
    nonce: String(Date.now()),
    ...extraParams,
  });

  const body = params.toString();
  const sign = await hmacSha512Hex(apiSecret, body);

  const res = await fetch(INDODAX_TAPI, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Key: apiKey,
      Sign: sign,
    },
    body,
  });

  const data = await res.json();
  if (!res.ok || data?.success !== 1) {
    throw new Error(data?.error || `Indodax ${method} gagal (HTTP ${res.status})`);
  }
  return data.return;
}

async function fetchIndodaxTicker(pair) {
  const compact = pair.replace("_", "");
  const res = await fetch(`https://indodax.com/api/ticker/${compact}`);
  if (!res.ok) {
    throw new Error(`Ticker Indodax gagal (${res.status})`);
  }
  const data = await res.json();
  const last = Number(data?.ticker?.last);
  const buy = Number(data?.ticker?.buy);
  const sell = Number(data?.ticker?.sell);
  if (!Number.isFinite(last) || last <= 0) {
    throw new Error("Harga ticker Indodax tidak valid");
  }
  return { last, buy, sell };
}

function appendLog(state, level, type, message, price = null, orderId = null) {
  const logs = Array.isArray(state.logs) ? state.logs : [];
  logs.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    time: new Date().toISOString(),
    level,
    type,
    message,
    price,
    orderId,
  });
  state.logs = logs.slice(0, MAX_LOGS);
}

function pushNotification(state, title, body, kind = "info") {
  state.lastNotification = {
    id: `${Date.now()}`,
    time: new Date().toISOString(),
    title,
    body,
    kind,
  };
}

async function loadState(env) {
  const pair = normalizePair(env.PAIR || "xaut_idr");
  const modal = parseModal(env.MODAL);
  const saved = (await env.BOT.get(STATE_KEY, "json")) || {};

  return {
    pair,
    modal,
    marketClosed: Boolean(saved.marketClosed),
    avgEntry: Number(saved.avgEntry) || 0,
    lastPrice: Number(saved.lastPrice) || 0,
    lastAction: saved.lastAction || "IDLE",
    lastOrderId: saved.lastOrderId || null,
    updatedAt: saved.updatedAt || null,
    ticks: Number(saved.ticks) || 0,
    history: Array.isArray(saved.history) ? saved.history : [],
    trades: Array.isArray(saved.trades) ? saved.trades : [],
    logs: Array.isArray(saved.logs) ? saved.logs : [],
    lastNotification: saved.lastNotification || null,
  };
}

async function getAccountSnapshot(env, pair) {
  const [baseCoin, quoteCoin] = pair.split("_");
  const [info, ticker] = await Promise.all([
    indodaxPrivate(env, "getInfo"),
    fetchIndodaxTicker(pair),
  ]);

  const cashIdr = Number(info?.balance?.[quoteCoin || "idr"] || 0);
  const coinFree = Number(info?.balance?.[baseCoin || "xaut"] || 0);
  const coinHold = Number(info?.balance_hold?.[baseCoin || "xaut"] || 0);
  const totalEquityIdr = cashIdr + (coinFree + coinHold) * ticker.last;

  return {
    baseCoin,
    quoteCoin,
    cashIdr,
    coinFree,
    coinHold,
    ticker,
    totalEquityIdr,
  };
}

function recordHistory(state, price, action, equity, orderId = null, note = "") {
  const now = new Date().toISOString();
  state.lastPrice = price;
  state.lastAction = action;
  state.lastOrderId = orderId;
  state.updatedAt = now;

  state.history.push({ time: now, price, action, equity, orderId });
  state.history = state.history.slice(-MAX_HISTORY);

  if (action === "BUY" || action === "SELL" || action === "CLOSE") {
    state.trades.push({ time: now, side: action, price, equity, orderId, note });
    state.trades = state.trades.slice(-MAX_HISTORY);
  }
}

async function runLiveTick(env) {
  if (env.LIVE !== "true") {
    throw new Error("LIVE harus 'true' untuk mode real");
  }

  const state = await loadState(env);
  const snap = await getAccountSnapshot(env, state.pair);
  const price = snap.ticker.last;
  const pnl = snap.totalEquityIdr - state.modal;

  state.ticks += 1;

  if (state.marketClosed) {
    recordHistory(state, price, "HOLD", snap.totalEquityIdr, state.lastOrderId, "Market tutup");
    appendLog(state, "warn", "TICK", `Market tutup — harga ${price}`, price);
    await env.BOT.put(STATE_KEY, JSON.stringify(state));
    return { state, snap, pnl };
  }

  // BUY real: pakai 10% saldo IDR bebas jika belum punya posisi XAUT bebas
  if (snap.coinFree <= 0 && snap.cashIdr >= 10000) {
    const spendIdr = Math.floor(snap.cashIdr * 0.1);
    const order = await indodaxPrivate(env, "trade", {
      pair: state.pair,
      type: "buy",
      price: "0",
      idr: String(spendIdr),
    });
    const orderId = String(order?.order_id || "");
    const received = Number(order?.[`receive_${snap.baseCoin}`] || 0);

    state.avgEntry = price;
    recordHistory(state, price, "BUY", snap.totalEquityIdr, orderId, `BUY IDR ${spendIdr}`);
    appendLog(
      state,
      "buy",
      "BUY",
      `BUY ${state.pair} IDR ${spendIdr} @ ${price} (order #${orderId}, terima ${received})`,
      price,
      orderId
    );
    pushNotification(state, `BUY ${state.pair.toUpperCase()}`, `Order #${orderId} @ ${price}`, "buy");
  } else if (snap.coinFree > 0 && state.avgEntry > 0 && price >= state.avgEntry * 1.02) {
    // SELL real: jual seluruh XAUT bebas saat TP >= +2%
    const order = await indodaxPrivate(env, "trade", {
      pair: state.pair,
      type: "sell",
      price: "0",
      [snap.baseCoin]: snap.coinFree.toFixed(8),
    });
    const orderId = String(order?.order_id || "");
    const receivedIdr = Number(order?.receive_idr || 0);

    state.avgEntry = 0;
    recordHistory(state, price, "SELL", snap.totalEquityIdr, orderId, `SELL ${snap.coinFree}`);
    appendLog(
      state,
      "sell",
      "SELL",
      `SELL ${state.pair} ${snap.coinFree} @ ${price} (order #${orderId}, terima Rp${receivedIdr})`,
      price,
      orderId
    );
    pushNotification(state, `SELL ${state.pair.toUpperCase()}`, `Order #${orderId} @ ${price}`, "sell");
  } else {
    recordHistory(state, price, "HOLD", snap.totalEquityIdr, state.lastOrderId, "Menunggu sinyal");
    appendLog(state, "info", "TICK", `HOLD ${state.pair} @ ${price} (IDR ${snap.cashIdr}, ${snap.baseCoin} ${snap.coinFree})`, price);
  }

  await env.BOT.put(STATE_KEY, JSON.stringify(state));
  return { state, snap, pnl };
}

async function closeMarketReal(env) {
  if (env.LIVE !== "true") {
    throw new Error("LIVE harus 'true' untuk mode real");
  }

  const state = await loadState(env);
  const snap = await getAccountSnapshot(env, state.pair);

  // Batalkan open order yang masih menggantung di pair ini
  const openOrdersRes = await indodaxPrivate(env, "openOrders", { pair: state.pair });
  const orders = Array.isArray(openOrdersRes?.orders) ? openOrdersRes.orders : [];
  for (const o of orders) {
    if (o?.order_id) {
      await indodaxPrivate(env, "cancelOrder", {
        pair: state.pair,
        order_id: String(o.order_id),
        type: o.type || "buy",
      });
    }
  }

  // Ambil ulang saldo setelah cancel order, lalu jual XAUT bebas jika ada
  const latest = await getAccountSnapshot(env, state.pair);
  let lastOrderId = null;

  if (latest.coinFree > 0) {
    const order = await indodaxPrivate(env, "trade", {
      pair: state.pair,
      type: "sell",
      price: "0",
      [latest.baseCoin]: latest.coinFree.toFixed(8),
    });
    lastOrderId = String(order?.order_id || "");
  }

  state.marketClosed = true;
  state.avgEntry = 0;
  const pnl = latest.totalEquityIdr - state.modal;

  recordHistory(state, latest.ticker.last, "CLOSE", latest.totalEquityIdr, lastOrderId, "Close market real");
  appendLog(
    state,
    "close",
    "CLOSE",
    `Market ditutup (cancel ${orders.length} order${lastOrderId ? `, SELL #${lastOrderId}` : ""})`,
    latest.ticker.last,
    lastOrderId
  );
  pushNotification(state, "Market Ditutup", "Open order dibatalkan & posisi diratakan.", "close");

  await env.BOT.put(STATE_KEY, JSON.stringify(state));
  return { state, snap: latest, pnl };
}

async function openMarketReal(env) {
  const state = await loadState(env);
  const snap = await getAccountSnapshot(env, state.pair);
  const pnl = snap.totalEquityIdr - state.modal;

  state.marketClosed = false;
  state.updatedAt = new Date().toISOString();
  appendLog(state, "info", "OPEN", "Market dibuka kembali (LIVE)", snap.ticker.last);
  pushNotification(state, "Market Dibuka", "Bot siap eksekusi real.", "info");

  await env.BOT.put(STATE_KEY, JSON.stringify(state));
  return { state, snap, pnl };
}

function buildPayload(env, state, snap, pnl) {
  return {
    ok: true,
    connected: true,
    live: env.LIVE === "true",
    marketClosed: Boolean(state.marketClosed),
    state: {
      ...state,
      cash: snap.cashIdr,
      position: snap.coinFree,
      holdPosition: snap.coinHold,
      equity: snap.totalEquityIdr,
      pnl,
    },
    lastPrice: snap.ticker.last,
    position: snap.coinFree,
    simPnl: null,
    livePnl: pnl,
    updatedAt: state.updatedAt || new Date().toISOString(),
    history: state.history,
    trades: state.trades,
    logs: state.logs,
    notification: state.lastNotification,
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if (!isAuthorized(request, env)) {
      return jsonResponse(request, { ok: false, error: "Unauthorized" }, 401);
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (
        request.method === "GET" &&
        (path === "/" || path === "/status" || path === "/state" || path === "/api/status")
      ) {
        const state = await loadState(env);
        const snap = await getAccountSnapshot(env, state.pair);
        const pnl = snap.totalEquityIdr - state.modal;
        return jsonResponse(request, buildPayload(env, state, snap, pnl));
      }

      if ((path === "/tick" || path === "/run" || path === "/api/tick") && (request.method === "POST" || request.method === "GET")) {
        const { state, snap, pnl } = await runLiveTick(env);
        return jsonResponse(request, buildPayload(env, state, snap, pnl));
      }

      if ((path === "/close" || path === "/market/close") && request.method === "POST") {
        const { state, snap, pnl } = await closeMarketReal(env);
        return jsonResponse(request, buildPayload(env, state, snap, pnl));
      }

      if ((path === "/open" || path === "/market/open") && request.method === "POST") {
        const { state, snap, pnl } = await openMarketReal(env);
        return jsonResponse(request, buildPayload(env, state, snap, pnl));
      }

      if ((path === "/reset" || path === "/api/reset") && request.method === "POST") {
        await env.BOT.delete(STATE_KEY);
        const state = await loadState(env);
        const snap = await getAccountSnapshot(env, state.pair);
        const pnl = snap.totalEquityIdr - state.modal;
        appendLog(state, "warn", "RESET", "Riwayat lokal direset (saldo Indodax tidak berubah)", snap.ticker.last);
        await env.BOT.put(STATE_KEY, JSON.stringify(state));
        return jsonResponse(request, { ok: true, reset: true, ...buildPayload(env, state, snap, pnl) });
      }

      return jsonResponse(request, { ok: false, error: "Not Found" }, 404);
    } catch (err) {
      return jsonResponse(
        request,
        { ok: false, error: err instanceof Error ? err.message : "Unknown error" },
        500
      );
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runLiveTick(env));
  },
};
