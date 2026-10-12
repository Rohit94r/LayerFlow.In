# 04 — Reverse proxy and TLS

**Read this when:** you are changing a route, a certificate is not renewing, the
site returns 502 or a 404 on `/api/auth/*`, or someone has to understand why
LayerFlow's routing runs through an HTTP API on port 2019 instead of a config
file.

LayerFlow does not run nginx. It runs **Caddy**, it configures Caddy over its
**admin API** because `rohit` has no `sudo`, and it sends **everything to one
upstream**. Each of those is a decision with a reason, and each reason is written
in the repository.

---

## What a reverse proxy is, and why you need one

A **forward proxy** acts on behalf of the client. A **reverse proxy** acts on
behalf of a set of servers, sitting in front of them so clients never talk to
them directly.

Without one, every process that serves traffic has to solve the same problems
itself:

| Problem | Solving it per-service | Solving it once in a proxy |
|---|---|---|
| TLS | Every app needs a cert library and a renewal timer | One cert manager, one config |
| Which host did the client ask for? | Every app reads `Host` | The proxy routes on it |
| Static assets | Every app gzips | `encode` in one place |
| Security headers | Every app sets them | One `header` block |
| Slow clients | Every app times out | One timeout policy |

LayerFlow would need this for a **Next.js server, a Hono API, and a future
anything-else** — each with a different framework, a different config format, and
a different idea about what a timeout is. So it does not: the containers bind to
loopback and Caddy is the only door.

```text
without a proxy:                    with a proxy:

  Internet ──► lf-web                 Internet ──► Caddy ──► 127.0.0.1:3200 lf-web
          ──► lf-api                                        └──► 127.0.0.1:3100 lf-api
          ──► lf-worker  (TLS, headers,                       (containers unreachable
                        routing solved                         from the internet)
                        three times)
```

---

## TLS

**A certificate** is a signed statement binding a **hostname** to a **public
key**. The signature is what makes it trustworthy.

**A CA** — Certificate Authority — is an organisation whose entire job is to
sign statements about other people's hostnames. There are hundreds: Let's
Encrypt, DigiCert, GlobalSign. Your browser ships a list of the ones it trusts.

A **Let's Encrypt** certificate is what Caddy obtains here, and the chain that
makes it work has three links:

```text
your browser  ──trusts──▶  Let's Encrypt's root CA  ──signed──▶  an intermediate CA  ──signed──▶  layerflow.dev's certificate
```

### What HTTPS actually protects

| Property | Means | Without it |
|---|---|---|
| **Confidentiality** | Nobody between you and the server can read the traffic | `BETTER_AUTH_SECRET`, session cookies and customer API keys cross the network in plaintext |
| **Integrity** | Nobody can modify the traffic in flight | An attacker on the path rewrites the API response your page trusts |
| **Authentication** | You are talking to the server you think you are | A DNS or ARP attacker presents their own valid certificate |

The third is the one people forget. Encryption without authentication is a secure
channel to *the wrong person*.

### Symmetric encryption, in one paragraph

One key encrypts and decrypts. Fast — AES does gigabytes per second — but both
sides must hold the key, so it cannot be the first step over an open network.
TLS solves that with **asymmetric** (public-key) encryption: the server holds a
private key and publishes the matching public key in its certificate. The
certificate's signature, verified with the CA's key, proves the public key
really belongs to that domain.

### The handshake, plainly

1. **Client → "hello."** Which host, which TLS versions and cipher suites I
   support, plus a random value.
2. **Server → certificate + key exchange.** The client verifies the chain up to
   a CA it trusts, checks the hostname matches, the signature is valid, and it is
   not expired. **If any check fails, the client stops.** Then the two sides
   derive a shared symmetric session key.
3. **Client → "let's use that key."** Confirms the server is not a
   man-in-the-middle.
4. **Encrypted from here on.** AES, both directions, for the rest of the
   connection.

Steps 2 and 3 are why an expired certificate, or one served for the wrong
hostname, produces a browser warning rather than a silent downgrade. **HTTPS
does not become HTTP when TLS fails — it fails.**

---

## Why Caddy and not nginx

The decision is in the file, in the first ten lines:

```caddyfile
# infra/Caddyfile.layerflow
# Why Caddy and not nginx: Caddy obtains and renews TLS certificates on its
# own. On a shared box that is the difference between a five-minute setup and
# a certbot renewal that silently stops working.
```

Strip that down and the reason is **automatic certificate acquisition and
renewal**.

| | nginx + certbot | Caddy |
|---|---|---|
| Obtain a certificate | Install certbot, install a plugin, register, prove domain control, write a renewal timer | Just declare the hostname |
| Renew | A cron job you configured | Caddy does it, automatically, in the background, forever |
| Reload nginx after renewal | Hook you configured | Handled |
| If the renewal silently stops | **The site keeps serving. For 90 days. Then it breaks, at the worst possible moment, and nobody knows why** | The same failure is possible, but there is no separate mechanism that *can* silently stop |

That last row is the one that matters on a box you do not own. The renewal
mechanism is a separate moving part in the certbot setup — a cron, a plugin, a
hook script — and each one is a thing that can stop working while the website
looks perfectly fine. Caddy has one fewer thing to break.

Two more reasons that are real but secondary: **HTTP/2 and HTTP/3 by default**
(nginx treats HTTP/2 as a configuration exercise), and a **readable config
language** — the Caddyfile reads as sentences, which matters when the person
editing it cannot restart the server.

The counter-argument, stated fairly: nginx is more widely deployed and has far
more third-party documentation, and if you already have certbot working,
switching is not worth it. This repo is not switching — it inherited Caddy on a
box it does not own and made the best of it.

---

## The Caddyfile

Caddy's native config format. Three concepts:

| Concept | What it is | Here |
|---|---|---|
| **Site block** | `{ }` around a hostname and the directives that apply to it | `layerflow.dev { }` and `api.layerflow.dev { }` |
| **Directive** | A verb, one per line, in a fixed order Caddy sorts for you | `encode`, `handle`, `header`, `log`, `reverse_proxy` |
| **Matcher** | An extra condition attached to a directive | The `{ … }` block on `reverse_proxy`, which sets `flush_interval` |

The file is explicit that it is a fragment:

```caddyfile
# THIS FILE IS A SNIPPET. It must be merged into /etc/caddy/Caddyfile, which is
# root-owned. The `rohit` user has no sudo on this box, so applying it needs
# one command run by someone with root — see infra/README.md.
```

Two site blocks, not one, because two different upstreams:

```caddyfile
layerflow.dev {
	encode zstd gzip
	…
}

api.layerflow.dev {
	encode zstd gzip

	reverse_proxy 127.0.0.1:3100 {
		flush_interval -1
	}

	header {
		X-Content-Type-Options nosniff
		-Server
	}
}
```

`api.layerflow.dev` is much shorter because it has nothing to do: Next is not in
front of it, so there are no cookies to keep first-party and no `handle` block
needed. It is a direct dial to `lf-api`. `infra/README.md` calls it *"the
direct-access escape hatch"*, and notes it was already configured in the
root-owned Caddyfile before LayerFlow needed any of this — which is why
`api.layerflow.dev/health` has been the one reliable health signal through all
of it.

### `encode zstd gzip`

Compression, negotiated with the client. `zstd` first because it compresses
better at a comparable speed; `gzip` second for everything that asks for it.
Caddy compresses the **response** only, and will not compress an already-encoded
stream — so the SSE responses in Chapter 3 pass through untouched.

### `flush_interval -1` — the one that matters most here

```caddyfile
	# flush_interval -1: without it Caddy buffers the whole response and
	# token-by-token streaming arrives as one lump at the end, which looks
	# exactly like a broken backend.
	handle {
		reverse_proxy 127.0.0.1:3200 {
			flush_interval -1
		}
	}
```

By default a reverse proxy **buffers**: it reads the upstream response into its
own memory and forwards it when it has enough of it. That is excellent for a web
page and catastrophic for streaming.

LayerFlow's chat streams model output token by token over SSE. With buffering,
Caddy holds every token until the upstream response finishes, then sends the
whole conversation in one burst. From the browser's perspective:

- The text does not stream. It appears all at once.
- The connection shows no activity for the entire generation.
- If the generation takes 30 seconds, the user stares at an empty box for 30
  seconds and then gets everything.

