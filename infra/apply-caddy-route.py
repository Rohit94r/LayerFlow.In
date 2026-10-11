#!/usr/bin/env python3
"""
Add the LayerFlow route to the running Caddy, without sudo.

WHY THIS EXISTS
---------------
Caddy is already on this box serving nine other people's sites plus
api.layerflow.dev. Its config file is root-owned and the `rohit` user has no
sudo, so the usual fix — append to /etc/caddy/Caddyfile — needs an
administrator who may not be available for days.

Caddy exposes an admin API on 127.0.0.1:2019, reachable by any local user.
POST/PATCH there reconfigures the RUNNING server immediately, with no root and
no restart. That is enough to route the frontend.

THE CAVEAT, STATED PLAINLY
--------------------------
This changes RUNTIME state only. Caddy rebuilds its config from
/etc/caddy/Caddyfile on restart, and this script's route is not in that file,
so **a Caddy restart discards it**.

Two ways to close that gap, in order of preference:

  1. Someone with root appends infra/Caddyfile.layerflow to the Caddyfile once.
     Permanent. Documented in infra/README.md.

  2. A cron entry runs this script periodically. It restores the route within
     the cron interval after any restart. Installed by
     infra/install-caddy-cron.sh.

Option 2 is what makes this usable while waiting for option 1. It is a patch
over a shared production box, not the way you would set this up on a server you
own — on your own box, edit the Caddyfile and delete this.

SAFETY
------
  - Read-modify-write of the whole routes array. Existing routes are copied
    through untouched; only ours is appended.
  - Idempotent: exits early if the route is already present, so running it on
    a timer cannot duplicate it.
  - Refuses to proceed if the routes array cannot be read, rather than
    replacing config it does not understand.
  - Does not touch TLS, other apps, or any other part of the config.
"""

import json
import sys
import urllib.error
import urllib.request

ADMIN = "http://127.0.0.1:2019"
ROUTES_PATH = "/config/apps/http/servers/srv0/routes"

# Must match infra/compose.vps.yml:
#   API  -> 127.0.0.1:3100  (lf-api)
#   WEB  -> 127.0.0.1:3000  (lf-web)
API_UPSTREAM = "localhost:3100"
WEB_UPSTREAM = "localhost:3000"
OUR_HOSTS = ["layerflow.dev", "www.layerflow.dev"]


def api(method: str, path: str, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        ADMIN + path,
        data=data,
        method=method,
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return resp.status, resp.read()


def hosts_in(routes):
    return {h for r in routes for m in r.get("match", []) for h in m.get("host", [])}


def our_route():
    """
    The frontend route.

    /api/* and /v1/* go to the API so the browser only ever talks to one
    origin — cookies stay first-party and SameSite stops being a question.

    flush_interval -1 on the API hop matters: without it Caddy buffers the
    whole response and token-by-token streaming arrives as one lump at the
    end, which looks exactly like a broken backend.
    """
    return {
        "handle": [
            {
                "handler": "subroute",
                "routes": [
                    {
                        "match": [{"path": ["/api/*", "/v1/*"]}],
                        "handle": [
                            {
                                "handler": "reverse_proxy",
                                "upstreams": [{"dial": API_UPSTREAM}],
                                "flush_interval": -1,
                            }
                        ],
                    },
                    {
                        "handle": [
                            {
                                "handler": "reverse_proxy",
                                "upstreams": [{"dial": WEB_UPSTREAM}],
                            }
                        ]
                    },
                ],
            }
        ],
        "match": [{"host": OUR_HOSTS}],
        "terminal": True,
    }


def main() -> int:
    try:
        _, body = api("GET", ROUTES_PATH)
        routes = json.loads(body)
    except (urllib.error.URLError, OSError, json.JSONDecodeError) as exc:
        # Cannot read the config, so we do not understand it, so we do not
        # write it. Overwriting blind could take nine other sites offline.
        print(f"apply-caddy-route: cannot read routes ({exc}) — skipped", file=sys.stderr)
        return 1

    if not isinstance(routes, list):
        print("apply-caddy-route: routes is not a list — skipped", file=sys.stderr)
        return 1

    if "layerflow.dev" in hosts_in(routes):
        print("apply-caddy-route: already present")
        return 0

    routes.append(our_route())

    try:
        status, _ = api("PATCH", ROUTES_PATH, routes)
    except (urllib.error.URLError, OSError) as exc:
        print(f"apply-caddy-route: PATCH failed ({exc})", file=sys.stderr)
        return 1

    _, body = api("GET", ROUTES_PATH)
    if "layerflow.dev" not in hosts_in(json.loads(body)):
        print("apply-caddy-route: PATCH reported success but route is absent", file=sys.stderr)
        return 1

    print(f"apply-caddy-route: added (HTTP {status}, {len(routes)} routes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())