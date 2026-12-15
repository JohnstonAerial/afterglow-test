/**
 * Afterglow — Push Notification Worker
 * ======================================
 * Two jobs:
 *   1. HTTP endpoints so the app can subscribe/unsubscribe a device for
 *      "N minutes before sunrise/sunset" alerts.
 *   2. A cron trigger (runs every 5 minutes) that checks every stored
 *      subscription against that location's sunrise/sunset time and sends
 *      a Web Push notification when it's time.
 *
 * No npm dependencies — Cloudflare's dashboard "Quick Edit" can't bundle
 * packages, so VAPID signing (RFC 8292) and payload encryption (RFC 8291)
 * are implemented here directly on top of the standard Web Crypto API.
 *
 * ---- Setup (Cloudflare dashboard) ----
 * 1. Create a KV namespace (e.g. "AFTERGLOW_SUBS") and bind it to this
 *    Worker under the variable name SUBSCRIPTIONS.
 * 2. Add these environment variables:
 *      VAPID_PUBLIC_KEY   (plaintext var is fine — it's not secret)
 *      VAPID_PRIVATE_KEY  (add as a "Secret", not a plaintext var)
 *      VAPID_SUBJECT       e.g. "mailto:you@example.com" (required by spec)
 * 3. Add a Cron Trigger set to run every 5 minutes (see cron syntax below).
 * 4. Deploy, then note the Worker's URL — that's what index.html calls.
 */
// Cron Trigger expression to enter in the dashboard: every 5 minutes

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

// ---------- base64url helpers ----------

function base64UrlToUint8Array(base64url) {
  const padded = base64url.replace(/-/g, "+").replace(/_/g, "/");
  const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
  const raw = atob(padded + pad);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}

function uint8ArrayToBase64Url(bytes) {
  let str = "";
  for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function concatUint8Arrays(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    result.set(a, offset);
    offset += a.length;
  }
  return result;
}

// ---------- VAPID JWT (RFC 8292) ----------

async function importVapidPrivateKey(publicKeyRaw, privateKeyB64Url) {
  // Reconstruct the JWK from the raw uncompressed public point (0x04||X||Y)
  // plus the private scalar 'd', since Web Crypto needs x/y/d together to
  // import an EC private key usable for signing.
  const x = publicKeyRaw.slice(1, 33);
  const y = publicKeyRaw.slice(33, 65);
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: uint8ArrayToBase64Url(x),
    y: uint8ArrayToBase64Url(y),
    d: privateKeyB64Url,
    ext: true,
  };
  return crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
}

async function buildVapidHeader(endpoint, env) {
  const audience = new URL(endpoint).origin;
  const publicKeyRaw = base64UrlToUint8Array(env.VAPID_PUBLIC_KEY);
  const privateKey = await importVapidPrivateKey(publicKeyRaw, env.VAPID_PRIVATE_KEY);

  const header = { typ: "JWT", alg: "ES256" };
  const payload = {
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60, // 12h, spec max is ~24h
    sub: env.VAPID_SUBJECT,
  };

  const encoder = new TextEncoder();
  const headerB64 = uint8ArrayToBase64Url(encoder.encode(JSON.stringify(header)));
  const payloadB64 = uint8ArrayToBase64Url(encoder.encode(JSON.stringify(payload)));
  const unsigned = `${headerB64}.${payloadB64}`;

  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    encoder.encode(unsigned)
  );

  // Web Crypto returns an ECDSA signature as raw (r||s), which is exactly
  // what JWS ES256 expects — no DER conversion needed here.
  const jwt = `${unsigned}.${uint8ArrayToBase64Url(new Uint8Array(signature))}`;

  return `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`;
}

// ---------- Payload encryption (RFC 8291 aes128gcm) ----------

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, dataBytes);
  return new Uint8Array(sig);
}

async function encryptPayload(subscription, plaintextObj) {
  const encoder = new TextEncoder();
  const plaintext = encoder.encode(JSON.stringify(plaintextObj));

  const uaPublicRaw = base64UrlToUint8Array(subscription.keys.p256dh); // 65 bytes
  const authSecret = base64UrlToUint8Array(subscription.keys.auth); // 16 bytes

  // Ephemeral application-server ECDH key pair for this one message.
  const asKeyPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const asPublicRaw = new Uint8Array(
    await crypto.subtle.exportKey("raw", asKeyPair.publicKey)
  );

  // Import the subscriber's p256dh as a public key we can derive against.
  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    uaPublicRaw,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );

  const ecdhSecretBits = await crypto.subtle.deriveBits(
    { name: "ECDH", public: uaPublicKey },
    asKeyPair.privateKey,
    256
  );
  const ecdhSecret = new Uint8Array(ecdhSecretBits);

  // --- HKDF #1: combine ECDH secret with the subscriber's auth secret ---
  const prkKey = await hmacSha256(authSecret, ecdhSecret);

  const keyInfo = concatUint8Arrays(
    encoder.encode("WebPush: info\0"),
    uaPublicRaw,
    asPublicRaw
  );
  const ikm = (await hmacSha256(prkKey, concatUint8Arrays(keyInfo, new Uint8Array([1])))).slice(0, 32);

  // --- HKDF #2: derive the content-encryption key and nonce (RFC 8188) ---
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmacSha256(salt, ikm);

  const cekInfo = encoder.encode("Content-Encoding: aes128gcm\0");
  const cek = (await hmacSha256(prk, concatUint8Arrays(cekInfo, new Uint8Array([1])))).slice(0, 16);

  const nonceInfo = encoder.encode("Content-Encoding: nonce\0");
  const nonce = (await hmacSha256(prk, concatUint8Arrays(nonceInfo, new Uint8Array([1])))).slice(0, 12);

  // Single-record message: append the 0x02 "last record" delimiter, no padding.
  const paddedPlaintext = concatUint8Arrays(plaintext, new Uint8Array([2]));

  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, paddedPlaintext)
  );

  // aes128gcm header: salt(16) || record size(4, uint32BE) || keyid len(1) || keyid
  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, 4096, false);
  const keyIdLen = new Uint8Array([asPublicRaw.length]);

  const body = concatUint8Arrays(salt, recordSize, keyIdLen, asPublicRaw, ciphertext);

  return body;
}

