// Backend tests with made-up sign-in keys and a made-up AI service. No network, no Azure. Run: node --test test/
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";

const TENANT = "11111111-1111-1111-1111-111111111111", APP = "22222222-2222-2222-2222-222222222222", SP = "33333333-3333-3333-3333-333333333333";
const OWNER = "aaaaaaaa-0000-0000-0000-000000000001", ADMIN = "aaaaaaaa-0000-0000-0000-000000000002", USER = "aaaaaaaa-0000-0000-0000-000000000003", STRANGER = "aaaaaaaa-0000-0000-0000-000000000004";
const good = generateKeyPairSync("rsa", { modulusLength: 2048 }), other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const realFetch = globalThis.fetch;
let ai = () => ({}), aiStatus = 200, aiCalls = [], outside = [], keyReads = 0, stored, storageStatus = 0;

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url.startsWith("/identity")) return res.end(JSON.stringify({ access_token: "made-up", expires_on: Math.floor(Date.now() / 1000) + 3600 }));
    if (req.url === "/store/list.json") {
      if (storageStatus) { res.statusCode = storageStatus; return res.end("{}"); }
      if (req.method === "PUT") { stored = body; res.statusCode = 201; return res.end(); }
      res.statusCode = stored ? 200 : 404; return res.end(stored || "{}");
    }
    const sent = JSON.parse(body);
    aiCalls.push(sent);
    res.statusCode = aiStatus;
    res.end(JSON.stringify(aiStatus === 200 ? { choices: [{ finish_reason: "stop", message: { content: JSON.stringify(ai(sent)) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } : { error: { code: "x" } }));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
Object.assign(process.env, { ENTRA_TENANT_ID: TENANT, ENTRA_CLIENT_ID: APP, ENTRA_CALLER_ID: SP, AZURE_OPENAI_ENDPOINT: base, AZURE_OPENAI_DEPLOYMENT: "model-a", AZURE_OPENAI_COMPARE_DEPLOYMENT: "model-b", AZURE_OPENAI_API_VERSION: "x", IDENTITY_ENDPOINT: `${base}/identity`, IDENTITY_HEADER: "h", OWNER_USER_IDS: OWNER, ACCESS_LIST_URL: `${base}/store/list.json`, MAX_FILE_MB: "1" });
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
const { saveAccess } = await import("../src/lib/access.js");
test.after(() => server.close());

const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
const token = (over = {}, { key = good, head = { alg: "RS256", kid: "k1" } } = {}) => {
  const p = `${b(head)}.${b({ aud: APP, iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, tid: TENANT, oid: OWNER, azp: SP, scp: "user_impersonation", exp: now() + 3600, nbf: now() - 10, ...over })}`;
  return `${p}.${sign("RSA-SHA256", Buffer.from(p), key.privateKey).toString("base64url")}`;
};
const logs = [];
const context = { log: (m) => logs.push(m), error: (m) => logs.push(m) };
const call = async (work, body, auth = `Bearer ${token()}`, level = undefined) => {
  const r = await handle(work, level)(new Request("http://x/", { method: "POST", headers: auth ? { authorization: auth } : {}, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }), context);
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
    "other audience": `Bearer ${token({ aud: "https://graph.microsoft.com" })}`, "other tenant": `Bearer ${token({ tid: SP })}`, "no person ID": `Bearer ${token({ oid: undefined })}`, "other issuer": `Bearer ${token({ iss: "https://evil.example/" })}`,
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

test("compare: one harmless term never hides a harmful one for the other party", async () => {
  const text = "6. Termination\nThe Supplier may terminate this Agreement at any time without notice. The Customer may terminate by giving ninety (90) days' written notice.\n";
  const rule = { ...RULE, code: "TERM-02", title: "Termination", preferred: "Either party may terminate by giving thirty (30) days' written notice.", fallback: "Either party may terminate by giving written notice longer than thirty (30) days.", redLine: "Any change that gives the other party a shorter notice period than thirty (30) days." };
  const check = async (answer, over = {}, body = text) => {
    ai = () => ({ matchedClause: "C1", analysis: "90 days vs under 30 days: 90 < 30 is false, not met.", verdict: "within_fallback", quote: "The Customer may terminate by giving ninety (90) days' written notice", explanation: "The Customer has 90 days.", confidence: 0.97, ...answer });
    const r = await call(compare, { document: doc(body), standard: { ...STANDARD, rules: [{ ...rule, ...over }] }, ourRole: "Customer" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return { finding: r.body.findingsJson.findings[0], summary: r.body.summary };
  };
  const ours = { who: "us", statement: "The Customer may end the agreement with 90 days' notice", quote: "The Customer may terminate by giving ninety (90) days' written notice", test: "90 days vs under 30 days: 90 < 30 is false, not met.", result: "fallback" };
  const theirs = { who: "other_party", statement: "The Supplier may end the agreement at any time without notice", quote: "The Supplier may terminate this Agreement at any time without notice", test: "0 days vs under 30 days: 0 < 30, met.", result: "red_line" };

  // The AI tests both parties but still concludes too mildly: the worst term decides.
  for (const terms of [[ours, theirs], [theirs, ours]]) {
    const { finding: f, summary } = await check({ terms });
    assert.deepEqual([f.verdict, f.redLine, f.severity, f.needsReview, summary.redLinesCrossed], ["crosses_red_line", true, "high", true, 1]);
    assert.equal(f.proposed, theirs.quote);
    assert.match(f.description, /^The Supplier may end the agreement at any time without notice\. /);
    assert.equal(f.confidence, 0.97, "\"is false\" in the test of another term is no doubt about the red line");
  }
  // The AI is right by itself: nothing to add.
  const right = (await check({ terms: [ours, theirs], verdict: "crosses_red_line", quote: theirs.quote, explanation: "No notice." })).finding;
  assert.deepEqual([right.verdict, right.needsReview, right.description], ["crosses_red_line", false, "No notice."]);
  // The live mistake of 2026-12-30: the Supplier's right was not tested at all.
  for (const terms of [undefined, [], [ours]]) {
    const { finding: f } = await check({ terms });
    assert.deepEqual([f.verdict, f.severity, f.needsReview], ["unclear", "medium", true]);
    assert.match(f.reviewReasons.join(), /without notice/);
  }
  // Tested and harmless, or already allowed by the standard: the verdict stays.
  assert.equal((await check({ terms: [ours, { ...theirs, result: "fallback" }] })).finding.verdict, "within_fallback");
  assert.equal((await check({ terms: [ours] }, { fallback: "Either party may terminate without notice." })).finding.verdict, "within_fallback");
  // A stricter overall verdict is never softened, and a doubtful red line still goes to a person.
  assert.equal((await check({ terms: [ours], verdict: "outside_fallback" })).finding.verdict, "outside_fallback");
  const equal = (await check({ terms: [{ ...ours, test: "30 days vs under 30 days: 30 < 30 is false", result: "red_line" }], verdict: "crosses_red_line" })).finding;
  assert.deepEqual([equal.needsReview, equal.confidence], [true, 0.45]);
  // A quote that is not in the clause is reported, also when the term decided.
  assert.match((await check({ terms: [{ ...theirs, quote: "made-up words" }] })).finding.reviewReasons.join(), /word for word/);
  // The AI is asked for the terms.
  assert.ok(aiCalls.at(-1).response_format.json_schema.schema.required.includes("terms"));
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
  assert.deepEqual([ready.body.ready, ready.body.checks.length], [true, 4]);
  aiStatus = 401;
  const wait = await call(() => runSetupCheck());
  aiStatus = 200;
  assert.equal(wait.body.ready, false);
  assert.match(wait.body.checks[2].detail, /still giving/);
});

test("nothing outside Azure OpenAI and Microsoft's sign-in keys is called, and logs hold no document text or token", async () => {
  const broken = await call(async () => { throw new Error("inner detail"); });
  assert.deepEqual([broken.status, /inner detail/.test(broken.body.error)], [500, false]);
  assert.deepEqual(outside, []);
  assert.doesNotMatch(logs.join("\n"), /undisputed invoice|eyJ/);
});

const as = (oid) => `Bearer ${token({ oid })}`;
const save = async (q, log, person) => saveAccess(await readJson(q), person, log);

test("only the owner and the listed people reach the AI; the rest of the organization gets 403 and costs nothing", async () => {
  ai = () => ({ code: "A", title: "Pay", type: "Commercial", department: "Finance", risk: "medium", preferred: "a", fallback: "b", redLine: "c", keywords: [], confidence: 0.9 });
  const ask = (who) => call(process_, { document: doc(TEXT), contractType: "NDA", departments: ["Finance"], categories: ["Commercial"] }, as(who));
  aiCalls = [];
  for (const who of [ADMIN, USER, STRANGER]) assert.equal((await ask(who)).status, 403, "no list yet: closed");
  assert.equal(aiCalls.length, 0);
  assert.equal((await ask(OWNER)).status, 200);

  assert.equal((await call(save, { admins: [ADMIN], users: [USER] }, as(STRANGER), "admin")).status, 403, "a stranger cannot add themselves");
  assert.deepEqual((await call(save, { admins: [ADMIN], users: [USER.toUpperCase(), USER] }, as(OWNER), "admin")).body, { admins: 1, users: 1 });
  assert.equal((await ask(USER)).status, 200);
  assert.equal((await ask(ADMIN)).status, 200);
  assert.equal((await call(save, { admins: [USER], users: [] }, as(USER), "admin")).status, 403, "a user cannot become an administrator");
  assert.equal((await call(() => runSetupCheck(), undefined, as(USER), "admin")).status, 403, "the setup check uses the AI: administrators only");
  aiCalls = [];
  const no = await ask(STRANGER);
  assert.deepEqual([no.status, aiCalls.length], [403, 0]);
  assert.match(no.body.error, /administrator/);

  assert.equal((await call(save, { admins: [ADMIN], users: [] }, as(ADMIN), "admin")).status, 200, "an administrator updates the list");
  assert.equal((await ask(USER)).status, 403, "removed");
});

test("the list accepts object IDs only, and storage problems keep the door closed", async () => {
  for (const bad of [{}, { admins: "x", users: [] }, { admins: ["a@contoso.com"], users: [] }, { admins: [], users: [], owners: [] }, { admins: [], users: Array(20001).fill(USER) }])
    assert.equal((await call(save, bad, as(OWNER), "admin")).status, 400);
  await call(save, { admins: [ADMIN], users: [USER] }, as(OWNER), "admin");
  storageStatus = 403;
  aiCalls = [];
  assert.equal((await call(process_, { document: doc(TEXT), contractType: "NDA" }, as(USER))).status, 500);
  assert.equal(aiCalls.length, 0);
  assert.equal((await call(save, { admins: [ADMIN], users: [] }, as(OWNER), "admin")).status, 503);
  storageStatus = 0;
  assert.equal(outside.length, 0);
});
