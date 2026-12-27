#!/usr/bin/env python3
"""Cross-check push-worker/webpush.js against independent implementations.

  * Payload encryption is decrypted with `http_ece` — the reference RFC 8188 /
    RFC 8291 library behind Python's pywebpush — using a browser-style key pair
    generated here, so a byte-order or key-format slip in the JS would fail.
  * The VAPID JWT signature is verified with `cryptography` against the public
    key the header advertises, and its claims are checked.

Run: python3 push-worker/test/crypto_check.py   (needs node 20+, http_ece)
"""
import base64
import json
import os
import subprocess
import sys
import time

import http_ece
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

HERE = os.path.dirname(os.path.abspath(__file__))


def b64u(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def unb64u(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def main():
    # the "browser": its push key pair and auth secret
    ua_priv = ec.generate_private_key(ec.SECP256R1())
    ua_pub = ua_priv.public_key().public_bytes(serialization.Encoding.X962,
                                               serialization.PublicFormat.UncompressedPoint)
    auth = os.urandom(16)
    # the server's VAPID identity
    vapid_priv = ec.generate_private_key(ec.SECP256R1())
    n = vapid_priv.private_numbers()
    jwk = {"kty": "EC", "crv": "P-256", "d": b64u(n.private_value.to_bytes(32, "big")),
           "x": b64u(n.public_numbers.x.to_bytes(32, "big")),
           "y": b64u(n.public_numbers.y.to_bytes(32, "big"))}
    vapid_pub = vapid_priv.public_key().public_bytes(serialization.Encoding.X962,
                                                     serialization.PublicFormat.UncompressedPoint)
    message = {"title": "🟢 Suggested buy: NVDA", "body": "Fast Mover bought NVDA at $218.99 — ✓ unicode",
               "tag": "buy-aggressive-NVDA", "url": "https://jeells96.github.io/Stock-Market/#aggressive"}
    args = json.dumps({"p256dh": b64u(ua_pub), "auth": b64u(auth), "jwk": jwk,
                       "pub": b64u(vapid_pub), "msg": message,
                       "endpoint": "https://web.push.apple.com/QabcDEF123",
                       "subject": "https://jeells96.github.io/Stock-Market/"})
    out = subprocess.run(["node", os.path.join(HERE, "encrypt_once.mjs"), args],
                         capture_output=True, text=True, check=True)
    res = json.loads(out.stdout)

    # 1) decrypt with the reference library
    body = base64.b64decode(res["body"])
    plain = http_ece.decrypt(body, private_key=ua_priv, auth_secret=auth, version="aes128gcm")
    got = json.loads(plain.decode())
    assert got == message, f"decrypted payload differs: {got}"
    assert body[16:20] == (4096).to_bytes(4, "big"), "record size must be 4096"
    assert body[20] == 65, "key id must be the 65-byte server public key"
    print("PASS  payload decrypts with http_ece (RFC 8291 aes128gcm), unicode intact")

    # 2) verify the VAPID header
    hdr = res["auth"]
    assert hdr.startswith("vapid t=") and ", k=" in hdr, hdr
    token, k = hdr[len("vapid t="):].split(", k=")
    assert k == b64u(vapid_pub), "k= must be the VAPID public key"
    h_b64, c_b64, s_b64 = token.split(".")
    header = json.loads(unb64u(h_b64))
    claims = json.loads(unb64u(c_b64))
    assert header == {"typ": "JWT", "alg": "ES256"}, header
    assert claims["aud"] == "https://web.push.apple.com", claims
    assert claims["sub"].startswith("https://"), claims
    assert time.time() < claims["exp"] <= time.time() + 24 * 3600, claims
    sig = unb64u(s_b64)
    assert len(sig) == 64, "ES256 JWS signatures are raw r||s, 64 bytes"
    der = encode_dss_signature(int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:], "big"))
    vapid_priv.public_key().verify(der, f"{h_b64}.{c_b64}".encode(), ec.ECDSA(hashes.SHA256()))
    print("PASS  VAPID JWT: ES256 signature verifies, aud/exp/sub claims valid")
    return 0


if __name__ == "__main__":
    sys.exit(main())
