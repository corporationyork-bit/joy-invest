// MESIN TRADING MT5 via MetaApi - Cloudflare Worker (versi lengkap)
const CFG = {
  SYMBOLS: ["XAUUSD", "BTCUSD"],  // sesuaikan dengan nama simbol di akun XM Anda
  LOT: 0.01,
  TF: "1h",
  SL_PCT: 0.01,            // stop loss 1% dari harga masuk
  TP_PCT: 0.02,            // take profit 2%
  TARGET_HARIAN: 20,       // USD; berhenti buka posisi baru jika tercapai
  MAKS_RUGI_HARIAN: 20,    // USD; berhenti buka posisi baru jika tercapai
  MAKS_POSISI: 2,
  TUTUP_JAM: null,         // jam WIB (0-23) untuk menutup semua posisi otomatis; null = nonaktif
  TAG: "joyinvest",
  TIMEOUT: 10000,
};

// Sesuaikan region dengan halaman API access MetaApi untuk akun Anda
const BASE_TRADE = "https://mt-client-api-v1.new-york.agiliumtrade.ai";
const BASE_DATA = "https://mt-market-data-client-api-v1.new-york.agiliumtrade.ai";

const CORS = {
  "Access-Control-Allow-Origin": "*", // ganti dengan domain dasbor Anda agar lebih aman
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
};

const wib = () => new Date().toLocaleString("id-ID", { timeZone: "Asia/Jakarta" });
const hariIni = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" });
const jamWib = () =>
  Number(new Date().toLocaleString("en-GB", { timeZone: "Asia/Jakarta", hour: "2-digit", hour12: false }));

