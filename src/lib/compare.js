// Part B: the other party's draft and the rules of a published standard in, findings out. Held in memory only; the app
// saves the result and assigns each finding to a review team.
import { createHash, randomUUID } from "node:crypto";
import { getConfig } from "./config.js";
import { UserError } from "./errors.js";
import { onlyFields, readDocument, textField, textList } from "./request.js";
import { extractBlocks } from "./extract.js";
import { splitClauses } from "./split.js";
import { chatJson } from "./ai.js";

const PROMPT_VERSION = "compare-2";
// gpt-4.1-mini Global Standard list prices per 1M tokens (override with settings if they change).
const PRICE_IN = Number(process.env.COMPARE_PRICE_INPUT_PER_M || 0.4);
const PRICE_OUT = Number(process.env.COMPARE_PRICE_OUTPUT_PER_M || 1.6);
const CANDIDATES = 3;

export const VERDICTS = ["meets_preferred", "within_fallback", "outside_fallback", "crosses_red_line", "missing", "unclear"];

const SYSTEM_PROMPT = `You check the other party's contract draft against ONE rule from our contract standard.
You receive the rule (preferred, fallback and red-line positions) and up to ${CANDIDATES} candidate clauses from their draft, each with an id.

Rules
1. "matchedClause": the id of the candidate that covers the same topic as the rule. If none covers it, use "none" and set verdict "missing".
2. "terms": split their clause into its separate terms BEFORE judging it. A right, duty, limit or period of one party is its own term: when the parties are treated differently, list one term for each party, never one for both. For each term give:
   "who": whose right, duty or limit it is: "us", "other_party" or "both". "ourRole" says which party we are; if empty, infer it from the rule.
   "statement": one plain-English sentence naming the party and what the clause gives or asks of it.
   "quote": the exact words of this term (at most 40 words), copied character for character.
   "test": compare it with the rule. For each figure write "value vs limit", for example "20 days vs under 60 days: 20 < 60, met" or "3% vs above 3%: 3 > 3 is false, not met".
      A value EQUAL to an "under", "below", "less than", "above", "over" or "more than" limit does NOT meet it. "Without notice", "immediately" and "at any time" mean a notice period of 0 days. "Unlimited" or "no cap" is above every limit.
   "result", judged from OUR side: "red_line" when it meets the red-line description; "worse_than_fallback"; "fallback" when worse for us than preferred but no worse than the fallback; "preferred" when it is as good for us as the preferred position or better.
      A right that the other party gains, or that we lose, compared with the preferred position is never "preferred".
   List at most 8 terms.
3. "verdict": the result of the WORST term. One good or harmless term never makes up for a bad one.
   crosses_red_line: any term is "red_line". meets_preferred: every term is "preferred". within_fallback and outside_fallback: the worst term is "fallback" or "worse_than_fallback".
   missing: no candidate covers the rule's topic (leave "terms" empty).
   unclear: a candidate covers the topic but the text is too vague or incomplete to judge.
   "analysis": at most 60 words on why the worst term decides the verdict.
4. Compare figures carefully (days, months, percentages, amounts, notice periods). Words and digits mean the same ("fifteen (15) days" = 15 days).
   If the clause states the same term more than once with different values (for example two different payment periods), judge by the value that is WORST for us, quote that sentence, say in the explanation that the clause contains conflicting terms, and set confidence below 0.6.
5. Never mention candidate ids (C1, C2, ...) in any text; name the clause by its heading.
6. "quote": copy the exact words (at most 40 words) from the matched clause that decide the verdict. Copy them character for character. Empty when the verdict is missing.
7. "explanation": one plain-English sentence saying what their clause says and how it compares with our standard. Only use figures that appear in the clause or the rule.
8. "confidence": 0 to 1. Use below 0.6 when the match or the verdict is uncertain.
9. Use only the text given.`;

// What one term means for the whole clause, and which verdict is worse.
const TERM_VERDICT = { preferred: "meets_preferred", fallback: "within_fallback", worse_than_fallback: "outside_fallback", red_line: "crosses_red_line" };
const RANK = { meets_preferred: 0, within_fallback: 1, outside_fallback: 2, crosses_red_line: 3 };