That is not a visible error. There is no 500, no failed request, nothing in the
logs. **It looks exactly like a broken backend**, and it is the single most
misleading failure mode in this stack.

`flush_interval -1` means "write each chunk to the client as soon as you get it".
First byte out to first byte out becomes near-instant, which is the whole point
of SSE.

The same setting appears in the admin-API JSON route, where there is no Caddyfile
to set it in:

```python
# infra/apply-caddy-route.py
return {
    "handle": [
        {
            "handler": "reverse_proxy",
            "upstreams": [{"dial": WEB_UPSTREAM}],
            "flush_interval": -1,
        }
    ],
    "match": [{"host": OUR_HOSTS}],
    "terminal": True,
}
```

---

## The one routing rule

```caddyfile
	# The web app serves everything; /api/* is proxied so the browser only ever
	# talks to one origin. Cookies stay first-party and SameSite stops being a
	# cross-site question.
	# Everything goes to Next. Next owns Better Auth (/api/auth/*), the admin
	# analytics route and /api/lf-health, and proxies the rest of /api/* to the
	# shared Hono app in-process. Sending /api/* straight to the API container
	# 404s those three, and the sign-in page then tells users the backend is
	# down.
	handle {
		reverse_proxy 127.0.0.1:3200 {
			flush_interval -1
		}
	}
```

**One upstream. No path matcher. No `handle_path`, no `/api/*` route block.**

It looks tidier to write this, and it is wrong:

```caddyfile
# ❌ DO NOT DO THIS
@api path /api/*
handle @api {
    reverse_proxy 127.0.0.1:3100     # ← 404s three routes Next owns
}
handle {
    reverse_proxy 127.0.0.1:3200
}
```

Next owns three routes:

| Route | Why it stays in Next |
|---|---|
| `/api/auth/*` | Better Auth needs the same session context as the pages rendering the session |
| `/api/admin/analytics` | Server-side state the browser already has a session for |
| `/api/lf-health` | **The sign-in page polls it before offering sign-in** |

Everything else under `/api/*` is forwarded in-process to the shared Hono app by
`apps/web/app/api/[[...route]]/route.ts`.

So splitting `/api/*` to `lf-api` breaks exactly those three, and the third one
is catastrophic rather than merely broken: `/api/lf-health` is what the sign-in
page polls to decide whether the backend is up. A 404 there renders
**"Backend health check failed"** — and the backend is fine. The user is told
they cannot sign in. Every user, on a healthy system.

`apply-caddy-route.py`'s docstring says it more sharply:

> Splitting /api/* out to the API container looks tidier and breaks exactly those
> three routes, because they are served by Next and not by Hono. The browser only
> ever talks to one origin either way.

**What one origin buys.** Cookies stay first-party, so `SameSite` stops being a
cross-site question. `BETTER_AUTH_URL` and `WEB_URL` are the same string instead
of two that must match. There is no CORS preflight. And the failure mode
*"logged in on the page but every API call 401s"* — which `infra/README.md` calls
*"the single most common cause"* — becomes unrepresentable, because there is only
one place a session cookie can be set.

---

## Why the upstreams bind loopback only

```yaml
# infra/compose.vps.yml
ports:
  - "127.0.0.1:3200:3000"    # web
  - "127.0.0.1:3100:8787"    # api
```

```caddyfile
# ── WHY LOOPBACK BINDING IS THE POINT ──
#
# Both upstreams are bound to 127.0.0.1 in compose.vps.yml, so nothing reaches
# them except Caddy. If a proxy config is ever wrong, the failure is "the site
# is down", not "the site is up but unprotected". Fail closed.
```

Three layers, one idea: **Caddy is the only thing that can reach the app.**

Consider what happens if the proxy config is wrong. With loopback binding, Caddy
cannot find an upstream, and the site is **down** — an outage, which is visible,
paged on, and fixed. Without it, the app is reachable directly on port 3200 with
no TLS, no security headers, no certificate — and if someone later removes or
breaks the proxy route, nothing about the deployment *changes*, so nothing
alerts anyone. The site stays up, unprotected, for however long that takes
someone to notice.

One is a loud failure. The other is a silent one. LayerFlow picks the loud one.

**There is one place to check before changing a port:**

```bash
ss -tlnp | grep -E '3200|3100'
```

Because on this box, port 3000 belongs to somebody else.

---

## Security headers

```caddyfile
	header {
		X-Content-Type-Options nosniff
		Referrer-Policy strict-origin-when-cross-origin
		-Server
	}
```

| Header | Effect | Why |
|---|---|---|
| `X-Content-Type: nosniff` | The browser will not re-interpret a response as a different type | Stops a browser from executing a response the server labelled `text/plain` as JavaScript. Removes a whole class of content-type-confusion injection |
| `Referrer-Policy: strict-origin-when-cross-origin` | Full URL on same-origin requests; **origin only** on cross-origin; nothing when downgrading to HTTP | Stopped the page URL leaking to third parties. Matters here because URLs can carry identifiers |
| `-Server` | **Removes** the `Server` header | A free version fingerprint. Caddy writes the leading `-` to mean "unset this header" — it is not a header name |

`-Server` is the piece of Caddyfile syntax worth noticing: the leading hyphen is
an instruction, not part of the name.

**These are belt-and-braces.** `apps/web/next.config.mjs` sets the same headers
plus three more:

```javascript
const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-DNS-Prefetch-Control", value: "off" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];
```

So Next responses are already covered by the app. Caddy is the backstop for
anything that does not come from Next — and, more importantly, a backstop that
**cannot be removed by a config change inside the app**.

---

## HSTS, and why it is commented out

```caddyfile
	# HSTS. Only meaningful once TLS is confirmed working, which is why it is
	# not on the first line of the file — enable it after `caddy validate`
	# passes and the certificate actually issues.
	# header Strict-Transport-Security "max-age=31536000; includeSubDomains"
```

`Strict-Transport-Security: max-age=31536000` tells the browser: **for the next
year, only ever reach this host over HTTPS.** No exceptions, no interstitial, no
"click through to continue".

That is powerful, and the risk is entirely in the `max-age`. **HSTS cannot be
taken back by a browser.** There is no `max-age=0` that undoes it for a client
that has already stored the policy — the instruction is remembered and obeyed. If
the site is then broken over HTTPS (a certificate that fails to renew, a hostname
that stops matching, a proxy config mistake) the browser refuses to fall back. The
user gets a hard error, and no ordinary user can get past it.

### Why it is commented out here, specifically

Three concrete reasons, all about the state of this deployment:

1. **`www.layerflow.dev` still points at Vercel.** `infra/README.md` records the
   apex and `www` as *"currently 216.198.79.1 (Vercel)"* while
   `api.layerflow.dev` is *"already correct"*. Enabling HSTS with
   `includeSubDomains` would pin browsers to HTTPS for `layerflow.dev`,
   `www.layerflow.dev` **and every other subdomain** — including ones that do
   not work yet.
2. **The apex certificate has never actually issued from this box.**
   *"TLS cannot complete either: Caddy cannot obtain a certificate for a domain
   that does not resolve to it."* Turning on HSTS before a certificate has ever
   been proven to work is the exact sequence that produces a lockout.
3. **You cannot restart Caddy.** `rohit` has no sudo. A bad config does not get
   a quick revert — it waits for someone with root.

So the comment is not caution for its own sake. It is a sequencing requirement.

### The order to enable it in

```bash
# 1. Merge the Caddyfile, with HSTS still commented out
sudo cat infra/Caddyfile.layerflow >> /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl reload caddy

# 2. Prove TLS works from outside the box
curl -sI https://layerflow.dev | head -1          # HTTP/2 200
echo | openssl s_client -connect layerflow.dev:443 -servername layerflow.dev 2>/dev/null \
  | openssl x509 -noout -dates

# 3. Confirm DNS: apex AND www both resolve to 72.60.99.68

# 4. Only now: uncomment the header line, validate, reload

# 5. Once stable, add HSTS to apps/web/next.config.mjs too, so the app layer
#    sets it even without the proxy
```

Note step 5. The header currently lives only in the Caddyfile, and the Caddyfile
is a snippet on a box you do not own. The authoritative copy should live in
`next.config.mjs`, which you do control.

**Test with a short `max-age` first** — `max-age=300` for a day. If you survive a
day of real TLS, raise it. The cost of a long `max-age` you regret is measured in
months.

---

## Log rotation

```caddyfile
	log {
		output file /var/log/caddy/layerflow.log {
			roll_size 10MiB
			roll_keep 5
		}
	}
```

Without this, every request to `layerflow.dev` appends a line forever, and the
box eventually fills. `roll_size 10MiB` rotates at 10 MiB; `roll_keep 5` keeps
five old files. Worst case is about **60 MB**, which is bounded on a machine
where disk is shared.

`api.layerflow.dev` has **no `log` block** — it keeps Caddy's default logging
rather than writing another file to `/var/log/caddy/`. Worth knowing when you are
looking for a request log and find only one file.

To read them:

```bash
tail -f /var/log/caddy/layerflow.log
grep -E ' (4|5)[0-9]{2} ' /var/log/caddy/layerflow.log | tail -50
ls -lh /var/log/caddy/
```

---

## The admin API

This is the part that makes the deployment possible at all, so it is worth
understanding rather than just running.

### The constraint

```caddyfile
# infra/Caddyfile.layerflow
# THIS FILE IS A SNIPPET. It must be merged into /etc/caddy/Caddyfile, which is
# root-owned. The `rohit` user has no sudo on this box, so applying it needs
# one command run by someone with root.
```

```python
# infra/apply-caddy-route.py
Caddy is already on this box serving nine other people's sites plus
api.layerflow.dev. Its config file is root-owned and the `rohit` user has no
sudo, so the usual fix — append to /etc/caddy/Caddyfile — needs an
administrator who may not be available for days.

Caddy exposes an admin API on 127.0.0.1:2019, reachable by any local user.
POST/PATCH there reconfigures the RUNNING server immediately, with no root and
no restart. That is enough to route the frontend.
```

**Caddy exposes a control plane on `127.0.0.1:2019` that any local user can
reach.** That is what turns "we need an administrator" into "we need a script".

> On a multi-tenant box, that is a real exposure: anyone with a shell on the
> machine can read and rewrite every site's routing. Caddy mitigates it by
> binding loopback-only, and in many setups with per-user tokens. LayerFlow does
> not add authentication of its own — because it cannot: it would need to
> configure Caddy first.

### The critical property: runtime-only

```python
THE CAVEAT, STATED PLAINLY
--------------------------
This changes RUNTIME state only. Caddy rebuilds its config from
/etc/caddy/Caddyfile on restart, and this script's route is not in that file,
so **a Caddy restart discards it**.
```

This is the whole reason `infra/install-caddy-cron.sh` exists.

```text
  apply-caddy-route.py  ──PATCH──▶  Caddy runtime  ──▶  route works
        ▲                                │
        │                                ▼
        │                        Caddy restarts (host reboot, OOM kill,
        │                        systemctl restart, Caddy upgrade)
        │                                │
        │                                ▼
        └──cron, every 5 min────  rebuilt from /etc/caddy/Caddyfile
                                        └──▶ route GONE
```

```bash
# infra/install-caddy-cron.sh
# The route is applied through Caddy's admin API, which changes RUNTIME state
# only. A Caddy restart rebuilds the config from /etc/caddy/Caddyfile, which
# rohit cannot write, and the route disappears.
```

Two ways to close the gap, and the script names them in order of preference:

> **1.** Someone with root appends `infra/Caddyfile.layerflow` to the Caddyfile
> once. Permanent. Documented in `infra/README.md`.
>
> **2.** A cron entry runs this script periodically. It restores the route within
> the cron interval after any restart. Installed by
> `infra/install-caddy-cron.sh`.
>
> Option 2 is what makes this usable while waiting for option 1. It is a patch
> over a shared production box, not the way you would set this up on a server you
> own — on your own box, edit the Caddyfile and delete this.

The cron entry itself:

```bash
crontab -l 2>/dev/null | grep -v "$TAG" > /tmp/lf-crontab.$$ || true
cat >> /tmp/lf-crontab.$$ <<EOF
*/5 * * * * $TAG python3 $SCRIPT >> $HOME/lf-caddy-autofix.log 2>&1
EOF
crontab /tmp/lf-crontab.$$
rm -f /tmp/lf-crontab.$$
```

Three details: `grep -v "$TAG"` strips any previous entry first, because
**`crontab -` replaces the entire table** — doing it in one shot avoids leaving a
duplicate. The `TAG` marker is what makes that safe. And `$$` is the shell's PID,
so two simultaneous installs cannot clobber each other's staging file.

The script also **runs the Python once before installing the cron** — *"Run now so
we know it works, rather than discovering it doesn't at 3am"* — and fails early if
`python3` is missing or the admin API is unreachable, rather than installing a
cron job that errors silently every five minutes forever.

### How `apply-caddy-route.py` is safe

The safety argument is four points, and it is written down in the module
docstring:

```python
SAFETY
------
  - Read-modify-write of the whole routes array. Existing routes are copied
    through untouched; only ours is appended.
  - Idempotent: exits early if the route is already present, so running it on
    a timer cannot duplicate it.
  - Refuses to proceed if the routes array cannot be read, rather than
    replacing config it does not understand.
  - Does not touch TLS, other apps, or any other part of the config.