async function meta(env, base, method, path, body) {
  const r = await fetch(`${base}/users/current/accounts/${env.MT_ACCOUNT_ID}${path}`, {
    method,
    headers: { "auth-token": env.META_TOKEN, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(CFG.TIMEOUT),
  });
  const teks = await r.text();
  let j;
  try { j = JSON.parse(teks); } catch { j = teks; }
  if (!r.ok) throw new Error(`MetaApi ${r.status}: ${typeof j === "string" ? j : j.message || teks}`);
  return j;
}

const akun = env => meta(env, BASE_TRADE, "GET", "/account-information");
const posisi = env => meta(env, BASE_TRADE, "GET", "/positions");
const harga = (env, sym) => meta(env, BASE_TRADE, "GET", `/symbols/${sym}/current-price`);
const spec = (env, sym) => meta(env, BASE_TRADE, "GET", `/symbols/${sym}/specification`);

async function candles(env, sym) {
  const d = await meta(env, BASE_DATA, "GET",
    `/historical-market-data/symbols/${sym}/timeframes/${CFG.TF}/candles?limit=200`);
  if (!Array.isArray(d) || d.length < 50) throw new Error("Candle " + sym + " tidak lengkap");
  return d.sort((a, b) => new Date(a.time) - new Date(b.time));
}

function ema(arr, n) {
  const k = 2 / (n + 1);
  let e = arr[0];
  return arr.map(v => (e = v * k + e * (1 - k)));
}

function sinyal(c) {
  const close = c.slice(0, -1).map(x => x.close); // candle terakhir masih berjalan, dibuang
  const a = ema(close, 9), b = ema(close, 21), i = close.length - 1;
  const waktu = c[c.length - 2].time;
  if (a[i] > b[i] && a[i - 1] <= b[i - 1]) return { arah: "BUY", waktu };
  if (a[i] < b[i] && a[i - 1] >= b[i - 1]) return { arah: "SELL", waktu };
  return { arah: null, waktu };
}

function catat(s, t) {
  s.log.unshift(wib() + " - " + t);
  s.log = s.log.slice(0, 60);
}

async function kirimOrder(env, s, sym, arah) {
  const p = await harga(env, sym);
  const buy = arah === "BUY";
  const masuk = buy ? p.ask : p.bid;
  if (!masuk) throw new Error("Harga " + sym + " tidak tersedia");
  const digits = (await spec(env, sym)).digits ?? 2;
  const r = n => Number(n.toFixed(digits));
  const sl = r(buy ? masuk * (1 - CFG.SL_PCT) : masuk * (1 + CFG.SL_PCT));
  const tp = r(buy ? masuk * (1 + CFG.TP_PCT) : masuk * (1 - CFG.TP_PCT));

  if (env.LIVE !== "true") {
    catat(s, `[SIMULASI SINYAL] ${arah} ${sym} @ ${masuk} SL ${sl} TP ${tp}`);
    return;
  }
  const res = await meta(env, BASE_TRADE, "POST", "/trade", {
    actionType: buy ? "ORDER_TYPE_BUY" : "ORDER_TYPE_SELL",
    symbol: sym,
    volume: CFG.LOT,
    stopLoss: sl,
    takeProfit: tp,
    comment: CFG.TAG,
    clientId: `${CFG.TAG}-${sym}-${Date.now()}`.slice(0, 30),
  });
  catat(s, `${arah} ${sym} ${CFG.LOT} lot @ ${masuk} SL ${sl} TP ${tp} (${res.stringCode || res.message || "ok"})`);
}

async function tutupPosisi(env, s, id, ket) {
  if (env.LIVE !== "true") { catat(s, `[SIMULASI] close ${id} (${ket})`); return; }
  const res = await meta(env, BASE_TRADE, "POST", "/trade", {
    actionType: "POSITION_CLOSE_ID",
    positionId: String(id),
  });
  catat(s, `CLOSE posisi ${id} (${ket}) ${res.stringCode || ""}`);
}

const load = async env =>
  (await env.BOT.get("state", "json")) ||
  { auto: false, log: [], lastSig: {}, hari: hariIni(), saldoAwal: null, posisi: [] };
const save = (env, s) => env.BOT.put("state", JSON.stringify(s));

async function jalan(env) {
  const s = await load(env);
  try {
    const a = await akun(env);
    if (s.hari !== hariIni() || s.saldoAwal == null) {
      s.hari = hariIni();
      s.saldoAwal = a.balance;
      s.stopHarian = false;
    }
    s.saldo = a.balance;
    s.equity = a.equity;
    s.pnlHari = a.equity - s.saldoAwal;

    if (!s.stopHarian && (s.pnlHari >= CFG.TARGET_HARIAN || s.pnlHari <= -CFG.MAKS_RUGI_HARIAN)) {
      s.stopHarian = true;
      catat(s, `Batas harian tercapai (PnL ${s.pnlHari.toFixed(2)}). Tidak membuka posisi baru.`);
    }

    let pos = await posisi(env);

    // tutup semua posisi otomatis pada jam tertentu
    const waktuTutup = CFG.TUTUP_JAM !== null && jamWib() === CFG.TUTUP_JAM;
    if (waktuTutup && pos.length) {
      for (const p of pos) await tutupPosisi(env, s, p.id, "tutup harian");
      pos = await posisi(env);
    }

    s.posisi = pos.map(p => ({
      id: p.id, symbol: p.symbol, type: p.type, volume: p.volume, masuk: p.openPrice, profit: p.profit,
    }));

    if (s.auto && !s.stopHarian && !waktuTutup) {
      for (const sym of CFG.SYMBOLS) {
        const c = await candles(env, sym);
        const sg = sinyal(c);
        if (!sg.arah || s.lastSig[sym] === sg.waktu) continue;
        s.lastSig[sym] = sg.waktu;

        const sudah = pos.filter(p => p.symbol === sym);
        for (const p of sudah) {
          const lawan =
            (p.type === "POSITION_TYPE_BUY" && sg.arah === "SELL") ||
            (p.type === "POSITION_TYPE_SELL" && sg.arah === "BUY");
          if (lawan) await tutupPosisi(env, s, p.id, "sinyal balik");
        }
        const searah = sudah.filter(p =>
          (p.type === "POSITION_TYPE_BUY") === (sg.arah === "BUY")).length;
        const totalAktif = pos.length - sudah.length + searah;
        if (searah === 0 && totalAktif < CFG.MAKS_POSISI) await kirimOrder(env, s, sym, sg.arah);
      }
    }
    s.cek = wib();
    s.error = "";
  } catch (e) {
    s.error = e.message;
    catat(s, "ERROR: " + e.message);
  }
  await save(env, s);
}

function sah(req, env) {
  const h = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  return !!env.PASSWORD && h === env.PASSWORD;
}

const json = (o, st = 200) =>
  new Response(JSON.stringify(o), { status: st, headers: { ...CORS, "Content-Type": "application/json" } });

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(jalan(env));
  },

  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (!sah(req, env)) return json({ error: "Akses ditolak" }, 401);

    const u = new URL(req.url);
    const s = await load(env);
    try {
      if (u.pathname === "/auto") {
        s.auto = u.searchParams.get("on") === "1";
        catat(s, "Auto-trading " + (s.auto ? "ON" : "OFF"));
        await save(env, s);

      } else if (u.pathname === "/order") {
        const sym = u.searchParams.get("symbol");
        const arah = u.searchParams.get("side");
        if (!CFG.SYMBOLS.includes(sym) || !["BUY", "SELL"].includes(arah))
          return json({ error: "Parameter salah" }, 400);
        await kirimOrder(env, s, sym, arah);
        await save(env, s);

      } else if (u.pathname === "/close") {
        const id = u.searchParams.get("id");
        if (!id) return json({ error: "id wajib" }, 400);
        await tutupPosisi(env, s, id, "manual");
        await save(env, s);

      } else if (u.pathname === "/closeall") {
        const pos = await posisi(env);
        for (const p of pos) await tutupPosisi(env, s, p.id, "close all");
        await save(env, s);

      } else if (u.pathname === "/refresh") {
        await jalan(env);
      }
    } catch (e) {
      s.error = e.message;
      catat(s, "ERROR: " + e.message);
      await save(env, s);
    }

    const t = await load(env);
    return json({
      mode: env.LIVE === "true" ? "REAL" : "DEMO/SIMULASI",
      ...t,
      cfg: { lot: CFG.LOT, target: CFG.TARGET_HARIAN, symbols: CFG.SYMBOLS },
    });
  },
};
