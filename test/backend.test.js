// Backend tests with made-up sign-in keys and a made-up AI service. No network, no Azure. Run: node --test test/
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";

const TENANT = "11111111-1111-1111-1111-111111111111", APP = "22222222-2222-2222-2222-222222222222", SP = "33333333-3333-3333-3333-333333333333";
const good = generateKeyPairSync("rsa", { modulusLength: 2048 }), other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const realFetch = globalThis.fetch;
let ai = () => ({}), aiStatus = 200, aiCalls = [], outside = [], keyReads = 0;

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url.startsWith("/identity")) return res.end(JSON.stringify({ access_token: "made-up", expires_on: Math.floor(Date.now() / 1000) + 3600 }));
    const sent = JSON.parse(body);
    aiCalls.push(sent);
    res.statusCode = aiStatus;
    res.end(JSON.stringify(aiStatus === 200 ? { choices: [{ finish_reason: "stop", message: { content: JSON.stringify(ai(sent)) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } : { error: { code: "x" } }));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
Object.assign(process.env, { ENTRA_TENANT_ID: TENANT, ENTRA_CLIENT_ID: APP, ENTRA_CALLER_ID: SP, AZURE_OPENAI_ENDPOINT: base, AZURE_OPENAI_DEPLOYMENT: "model-a", AZURE_OPENAI_COMPARE_DEPLOYMENT: "model-b", AZURE_OPENAI_API_VERSION: "x", IDENTITY_ENDPOINT: `${base}/identity`, IDENTITY_HEADER: "h", MAX_FILE_MB: "1" });
globalThis.fetch = async (url, init) => {
  if (String(url) === `https://login.microsoftonline.com/${TENANT}/discovery/v2.0/keys`) { keyReads++; return new Response(JSON.stringify({ keys: [{ ...good.publicKey.export({ format: "jwk" }), kid: "k1" }] })); }
  if (!String(url).startsWith(base)) { outside.push(String(url)); throw new Error("blocked"); }
  return realFetch(url, init);
};
const { handle } = await import("../src/functions/api.js");
const { readJson } = await import("../src/lib/request.js");
const { processDocument } = await import("../src/lib/pipeline.js");
const { compareDocument } = await import("../src/lib/compare.js");
const { runSetupCheck } = await import("../src/lib/setup.js");
test.after(() => server.close());

const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
const token = (over = {}, { key = good, head = { alg: "RS256", kid: "k1" } } = {}) => {
  const p = `${b(head)}.${b({ aud: APP, iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, tid: TENANT, azp: SP, scp: "user_impersonation", exp: now() + 3600, nbf: now() - 10, ...over })}`;
  return `${p}.${sign("RSA-SHA256", Buffer.from(p), key.privateKey).toString("base64url")}`;
};
const logs = [];
const context = { log: (m) => logs.push(m), error: (m) => logs.push(m) };
const call = async (work, body, auth = `Bearer ${token()}`) => {
  const r = await handle(work)(new Request("http://x/", { method: "POST", headers: auth ? { authorization: auth } : {}, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }), context);
  return { status: r.status, body: JSON.parse(r.body) };
};
const process_ = async (q, log) => processDocument(await readJson(q), log);
const compare = async (q, log) => compareDocument(await readJson(q), log);
const doc = (text, fileName = "sample.txt") => ({ fileName, contentBase64: Buffer.from(text).toString("base64") });
const TEXT = "1. Payment\nThe Customer pays each undisputed invoice within 45 days of receipt.\n\n2. Liability\nThe liability of the Supplier is limited to 100 percent of the annual fees paid.\n";
const RULE = { code: "COM-01", title: "Payment", category: "Commercial", risk: "high", preferred: "45 days", fallback: "30 days", redLine: "under 20 days", signOffTeams: ["Finance"], order: 1 };
const STANDARD = { standardId: 4, title: "Vendor MSA", version: "v4", contractType: "Master services", rules: [RULE] };

test("authorization: only a signed-in person of this tenant, through SharePoint", async () => {
  const ok = async () => ({ fine: true });
  assert.equal((await call(ok)).status, 200);
  assert.equal((await call(ok, undefined, `Bearer ${token({ iss: `https://sts.windows.net/${TENANT}/`, aud: `api://${APP}`, azp: undefined, appid: SP })}`)).status, 200, "version 1 token");
  const refused = {
    "no token": null, "function key text": "made-up-key", "not a token": "Bearer a.b.c",
    "other signer": `Bearer ${token({}, { key: other })}`, "unknown key": `Bearer ${token({}, { head: { alg: "RS256", kid: "k9" } })}`,
    "no signature": `Bearer ${b({ alg: "none", kid: "k1" })}.${token().split(".")[1]}.x`, "HS256": `Bearer ${token({}, { head: { alg: "HS256", kid: "k1" } })}`,
    "expired": `Bearer ${token({ exp: now() - 1000 })}`, "no expiry": `Bearer ${token({ exp: undefined })}`, "not valid yet": `Bearer ${token({ nbf: now() + 1000 })}`,
    "other audience": `Bearer ${token({ aud: "https://graph.microsoft.com" })}`, "other tenant": `Bearer ${token({ tid: SP })}`, "other issuer": `Bearer ${token({ iss: "https://evil.example/" })}`,
  };
  for (const [name, auth] of Object.entries(refused)) assert.equal((await call(ok, undefined, auth)).status, 401, name);
  assert.equal((await call(ok, undefined, `Bearer ${token({ azp: APP })}`)).status, 403, "another application");
  assert.equal((await call(ok, undefined, `Bearer ${token({ scp: undefined, roles: ["x"] })}`)).status, 403, "an application without a person");
  assert.equal(keyReads, 1, "unknown key IDs cannot make the backend read the keys again and again");
  let ran = false;
  await call(async () => { ran = true; }, undefined, null);
  assert.equal(ran, false);
});

test("process: drafts from the sent document and returns the clauses only", async () => {
  aiCalls = [];
  ai = () => ({ skip: false, title: "Payment terms", category: "Commercial", department: "Finance", risk: "medium", preferred: "Pays within 45 days", fallback: "Longer", redLine: "Refuses to pay", keywords: ["invoice"], confidence: 0.9 });
  const r = await call(process_, { document: doc(TEXT), contractType: "Master services", ourRole: "Customer", departments: ["Legal", "Finance"], categories: ["Commercial", "Liability"] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.clauses.length, 2);
  assert.equal(r.body.clauses[0].department, "Finance");
  assert.equal(r.body.standard, undefined, "the app saves the standard");
  assert.equal(r.body.document.documentStored, false);
  assert.deepEqual(JSON.parse(aiCalls[0].messages[1].content).allowedDepartments, ["Legal", "Finance"]);
});

test("compare: checks the sent document against the sent rules", async () => {
  ai = () => ({ matchedClause: "C1", analysis: "45 days vs 45 days", verdict: "crosses_red_line", quote: "within 45 days of receipt", explanation: "They pay late.", confidence: 0.9 });
  const r = await call(compare, { document: doc(TEXT), standard: STANDARD, ourRole: "Supplier" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const f = r.body.findingsJson.findings[0];
  assert.deepEqual([f.severity, f.redLine, f.ruleCode, f.routedTeam, f.categoryKey], ["high", true, "COM-01", "Finance", undefined]);
  assert.equal(r.body.standard.version, "v4");
});

test("bad requests get a plain message and never reach the AI", async () => {
  aiCalls = [];
  const cases = [
    [process_, {}, 400], [process_, "{", 400], [process_, { document: doc(TEXT) }, 400], [process_, { documentUrl: "https://x", contractType: "NDA" }, 400],
    [process_, { document: { fileName: "../a.txt", contentBase64: "YQ==" }, contractType: "NDA" }, 400], [process_, { document: { fileName: "a.txt", contentBase64: "not base64!" }, contractType: "NDA" }, 400],
    [process_, { document: doc("x".repeat(1_100_000)), contractType: "NDA" }, 413], [process_, { document: doc("x", "a.exe"), contractType: "NDA" }, 415], [process_, { document: doc("short"), contractType: "NDA" }, 422],
    [process_, "x".repeat(4_000_000), 413],
    [compare, {}, 400], [compare, { document: doc(TEXT) }, 400], [compare, { document: doc(TEXT), standard: { ...STANDARD, rules: [] } }, 400], [compare, { document: doc(TEXT), standard: { ...STANDARD, rules: Array(301).fill(RULE) } }, 400],
    [compare, { document: doc(TEXT), standard: { ...STANDARD, rules: [{ ...RULE, preferred: 5 }] } }, 400],
  ];
  for (const [work, body, status] of cases) {
    const r = await call(work, body);
    assert.equal(r.status, status, JSON.stringify(body).slice(0, 90) + JSON.stringify(r.body));
    assert.equal(typeof r.body.error, "string");
  }
  assert.equal(aiCalls.length, 0);
});

test("setup check: ready only when both models answer; waiting for Azure is said plainly", async () => {
  ai = () => ({ ok: true });
  const ready = await call(() => runSetupCheck());
  assert.deepEqual([ready.body.ready, ready.body.checks.length], [true, 3]);
  aiStatus = 401;
  const wait = await call(() => runSetupCheck());
  aiStatus = 200;
  assert.equal(wait.body.ready, false);
  assert.match(wait.body.checks[1].detail, /still giving/);
});

test("nothing outside Azure OpenAI and Microsoft's sign-in keys is called, and logs hold no document text or token", async () => {
  const broken = await call(async () => { throw new Error("inner detail"); });
  assert.deepEqual([broken.status, /inner detail/.test(broken.body.error)], [500, false]);
  assert.deepEqual(outside, []);
  assert.doesNotMatch(logs.join("\n"), /undisputed invoice|eyJ/);
});
