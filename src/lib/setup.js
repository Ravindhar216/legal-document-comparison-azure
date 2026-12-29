// Setup check, called by the app after the installation: does the AI model answer? Changes nothing.
import { getConfig } from "./config.js";
import { chatJson } from "./ai.js";
import { readAccess } from "./access.js";

const PING_SCHEMA = {
  name: "ping",
  strict: true,
  schema: { type: "object", additionalProperties: false, required: ["ok"], properties: { ok: { type: "boolean" } } },
};

async function aiCheck(name, deployment) {
  const no = (detail) => ({ name, ok: false, detail });
  try {
    const r = await chatJson("Reply with JSON.", { say: "ok" }, PING_SCHEMA, 50, deployment);
    return r.answer ? { name, ok: true, detail: "Answers." } : no("The model answered, but not in the format the app needs. Choose a newer model.");
  } catch (e) {
    if (/ 40[13]:/.test(e.message)) return no("Azure is still giving the backend access to the AI model. This can take up to 10 minutes.");
    if (/ 404:/.test(e.message)) return no("Azure is still preparing the AI model.");
    return no("The AI model did not answer. The app tries again.");
  }
}

export async function runSetupCheck() {
  const c = getConfig();
  const checks = [{ name: "Microsoft sign-in", ok: true, detail: "Your sign-in was accepted." }];
  const list = { name: "List of people who may use AI", ok: true, detail: "Can be read." };
  await readAccess().catch(() => Object.assign(list, { ok: false, detail: "Azure is still giving the backend access to its storage. This can take up to 10 minutes." }));
  checks.push(list);
  checks.push(await aiCheck("AI model for Clause AI", c.aoaiDeployment));
  if (c.compareDeployment !== c.aoaiDeployment) checks.push(await aiCheck("AI model for AI contract check", c.compareDeployment));
  return { ready: checks.every((x) => x.ok), checks };
}
