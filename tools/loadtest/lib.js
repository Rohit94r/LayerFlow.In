// Shared helpers for the LayerFlow k6 scenarios. See README.md.
import http from "k6/http";
import { fail, sleep } from "k6";

export const BASE = (__ENV.BASE_URL || "http://localhost:3000").replace(/\/$/, "");
export const MAILPIT = (__ENV.MAILPIT_URL || "http://localhost:8025").replace(/\/$/, "");
// The browser origin the app trusts (WEB_URL). Sent on every request so
// Better Auth's origin check passes even when BASE_URL is the Docker name.
export const ORIGIN = __ENV.ORIGIN || "http://localhost:3000";
export const MODEL = __ENV.MODEL || "kimi-k2";
export const VUS = Number(__ENV.VUS || 20);
export const DURATION = __ENV.DURATION || "2m";
// Distinct accounts created in setup(); VUs share them round-robin.
export const USERS = Number(__ENV.USERS || VUS);

export function params(extraHeaders = {}, tags = {}) {
  return {
    headers: { "Content-Type": "application/json", Origin: ORIGIN, ...extraHeaders },
    tags,
  };
}

// Production cookies are `Secure` (__Secure-better-auth.*). k6's jar will not
// send those over plain http, so the Cookie header is built by hand.
function cookieHeader(res) {
  return Object.entries(res.cookies)
    .map(([name, list]) => `${name}=${list[0].value}`)
    .join("; ");
}

// When email verification is enforced, the link lands in mailpit: open it.
function verifyViaMailpit(email) {
  for (let i = 0; i < 30; i++) {
    const search = http.get(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`, {
      tags: { name: "mailpit" },
    });
    const messages = search.status === 200 ? search.json("messages") || [] : [];
    if (messages.length > 0) {
      const msg = http.get(`${MAILPIT}/api/v1/message/${messages[0].ID}`, { tags: { name: "mailpit" } });
      const body = `${msg.json("Text") || ""} ${msg.json("HTML") || ""}`;
      const link = (body.match(/https?:\/\/[^\s"'<>]*verify[^\s"'<>]*/i) || [])[0];
      if (link) {
        http.get(link.replace(/&amp;/g, "&").replace(ORIGIN, BASE), { redirects: 5, tags: { name: "verify" } });
        return;
      }
    }
    sleep(0.5);
  }
  fail(`no verification email for ${email} in ${MAILPIT}`);
}

// Auth endpoints are throttled per IP on purpose (Better Auth: a few
// sign-ups per 10 s; LayerFlow: 20 auth calls/min). setup() just waits it out.
function authPost(path, payload, name) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const res = http.post(`${BASE}/api/auth/${path}`, JSON.stringify(payload), params({}, { name }));
    if (res.status !== 429) return res;
    sleep(Number(res.headers["X-Retry-After"] || res.headers["Retry-After"] || 5));
  }
  fail(`${path}: still rate limited after 40 attempts`);
}

/** Sign up (and verify, if required). Returns the Cookie header for the session. */
export function signUp(email, password = "k6-load-password-1") {
  let res = authPost("sign-up/email", { email, password, name: "k6" }, "signup");
  if (res.status !== 200) fail(`sign-up ${email}: ${res.status} ${res.body}`);
  let cookie = cookieHeader(res);
  if (!cookie.includes("session_token")) {
    verifyViaMailpit(email);
    res = authPost("sign-in/email", { email, password }, "signin");
    if (res.status !== 200) fail(`sign-in ${email}: ${res.status} ${res.body}`);
    cookie = cookieHeader(res);
  }
  return cookie;
}

/** Fresh accounts (default one per VU) so per-user limits and data stay separate. */
export function createUsers(n = USERS, { withApiKey = false } = {}) {
  const stamp = Date.now();
  const users = [];
  for (let i = 0; i < n; i++) {
    const cookie = signUp(`k6-${stamp}-${i}@e2e.local`);
    const user = { cookie };
    if (withApiKey) {
      const res = http.post(`${BASE}/api/keys`, JSON.stringify({ name: `k6-${i}` }), params({ Cookie: cookie }));
      if (res.status !== 201 && res.status !== 200) fail(`api key: ${res.status} ${res.body}`);
      user.apiKey = res.json("secret");
    }
    users.push(user);
  }
  return users;
}

export function userFor(data) {
  return data.users[(__VU - 1) % data.users.length];
}
