const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const J = (o, s = 200) =>
  new Response(JSON.stringify(o), {
    status: s,
    headers: { "Content-Type": "application/json", ...CORS },
  });

const BASE = "https://indodax.com";
const FEE = 0.003;
const awal = () => ({
  pos: null, pnlSim: 0, pnlAsli: 0, log: [], harga: 0,
  cek: "", error: "", stop: false, busy: 0, lastBuy: 0,
});

async function getState(env) {
  const s = await env.BOT.get("state", "json");
  return { ...awal(), ...(s || {}) };
}
const simpan = (env, s) => env.BOT.put("state", JSON.stringify(s));
const waktu = () =>
  new Date().toLocaleString("id-ID", { timeZone: "Asia/Jakarta" });
function catat(s, t) {
  s.log.unshift(`${waktu()} - ${t}`);
  s.log = s.log.slice(0, 50);
}

function ema(data, n) {
  const k = 2 / (n + 1);
  const out = [];
  data.forEach((v, i) => out.push(i === 0 ? v : v * k + out[i - 1] * (1 - k)));
  return out;
}

async function candles(pair) {
  const to = Math.floor(Date.now() / 1000);
  const from = to - 15 * 60 * 120;
  const u = `${BASE}/tradingview/history_v2?symbol=${pair.toUpperCase()}&tf=15&from=${from}&to=${to}`;
  const r = await fetch(u);
  if (!r.ok) throw new Error("Candle HTTP " + r.status);
  const d = await r.json();
  if (!Array.isArray(d) || d.length < 30) throw new Error("Data candle kurang");
  return d.map((x) => ({ t: Number(x.Time), c: Number(x.Close) }));
}

async function ticker(pair) {
  const r = await fetch(`${BASE}/api/ticker/${pair}`);
  if (!r.ok) throw new Error("Ticker HTTP " + r.status);
  const d = (await r.json()).ticker;
  return { last: Number(d.last), buy: Number(d.buy), sell: Number(d.sell) };
}

async function hmac(secret, msg) {
  const k = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function tapi(env, params) {
  const body = new URLSearchParams({
    ...params,
    timestamp: String(Date.now()),
    recvWindow: "10000",
  }).toString();
  const r = await fetch(`${BASE}/tapi`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Key: env.API_KEY,
      Sign: await hmac(env.SECRET_KEY, body),
    },
    body,
  });
  const d = await r.json();
  if (d.success !== 1) throw new Error("Indodax: " + (d.error || JSON.stringify(d)));
  return d.return;
}

async function beli(env, s, pair, modal, tk) {
  if (env.LIVE === "true") {
    const p = pair.replace("idr", "_idr");
    await tapi(env, {
      method: "trade", pair: p, type: "buy",
      order_type: "limit", price: String(tk.sell), idr: String(modal),
    });
    s.pos = { harga: tk.sell, modal, jumlah: modal / tk.sell, live: true };
    catat(s, `BELI ASLI di Rp${tk.sell}`);
  } else {
    s.pos = { harga: tk.sell, modal, jumlah: modal / tk.sell, live: false };
    catat(s, `BELI (simulasi) di Rp${tk.sell}`);
  }
}

async function jual(env, s, pair, tk) {
  const p = s.pos;
  const masuk = p.modal;
  const keluar = p.jumlah * tk.buy * (1 - FEE);
  const pnl = Math.round(keluar - masuk * (1 + FEE));
  if (p.live && env.LIVE === "true") {
    const koin = pair.replace("idr", "");
    await tapi(env, {
      method: "trade", pair: pair.replace("idr", "_idr"), type: "sell",
      order_type: "limit", price: String(tk.buy), [koin]: String(p.jumlah),
    });
    s.pnlAsli += pnl;
    catat(s, `JUAL ASLI di Rp${tk.buy} | PnL Rp${pnl}`);
  } else {
    s.pnlSim += pnl;
    catat(s, `JUAL (simulasi) di Rp${tk.buy} | PnL Rp${pnl}`);
  }
  s.pos = null;
}

async function jalankan(env) {
  const s = await getState(env);
  if (s.busy && Date.now() - s.busy < 90000) return s;
  s.busy = Date.now();
  await simpan(env, s);
  try {
    const pair = env.PAIR || "btcidr";
    const modal = Number(env.MODAL || 100000);
    const cs = await candles(pair);
    const tk = await ticker(pair);
    const tutup = cs.slice(0, -1);
    const cl = tutup.map((x) => x.c);
    const e9 = ema(cl, 9), e21 = ema(cl, 21);
    const n = cl.length - 1;
    const naik = e9[n - 1] <= e21[n - 1] && e9[n] > e21[n];
    const turun = e9[n - 1] >= e21[n - 1] && e9[n] < e21[n];
    const tCandle = tutup[n].t;
    s.harga = tk.last;
    s.cek = waktu();
    s.error = "";
    if (!s.stop) {
      if (naik && !s.pos && s.lastBuy !== tCandle) {
        await beli(env, s, pair, modal, tk);
        s.lastBuy = tCandle;
      } else if (turun && s.pos) {
        await jual(env, s, pair, tk);
      }
    }
  } catch (e) {
    s.error = String(e.message || e);
    catat(s, "ERROR: " + s.error);
  }
  s.busy = 0;
  await simpan(env, s);
  return s;
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    const auth = req.headers.get("Authorization") || "";
    if (!env.PASSWORD || auth !== `Bearer ${env.PASSWORD}`)
      return J({ error: "Tidak diizinkan" }, 401);
    const path = new URL(req.url).pathname;
    const s = await getState(env);
    if (path === "/" || path === "/status")
      return J({ ...s, live: env.LIVE === "true", pair: env.PAIR || "btcidr" });
    if (path === "/run" && req.method === "POST") return J(await jalankan(env));
    if (path === "/stop" && req.method === "POST") {
      s.stop = true; catat(s, "Bot DIHENTIKAN"); await simpan(env, s); return J(s);
    }
    if (path === "/start" && req.method === "POST") {
      s.stop = false; catat(s, "Bot DIJALANKAN"); await simpan(env, s); return J(s);
    }
    if (path === "/reset" && req.method === "POST") {
      const b = awal(); await simpan(env, b); return J(b);
    }
    return J({ error: "Rute tidak ada" }, 404);
  },
  async scheduled(ev, env, ctx) {
    ctx.waitUntil(jalankan(env));
  },
};