// ---------- Sending a push ----------

async function sendPush(subscription, payloadObj, env) {
  const body = await encryptPayload(subscription, payloadObj);
  const authHeader = await buildVapidHeader(subscription.endpoint, env);

  const res = await fetch(subscription.endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      "TTL": "3600",
      "Authorization": authHeader,
    },
    body,
  });

  return res;
}

// ---------- HTTP handlers ----------

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

async function handleSubscribe(request, env) {
  let data;
  try {
    data = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const { subscription, lat, lon, notify, minutesBefore, minScore } = data;
  if (!subscription || !subscription.endpoint || !subscription.keys) {
    return jsonResponse({ error: "Missing subscription details" }, 400);
  }
  if (typeof lat !== "number" || typeof lon !== "number") {
    return jsonResponse({ error: "Missing lat/lon" }, 400);
  }

  const record = {
    subscription,
    lat,
    lon,
    notify: {
      sunrise: !!(notify && notify.sunrise),
      sunset: !!(notify && notify.sunset),
      goldenMorning: !!(notify && notify.goldenMorning),
      goldenEvening: !!(notify && notify.goldenEvening),
    },
    minutesBefore: Number.isFinite(minutesBefore) ? minutesBefore : 60,
    // Only sunrise and sunset can be tied to the sky. Anything missing or not one of
    // the offered levels counts as 0 = send regardless (the original behavior).
    minScore: {
      sunrise: MIN_SCORE_LEVELS.includes(minScore && minScore.sunrise) ? minScore.sunrise : 0,
      sunset: MIN_SCORE_LEVELS.includes(minScore && minScore.sunset) ? minScore.sunset : 0,
    },
    lastSent: {}, // e.g. { "2026-09-21-sunset": true }
  };

  const key = "sub:" + (await sha256Hex(subscription.endpoint));
  await env.SUBSCRIPTIONS.put(key, JSON.stringify(record));

  return jsonResponse({ ok: true });
}

async function handleUnsubscribe(request, env) {
  let data;
  try {
    data = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }
  if (!data.endpoint) return jsonResponse({ error: "Missing endpoint" }, 400);

  const key = "sub:" + (await sha256Hex(data.endpoint));
  await env.SUBSCRIPTIONS.delete(key);
  return jsonResponse({ ok: true });
}

async function sha256Hex(str) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- Solar math (ported from index.html, kept in sync) ----------
// Same low-precision NOAA/Meeus approach the app's client-side code uses for
// "Golden hour" on the Today tab — this keeps the alert timing consistent
// with what the app shows, since Open-Meteo only gives us sunrise/sunset,
// not arbitrary sun-angle crossings.

const D2R = Math.PI / 180, R2D = 180 / Math.PI;
const dsin = (d) => Math.sin(d * D2R);
const dcos = (d) => Math.cos(d * D2R);
const dtan = (d) => Math.tan(d * D2R);
const dacosc = (x) => Math.acos(Math.max(-1, Math.min(1, x))) * R2D;
const dasinc = (x) => Math.asin(Math.max(-1, Math.min(1, x))) * R2D;

function solarPosition(date) {
  const JD = date.getTime() / 86400000 + 2440587.5;
  const T = (JD - 2451545.0) / 36525;

  let L0 = 280.46646 + T * (36000.76983 + T * 0.0003032);
  L0 = ((L0 % 360) + 360) % 360;

  const M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
  const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);

  const C = dsin(M) * (1.914602 - T * (0.004817 + 0.000014 * T))
          + dsin(2 * M) * (0.019993 - 0.000101 * T)
          + dsin(3 * M) * 0.000289;

  const trueLong = L0 + C;
  const omega = 125.04 - 1934.136 * T;
  const lambda = trueLong - 0.00569 - 0.00478 * dsin(omega);

  const seconds = 21.448 - T * (46.8150 + T * (0.00059 - T * 0.001813));
  const e0 = 23 + (26 + seconds / 60) / 60;
  const obliqCorr = e0 + 0.00256 * dcos(omega);

  const decl = dasinc(dsin(obliqCorr) * dsin(lambda));

  const y = dtan(obliqCorr / 2) * dtan(obliqCorr / 2);
  const eqTime = 4 * R2D * (
      y * dsin(2 * L0)
      - 2 * e * dsin(M)
      + 4 * e * y * dsin(M) * dcos(2 * L0)
      - 0.5 * y * y * dsin(4 * L0)
      - 1.25 * e * e * dsin(2 * M)
  );

  return { decl, eqTime };
}

