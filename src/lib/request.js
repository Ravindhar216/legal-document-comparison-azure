// Checks what the app sends. The document comes with the request and is held in memory only.
import { getConfig } from "./config.js";
import { UserError } from "./errors.js";

const EXTRA_BYTES = 2_000_000; // room for the standard's rules next to the document

export async function readJson(request) {
  const limit = Math.ceil((getConfig().maxFileBytes * 4) / 3) + EXTRA_BYTES;
  const tooLarge = () => new UserError(`The document is larger than the ${getConfig().maxFileBytes / 1024 / 1024} MB limit.`, 413);
  if (Number(request.headers.get("content-length") || 0) > limit) throw tooLarge();
  const raw = await request.text();
  if (raw.length > limit) throw tooLarge();
  try {
    return JSON.parse(raw);
  } catch {
    throw new UserError("Request body must be valid JSON.");
  }
}

export function onlyFields(body, allowed) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new UserError("Send a JSON body.");
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length) throw new UserError(`Unexpected field(s): ${extra.join(", ").slice(0, 200)}`);
}

export function textField(v, name, max, required = false) {
  if (v === undefined || v === null) v = "";
  if (typeof v !== "string" || v.length > max) throw new UserError(`${name} must be text of at most ${max} characters.`);
  if (required && !v.trim()) throw new UserError(`${name} is required.`);
  return v.trim();
}

export function textList(v, name, maxItems, maxLength) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > maxItems) throw new UserError(`${name} must be a list of at most ${maxItems} items.`);
  return [...new Set(v.map((x) => textField(x, name, maxLength)).filter(Boolean))];
}

/** { fileName, contentBase64 } → { fileName, buffer, sizeBytes } */
export function readDocument(d) {
  if (!d || typeof d !== "object") throw new UserError("document is required.");
  onlyFields(d, ["fileName", "contentBase64"]);
  const fileName = textField(d.fileName, "document.fileName", 255, true);
  if (/[\\/\x00-\x1f]/.test(fileName)) throw new UserError("document.fileName is not valid.");
  const b64 = d.contentBase64;
  if (typeof b64 !== "string" || !b64) throw new UserError("document.contentBase64 is required.");
  if (b64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new UserError("document.contentBase64 is not valid.");
  const buffer = Buffer.from(b64, "base64");
  const max = getConfig().maxFileBytes;
  if (buffer.length > max) throw new UserError(`The document is larger than the ${max / 1024 / 1024} MB limit.`, 413);
  return { fileName, buffer, sizeBytes: buffer.length };
}