```

The third is the one that matters, because **Caddy's admin API accepts a full
replacement**. If the script read nothing and PATCHed `[our_route]`, it would
delete every other site's route on the box. So:

```python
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
        print("apply-caddy-route: already present")      # idempotent — the cron
        return 0                                         # cannot stack duplicates
    routes.append(our_route())
```

**Fail closed, again.** If it cannot read the config, it does not write it — the
same principle as the loopback binding, applied to a script that is about to be
run unattended every five minutes on a machine it does not own.

Then a **read-back verification** after the write, because a successful HTTP 200
is not proof the route works:

```python
    _, body = api("GET", ROUTES_PATH)
    if "layerflow.dev" not in hosts_in(json.loads(body)):
        print("apply-caddy-route: PATCH reported success but route is absent", file=sys.stderr)
        return 1
```

And note the hosts it claims:

```python
OUR_HOSTS = ["layerflow.dev", "www.layerflow.dev"]
```

Both the apex **and** `www`. When the DNS for `www` is eventually repointed, it
works without a second change.

### Running and inspecting it

```bash
python3 infra/apply-caddy-route.py     # idempotent; safe to re-run
bash infra/install-caddy-cron.sh
bash infra/install-caddy-cron.sh --remove   # undo, once root has merged the Caddyfile

