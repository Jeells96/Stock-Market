// Web Push for Cloudflare Workers, WebCrypto only — no dependencies.
//   RFC 8291  message encryption (aes128gcm content coding, RFC 8188)
//   RFC 8292  VAPID: an ES256-signed JWT proving the push came from us
// The same file runs under Node 20+ (globalThis.crypto), which is how the
// test suite checks it against an independent Python decryptor.

const enc = new TextEncoder();

export function b64urlToBytes(s) {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64url(bytes) {
  const b = new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < b.length; i++) bin += String.fromCharCode(b[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", key, {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

/** Encrypt one push message for one subscription (RFC 8291 §3). `opts` lets
 *  tests pin the ephemeral key and salt; production always draws fresh ones. */
export async function encryptPayload(plaintext, p256dhB64, authB64, opts = {}) {
  const uaPublic = b64urlToBytes(p256dhB64);         // browser's P-256 key, 65 bytes
  const authSecret = b64urlToBytes(authB64);         // browser's 16-byte secret
  if (uaPublic.length !== 65 || authSecret.length !== 16) throw new Error("bad subscription keys");
  const asKeys = opts.asKeys ||
    await crypto.subtle.generateKey({name: "ECDH", namedCurve: "P-256"}, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, {name: "ECDH", namedCurve: "P-256"}, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({name: "ECDH", public: uaKey}, asKeys.privateKey, 256));

  // HKDF(auth, ecdh, "WebPush: info" || ua_public || as_public) -> IKM
  const prkKey = await hmac(authSecret, ecdh);
  const ikm = await hmac(prkKey, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic, new Uint8Array([1])));
  // HKDF(salt, IKM) -> content key + nonce
  const salt = opts.salt || crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc.encode("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);

  const data = typeof plaintext === "string" ? enc.encode(plaintext) : new Uint8Array(plaintext);
  const padded = concat(data, new Uint8Array([2]));  // 0x02 = final-record delimiter
  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({name: "AES-GCM", iv: nonce}, aesKey, padded));
  // header: salt(16) | record size(4, BE) | key id length(1) | key id = as_public
  return concat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([asPublic.length]), asPublic, ct);
}

/** "Authorization: vapid t=<JWT>, k=<public key>" for one push endpoint. */
export async function vapidAuthHeader(endpoint, privateJwk, publicKeyB64, subject, nowMs = Date.now()) {
  const aud = new URL(endpoint).origin;
  const head = bytesToB64url(enc.encode(JSON.stringify({typ: "JWT", alg: "ES256"})));
  const claims = bytesToB64url(enc.encode(JSON.stringify({
    aud, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: subject})));
  const jwk = typeof privateJwk === "string" ? JSON.parse(privateJwk) : privateJwk;
  const key = await crypto.subtle.importKey("jwk", jwk, {name: "ECDSA", namedCurve: "P-256"}, false, ["sign"]);
  // WebCrypto ECDSA already emits the raw r||s form that JWS ES256 requires
  const sig = await crypto.subtle.sign({name: "ECDSA", hash: "SHA-256"}, key, enc.encode(`${head}.${claims}`));
  return `vapid t=${head}.${claims}.${bytesToB64url(sig)}, k=${publicKeyB64}`;
}

/** Deliver one notification. `gone` means the browser dropped the
 *  subscription (uninstalled, permission revoked) and it should be deleted. */
export async function sendPush(sub, message, vapid, {ttl = 86400, urgency = "high", fetchImpl = fetch} = {}) {
  const body = await encryptPayload(JSON.stringify(message), sub.keys.p256dh, sub.keys.auth);
  const authorization = await vapidAuthHeader(sub.endpoint, vapid.privateJwk, vapid.publicKey, vapid.subject);
  const res = await fetchImpl(sub.endpoint, {
    method: "POST",
    headers: {
      "Authorization": authorization,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      "TTL": String(ttl),
      "Urgency": urgency,
    },
    body,
  });
  let detail = "";
  if (!res.ok) { try { detail = (await res.text()).slice(0, 300); } catch (e) { /* ignore */ } }
  return {status: res.status, ok: res.ok, gone: res.status === 404 || res.status === 410, detail};
}
