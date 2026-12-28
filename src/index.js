// BOT INDODAX untuk Cloudflare Workers
// Strategi: EMA 9/21 (candle 15 menit) + cut loss + take profit
const CFG = {
  SYMBOL: "PAXGIDR",   // contoh lain: "BTCIDR"
  COIN: "paxg",
  MODAL: 50000,        // rupiah per pembelian
  TF: "15",            // menit
  CUT_LOSS: 0.015,     // jual jika rugi 1,5%
  TAKE_PROFIT: 0.03,   // jual jika untung 3%
  MAX_RUGI: 25000,     // berhenti membeli jika total rugi mencapai ini
  FEE: 0.003,          // perkiraan biaya per transaksi; SESUAIKAN dengan tarif akun
  QTY_DEC: 6,          // jumlah desimal kuantitas jual; sesuaikan aturan pasangan
  TIMEOUT: 10000,
};

const HOST = "https://indodax.com";
const API = "https://api.indodax.com";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const wib = () => new Date().toLocaleString("id-ID", { timeZone: "Asia/Jakarta" });
const http = (u, o = {}) => fetch(u, { ...o, signal: AbortSignal.timeout(CFG.TIMEOUT) });

async function hmac(secret, teks) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(teks));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function api(env, method, path, params = {}) {
  const p = { ...params, timestamp: Date.now(), recvWindow: 5000 };
  const q = new URLSearchParams(p).toString();
  const sign = await hmac(env.SECRET_KEY, q);
  const headers = { Accept: "application/json", "X-APIKEY": env.API_KEY, Sign: sign };
  let r;
  if (method === "POST") {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    r = await http(API + path, { method, headers, body: q });
  } else {
    r = await http(`${API}${path}?${q}`, { method, headers });
  }
  const j = await r.json();
  if (!r.ok || j.error || j.success === 0 || j.code && j.code !== 200 && j.code !== 0)
    throw new Error("Indodax: " + (j.error || j.msg || j.message || JSON.stringify(j).slice(0, 150)));
  return j;
}

async function saldo(env, aset) {
  const j = await api(env, "GET", "/api/v2/account");
  const d = j.data || j;
  const b = d.balances || d.balance || d;
  const nama = aset.toLowerCase();
  if (Array.isArray(b)) {
    const x = b.find(v => String(v.asset || v.currency || "").toLowerCase() === nama);
    return Number(x?.free ?? x?.available ?? 0);
  }
  return Number(b[nama] ?? b[nama.toUpperCase()] ?? 0);
}

const order = (env, side, isi) =>
  api(env, "POST", "/api/v2/order", { symbol: CFG.SYMBOL, side, type: "MARKET", ...isi });

function bulatkan(n) {
  const f = 10 ** CFG.QTY_DEC;
  return (Math.floor(n * f + 1e-9) / f).toFixed(CFG.QTY_DEC);
}

async function candles() {
  const to = Math.floor(Date.now() / 1000);
  const from = to - 200 * Number(CFG.TF) * 60;
  const r = await http(`${HOST}/tradingview/history_v2?symbol=${CFG.SYMBOL}&tf=${CFG.TF}&from=${from}&to=${to}`);
  if (!r.ok) throw new Error("Gagal ambil harga, kode " + r.status);
  const j = await r.json();
  const d = Array.isArray(j) ? j : j.data || j.result;
  if (!Array.isArray(d) || d.length < 50) throw new Error("Data harga tidak lengkap");
  return d.map(k => Array.isArray(k)
    ? { Time: k[0], Close: Number(k[4]) }
    : { Time: k.Time ?? k.time, Close: Number(k.Close ?? k.close) });
}

function ema(arr, n) {
  const k = 2 / (n + 1);
  let e = arr[0];
  return arr.map(v => (e = v * k + e * (1 - k)));
}

const load = async env =>
  (await env.BOT.get("state", "json")) || { pos: null, pnlSim: 0, pnlAsli: 0, log: [] };
const save = (env, s) => env.BOT.put("state", JSON.stringify(s));
const catat = (s, t) => { s.log.unshift(wib() + " - " + t); s.log = s.log.slice(0, 40); };

