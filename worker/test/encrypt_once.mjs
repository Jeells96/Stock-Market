// Helper for crypto_check.py: encrypt one message + build one VAPID header
// with the exact production code, print both as JSON.
import {encryptPayload, vapidAuthHeader} from "../webpush.js";

const a = JSON.parse(process.argv[2]);
const body = await encryptPayload(JSON.stringify(a.msg), a.p256dh, a.auth);
const auth = await vapidAuthHeader(a.endpoint, a.jwk, a.pub, a.subject);
console.log(JSON.stringify({body: Buffer.from(body).toString("base64"), auth}));