function schema(candidateIds) {
  return {
    name: "rule_check",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["matchedClause", "terms", "analysis", "verdict", "quote", "explanation", "confidence"],
      properties: {
        matchedClause: { type: "string", enum: ["none", ...candidateIds] },
        terms: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["who", "statement", "quote", "test", "result"],
            properties: {
              who: { type: "string", enum: ["us", "other_party", "both"] },
              statement: { type: "string" },
              quote: { type: "string" },
              test: { type: "string" },
              result: { type: "string", enum: Object.keys(TERM_VERDICT) },
            },
          },
        },
        analysis: { type: "string" },
        verdict: { type: "string", enum: VERDICTS },
        quote: { type: "string" },
        explanation: { type: "string" },
        confidence: { type: "number" },
      },
    },
  };
}

const MAX_RULES = 300;

function readRule(r, i) {
  if (!r || typeof r !== "object") throw new UserError("standard.rules is not valid.");
  const f = (name, max, required) => textField(r[name], `standard.rules[${i}].${name}`, max, required);
  const risk = f("risk", 20).toLowerCase();
  return {
    code: f("code", 60), title: f("title", 300, true), category: f("category", 120),
    risk: ["low", "medium", "high", "critical"].includes(risk) ? risk : "medium",
    preferred: f("preferred", 8000), fallback: f("fallback", 8000), redLine: f("redLine", 8000),
    signOffTeams: textList(r.signOffTeams, "signOffTeams", 20, 120), order: Number.isFinite(r.order) ? r.order : 99,
  };
}

export function validateCompareRequest(body) {
  onlyFields(body, ["document", "standard", "ourRole"]);
  const document = readDocument(body.document);
  const s = body.standard;
  if (!s || typeof s !== "object") throw new UserError("standard is required.");
  if (!Number.isInteger(s.standardId) || s.standardId <= 0) throw new UserError("standard.standardId must be a positive whole number.");
  if (!Array.isArray(s.rules) || !s.rules.length || s.rules.length > MAX_RULES) throw new UserError(`standard.rules must hold 1 to ${MAX_RULES} rules.`);
  return {
    document,
    standard: { standardId: s.standardId, title: textField(s.title, "standard.title", 300, true), version: textField(s.version, "standard.version", 60), contractType: textField(s.contractType, "standard.contractType", 120), rules: s.rules.map(readRule) },
    ourRole: textField(body.ourRole, "ourRole", 40),
  };
}

// ---------- matching: which of their clauses could cover a rule ----------
const STOP = new Set("the and for with that this shall will may any all its not are from such other under than into each upon only per our their party parties agreement days".split(" "));
const words = (t) => (t || "").toLowerCase().match(/[a-z]{3,}/g)?.filter((w) => !STOP.has(w)) || [];