// Returns the Date the sun crosses the given zenith angle (90 = horizon,
// <90 = above horizon, >90 = below horizon) on the way up ("dawn") or down
// ("dusk") relative to eventDate. Mirrors the app's civilTwilight() exactly,
// so "6° above horizon" (zenith 84) and "4° below horizon" (zenith 94) match
// what's shown as Golden Hour on the Today tab. Returns null if the sun
// never reaches that angle that day (deep polar latitudes).
function sunCrossing(eventDate, lat, lon, which, zenith) {
  const { decl, eqTime } = solarPosition(eventDate);
  const cosHA = (dcos(zenith) - dsin(lat) * dsin(decl)) / (dcos(lat) * dcos(decl));
  if (cosHA > 1 || cosHA < -1) return null;
  const ha = dacosc(cosHA);

  const trueSolarTime = which === "dawn" ? (720 - ha * 4) : (720 + ha * 4);
  let utcMinutes = trueSolarTime - eqTime - 4 * lon;
  utcMinutes = ((utcMinutes % 1440) + 1440) % 1440;

  const dayStartUTC = Date.UTC(eventDate.getUTCFullYear(), eventDate.getUTCMonth(), eventDate.getUTCDate());
  return new Date(dayStartUTC + utcMinutes * 60000);
}

// ---------- Sky score (copied word for word from index.html — keep in sync) ----------
// The alerts can now say "only if the sky is Good or better", so the Worker has to
// score the sky itself, with exactly the same math the app uses. These five functions
// are verbatim copies; parity-test.mjs runs both on the same inputs and fails if the
// scores differ. If you change scoring in index.html, change it here too.
const SUN_PATH_SAMPLE_KM = 180;

function projectPoint(lat, lon, bearingDeg, distKm){
  const R = 6371;
  const d = distKm / R;
  const br = bearingDeg * Math.PI / 180;
  const p1 = lat * Math.PI / 180, l1 = lon * Math.PI / 180;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(br));
  const l2 = l1 + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(p1),
                             Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return { lat: p2 * 180 / Math.PI, lon: ((l2 * 180 / Math.PI) + 540) % 360 - 180 };
}

function beamFactor(sampleLow, sampleMid){
  const lowF = Math.max(0, 1 - (sampleLow / 100) * 1.05);
  const midF = Math.max(0.25, 1 - (sampleMid / 100) * 0.55);
  return lowF * midF;
}