crontab -l                                          # is the entry installed?
tail -20 ~/lf-caddy-autofix.log                     # what has it been doing?
curl -fsS http://127.0.0.1:2019/config/apps/http/servers/srv0/routes | head -c 400
```

**One documented inconsistency.** `infra/README.md` §2 still says the route is
*"`layerflow.dev` → `:3000`, with `/api/*` and `/v1/*` forwarded to the API on
`:3100`"*. That paragraph is **stale** — it predates the move to one origin.
`apply-caddy-route.py` sets `WEB_UPSTREAM = "localhost:3200"` with a single
upstream and no path split, and the script is the thing that actually runs. If
you are reasoning about behaviour, trust the script.

Also worth knowing: the Caddyfile dials `127.0.0.1:3200` while the script dials
`localhost:3200`. Equivalent in practice, but `localhost` can resolve to `::1`,
which is a different address — one that a service bound IPv4-only would not
answer on.

---

## Load balancing and caching (not used here)

Two capabilities every reverse proxy has. LayerFlow uses neither, and it is
worth knowing why.

**Load balancing** means a route pointing at several upstreams, spreading
requests:

```caddyfile
reverse_proxy 127.0.0.1:3200 10.0.0.5:3200 {
    lb_policy round_robin
}
```

LayerFlow has exactly one `lf-web`, so a second upstream would be a second copy
of the same app — on a **2-vCPU box shared with other people's services**. Two
copies would make memory pressure worse and CPU contention worse, in exchange for
redundancy on a machine that cannot host it. Caddy can do it the moment there is
a second box.

**Caching** means storing responses at the proxy so the origin never sees the
request. It is a good fit for immutable assets (`/_next/static/*` is
content-hashed and safe to cache for a year) and a terrible fit for a product
where every response is user-specific.

The dangerous default is a proxy that caches a dynamic HTML page and serves it to
the next user. On a single-user deployment that is merely wrong; on a product
with authentication it is **one user's dashboard shown to another**.

If you ever add caching here, the rule is: cache only paths that are
content-hashed or explicitly public, and never cache a response that varies by
`Authorization` or `Cookie`. The Next.js `Cache-Control` headers are the correct
place for that decision, not the proxy.

---

## A summary to remember

| | |
|---|---|
| **Caddy is the only door** | Containers bind loopback; Caddy terminates TLS and routes |
| **Why Caddy, not nginx** | *"the difference between a five-minute setup and a certbot renewal that silently stops working"* |
| **Automatic certs matter most on a shared box** | One fewer mechanism that can fail quietly for 90 days |
| **Two site blocks** | `layerflow.dev` → 3200. `api.layerflow.dev` → 3100 (direct-access escape hatch) |
| **`flush_interval -1`** | Without it, streaming buffers and arrives as one lump — *looks exactly like a broken backend* |
| **One upstream, NO path split** | Everything goes to Next. Splitting `/api/*` 404s `/api/auth/*`, `/api/admin/analytics`, `/api/lf-health` |
| **`/api/lf-health` is the worst one to break** | The sign-in page polls it. A 404 tells every user the backend is down |
| **One origin** | First-party cookies, one secret, no CORS, and *"logged in but every call 401s"* becomes unrepresentable |
| **Loopback-only binding = fail closed** | A bad proxy config means "site down", never "site up but unprotected" |
| **`nosniff`, `strict-origin-when-cross-origin`, `-Server`** | `-` is Caddy's syntax for *unset this header* |
| **HSTS is commented out on purpose** | `max-age=31536000` is remembered by browsers and **cannot be taken back** |
| **Enable HSTS last** | After `caddy validate`, after the cert issues, after DNS points at the box |
| **Log rotation bounds disk** | 10 MiB × 5. Unrotated access logs will fill a shared `/var` |
| **The admin API at `127.0.0.1:2019`** | No sudo needed, reconfigures the running server |
| **Admin-API changes are runtime-only** | **A restart discards them.** That is the entire reason the cron exists |
| **`install-caddy-cron.sh`** | `*/5 * * * *`, tagged, deduped, run-once-before-installing |
| **Delete the cron** | The moment root appends `Caddyfile.layerflow` to `/etc/caddy/Caddyfile` |
| **The script is safe because it refuses** | Cannot read the routes array → does not write it. Overwriting blind could take nine sites offline |
| **It verifies after writing** | A 200 from PATCH is not proof the route is there |
| **It claims apex *and* `www`** | `OUR_HOSTS = ["layerflow.dev", "www.layerflow.dev"]` |
| **`infra/README.md` §2 is stale** | It describes a path split that `apply-caddy-route.py` no longer does |
| **No load balancing** | One app, and a 2-vCPU box shared with others. Caddy can do it when there is a second box |
| **No proxy caching** | Every response is user-specific. Cache only content-hashed paths, never `Cookie`-varying ones |

---

**Next:** the rest of the chapter is not written yet. When it is, start with
`scripts/deploy-vps.sh` and `scripts/check-vps.sh` — they are the two commands
that actually run in production.

## Related

| | |
|---|---|
| [README.md](README.md) | The chapter index, the port map, and the four environment truths |
| [01-linux-and-processes.md](01-linux-and-processes.md) | Why loopback binding is a security boundary |
| [02-docker.md](02-docker.md) | The two images Caddy proxies to |
| [03-docker-compose.md](03-docker-compose.md) | The ports Caddy dials, and the two overrides that make them reachable |
| [../03-backend/README.md](../03-backend/README.md) | The Next-owns-the-API decision this routing exists to serve |
| [../03-backend/04-streaming-and-sse.md](../03-backend/04-streaming-and-sse.md) | Why `flush_interval -1` is not optional |
| [../../DEPLOYMENT.md](../../DEPLOYMENT.md) | The operations reference — §2.10 covers the Caddy admin API and the cron |
| [../../../infra/README.md](../../../infra/README.md) | The runbook: box access, DNS, secrets |
| [../../../infra/Caddyfile.layerflow](../../../infra/Caddyfile.layerflow) | The config being explained here |
