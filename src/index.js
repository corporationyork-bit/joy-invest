const STATE_KEY = "bot:state";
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

async function loadState(env) {
  const saved = await env.BOT.get(STATE_KEY, "json");
  const modal = parseModal(env.MODAL);
  const pair = normalizePair(env.PAIR || (saved && saved.pair) || "btcidr");

  if (saved) {
    return {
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
    updatedAt: new Date().toISOString(),
    ticks: 0,
  };
}

async function fetchPrice(pair) {
  const normalized = normalizePair(pair);

  // Coba Indodax ticker dulu jika pair IDR (mis. btcidr -> btc_idr)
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

  // Fallback ke Binance (USDT)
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
  // Tambahkan signed request ke exchange di sini saat LIVE === "true".
  throw new Error("Order LIVE belum diimplementasikan");
}

async function runTick(env) {
  const state = await loadState(env);
  const price = await fetchPrice(state.pair);
  const isLive = env.LIVE === "true";

  let action = "HOLD";

  // Contoh strategi simulasi: beli 10% cash jika belum ada posisi, jual jika naik 2%.
  if (state.position === 0 && state.cash > 0) {
    const spend = state.cash * 0.1;
    if (isLive) {
      await executeLiveOrder(env, "BUY", state.pair, spend);
    }
    state.position = spend / price;
    state.cash -= spend;
    state.avgEntry = price;
    action = "BUY";
  } else if (state.position > 0 && price >= state.avgEntry * 1.02) {
    const proceeds = state.position * price;
    if (isLive) {
      await executeLiveOrder(env, "SELL", state.pair, state.position);
    }
    state.cash += proceeds;
    state.position = 0;
    state.avgEntry = 0;
    action = "SELL";
  }

  const equity = state.cash + state.position * price;
  const pnl = equity - state.modal;

  state.lastPrice = price;
  state.lastAction = action;
  state.equity = equity;
  state.pnl = pnl;
  state.updatedAt = new Date().toISOString();
  state.ticks += 1;

  await env.BOT.put(STATE_KEY, JSON.stringify(state));
  return state;
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(request),
      });
    }

    if (!isAuthorized(request, env)) {
      return jsonResponse(request, { ok: false, error: "Unauthorized" }, 401);
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    // Status / state (termasuk alias agar kompatibel dengan UI)
    if (
      request.method === "GET" &&
      (path === "/" ||
        path === "/status" ||
        path === "/state" ||
        path === "/api/status")
    ) {
      const state = await loadState(env);
      const pnl =
        typeof state.pnl === "number"
          ? state.pnl
          : state.cash + state.position * (state.lastPrice || 0) - state.modal;

      return jsonResponse(request, {
        ok: true,
        connected: true,
        live: env.LIVE === "true",
        state,
        lastPrice: state.lastPrice,
        position: state.position,
        simPnl: pnl,
        livePnl: null,
        updatedAt: state.updatedAt,
      });
    }

    // Trigger 1 tick (terima GET/POST agar mudah dites)
    if (
      (path === "/tick" || path === "/run" || path === "/api/tick") &&
      (request.method === "POST" || request.method === "GET")
    ) {
      try {
        const state = await runTick(env);
        return jsonResponse(request, {
          ok: true,
          connected: true,
          live: env.LIVE === "true",
          state,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        return jsonResponse(request, { ok: false, error: message }, 500);
      }
    }

    // Reset state di KV
    if (
      (path === "/reset" || path === "/api/reset") &&
      request.method === "POST"
    ) {
      await env.BOT.delete(STATE_KEY);
      const state = await loadState(env);
      return jsonResponse(request, { ok: true, reset: true, state });
    }

    return jsonResponse(
      request,
      {
        ok: false,
        error: "Not Found",
        endpoints: ["GET /status", "POST /tick", "POST /reset"],
      },
      404
    );
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runTick(env));
  },
};