function scoreEvent(hourly, idx, beam){
  // idx = the hourly index closest to sunrise/sunset for that day
  if(idx == null || idx < 0 || idx >= hourly.time.length) return null;

  const low  = hourly.cloud_cover_low[idx]   ?? 0;
  const mid  = hourly.cloud_cover_mid[idx]   ?? 0;
  const high = hourly.cloud_cover_high[idx]  ?? 0;
  const hum  = hourly.relative_humidity_2m[idx] ?? 50;
  const precip = hourly.precipitation_probability[idx] ?? 0;
  const vis  = (hourly.visibility && isFinite(hourly.visibility[idx])) ? hourly.visibility[idx] : null;

  // --- Tuning constants (kept together so they're easy to calibrate) ---
  const CANVAS_PEAK       = 45;   // % high cloud that lights up best
  const CANVAS_SIGMA_LOW  = 30;   // falloff toward a clear sky
  const CANVAS_SIGMA_HIGH = 38;   // falloff toward full overcast (gentler on purpose)
  // When we have no reading toward the sun we can't tell whether there's a gap at
  // the horizon for light to get under the cloud — the biggest single factor in
  // whether a deck lights up. Cap the ceiling to reflect that blind spot.
  // When a sun-path sample IS available that guess is replaced by a measurement,
  // so the haircut shrinks to a small residual (one sample point, still not the
  // whole path).
  const HORIZON_UNKNOWN_CEILING = 0.92;
  const MEASURED_CEILING = 0.97;
  const LOW_WEIGHT        = 1.10; // low cloud reaches zero transmission around 91%
  const MID_WEIGHT        = 0.60; // full mid deck still passes ~40%
  // Haze. Visibility (metres) is a direct measure of how much the air scatters
  // light. It replaces the old 2m-relative-humidity proxy, which was
  // systematically biased against sunrises: overnight radiative cooling pulls
  // surface air toward its dewpoint on any clear calm night, so dawn RH runs
  // 85–95% regardless of actual haze while the same sky reads 40% by evening.
  // Every morning was being penalised for being a morning.
  const VIS_CLEAR_M       = 15000; // at or above this, no haze penalty
  const VIS_MURKY_M       = 2000;  // at or below this, the floor applies
  const HAZE_FLOOR        = 0.35;
  // Humidity is now only a fallback for when visibility is missing from the
  // model output. Threshold sits well above the dawn-saturation band so it
  // flags genuinely muggy air rather than routine overnight cooling.
  const HUM_WEIGHT        = 0.006;
  const HUM_FALLBACK_THRESHOLD = 80;
  const PRECIP_WEIGHT     = 0.65;
  const MURK_THRESHOLD    = 70;
  const MURK_WEIGHT       = 0.004;

  // --- Canvas: is there anything up there for the light to catch? ---
  // High cloud is what actually lights up. This is a MULTIPLIER rather than one
  // additive term among several: with no canvas, clean air underneath is worth
  // nothing. (The old additive model gave a dead-clear sky ~70 because three of
  // its four components measured the ABSENCE of cloud and all maxed out at once.)
  // Asymmetric falloff — a full cirrus deck is a better bet than an empty sky,
  // because at least it has something that can glow.
  // Thin-to-moderate MID cloud (altocumulus and the like) catches color too, so it
  // counts as partial canvas alongside the high cloud. Heavy mid deck stops
  // counting (it tapers to nothing by ~90%), because a solid deck just blocks.
  // Mid cloud still carries its own clarity penalty below, so this nudges the
  // canvas, it doesn't make mid cloud free.
  const MID_CANVAS_WEIGHT = 0.5;
  const MID_CANVAS_FULL   = 50;   // % mid cloud where the canvas credit peaks
  const MID_CANVAS_ZERO   = 90;   // % mid cloud where it has tapered to zero
  const midBand = mid <= MID_CANVAS_FULL
    ? mid
    : Math.max(0, MID_CANVAS_FULL * (MID_CANVAS_ZERO - mid) / (MID_CANVAS_ZERO - MID_CANVAS_FULL));
  const midCanvas = MID_CANVAS_WEIGHT * midBand;
  const cover = high + midCanvas * (100 - high) / 100; // fills the gap high cloud leaves, never past 100
  const sigma = cover < CANVAS_PEAK ? CANVAS_SIGMA_LOW : CANVAS_SIGMA_HIGH;
  let canvas = Math.exp(-Math.pow(cover - CANVAS_PEAK, 2) / (2 * sigma * sigma));

  // Dry-air credit: a near-clear sky with exceptional visibility can still
  // produce clean, saturated horizon color via Rayleigh scattering, even with
  // nothing up high to catch light directly. This is a small, capped nudge —
  // not a floor — so an ordinary hazy-but-technically-clear sky (moderate
  // visibility) still scores low and correctly reads as flat. Only genuinely
  // exceptional air (well past the existing haze-clear threshold) qualifies.
  const VIS_EXCEPTIONAL_M = 35000; // meaningfully past the existing 15km "clear" threshold
  const VIS_PRISTINE_M    = 55000; // full credit ceiling — near the top of what this region sees
  const DRY_AIR_CREDIT     = 0.17; // 2.5.1d (test): was 0.25; Jim rated clear sunsets 45 on 9 and 18 Nov against app 54 and 56
  if (vis != null && vis > VIS_EXCEPTIONAL_M) {
    const clamp01_local = (v) => Math.max(0, Math.min(1, v));
    canvas = Math.min(1, canvas + DRY_AIR_CREDIT * clamp01_local((vis - VIS_EXCEPTIONAL_M) / (VIS_PRISTINE_M - VIS_EXCEPTIONAL_M)));
  }

  // --- Clarity: can the light actually reach that canvas? ---
  const lowFactor    = Math.max(0,    1 - (low / 100) * LOW_WEIGHT);
  const midFactor    = Math.max(0,    1 - (mid / 100) * MID_WEIGHT);
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const hazeFactor = (vis != null)
    ? HAZE_FLOOR + (1 - HAZE_FLOOR) * clamp01((vis - VIS_MURKY_M) / (VIS_CLEAR_M - VIS_MURKY_M))
    : Math.max(0.70, 1 - Math.max(0, hum - HUM_FALLBACK_THRESHOLD) * HUM_WEIGHT);
  const precipFactor = Math.max(0.35, 1 - (precip / 100) * PRECIP_WEIGHT);

  // Murk: saturated mid AND high at once is one thick diffusing deck, not a thin
  // layer that can glow. A low-cloud reading of 0% otherwise masks this.
  const murkFactor = (mid > MURK_THRESHOLD && high > MURK_THRESHOLD)
    ? Math.max(0, 1 - Math.min(mid, high) * MURK_WEIGHT)
    : 1;

  const clarity = lowFactor * midFactor * hazeFactor * precipFactor * murkFactor;

  // The gate: is there a clear slot toward the sun for light to arrive through?
  const hasBeam = beam && typeof beam.low === "number" && typeof beam.mid === "number";
  const beamF = hasBeam ? beamFactor(beam.low, beam.mid) : 1;
  const ceiling = hasBeam ? MEASURED_CEILING : HORIZON_UNKNOWN_CEILING;

  let score = Math.round(Math.max(2, Math.min(98, 100 * canvas * clarity * beamF * ceiling)));

  // 2.5.1e (test): deck floor. A thick low deck forecast near or toward the sun, with little mid or high cloud overhead and
  // clear enough air, is often a lit slit at the horizon (16-18 Nov: about 17 such rows, camera Fair or Good, app Flat; only
  // 1-2 correct Flats met the same test). Floor the score at Fair. Rain and fog (visibility 10 mi or less) and thick mid or
  // high cloud are left alone. Nothing here lifts a row above 32.
  const DECK_LOW_MIN = 60, DECK_OVERHEAD_MAX = 20, DECK_VIS_MIN_M = 16093, DECK_FLOOR = 32;
  const deckFloor = vis != null && vis > DECK_VIS_MIN_M && mid <= DECK_OVERHEAD_MAX && high <= DECK_OVERHEAD_MAX
    && (low >= DECK_LOW_MIN || (hasBeam && beam.low >= DECK_LOW_MIN)) && score < DECK_FLOOR;
  if(deckFloor) score = DECK_FLOOR;

  return { score, deckFloor, low, mid, high, midCanvas, hum, precip, vis, hazeFactor, hazeFromVis: vis != null,
           murk: murkFactor < 1, canvas, clarity,
           beam: hasBeam ? beamF : null, beamLow: hasBeam ? beam.low : null, beamMid: hasBeam ? beam.mid : null };
}

function label(score){
  if(score >= 85) return "Epic";
  if(score >= 70) return "Great";
  if(score >= 44) return "Good";
  if(score >= 26) return "Fair";
  return "Flat";
}

