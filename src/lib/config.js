// Reads the Function App settings. None of them is a secret: the backend signs in to Azure OpenAI with its managed identity,
// and people sign in to the backend with Microsoft Entra ID. It has no access to SharePoint.
const REQUIRED = ["ENTRA_TENANT_ID", "ENTRA_CLIENT_ID", "ENTRA_CALLER_ID", "AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_DEPLOYMENT", "AZURE_OPENAI_API_VERSION", "OWNER_USER_IDS", "ACCESS_LIST_URL"];

let cached;

export function getConfig() {
  if (cached) return cached;
  const missing = REQUIRED.filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`Missing required settings: ${missing.join(", ")}`);
  if (!process.env.IDENTITY_ENDPOINT) throw new Error("This backend needs a managed identity.");
  cached = {
    tenantId: process.env.ENTRA_TENANT_ID.toLowerCase(),
    clientId: process.env.ENTRA_CLIENT_ID.toLowerCase(), // the application people get a token for
    callerId: process.env.ENTRA_CALLER_ID.toLowerCase(), // SharePoint's own application, which asks for that token
    ownerIds: process.env.OWNER_USER_IDS.toLowerCase().split(",").map((x) => x.trim()).filter(Boolean), // who ran the deployment
    accessUrl: process.env.ACCESS_LIST_URL, // the list of people who may use the AI
    aoaiEndpoint: process.env.AZURE_OPENAI_ENDPOINT.replace(/\/+$/, ""),
    aoaiDeployment: process.env.AZURE_OPENAI_DEPLOYMENT,
    // Part B (comparison) model; falls back to the Part A model.
    compareDeployment: process.env.AZURE_OPENAI_COMPARE_DEPLOYMENT || process.env.AZURE_OPENAI_DEPLOYMENT,
    aoaiApiVersion: process.env.AZURE_OPENAI_API_VERSION,
    maxFileBytes: Number(process.env.MAX_FILE_MB || 20) * 1024 * 1024,
    aiConcurrency: Number(process.env.AI_CONCURRENCY || 3),
  };
  return cached;
}

// Managed identity token (Azure Functions / App Service). Cached per resource until 5 minutes before expiry.
const miTokens = new Map();
export async function managedIdentityToken(resource) {
  const hit = miTokens.get(resource);
  if (hit && Date.now() < hit.expiresAt - 300_000) return hit.value;
  const url = `${process.env.IDENTITY_ENDPOINT}?resource=${encodeURIComponent(resource)}&api-version=2019-08-01`;
  const res = await fetch(url, { headers: { "X-IDENTITY-HEADER": process.env.IDENTITY_HEADER } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new Error(`Managed identity sign-in failed for ${resource}: ${res.status}`);
  const value = { value: body.access_token, expiresAt: Number(body.expires_on) * 1000 };
  miTokens.set(resource, value);
  return value.value;
}
