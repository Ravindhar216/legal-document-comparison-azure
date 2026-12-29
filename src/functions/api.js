// HTTP endpoints for the SharePoint app. authLevel is "anonymous" because no function key is used: App Service
// Authentication refuses anyone who is not signed in, and requireUser checks the same token again.
import { app } from "@azure/functions";
import { processDocument } from "../lib/pipeline.js";
import { compareDocument } from "../lib/compare.js";
import { requireUser } from "../lib/auth.js";
import { readAccess, requireAccess, saveAccess } from "../lib/access.js";
import { readJson } from "../lib/request.js";
import { UserError } from "../lib/errors.js";
import { runSetupCheck } from "../lib/setup.js";

const HEADERS = {
  "Content-Type": "application/json",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "Strict-Transport-Security": "max-age=31536000",
};
const json = (status, body) => ({ status, headers: HEADERS, body: JSON.stringify(body) });

export const handle = (work, level = "user") => async (request, context) => {
  try {
    const person = await requireUser(request);
    await requireAccess(person, level); // before anything is read or sent to the AI
    return json(200, await work(request, (m) => context.log(m), person));
  } catch (e) {
    if (e instanceof UserError) return json(e.status, { error: e.message });
    context.error(`Unhandled error: ${e.message}`); // messages never contain document text or a token
    return json(500, { error: "Processing failed. Please try again, or ask the administrator to check the function logs." });
  }
};

const route = (name, method, path, work, level) => app.http(name, { methods: [method], authLevel: "anonymous", route: path, handler: handle(work, level) });

// Part A: a template in, drafted clauses out. The app saves them.
route("process", "POST", "process", async (request, log) => processDocument(await readJson(request), log));
// Part B: a contract and the rules of a published standard in, findings out.
route("compare", "POST", "compare", async (request, log) => compareDocument(await readJson(request), log));
route("setupCheck", "GET", "setup/check", () => runSetupCheck(), "admin");
// Who may use the AI: the app sends the people of its SharePoint groups. Answers with numbers only.
route("accessSave", "PUT", "access", async (request, log, person) => saveAccess(await readJson(request), person, log), "admin");
route("accessRead", "GET", "access", async () => { const a = await readAccess(); return { saved: a.saved, admins: a.admins.size, users: a.users.size }; }, "admin");