function solarHorizontal(date, lat, lon){
  const { decl, eqTime } = solarPosition(date);

  // Note: this assumes the browser's timezone matches the forecast location's
  // timezone (same assumption the rest of the app makes when it does new Date(iso)
  // on Open-Meteo's local-time strings). Fine for "check the sky where I am."
  const utcMinutes = date.getUTCHours() * 60 + date.getUTCMinutes() + date.getUTCSeconds() / 60;
  let trueSolarTime = (utcMinutes + eqTime + 4 * lon) % 1440;
  if (trueSolarTime < 0) trueSolarTime += 1440;

  let hourAngle = trueSolarTime / 4 - 180;
  if (hourAngle < -180) hourAngle += 360;
  if (hourAngle > 180) hourAngle -= 360;

  const zenith = dacosc(dsin(lat) * dsin(decl) + dcos(lat) * dcos(decl) * dcos(hourAngle));
  const cosAz = (dsin(lat) * dcos(zenith) - dsin(decl)) / (dcos(lat) * dsin(zenith));

  let az;
  if (hourAngle > 0) az = (dacosc(cosAz) + 180) % 360;
  else az = (540 - dacosc(cosAz)) % 360;

  return { alt: 90 - zenith, az };
}

// Minimum score choices the app offers (0 = any sky, same as before this feature).
const MIN_SCORE_LEVELS = [0, 44, 70, 85]; // Any, Good, Great, Epic

// Scores the sunrise or sunset at (lat, lon). eventDate is the real instant (UTC).
// Returns { score, label } or null when the forecast can't be read — the caller
// then sends nothing, because an alert the person asked to be conditional on the
// sky shouldn't go out blind.
async function scoreSkyAt(lat, lon, eventDate) {
  try {
    const core = new URLSearchParams({
      latitude: lat, longitude: lon,
      hourly: "cloud_cover,cloud_cover_low,cloud_cover_mid,cloud_cover_high,relative_humidity_2m,precipitation_probability,visibility",
      timezone: "auto", forecast_days: 2,
    });
    const az = solarHorizontal(eventDate, lat, lon).az;
    const pt = projectPoint(lat, lon, az, SUN_PATH_SAMPLE_KM);
    const samp = new URLSearchParams({
      latitude: pt.lat.toFixed(4), longitude: pt.lon.toFixed(4),
      hourly: "cloud_cover_low,cloud_cover_mid",
      timezone: "auto", forecast_days: 2,
    });
    const [coreRes, sampRes] = await Promise.all([
      fetch(`https://api.open-meteo.com/v1/forecast?${core}`),
      fetch(`https://api.open-meteo.com/v1/forecast?${samp}`).catch(() => null),
    ]);
    if (!coreRes.ok) return null;
    const data = await coreRes.json();
    const hourly = data && data.hourly;
    if (!hourly || !Array.isArray(hourly.time)) return null;

    // Hourly times are the location's wall-clock digits; convert to real instants.
    const nearest = (times, offsetSec) => {
      let best = -1, bestDiff = Infinity;
      times.forEach((s, i) => {
        const diff = Math.abs(new Date(s + "Z").getTime() - offsetSec * 1000 - eventDate.getTime());
        if (diff < bestDiff) { bestDiff = diff; best = i; }
      });
      return best;
    };
    const idx = nearest(hourly.time, data.utc_offset_seconds || 0);

    // The sun-path sample may sit in a different time zone from the spot itself, so it
    // uses its own offset. If it can't be read, score without it, same as the app.
    let beam = null;
    try {
      if (sampRes && sampRes.ok) {
        const sd = await sampRes.json();
        const h = sd && sd.hourly;
        if (h && Array.isArray(h.time) && Array.isArray(h.cloud_cover_low) && Array.isArray(h.cloud_cover_mid)) {
          const j = nearest(h.time, sd.utc_offset_seconds || 0);
          if (j >= 0) beam = { low: h.cloud_cover_low[j] ?? 0, mid: h.cloud_cover_mid[j] ?? 0 };
        }
      }
    } catch { beam = null; }

    const s = scoreEvent(hourly, idx, beam);
    if (!s) return null;
    return { score: s.score, label: label(s.score), low: s.low, mid: s.mid, high: s.high, vis: s.vis };
  } catch (err) {
    console.error("Afterglow cron: sky score failed", err);
    return null;
  }
}

// ---------- Cron: check every subscription against sun events ----------

