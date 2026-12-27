#!/usr/bin/env python3
"""Deploy the stock-market worker to Cloudflare (free plan).

    python3 worker/deploy.py                      # code-only redeploy, secrets kept
    python3 worker/deploy.py --secrets FILE.json  # first deploy / rotate secrets

Needs a Cloudflare API token with Account → Workers Scripts: Edit and
Workers KV Storage: Edit, in CLOUDFLARE_API_TOKEN (in a Claude cloud session
the network proxy injects it). The secrets file holds VAPID_PRIVATE_JWK,
ADMIN_KEY and PIN_HASH — it must never be committed.

Footprint on the shared account: one worker, one KV namespace, one Durable
Object (its alarm is the engine's clock) and NO cron trigger — the account's
five free cron slots belong to the owner's other sites.
"""
import json
import os
import sys

import requests

HERE = os.path.dirname(os.path.abspath(__file__))
API = "https://api.cloudflare.com/client/v4"
CFG = json.load(open(os.path.join(HERE, "config.json")))
NAME, KV_TITLE = CFG["worker_name"], CFG["kv_namespace"]
MODULES = ["worker.js", "engine.js", "clock.js", "webpush.js"]
H = {"Authorization": "Bearer " + os.environ.get("CLOUDFLARE_API_TOKEN", "proxy-injected")}


def cf(method, path, **kw):
    r = requests.request(method, API + path, headers={**H, **kw.pop("headers", {})}, timeout=60, **kw)
    j = r.json() if r.content else {}
    if not r.ok or (isinstance(j, dict) and j.get("success") is False):
        sys.exit(f"Cloudflare {method} {path} failed: {r.status_code} {json.dumps(j.get('errors', j))[:400]}")
    return j.get("result") if isinstance(j, dict) else j


def main():
    acct = os.environ.get("CF_ACCOUNT_ID") or cf("GET", "/accounts")[0]["id"]
    base = f"/accounts/{acct}"
    spaces = cf("GET", f"{base}/storage/kv/namespaces?per_page=100")
    ns = next((n["id"] for n in spaces if n["title"] == KV_TITLE), None)
    if not ns:
        ns = cf("POST", f"{base}/storage/kv/namespaces", json={"title": KV_TITLE})["id"]
        print(f"created KV namespace {KV_TITLE}")
    meta = {"main_module": "worker.js", "compatibility_date": CFG["compatibility_date"],
            "bindings": [{"type": "kv_namespace", "name": "KV", "namespace_id": ns},
                         {"type": "plain_text", "name": "VAPID_PUBLIC", "text": CFG["vapid_public"]},
                         {"type": "durable_object_namespace", "name": "TICKER", "class_name": "Ticker"}],
            "keep_bindings": ["secret_text"]}

    def upload(with_migration):
        m = dict(meta)
        if with_migration:   # free plan: SQLite-backed Durable Objects
            m["migrations"] = {"new_tag": "v1", "new_sqlite_classes": ["Ticker"]}
        files = [("metadata", (None, json.dumps(m), "application/json"))]
        for mod in MODULES:
            files.append((mod, (mod, open(os.path.join(HERE, mod), "rb").read(), "application/javascript+module")))
        return requests.put(API + f"{base}/workers/scripts/{NAME}", headers=H, files=files, timeout=60)

    r = upload(True)
    if not r.ok and "migration" in r.text.lower():
        r = upload(False)                       # already applied on an earlier deploy
    if not r.ok:
        sys.exit(f"upload failed: {r.status_code} {r.text[:400]}")
    print(f"uploaded {NAME} ({', '.join(MODULES)})")

    if "--secrets" in sys.argv:
        secrets = json.load(open(sys.argv[sys.argv.index("--secrets") + 1]))
        for k in ("VAPID_PRIVATE_JWK", "ADMIN_KEY", "PIN_HASH"):
            if secrets.get(k):
                cf("PUT", f"{base}/workers/scripts/{NAME}/secrets", json={"name": k, "text": secrets[k], "type": "secret_text"})
                print(f"set secret {k}")

    cf("POST", f"{base}/workers/scripts/{NAME}/subdomain", json={"enabled": True, "previews_enabled": False})
    if CFG.get("crons"):
        cf("PUT", f"{base}/workers/scripts/{NAME}/schedules", json=[{"cron": c} for c in CFG["crons"]])
    sub = cf("GET", f"{base}/workers/subdomain")["subdomain"]
    url = f"https://{NAME}.{sub}.workers.dev"
    try:   # start (or confirm) the Durable Object clock
        h = requests.get(url + "/health", timeout=30).json()
        print(f"live at {url} · clock {h.get('clock')}")
    except Exception as e:  # noqa: BLE001
        print(f"live at {url} · could not reach /health yet to start the clock ({e}); it starts on the first /health call")


if __name__ == "__main__":
    main()
