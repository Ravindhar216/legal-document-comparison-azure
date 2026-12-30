# Legal Document Comparison: Contract AI backend

One-click Azure template for the Contract AI backend used by the Legal Document Comparison SPFx app:

- **Part A**: drafts clause standards from your own contract templates.
- **Part B**: checks a counterparty contract against a published standard.

Documents arrive with each request, are read in memory and are never stored. The backend has **no access to SharePoint** and
**no function key**: people sign in with Microsoft Entra ID, and the backend uses its managed identity for Azure OpenAI.

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2FRavindhar216%2Flegal-document-comparison-azure%2Fv2.1.1%2Finfra%2Fazuredeploy.json/createUIDefinitionUri/https%3A%2F%2Fraw.githubusercontent.com%2FRavindhar216%2Flegal-document-comparison-azure%2Fv2.1.1%2Finfra%2FcreateUiDefinition.json)

## Normal installation: from the SharePoint app

Settings > AI features > **Set up AI**. The app installs this template, connects both AI features and tests them. There is
nothing to do afterwards: no script, no key, no value to copy. The link above is for administrators who prefer the portal.

## Before you start

- The app and its lists are installed on a SharePoint site in the same tenant as the Azure subscription.
- A Global Administrator approved the app's requests in SharePoint admin center > Advanced > API access.
- You are Owner of a **paid** Azure subscription with AI model quota in the region you pick.

Full guide: [docs/TEMPLATE.md](docs/TEMPLATE.md)

## Endpoints (Microsoft Entra sign-in required)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/setup/check` | Does the AI model answer? Administrators only |
| GET, PUT | `/api/access` | Who may use the AI. Administrators only |
| POST | `/api/process` | Draft clauses from a template document |
| POST | `/api/compare` | Check a contract against the rules of a published standard |
