function toIndodaxPair(pair) {
  const clean = normalizePair(pair);
  if (clean.endsWith("idr")) {
    return `${clean.slice(0, -3)}_idr`;
  }
  return clean;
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

async function executeLiveOrder(env, side, pair, amount, lastPrice = 0) {
  const apiKey = (env.API_KEY || "").trim();
  const apiSecret = (env.API_SECRET || "").trim();
  if (!apiKey || !apiSecret) {
    throw new Error("API_KEY atau API_SECRET belum diset di Worker");
  }

  const indodaxPair = toIndodaxPair(pair);
  const [baseCoin, quoteCoin] = indodaxPair.split("_");
  const normalizedSide = String(side).toLowerCase(); // "buy" | "sell"

  const params = new URLSearchParams({
    method: "trade",
    pair: indodaxPair,
    type: normalizedSide,
    nonce: String(Date.now()),
  });

  // Market order di Indodax: price = 0, lalu isi idr (BUY) atau <baseCoin> (SELL)
  params.set("price", "0");
  if (normalizedSide === "buy") {
    params.set(quoteCoin || "idr", String(Math.floor(amount)));
  } else {
    params.set(baseCoin || "btc", Number(amount).toFixed(8));
  }

  const body = params.toString();
  const sign = await hmacSha512Hex(apiSecret, body);

  const res = await fetch("https://indodax.com/tapi", {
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
    throw new Error(data?.error || `Indodax order gagal (HTTP ${res.status})`);
  }

  return {
    orderId: data?.return?.order_id || null,
    filledPrice: Number(data?.return?.receive_btc || data?.return?.receive_idr)
      ? lastPrice
      : lastPrice,
    raw: data.return,
  };
}
