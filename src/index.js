export interface Env {
  BOT: KVNamespace;
  LIVE: string;
  PAIR: string;
  MODAL: string;
  API_KEY?: string;
  API_SECRET?: string;
}

interface BotState {
  pair: string;
  modal: number;
  cash: number;
  position: number;
  avgEntry: number;
  lastPrice: number;
  lastAction: "HOLD" | "BUY" | "SELL";
  updatedAt: string;
  ticks: number;
}

const STATE_KEY = "bot:state";

function parseModal(raw: string): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 100000;
}

async function loadState(env: Env): Promise<BotState> {
  const saved = await env.BOT.get<BotState>(STATE_KEY, "json");
  const modal = parseModal(env.MODAL);

  if (saved) {
    return {
      ...saved,
      pair: env.PAIR || saved.pair,
      modal,
    };
  }

  return {
    pair: env.PAIR || "btcidr",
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

async function fetchPrice(pair: string): Promise<number> {
  // Ganti endpoint ini sesuai exchange/sumber harga yang kamu pakai.
  const normalized = pair.toUpperCase();
  const url = `https://api.binance.com/api/v3/ticker/price?symbol=${encodeURIComponent(
    normalized.replace("IDR", "USDT")
  )}`;

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Gagal ambil harga (${res.status})`);
  }

  const data = (await res.json()) as { price?: string };
  const price = Number(data.price);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("Harga tidak valid");
  }
  return price;
}

async function executeLiveOrder(
  _env: Env,
  _side: "BUY" | "SELL",
  _pair: string,
  _amount: number
): Promise<void> {
  // Tambahkan signed request ke exchange di sini saat LIVE = "true".
  throw new Error("Order LIVE belum diimplementasikan");
}

async function runTick(env: Env): Promise<BotState> {
  const state = await loadState(env);
  const price = await fetchPrice(state.pair);
  const isLive = env.LIVE === "true";

  let action: BotState["lastAction"] = "HOLD";

  // Contoh placeholder logika: beli 10% cash jika belum ada posisi, jual jika naik 2%.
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

  state.lastPrice = price;
  state.lastAction = action;
  state.updatedAt = new Date().toISOString();
  state.ticks += 1;

  await env.BOT.put(STATE_KEY, JSON.stringify(state));
  return state;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/status") {
      const state = await loadState(env);
      return Response.json({ ok: true, live: env.LIVE === "true", state });
    }

    if (url.pathname === "/tick" && request.method === "POST") {
      try {
        const state = await runTick(env);
        return Response.json({ ok: true, live: env.LIVE === "true", state });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        return Response.json({ ok: false, error: message }, { status: 500 });
      }
    }

    if (url.pathname === "/reset" && request.method === "POST") {
      await env.BOT.delete(STATE_KEY);
      const state = await loadState(env);
      return Response.json({ ok: true, reset: true, state });
    }

    return Response.json({
      service: "joy-invest",
      endpoints: ["GET /status", "POST /tick", "POST /reset"],
    });
  },

  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runTick(env));
  },
};
