// Part A: a template document in, drafted clauses out. The document is held in memory only; the app saves the result.
import { createHash, randomUUID } from "node:crypto";
import { getConfig } from "./config.js";
import { UserError } from "./errors.js";
import { onlyFields, readDocument, textField, textList } from "./request.js";
import { assignCodes, DEFAULT_CATEGORIES, RISKS } from "./vocabulary.js";
import { extractBlocks } from "./extract.js";
import { splitClauses } from "./split.js";
import { draftClause } from "./ai.js";
import { checkAnswer, fallbackDraft } from "./validate.js";

// gpt-4o-mini Global Standard list prices per 1M tokens (override with settings if they change).
const PRICE_IN = Number(process.env.PRICE_INPUT_PER_M || 0.15);
const PRICE_OUT = Number(process.env.PRICE_OUTPUT_PER_M || 0.6);

export function validateRequest(body) {
  onlyFields(body, ["document", "contractType", "ourRole", "departments", "categories"]);
  const document = readDocument(body.document);
  const departments = textList(body.departments, "departments", 60, 120);
  const categories = textList(body.categories, "categories", 60, 80);
  if (!departments.length) departments.push("Legal");
  return {
    document,
    contractType: textField(body.contractType, "contractType", 120, true),
    ourRole: textField(body.ourRole, "ourRole", 40),
    lists: { departments, fallbackDepartment: departments.find((d) => d.toLowerCase() === "legal") || departments[0], categories: categories.length ? categories : DEFAULT_CATEGORIES, risks: RISKS },
  };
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

export async function processDocument(input, log = () => {}) {
  const cfg = getConfig();
  const { document: doc, contractType, ourRole, lists } = validateRequest(input);
  const started = Date.now();
  const runId = `RUN-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 8)}`;
  const contentHash = "sha256:" + createHash("sha256").update(doc.buffer).digest("hex");

  const { type, blocks, pages } = await extractBlocks(doc.fileName, doc.buffer);
  doc.buffer = null; // drop the file as soon as the text is out
  const split = splitClauses(blocks);
  log(`Found ${split.sectionsFound} sections, ${split.clauses.length} clauses to draft`);
  if (!split.clauses.length) throw new UserError("No clauses were found in this document.", 422);

  const usage = { input: 0, output: 0, calls: 0 };
  const skippedByAi = [];

  const drafted = await mapLimit(split.clauses, cfg.aiConcurrency, async (clause, idx) => {
    let ai;
    try {
      ai = await draftClause(clause, { contractType, ourRole, lists });
    } catch (e) {
      log(`AI call failed for clause ${idx + 1}: ${e.message}`);
      return { ...clause, ...fallbackDraft(clause, lists, "the AI service did not respond"), draftedBy: "Fallback" };
    }
    usage.calls++;
    usage.input += ai.usage.input;
    usage.output += ai.usage.output;
    if (!ai.answer) return { ...clause, ...fallbackDraft(clause, lists, ai.error), draftedBy: "Fallback" };
    if (ai.answer.skip) {
      skippedByAi.push(`${clause.heading || clause.sectionRef || `Section ${idx + 1}`} (AI: not a clause)`);
      return null;
    }
    const checked = checkAnswer(ai.answer, clause, lists);
    if (!checked.valid) return { ...clause, ...fallbackDraft(clause, lists, `the AI answer failed checks: ${checked.problems.join("; ")}`), draftedBy: "Fallback" };
    return { ...clause, ...checked.draft, draftedBy: "AI" };
  });

  const clauses = drafted.filter(Boolean).map((c, i) => ({
    clauseCode: null,
    order: i + 1,
    sectionRef: c.sectionRef,
    title: c.title.trim(),
    category: c.category,
    department: c.department,
    risk: c.risk,
    preferred: c.preferred.trim(),
    fallback: (c.fallback || "").trim(),
    redLine: (c.redLine || "").trim(),
    keywords: c.keywords,
    confidence: c.confidence,
    needsReview: c.needsReview,
    reviewReasons: c.reviewReasons,
    draftedBy: c.draftedBy,
    status: "Draft",
  }));
  if (!clauses.length) throw new UserError("The AI found no contract clauses in this document.", 422);
  assignCodes(clauses);

  const tokens = usage.input + usage.output;
  const cost = Math.round(((usage.input * PRICE_IN + usage.output * PRICE_OUT) / 1e6) * 10000) / 10000;
  const skipped = [...split.skipped, ...skippedByAi];
  return {
    run: { runId, status: "Completed", startedOn: new Date(started).toISOString(), durationSec: Math.round((Date.now() - started) / 100) / 10, model: cfg.aoaiDeployment, aiCalls: usage.calls, tokensUsed: tokens, estimatedCostUsd: cost },
    document: { fileName: doc.fileName, fileType: type, fileSizeKb: Math.round(doc.sizeBytes / 1024), pages, contentHash, documentStored: false, textStored: false },
    summary: {
      sectionsFound: split.sectionsFound,
      skipped: skipped.length,
      skippedReasons: skipped,
      clausesDrafted: clauses.length,
      aiDrafted: clauses.filter((c) => c.draftedBy === "AI").length,
      fallbackUsed: clauses.filter((c) => c.draftedBy === "Fallback").length,
      needsReview: clauses.filter((c) => c.needsReview).length,
    },
    clauses,
  };
}
