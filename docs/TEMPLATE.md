# One-click template (Deploy to Azure)

Installs the AI backend into a customer's Azure subscription, in the same tenant as their SharePoint. The backend has no
access to SharePoint, no function key and no other secret.

## Before the first release: the AI sign-in (once, by the publisher)

`infra/release.json` holds `clientId`, the application ID of the publisher's **multi-tenant** app registration. Create it in the
publisher's tenant, without a client secret:

1. Supported account types: accounts in any organizational directory.
2. Expose an API: Application ID URI `api://<client ID>`, and one scope named `user_impersonation`.
3. Manifest: `requestedAccessTokenVersion` is `2`.
4. Put the client ID in `infra/release.json`, and the same ID in the SharePoint app. The release stops while it is still zeros.

## Part 1: For us, publishing a version from a Git repo

The Deploy button needs files the internet can read, so the repo that holds the template must be **public**
(the deployed code is readable by the customer anyway).

1. Point the template at the repo and version, and rebuild it:
   ```bash
   npm run template -- <owner>/<repo> v1.0.0
   ```
   This writes `infra/release.json`, rebuilds `infra/azuredeploy.json` and prints the Deploy link.
2. Commit, tag and push:
   ```bash
   git add -A && git commit -m "Template v1.0.0"
   git tag v1.0.0
   git push origin main v1.0.0
   ```
3. The `release` workflow (GitHub Actions) checks that the template points at this repo and tag, builds
   `ldc-backend.zip` (code + Node packages) and attaches it to the GitHub release `v1.0.0`.
4. Give customers the Deploy link printed in step 1. It looks like:
   ```
   https://portal.azure.com/#create/Microsoft.Template/uri/<encoded raw URL of infra/azuredeploy.json at v1.0.0>/createUIDefinitionUri/<encoded raw URL of infra/createUiDefinition.json at v1.0.0>
   ```
   As a Markdown button: `[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](<that link>)`

The link is pinned to a tag, so a customer always gets a tested version. For an update, repeat with `v1.1.0` and send
the new link. Redeploying it into the same resource group updates the app in place.

### How the pieces connect

| File | Read by | Purpose |
|---|---|---|
| `infra/createUiDefinition.json` | Azure portal | The 3-page form |
| `infra/azuredeploy.json` | Azure portal | What gets built (compiled from `infra/main.bicep`, never edit by hand) |
| `infra/release.json` | Bicep, at build time | Repo and tag, used for the code package URL |
| `ldc-backend.zip` (release asset) | the new Function App | The code, installed during deployment |

## Part 2: What the customer does

1. A Global Administrator approves the app's requests in SharePoint admin center > Advanced > API access.
2. An Owner of the Azure subscription opens Settings > AI features > Set up AI, makes the choices and selects Install.

### What it builds
Function App (Flex Consumption, Node 24) with a system-assigned identity and Microsoft sign-in, a storage account (no shared
keys), Application Insights + Log Analytics, and Azure OpenAI (API keys disabled) with one or two model deployments. Role
assignments: Storage Blob Data Owner, Queue and Table Data Contributor, Monitoring Metrics Publisher, Cognitive Services OpenAI
User. No Microsoft Graph or SharePoint permission. Browsers may call it from the customer's SharePoint host only.

### Who can use it
Only the person who ran the deployment, and the people in the app's SharePoint groups. The app sends their Entra object IDs when
the setup finishes, when an administrator changes a role, and with Settings > AI features > Update people. Everybody else of the
tenant gets HTTP 403 before anything is sent to the AI model. The list is kept in the backend's own storage account. It needs no
Azure role for normal users. A removed person is out within one minute.

As a second lock, an Entra administrator can also set Enterprise applications > the AI sign-in > Assignment required.