function candidatesFor(rule, clauses) {
  const ruleWords = new Map();
  for (const w of words(`${rule.preferred} ${rule.fallback} ${rule.redLine}`)) ruleWords.set(w, 1);
  for (const w of words(rule.title)) ruleWords.set(w, 3);
  return clauses
    .map((c) => {
      const head = new Set(words(c.heading));
      const body = new Set(words(c.text));
      let score = 0;
      for (const [w, weight] of ruleWords) score += head.has(w) ? weight * 2 : body.has(w) ? weight : 0;
      return { c, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, CANDIDATES)
    .map((x) => x.c);
}

// ---------- checks on the AI answer ----------
const norm = (t) =>
  (t || "")
    .toLowerCase()
    .replace(/[‘’“”]/g, "'")
    .replace(/["']/g, "'")
    .replace(/\s+/g, " ")
    .trim();

const NO_NOTICE = /\bwithout\s+(?:(?:any|prior|further|advance|written)\s+)*notice\b|\bno\s+(?:(?:prior|further|advance|written)\s+)*notice\b/i;
const sentence = (t) => (/[.!?]$/.test(t) ? t : `${t}.`);

function checkVerdict(given, byId, rule) {
  const reasons = [];
  let answer = given;
  let { verdict, matchedClause } = answer;
  const terms = (Array.isArray(answer.terms) ? answer.terms : []).filter((t) => t && TERM_VERDICT[t.result]);
  const worst = terms.reduce((w, t) => (!w || RANK[TERM_VERDICT[t.result]] > RANK[TERM_VERDICT[w.result]] ? t : w), null);
  // One harmless term must not hide a harmful one: the worst term decides, whatever the AI concluded overall.
  if (worst && verdict in RANK && RANK[TERM_VERDICT[worst.result]] > RANK[verdict]) {
    verdict = TERM_VERDICT[worst.result];
    answer = { ...answer, quote: worst.quote, analysis: `${sentence(worst.statement.trim())} ${worst.test}`.trim(), explanation: `${sentence(worst.statement.trim())} ${DESCRIPTION[verdict]}` };
    reasons.push("The AI's overall verdict was milder than its own test of one term; the stricter result is shown");
  }
  let confidence = Math.max(0, Math.min(1, Number(answer.confidence) || 0));
  const clause = byId.get(matchedClause) || null;
  if (verdict !== "missing" && !clause) {
    verdict = "unclear";
    reasons.push("The AI gave a verdict without naming a matching clause");
  }
  if (verdict === "missing" && clause) matchedClause = "none";
  // Ending or changing something without notice is a serious one-sided right: it may not pass unless it was tested.
  if (clause && RANK[verdict] < RANK.outside_fallback && NO_NOTICE.test(clause.text) && !NO_NOTICE.test(`${rule.preferred} ${rule.fallback}`) && !terms.some((t) => NO_NOTICE.test(`${t.statement} ${t.quote}`))) {
    verdict = "unclear";
    reasons.push("The clause lets a party act without notice, and the AI did not test that");
  }
  if (clause && verdict !== "missing") {
    if (!answer.quote.trim()) reasons.push("The AI gave no quote from the clause");
    else if (!norm(clause.text).includes(norm(answer.quote)) && !norm(clause.heading).includes(norm(answer.quote))) {
      reasons.push("The AI's quote does not appear word for word in the clause");
      confidence = Math.min(confidence, 0.45);
    }
  }
  // Small models sometimes call a value EQUAL to an "above/under" limit a red line. Their reasoning
  // usually shows it ("1.5 = 1.5", "is false", "does not meet"), so send those cases to a person.
  const doubtful = /\bno red[- ]line\b|\bis false\b|\bdoes not meet\b|\bnot (above|under|below|over|more than|less than)\b|(\d+(?:\.\d+)?)\s*=\s*\2(?!\d)/i;
  // With terms, only the tests of the red-line terms count: another term may rightly say "is false".
  const redTerms = terms.filter((t) => t.result === "red_line");
  const redTests = redTerms.length ? redTerms.map((t) => t.test || "") : [answer.analysis || ""];
  if (verdict === "crosses_red_line" && redTests.every((t) => doubtful.test(t))) {
    reasons.push("The AI's reasoning suggests a limit may not be crossed (a value equals the limit); please confirm the red line");
    confidence = Math.min(confidence, 0.45);
  }
  if (confidence < 0.6) reasons.push("AI confidence below 0.6");
  return { verdict, clause: verdict === "missing" ? null : clause, confidence, reasons, answer };
}

// ---------- findings in the existing app's LDC_FindingsJson format ----------
const SEVERITY = (verdict, risk) =>
  ({ crosses_red_line: risk, missing: risk, outside_fallback: risk === "low" ? "low" : "medium", unclear: "medium", within_fallback: "low" })[verdict];
const TITLE = { crosses_red_line: "red line crossed", outside_fallback: "outside fallback", within_fallback: "within fallback", missing: "clause missing", unclear: "needs a closer look" };
const DESCRIPTION = {
  crosses_red_line: "Their wording crosses our red line for this clause.",
  outside_fallback: "Their wording is worse for us than our fallback position.",
  within_fallback: "Their wording is acceptable under our fallback position.",
  missing: "Their draft has no clause covering this rule.",
  unclear: "A clause covers this topic, but it could not be judged with confidence.",
};

function toFinding(n, rule, check, answer) {
  const why = check.verdict === "crosses_red_line" ? `Red line: ${rule.redLine}` : check.verdict === "within_fallback" ? `Fallback: ${rule.fallback}` : `The contract standard requires: ${rule.preferred}`;
  return {
    id: `F${n}`,
    clause: check.clause ? `§${check.clause.sectionRef || check.clause.heading || "?"}` : "—",
    target: check.clause?.sectionRef || "",
    title: `${rule.title}: ${TITLE[check.verdict]}`,
    severity: SEVERITY(check.verdict, rule.risk || "medium"),
    ruleCode: rule.code,
    category: rule.category,
    redLine: check.verdict === "crosses_red_line",
    confidence: Math.round(check.confidence * 100) / 100,
    proposed: check.clause ? answer.quote.trim() : "",
    required: rule.preferred,
    description: answer.explanation?.trim() || DESCRIPTION[check.verdict],
    aiReasoning: answer.analysis?.trim() || "",
    why,
    routedTeam: rule.signOffTeams[0] || "",
    routeNote: "",
    verdict: check.verdict,
    needsReview: check.reasons.length > 0,
    reviewReasons: check.reasons,
    activity: [],
  };
}

function summaryText(standard, findings, notInStandard) {
  const material = findings.filter((f) => f.verdict !== "within_fallback");
  if (!material.length) return `No material findings against ${`${standard.title} ${standard.version}`.trim()}.${notInStandard.length ? ` ${notInStandard.length} clause(s) are not covered by the standard.` : ""}`;
  const count = (s) => material.filter((f) => f.severity === s).length;
  const red = findings.filter((f) => f.redLine).map((f) => f.title.split(":")[0]);
  const top = [...material].sort((a, b) => "hml".indexOf(a.severity[0]) - "hml".indexOf(b.severity[0]))[0];
  return [
    `${material.length} material finding(s) against ${`${standard.title} ${standard.version}`.trim()}: ${count("high")} high, ${count("medium")} medium, ${count("low")} low.`,
    red.length ? `Red lines crossed: ${red.join(", ")}.` : "No red lines crossed.",
    `Top risk: ${top.title}.`,
    notInStandard.length ? `${notInStandard.length} clause(s) are not covered by the standard.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

// Same formula and bands as the existing SPFx app, so scores match its Analysis panel and approval thresholds.
const SEVERITY_WEIGHT = { critical: 30, high: 20, medium: 10, low: 4 };
function riskOf(findings) {
  const points = findings.reduce((s, f) => s + (SEVERITY_WEIGHT[f.severity] || 0) + (f.redLine ? 10 : 0), 0);
  const riskScore = Math.round(100 * (1 - Math.exp(-points / 70)));
  const riskLevel = riskScore >= 85 ? "Critical" : riskScore >= 65 ? "High" : riskScore >= 40 ? "Medium" : "Low";
  return { riskScore, riskLevel };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx], idx);
      }
    }),
  );
  return out;
}

export async function compareDocument(input, log = () => {}) {
  const cfg = getConfig();
  const { document: doc, standard, ourRole } = validateCompareRequest(input);
  const started = Date.now();
  const runId = `CMP-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 8)}`;

  const contentHash = "sha256:" + createHash("sha256").update(doc.buffer).digest("hex");
  const { type, blocks, pages } = await extractBlocks(doc.fileName, doc.buffer);
  doc.buffer = null; // drop the file as soon as the text is out
  const split = splitClauses(blocks);
  if (!split.clauses.length) throw new UserError("No clauses were found in this document.", 422);
  const clauses = split.clauses.map((c, i) => ({ ...c, id: `C${i + 1}` }));
  log(`Found ${clauses.length} clauses; checking ${standard.rules.length} rules`);

  const usage = { input: 0, output: 0, calls: 0 };
  const byId = new Map(clauses.map((c) => [c.id, c]));
  const rules = [...standard.rules].sort((a, b) => (a.order ?? 99) - (b.order ?? 99));

  const checks = await mapLimit(rules, cfg.aiConcurrency, async (rule) => {
    const cands = candidatesFor(rule, clauses);
    let ai;
    try {
      ai = await chatJson(
        SYSTEM_PROMPT,
        {
          ourRole,
          contractType: standard.contractType,
          rule: { title: rule.title, preferred: rule.preferred, fallback: rule.fallback, redLine: rule.redLine },
          candidates: cands.map((c) => ({ id: c.id, heading: c.heading, text: c.text })),
        },
        schema(cands.map((c) => c.id)),
        1400,
        cfg.compareDeployment,
      );
    } catch (e) {
      log(`AI call failed for rule ${rule.code}: ${e.message}`);
      ai = { answer: null, usage: { input: 0, output: 0 }, error: "the AI service did not respond" };
    }
    usage.calls++;
    usage.input += ai.usage.input;
    usage.output += ai.usage.output;
    if (!ai.answer) {
      const best = cands[0] || null;
      return { rule, answer: { quote: "", explanation: "", analysis: "" }, check: { verdict: best ? "unclear" : "missing", clause: best, confidence: 0, reasons: [`No AI verdict: ${ai.error}`] } };
    }
    const check = checkVerdict(ai.answer, byId, rule);
    return { rule, answer: check.answer, check };
  });

  let n = 0;
  const findings = [];
  for (const { rule, answer, check } of checks) {
    if (check.verdict === "meets_preferred" && !check.reasons.length) continue;
    findings.push(toFinding(++n, rule, check, answer));
  }

  const used = new Set(checks.map((x) => x.check.clause?.id).filter(Boolean));
  const numbered = clauses.some((c) => c.sectionRef);
  const notInStandard = clauses
    .filter((c) => !used.has(c.id) && (!numbered || c.sectionRef)) // in a numbered document, unnumbered blocks are titles or notes
    .map((c) => ({ clause: `§${c.sectionRef || c.heading || c.id}`, title: c.heading || c.text.slice(0, 60) }));

  const durationSec = Math.round((Date.now() - started) / 100) / 10;
  const tokens = usage.input + usage.output;
  const cost = Math.round(((usage.input * PRICE_IN + usage.output * PRICE_OUT) / 1e6) * 10000) / 10000;
  const count = (v) => checks.filter((x) => x.check.verdict === v).length;
  const aiSummary = summaryText(standard, findings, notInStandard);

  return {
    run: { runId, status: "Completed", startedOn: new Date(started).toISOString(), durationSec, model: cfg.compareDeployment, aiCalls: usage.calls, tokensUsed: tokens, estimatedCostUsd: cost, savedToSharePoint: false },
    document: { fileName: doc.fileName, fileType: type, fileSizeKb: Math.round(doc.sizeBytes / 1024), pages, contentHash, documentStored: false, textStored: false },
    standard: { standardId: standard.standardId, title: standard.title, version: standard.version, rulesChecked: rules.length },
    summary: {
      clausesFound: clauses.length,
      meetsPreferred: count("meets_preferred"),
      withinFallback: count("within_fallback"),
      outsideFallback: count("outside_fallback"),
      redLinesCrossed: count("crosses_red_line"),
      missing: count("missing"),
      unclear: count("unclear"),
      needsReview: findings.filter((f) => f.needsReview).length,
      notInStandard: notInStandard.length,
      ...riskOf(findings),
      aiSummary,
    },
    checks: checks.map(({ rule, check }) => ({ ruleCode: rule.code, rule: rule.title, verdict: check.verdict, clause: check.clause ? `§${check.clause.sectionRef || check.clause.heading}` : null, confidence: Math.round(check.confidence * 100) / 100 })),
    // Same shape as LDC_Comparisons.LDC_FindingsJson, so the existing app can show it.
    findingsJson: {
      schemaVersion: 1,
      analysis: { completedOn: new Date().toISOString(), durationSeconds: Math.round(durationSec), confidence: findings.length ? Math.round((findings.reduce((s, f) => s + f.confidence, 0) / findings.length) * 100) / 100 : 1, totalChanges: findings.length, materialChanges: findings.filter((f) => f.verdict !== "within_fallback").length, model: cfg.compareDeployment, promptVersion: PROMPT_VERSION, diffEngineVersion: "n/a (AI rule check)", correlationId: runId },
      findings,
    },
    notInStandard,
  };
}