async function jalan(env) {
  const s = await load(env);
  const live = env.LIVE === "true";
  if (s.busy && Date.now() - s.busy < 60000) return;
  s.busy = Date.now();
  await save(env, s);
  try {
    if (s.stop) { s.busy = 0; await save(env, s); return; }   // PERBAIKAN: bersihkan penanda busy
    if (s.pos && s.pos.real !== live) {
      if (s.pos.real) throw new Error("Masih pegang koin asli. Jual manual di Indodax atau set LIVE=true lagi.");
      catat(s, "Posisi simulasi dibuang karena mode berubah");
      s.pos = null;
    }

    const data = await candles();
    const harga = data.at(-1).Close;
    const tutup = data.slice(0, -1);           // hanya candle yang sudah selesai
    const close = tutup.map(c => c.Close);
    const a = ema(close, 9), b = ema(close, 21), i = close.length - 1;
    const naik = a[i] > b[i] && a[i - 1] <= b[i - 1];
    const turun = a[i] < b[i] && a[i - 1] >= b[i - 1];
    const waktu = tutup[i].Time;
    const pnl = live ? "pnlAsli" : "pnlSim";
    s.harga = harga;

    if (!s.pos && naik && s.lastBuy !== waktu && s[pnl] > -CFG.MAX_RUGI) {
      s.lastBuy = waktu;
      let jumlah = CFG.MODAL / harga, hargaBeli = harga;
      if (live) {
        const coin0 = await saldo(env, CFG.COIN);
        const idr0 = await saldo(env, "idr");
        s.stop = true; await save(env, s);      // kunci dulu agar tidak beli dua kali
        await order(env, "BUY", { quoteOrderQty: CFG.MODAL });
        await sleep(3000);
        jumlah = (await saldo(env, CFG.COIN)) - coin0;
        if (jumlah <= 0) throw new Error("Order beli terkirim tapi saldo belum berubah. Cek Indodax.");
        const keluar = idr0 - (await saldo(env, "idr"));
        if (keluar > 0) hargaBeli = keluar / jumlah;
        s.stop = false;
      }
      s.pos = { harga: hargaBeli, jumlah, real: live };
      catat(s, `BELI ${live ? "" : "(simulasi) "}di Rp${Math.round(hargaBeli)}`);

    } else if (s.pos) {
      const ubah = harga / s.pos.harga - 1;
      if (ubah <= -CFG.CUT_LOSS || ubah >= CFG.TAKE_PROFIT || turun) {
        let hargaJual = harga;
        if (live) {
          const jml = Math.min(s.pos.jumlah, await saldo(env, CFG.COIN));
          const q = bulatkan(jml);
          if (Number(q) <= 0) throw new Error("Jumlah jual terlalu kecil. Jual manual di Indodax.");
          const idr0 = await saldo(env, "idr");
          s.stop = true; await save(env, s);
          await order(env, "SELL", { quantity: q });
          await sleep(3000);
          const masuk = (await saldo(env, "idr")) - idr0;
          if (masuk > 0) hargaJual = masuk / Number(q);
          s.stop = false;
        }
        const kotor = s.pos.jumlah * (hargaJual - s.pos.harga);
        const biaya = s.pos.jumlah * (hargaJual + s.pos.harga) * CFG.FEE;
        const hasil = Math.round(kotor - biaya);
        s[pnl] += hasil;
        const alasan = ubah <= -CFG.CUT_LOSS ? "cut loss" : ubah >= CFG.TAKE_PROFIT ? "take profit" : "sinyal turun";
        s.pos = null;
        catat(s, `JUAL ${live ? "" : "(simulasi) "}di Rp${Math.round(hargaJual)} (${alasan}), hasil bersih Rp${hasil}`);
      }
    }
    s.cek = wib();
    s.error = "";
  } catch (e) {
    s.error = e.message;
    catat(s, "ERROR: " + e.message);
  } finally {
    s.busy = 0;
  }
  await save(env, s);
}

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization" };
const sah = (req, env) =>
  !!env.PASSWORD && (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "") === env.PASSWORD;

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(jalan(env)); },
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (!sah(req, env)) return new Response("Akses ditolak", { status: 401, headers: CORS });
    const u = new URL(req.url);
    const s = await load(env);
    if (u.searchParams.get("buka") === "1") { s.stop = false; s.busy = 0; await save(env, s); }
    const teks = [
      `BOT ${CFG.SYMBOL} | Mode: ${env.LIVE === "true" ? "UANG ASLI" : "SIMULASI"}${s.stop ? " | TERKUNCI, cek Indodax" : ""}`,
      `Cek terakhir: ${s.cek || "belum"}`,
      `Harga: Rp${s.harga || "-"}`,
      `Posisi: ${s.pos ? "pegang koin, beli di Rp" + Math.round(s.pos.harga) : "menunggu sinyal"}`,
      `Untung/rugi simulasi: Rp${s.pnlSim} | asli: Rp${s.pnlAsli} (sudah dipotong perkiraan biaya ${CFG.FEE * 100}%/transaksi)`,
      s.error ? "Masalah: " + s.error : "",
      "", ...s.log,
    ].join("\n");
    return new Response(teks, { headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8" } });
  },
};
