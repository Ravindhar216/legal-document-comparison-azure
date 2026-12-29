// Who is calling: a signed-in person of this tenant, through the SharePoint app (what they may do: access.js). App Service Authentication (infra/main.bicep)
// refuses everyone else before the code runs. The same checks are repeated here, so that a changed or switched-off
// Authentication setting never opens the backend.
import { createPublicKey, verify } from "node:crypto";
import { getConfig } from "./config.js";
import { UserError } from "./errors.js";

const SCOPE = "user_impersonation";
const SKEW_SEC = 300;
const KEYS_MAX_AGE = 12 * 3600_000;
const KEYS_MIN_AGE = 60_000; // an unknown key ID reads the keys again, at most once a minute
const LOGIN = "https://login.microsoftonline.com";

let keys = { byId: new Map(), readAt: 0 };

async function signingKey(kid, tenantId) {
  const age = Date.now() - keys.readAt;
  if (age > KEYS_MAX_AGE || (!keys.byId.has(kid) && age > KEYS_MIN_AGE)) {
    const res = await fetch(`${LOGIN}/${tenantId}/discovery/v2.0/keys`);
    if (!res.ok) throw new Error(`Microsoft's signing keys could not be read: ${res.status}`);
    const body = await res.json();
    keys = { byId: new Map((body.keys || []).filter((k) => k.kty === "RSA" && k.kid).map((k) => [k.kid, k])), readAt: Date.now() };
  }
  return keys.byId.get(kid);
}

const part = (s) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
const refuse = () => new UserError("Sign in with your work account to use this service.", 401);

export async function requireUser(request) {
  const c = getConfig();
  const [, token] = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/.exec(request.headers.get("authorization") || "") || [];
  if (!token) throw refuse();
  const [h, p, s] = token.split(".");
  let head, claims;
  try {
    head = part(h);
    claims = part(p);
  } catch {
    throw refuse();
  }
  if (head?.alg !== "RS256" || typeof head.kid !== "string" || !claims) throw refuse();
  const jwk = await signingKey(head.kid, c.tenantId);
  if (!jwk || !verify("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(s, "base64url"))) throw refuse();

  const now = Date.now() / 1000;
  if (!(Number(claims.exp) > now - SKEW_SEC) || Number(claims.nbf || 0) > now + SKEW_SEC) throw refuse();
  const low = (v) => String(v || "").toLowerCase();
  const issuers = [`${LOGIN}/${c.tenantId}/v2.0`, `https://sts.windows.net/${c.tenantId}/`];
  if (low(claims.tid) !== c.tenantId || !issuers.includes(low(claims.iss)) || ![c.clientId, `api://${c.clientId}`].includes(low(claims.aud))) throw refuse();
  // Only the SharePoint app, and only for a person: an application's own token has no scope.
  if (low(claims.azp || claims.appid) !== c.callerId || !String(claims.scp || "").split(" ").includes(SCOPE)) throw new UserError("Use this service from the Legal Document Comparison app in SharePoint.", 403);
  if (!claims.oid) throw refuse();
  return low(claims.oid);
}
