// Who may use the AI and cause Azure costs. Being a person of the organization is not enough:
// - owners: the person who ran the deployment (app setting, set by Azure itself, so nobody can claim it);
// - admins and users: the list the app sends from its own SharePoint groups. Only owners and admins may send it.
// The list is one small file in the backend's own storage, opened with the managed identity. It holds Entra object IDs only.
// Without a list, or when it cannot be read, nobody but the owners gets in.
import { getConfig, managedIdentityToken } from "./config.js";
import { UserError } from "./errors.js";

const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const KEEP_MS = 60_000; // someone who was removed is out after a minute at most
const MAX_PEOPLE = 20_000;

let cached;

async function blob(method, body) {
  const headers = { Authorization: `Bearer ${await managedIdentityToken("https://storage.azure.com/")}`, "x-ms-version": "2021-12-02" };
  if (body !== undefined) Object.assign(headers, { "x-ms-blob-type": "BlockBlob", "Content-Type": "application/json" });
  return fetch(getConfig().accessUrl, { method, headers, body });
}

export async function readAccess() {
  if (cached && Date.now() < cached.until) return cached;
  const res = await blob("GET");
  if (!res.ok && res.status !== 404) throw new Error(`The list of people could not be read: ${res.status}`);
  const j = res.ok ? await res.json() : {};
  cached = { admins: new Set(j.admins || []), users: new Set(j.users || []), saved: res.ok, until: Date.now() + KEEP_MS };
  return cached;
}

/** level "admin": manage the list and run the setup check. level "user": use the AI. */
export async function requireAccess(person, level) {
  if (getConfig().ownerIds.includes(person)) return;
  const list = await readAccess();
  if (list.admins.has(person) || (level === "user" && list.users.has(person))) return;
  throw new UserError(level === "user"
    ? "Your account may not use AI. An administrator of the app adds you to a role, then chooses Settings > AI features > Update people."
    : "Only an administrator of the AI backend can do this.", 403);
}

const ids = (v, name) => {
  if (!Array.isArray(v) || v.length > MAX_PEOPLE) throw new UserError(`${name} must be a list of at most ${MAX_PEOPLE} people.`);
  const all = v.map((x) => String(x).toLowerCase());
  if (!all.every((x) => GUID.test(x))) throw new UserError(`${name} may hold Entra object IDs only.`);
  return [...new Set(all)];
};

export async function saveAccess(body, person, log) {
  if (!body || typeof body !== "object" || Object.keys(body).some((k) => !["admins", "users"].includes(k))) throw new UserError("Send admins and users.");
  const next = { admins: ids(body.admins, "admins"), users: ids(body.users, "users") };
  const res = await blob("PUT", JSON.stringify(next));
  if (res.status === 403) throw new UserError("Azure is still giving the backend access to its storage. Try again in a few minutes.", 503);
  if (!res.ok) throw new Error(`The list of people could not be saved: ${res.status}`);
  cached = undefined;
  log(`People who may use AI changed by ${person}: ${next.admins.length} administrators, ${next.users.length} users`);
  return { admins: next.admins.length, users: next.users.length };
}