async function fetchSunTimes(lat, lon) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&daily=sunrise,sunset&timezone=auto`;
  const res = await fetch(url);
  if (!res.ok) throw new Error("Open-Meteo request failed: " + res.status);
  const data = await res.json();

  // Open-Meteo returns times like "2026-09-23T19:09" with NO timezone marker
  // — those digits are the location's local wall-clock time, not UTC. This
  // Worker always runs in UTC, so naively doing `new Date(thatString)` reads
  // the digits as if they were already UTC, silently shifting every event by
  // the location's UTC offset (4-5 hours for US timezones). Correct for it
  // using the utc_offset_seconds the API also returns.
  const offsetSec = data.utc_offset_seconds || 0;
  function toRealUTC(localStr) {
    const asIfUTC = new Date(localStr + "Z");
    return new Date(asIfUTC.getTime() - offsetSec * 1000);
  }

  const sunrise = toRealUTC(data.daily.sunrise[0]);
  const sunset = toRealUTC(data.daily.sunset[0]);

  // Golden hour start: 6° above horizon before sunset (evening), 4° below
  // horizon before sunrise (morning) — same definition as the app's Today
  // tab, so "golden hour" means the same thing everywhere in Afterglow.
  const goldenEveningStart = sunCrossing(sunset, lat, lon, "dusk", 84) || new Date(sunset.getTime() - 60 * 60000);
  const goldenMorningStart = sunCrossing(sunrise, lat, lon, "dawn", 94) || new Date(sunrise.getTime() - 20 * 60000);

  return { sunrise, sunset, goldenEveningStart, goldenMorningStart };
}

// ---------- Spoken forecast (for Siri Shortcuts) ----------
// GET /forecast?event=sunset|sunrise&place=Dallas, Texas   (or &lat=..&lon=..)   optional &day=0|1  &format=json
// Answers in one plain sentence a Shortcut can speak. Forecast only: the live blend (satellite and airports) is not in the Worker.
// Like the push alerts it reads the nearest forecast hour, here at the glow time (event +17 min sunset, -17 min sunrise).
const US_STATES = { AL:"Alabama",AK:"Alaska",AZ:"Arizona",AR:"Arkansas",CA:"California",CO:"Colorado",CT:"Connecticut",DE:"Delaware",FL:"Florida",GA:"Georgia",HI:"Hawaii",ID:"Idaho",IL:"Illinois",IN:"Indiana",IA:"Iowa",KS:"Kansas",KY:"Kentucky",LA:"Louisiana",ME:"Maine",MD:"Maryland",MA:"Massachusetts",MI:"Michigan",MN:"Minnesota",MS:"Mississippi",MO:"Missouri",MT:"Montana",NE:"Nebraska",NV:"Nevada",NH:"New Hampshire",NJ:"New Jersey",NM:"New Mexico",NY:"New York",NC:"North Carolina",ND:"North Dakota",OH:"Ohio",OK:"Oklahoma",OR:"Oregon",PA:"Pennsylvania",RI:"Rhode Island",SC:"South Carolina",SD:"South Dakota",TN:"Tennessee",TX:"Texas",UT:"Utah",VT:"Vermont",VA:"Virginia",WA:"Washington",WV:"West Virginia",WI:"Wisconsin",WY:"Wyoming",DC:"District of Columbia" };

async function geocodePlace(text) {
  const raw = String(text || "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!raw) return null;
  const tries = [];
  if (raw.includes(",")) {
    const i = raw.indexOf(",");
    tries.push([raw.slice(0, i).trim(), raw.slice(i + 1).trim()]);
  } else {
    const w = raw.split(" ");
    for (let k = 1; k <= 2; k++) if (w.length > k) tries.push([w.slice(0, w.length - k).join(" "), w.slice(w.length - k).join(" ")]);
    tries.push([raw, ""]);
  }
  for (const [name, qualRaw] of tries) {
    if (!name) continue;
    let qual = qualRaw.toLowerCase();
    if (US_STATES[qualRaw.toUpperCase()]) qual = US_STATES[qualRaw.toUpperCase()].toLowerCase();
    const res = await fetch("https://geocoding-api.open-meteo.com/v1/search?" + new URLSearchParams({ name, count: "10", language: "en", format: "json" }));
    if (!res.ok) continue;
    const data = await res.json();
    const list = (data && data.results) || [];
    const hit = qual
      ? list.find(r => [r.admin1, r.country, r.country_code, r.admin2].some(v => v && String(v).toLowerCase() === qual))
      : list[0];
    if (hit) {
      const where = hit.admin1 && hit.country_code === "US" ? `${hit.name}, ${hit.admin1}` : [hit.name, hit.admin1 || hit.country].filter(Boolean).join(", ");
      return { lat: hit.latitude, lon: hit.longitude, name: where };
    }
  }
  return null;
}

function spoken(text, status = 200, json = null) {
  if (json) return new Response(JSON.stringify(json), { status, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } });
  return new Response(text, { status, headers: { ...CORS_HEADERS, "Content-Type": "text/plain; charset=utf-8" } });
}

async function handleForecast(url) {
  const wantJson = url.searchParams.get("format") === "json";
  const fail = (msg, status) => spoken(msg, status, wantJson ? { ok: false, message: msg } : null);
  const ev = (url.searchParams.get("event") || "sunset").toLowerCase();
  if (ev !== "sunset" && ev !== "sunrise") return fail("Ask for sunset or sunrise.", 400);

  let lat = parseFloat(url.searchParams.get("lat")), lon = parseFloat(url.searchParams.get("lon"));
  let placeName = null;
  if (!(isFinite(lat) && isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) {
    const place = url.searchParams.get("place");
    if (!place) return fail("I need a place or a location.", 400);
    let g = null;
    try { g = await geocodePlace(place); } catch { g = null; }
    if (!g) return fail(`I couldn't find ${String(place).slice(0, 60)}. Try the city and the state.`, 404);
    lat = g.lat; lon = g.lon; placeName = g.name;
  }

  let data;
  try {
    const res = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&daily=sunrise,sunset&timezone=auto&forecast_days=2`);
    if (!res.ok) throw new Error("sun times " + res.status);
    data = await res.json();
  } catch { return fail("I couldn't reach the forecast just now. Try again in a minute.", 502); }
  const off = data.utc_offset_seconds || 0, tz = data.timezone || "UTC";
  const real = str => new Date(new Date(str + "Z").getTime() - off * 1000);
  const days = (data.daily && data.daily[ev] || []).map(real).filter(d => !isNaN(d));
  if (!days.length) return fail("I couldn't work out the sun times for that place.", 502);

  const dayParam = url.searchParams.get("day");
  const now = Date.now();
  let idx = dayParam === "1" ? 1 : dayParam === "0" ? 0 : days.findIndex(d => d.getTime() + 20 * 60000 > now);
  if (idx < 0 || idx >= days.length) idx = days.length - 1;
  const t = days[idx];
  const peak = new Date(t.getTime() + (ev === "sunset" ? 17 : -17) * 60000);

  const sky = await scoreSkyAt(lat, lon, peak);
  if (!sky) return fail("I couldn't read the sky forecast just now. Try again in a minute.", 502);

  const dayKey = d => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(d);
  const sameDay = dayKey(t) === dayKey(new Date(now));
  const when = sameDay ? (ev === "sunset" ? "tonight" : "today") : (ev === "sunset" ? "tomorrow evening" : "tomorrow morning");
  const clock = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(t);
  const where = placeName ? ` in ${placeName}` : "";
  const Name = ev === "sunset" ? "Sunset" : "Sunrise";
  const text = `${Name}${where} ${when} at ${clock}: ${sky.score}, ${sky.label}. High cloud ${Math.round(sky.high)}%, mid ${Math.round(sky.mid)}%, low ${Math.round(sky.low)}%. Forecast only.`;
  const out = wantJson ? { ok: true, event: ev, place: placeName, lat, lon, time: t.toISOString(), score: sky.score, label: sky.label, high: sky.high, mid: sky.mid, low: sky.low, text } : null;
  const r = spoken(text, 200, out);
  r.headers.set("Cache-Control", "public, max-age=600");
  return r;
}

async function runScheduledCheck(env) {
  const now = new Date();
  const list = await env.SUBSCRIPTIONS.list({ prefix: "sub:" });

  for (const { name: key } of list.keys) {
    let record;
    try {
      record = JSON.parse(await env.SUBSCRIPTIONS.get(key));
    } catch {
      continue;
    }
    if (!record) continue;

    try {
      const { sunrise, sunset, goldenEveningStart, goldenMorningStart } = await fetchSunTimes(record.lat, record.lon);
      const dateStr = now.toISOString().slice(0, 10);

      const events = [];
      if (record.notify.sunrise) events.push({ name: "sunrise", time: sunrise, label: "Sunrise" });
      if (record.notify.sunset) events.push({ name: "sunset", time: sunset, label: "Sunset" });
      if (record.notify.goldenMorning) events.push({ name: "goldenMorning", time: goldenMorningStart, label: "Morning golden hour" });
      if (record.notify.goldenEvening) events.push({ name: "goldenEvening", time: goldenEveningStart, label: "Evening golden hour" });

      let changed = false;

      for (const ev of events) {
        const triggerTime = new Date(ev.time.getTime() - record.minutesBefore * 60 * 1000);
        const diffMinutes = (now.getTime() - triggerTime.getTime()) / 60000;
        const sentKey = `${dateStr}-${ev.name}`;

        // Fire once the trigger time has passed, within a window matching
        // the cron interval, and only once per day per event.
        if (diffMinutes >= 0 && diffMinutes < 5 && !record.lastSent[sentKey]) {
          let body = `${ev.label} in ${record.minutesBefore} minutes`;

          // Sunrise/sunset can be limited to a minimum forecast. The forecast is only
          // fetched here, at the moment an alert would go out.
          const minNeeded = (record.minScore && record.minScore[ev.name]) || 0;
          if (minNeeded > 0) {
            const sky = await scoreSkyAt(record.lat, record.lon, ev.time);
            if (!sky) {
              console.error(`Afterglow cron: no sky score for ${sentKey} on ${key}; sending nothing`);
              continue; // not marked, so the next tick inside the window can retry
            }
            if (sky.score < minNeeded) {
              console.log(`Afterglow cron: ${sentKey} for ${key} is ${sky.label} (${sky.score}), below ${minNeeded}; staying quiet`);
              record.lastSent[sentKey] = "skipped";
              changed = true;
              continue;
            }
            body += `: ${sky.label} (${sky.score})`;
          }

          const res = await sendPush(record.subscription, {
            title: `Afterglow`,
            body,
            tag: sentKey,
          }, env);

          if (res.status === 404 || res.status === 410) {
            // Subscription is gone (user uninstalled, permission revoked, etc.)
            console.log(`Afterglow cron: subscription ${key} gone (${res.status}), removing`);
            await env.SUBSCRIPTIONS.delete(key);
            changed = false;
            break;
          }

          if (res.ok) {
            console.log(`Afterglow cron: sent ${sentKey} to ${key} — status ${res.status}`);
            record.lastSent[sentKey] = true;
            changed = true;
          } else {
            // Don't mark as sent on failure — a bad response (bad VAPID,
            // malformed payload, etc.) would otherwise be silently swallowed
            // and never retried. Leaving lastSent unset lets the next cron
            // tick (within the same 5-minute window) try again.
            const bodyText = await res.text().catch(() => "(no body)");
            console.error(`Afterglow cron: push FAILED for ${sentKey} on ${key} — status ${res.status}: ${bodyText}`);
          }
        }
      }

      // Trim lastSent entries older than 2 days so the record doesn't grow forever.
      for (const k of Object.keys(record.lastSent)) {
        const d = k.slice(0, 10);
        if (d < new Date(now.getTime() - 2 * 86400000).toISOString().slice(0, 10)) {
          delete record.lastSent[k];
          changed = true;
        }
      }

      if (changed) {
        await env.SUBSCRIPTIONS.put(key, JSON.stringify(record));
      }
    } catch (err) {
      console.error("Afterglow cron: error processing", key, err);
      // Keep going — one bad subscription/location shouldn't stop the rest.
    }
  }
}

// ---------- Sky ratings (test, 2.5.22m): the app's "How was the sky?" card posts here ----------
// Stored in the same KV namespace as the subscriptions, under "rating:<date>:<mode>:<lat>:<lon>:<who>". <who> is a salted hash of the
// sender's address plus the date and mode, so one sender has one rating per event (a second one replaces the first); the address itself is never stored.
// A global daily cap keeps a flood from using up the free KV write allowance that the push alerts need. Read them back with
// GET /ratings?key=<secret RATINGS_KEY>[&since=YYYY-MM-DD]. If RATINGS_KEY is not set, nothing can be read.
const RATING_BANDS = ["Flat", "Fair", "Good", "Great", "Epic"];
const RATING_DAILY_CAP = 150;
const RATING_TTL_SECONDS = 400 * 86400;

async function handleRating(request, env) {
  let d;
  try {
    const raw = await request.text();
    if (raw.length > 8000) return jsonResponse({ error: "Too large" }, 413);
    d = JSON.parse(raw);
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }
  if (!d || typeof d !== "object") return jsonResponse({ error: "Invalid body" }, 400);
  if (!RATING_BANDS.includes(d.band)) return jsonResponse({ error: "Bad rating" }, 400);
  if (d.mode !== "morning" && d.mode !== "evening") return jsonResponse({ error: "Bad mode" }, 400);
  if (typeof d.eventIso !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(d.eventIso)) return jsonResponse({ error: "Bad event" }, 400);
  if (typeof d.lat !== "number" || typeof d.lon !== "number" || Math.abs(d.lat) > 90 || Math.abs(d.lon) > 180) return jsonResponse({ error: "Bad place" }, 400);

  const day = new Date().toISOString().slice(0, 10);
  const capKey = "ratingcount:" + day;
  const used = parseInt((await env.SUBSCRIPTIONS.get(capKey)) || "0", 10) || 0;
  if (used >= RATING_DAILY_CAP) return jsonResponse({ error: "Too many ratings today, try again tomorrow" }, 429);

  const date = d.eventIso.slice(0, 10);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  const who = (await sha256Hex("afterglow-rating|" + ip + "|" + date + "|" + d.mode)).slice(0, 16);
  const key = "rating:" + date + ":" + d.mode + ":" + d.lat.toFixed(2) + ":" + d.lon.toFixed(2) + ":" + who;

  const record = {
    receivedAt: new Date().toISOString(),
    v: typeof d.v === "string" ? d.v.slice(0, 30) : null,
    mode: d.mode,
    eventIso: d.eventIso,
    lat: Math.round(d.lat * 100) / 100,
    lon: Math.round(d.lon * 100) / 100,
    tz: typeof d.tz === "string" ? d.tz.slice(0, 60) : null,
    band: d.band,
    text: typeof d.text === "string" ? d.text.replace(/[\u0000-\u001f]/g, " ").slice(0, 200) : "",
    minsAfterGlow: Number.isFinite(d.minsAfterGlow) ? d.minsAfterGlow : null,
    snapAgeMin: Number.isFinite(d.snapAgeMin) ? d.snapAgeMin : null,
    snap: d.snap && typeof d.snap === "object" ? d.snap : null,
  };
  await env.SUBSCRIPTIONS.put(key, JSON.stringify(record), { expirationTtl: RATING_TTL_SECONDS });
  await env.SUBSCRIPTIONS.put(capKey, String(used + 1), { expirationTtl: 2 * 86400 });
  return jsonResponse({ ok: true });
}

async function handleRatingsList(url, env) {
  const given = url.searchParams.get("key") || "";
  const secret = env.RATINGS_KEY || "";
  // Compare hashes so the check does not leak the secret's length or content through timing.
  if (!secret || (await sha256Hex("k|" + given)) !== (await sha256Hex("k|" + secret))) return jsonResponse({ error: "Not allowed" }, 403);
  const since = url.searchParams.get("since") || "";
  const out = [];
  let cursor;
  for (let i = 0; i < 20; i++) {
    const page = await env.SUBSCRIPTIONS.list({ prefix: "rating:", cursor });
    for (const k of page.keys) {
      const date = k.name.split(":")[1] || "";
      if (since && date < since) continue;
      try {
        const v = JSON.parse(await env.SUBSCRIPTIONS.get(k.name));
        if (v) out.push(v);
      } catch {}
    }
    if (page.list_complete) break;
    cursor = page.cursor;
  }
  out.sort((a, b) => (a.eventIso + a.receivedAt < b.eventIso + b.receivedAt ? -1 : 1));
  return jsonResponse({ count: out.length, ratings: out });
}

// ---------- Entry points ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    if (url.pathname === "/subscribe" && request.method === "POST") {
      return handleSubscribe(request, env);
    }
    if (url.pathname === "/unsubscribe" && request.method === "POST") {
      return handleUnsubscribe(request, env);
    }
    if (url.pathname === "/forecast" && request.method === "GET") {
      return handleForecast(url);
    }
    if (url.pathname === "/rating" && request.method === "POST") {
      return handleRating(request, env);
    }
    if (url.pathname === "/ratings" && request.method === "GET") {
      return handleRatingsList(url, env);
    }
    if (url.pathname === "/vapid-public-key" && request.method === "GET") {
      return jsonResponse({ publicKey: env.VAPID_PUBLIC_KEY });
    }

    return new Response("Afterglow push worker is running.", { headers: CORS_HEADERS });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduledCheck(env));
  },
};
