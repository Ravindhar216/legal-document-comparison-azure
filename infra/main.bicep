// AI backend of Legal Document Comparison (Clause AI + AI contract check).
// Deployed by an Owner of the subscription, normally from the setup window of the SharePoint app. There is no step afterwards:
// - the backend has no access to SharePoint. The app sends it the document and the rules with each request;
// - people sign in to it with Microsoft Entra ID. There is no function key and no other secret to copy or store;
// - only the person who deploys it, and the people the app sends from its SharePoint groups, may use the AI.
// This template must never contain Microsoft.Graph resources: the token SharePoint gets for Azure may not grant permissions,
// and the whole deployment would then end as Failed.
// Build: az bicep build --file infra/main.bicep --outfile infra/azuredeploy.json

// ---------- form inputs ----------
@description('Short name used in every resource name: 3-10 lowercase letters or digits.')
@minLength(3)
@maxLength(10)
param appName string

param location string = resourceGroup().location

@description('new = create an Azure OpenAI resource here; existing = use one the company already has.')
@allowed(['new', 'existing'])
param aiMode string = 'new'

@description('New AI only: model for Part A (drafting standards) and its version.')
param partAModel string = ''
param partAModelVersion string = ''
@description('New AI only: model for Part B (checking contracts). Same as Part A = one deployment.')
param partBModel string = ''
param partBModelVersion string = ''
@description('New AI only: capacity per model deployment, in thousand tokens per minute.')
@minValue(10)
@maxValue(500)
param modelCapacity int = 50

@description('Existing AI only: the Azure OpenAI resource and its resource group / subscription.')
param existingAoaiName string = ''
param existingAoaiResourceGroup string = ''
param existingAoaiSubscriptionId string = subscription().subscriptionId
@description('Existing AI only: deployment names to use for Part A and Part B.')
param existingPartADeployment string = ''
param existingPartBDeployment string = ''

@description('SharePoint site of the app, e.g. https://contoso.sharepoint.com/sites/Legal. Only its host name is used: browsers may call the backend from there.')
param siteUrl string

@description('Application ID SharePoint uses when it asks for a token. The app fills it in; it differs in older tenants.')
param callerClientId string = '08e18876-6177-487e-b8b5-cf950c1e598c'

// ---------- fixed for this product (not shown in the form) ----------
@description('Application ID of the AI sign-in, registered once by the publisher of the app. Not a secret.')
param entraClientId string = loadJsonContent('release.json').clientId
@description('Code package installed into the Function App. Set from infra/release.json when the template is built.')
param packageUri string = 'https://github.com/${loadJsonContent('release.json').repo}/releases/download/${loadJsonContent('release.json').tag}/ldc-backend.zip'
param aoaiApiVersion string = '2024-10-21'

var newAi = aiMode == 'new'
// Never empty: with a new AI the existing-AI module is skipped, but ARM still needs a valid ID for it.
var existingAiGroup = empty(existingAoaiResourceGroup) ? resourceGroup().name : existingAoaiResourceGroup
// One deployment only when both name and version are the same.
var oneModel = partBModel == partAModel && partBModelVersion == partAModelVersion
// Deployment names must differ when the two parts use different versions of one model.
var partBDeployment = oneModel ? partAModel : partBModel == partAModel ? '${partBModel}-b' : partBModel
var suffix = take(uniqueString(resourceGroup().id), 6)
var names = {
  storage: toLower('st${appName}${suffix}')
  aoai: 'aoai-${appName}-${suffix}'
  plan: 'plan-${appName}-${suffix}'
  func: 'func-${appName}-${suffix}'
  appi: 'appi-${appName}-${suffix}'
  law: 'log-${appName}-${suffix}'
}
var deployContainer = 'app-package'
var accessContainer = 'app-access'
var spHost = split(siteUrl, '/')[2]

// ---------- storage (identity-based, no keys) ----------
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: names.storage
  location: location
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}
resource blobSvc 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
}
resource container 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobSvc
  name: deployContainer
}

resource accessList 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobSvc
  name: accessContainer
}

// ---------- monitoring ----------
resource law 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: names.law
  location: location
  properties: { sku: { name: 'PerGB2018' }, retentionInDays: 30 }
}
resource appi 'Microsoft.Insights/components@2020-02-02' = {
  name: names.appi
  location: location
  kind: 'web'
  properties: { Application_Type: 'web', WorkspaceResourceId: law.id, DisableLocalAuth: true }
}

// ---------- Azure OpenAI (new) ----------
resource aoai 'Microsoft.CognitiveServices/accounts@2024-10-01' = if (newAi) {
  name: names.aoai
  location: location
  kind: 'OpenAI'
  sku: { name: 'S0' }
  properties: {
    customSubDomainName: names.aoai
    publicNetworkAccess: 'Enabled'
    disableLocalAuth: true // no API keys: managed identity only
  }
}
resource modelA 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = if (newAi) {
  parent: aoai
  name: newAi ? partAModel : 'unused'
  sku: { name: 'GlobalStandard', capacity: modelCapacity }
  properties: { model: { format: 'OpenAI', name: partAModel, version: partAModelVersion } }
}
resource modelB 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = if (newAi && !oneModel) {
  parent: aoai
  name: (newAi && !oneModel) ? partBDeployment : 'unused-b'
  sku: { name: 'GlobalStandard', capacity: modelCapacity }
  properties: { model: { format: 'OpenAI', name: partBModel, version: partBModelVersion } }
  dependsOn: [modelA] // deployments on one account must be created one at a time
}

// ---------- Function App (Flex Consumption, Node) ----------
resource plan 'Microsoft.Web/serverfarms@2024-04-01' = {
  name: names.plan
  location: location
  kind: 'functionapp'
  sku: { tier: 'FlexConsumption', name: 'FC1' }
  properties: { reserved: true }
}

// Existing AI: give the app the OpenAI User role there and read its endpoint.
module existingAi 'modules/aoai-role.bicep' = if (!newAi) {
  name: 'existing-aoai-role'
  scope: resourceGroup(existingAoaiSubscriptionId, existingAiGroup)
  params: {
    aoaiName: existingAoaiName
    principalId: func.identity.principalId
  }
}

resource func 'Microsoft.Web/sites@2024-04-01' = {
  name: names.func
  location: location
  kind: 'functionapp,linux'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    functionAppConfig: {
      deployment: {
        storage: {
          type: 'blobContainer'
          value: '${storage.properties.primaryEndpoints.blob}${deployContainer}'
          authentication: { type: 'SystemAssignedIdentity' }
        }
      }
      scaleAndConcurrency: { maximumInstanceCount: 40, instanceMemoryMB: 2048 }
      runtime: { name: 'node', version: '24' }
    }
    siteConfig: {
      minTlsVersion: '1.2'
      cors: { allowedOrigins: ['https://${spHost}'], supportCredentials: false }
    }
  }
}

// App settings are a separate resource so the existing-AI endpoint (known only after the role module runs) can be used.
resource settings 'Microsoft.Web/sites/config@2024-04-01' = {
  parent: func
  name: 'appsettings'
  properties: {
    AzureWebJobsStorage__accountName: storage.name
    AzureWebJobsStorage__credential: 'managedidentity'
    APPLICATIONINSIGHTS_CONNECTION_STRING: appi.properties.ConnectionString
    APPLICATIONINSIGHTS_AUTHENTICATION_STRING: 'Authorization=AAD'
    ENTRA_TENANT_ID: tenant().tenantId
    ENTRA_CLIENT_ID: entraClientId
    ENTRA_CALLER_ID: callerClientId
    OWNER_USER_IDS: deployer().objectId // Azure fills it in: the person who runs this deployment
    ACCESS_LIST_URL: '${storage.properties.primaryEndpoints.blob}${accessContainer}/ai-access.json'
    AZURE_OPENAI_ENDPOINT: newAi ? aoai!.properties.endpoint : existingAi!.outputs.endpoint
    AZURE_OPENAI_DEPLOYMENT: newAi ? partAModel : existingPartADeployment
    AZURE_OPENAI_COMPARE_DEPLOYMENT: newAi ? partBDeployment : existingPartBDeployment
    AZURE_OPENAI_API_VERSION: aoaiApiVersion
    MAX_FILE_MB: '20'
    AI_CONCURRENCY: '3'
  }
}

// ---------- role assignments for the app's identity ----------
var roles = {
  blobOwner: 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b'
  queueContrib: '974c5e8b-45b9-4653-ba55-5f855dd0fb88'
  tableContrib: '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3'
  metricsPublisher: '3913510d-42f4-4e42-8a64-420c390055eb'
  openAiUser: '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd'
}
resource rStorage 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for r in [roles.blobOwner, roles.queueContrib, roles.tableContrib]: {
    scope: storage
    name: guid(storage.id, func.id, r)
    properties: {
      principalId: func.identity.principalId
      principalType: 'ServicePrincipal'
      roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', r)
    }
  }
]
resource rMetrics 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: appi
  name: guid(appi.id, func.id, roles.metricsPublisher)
  properties: {
    principalId: func.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.metricsPublisher)
  }
}
resource rOpenAi 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (newAi) {
  scope: aoai
  name: guid(names.aoai, func.id, roles.openAiUser)
  properties: {
    principalId: func.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.openAiUser)
  }
}

// ---------- sign-in: only people of this tenant, only through SharePoint ----------
resource auth 'Microsoft.Web/sites/config@2024-04-01' = {
  parent: func
  name: 'authsettingsV2'
  properties: {
    platform: { enabled: true }
    globalValidation: { requireAuthentication: true, unauthenticatedClientAction: 'Return401' }
    httpSettings: { requireHttps: true }
    login: { tokenStore: { enabled: false } }
    identityProviders: {
      azureActiveDirectory: {
        enabled: true
        registration: {
          clientId: entraClientId
          openIdIssuer: '${environment().authentication.loginEndpoint}${tenant().tenantId}/v2.0'
        }
        validation: {
          allowedAudiences: [entraClientId, 'api://${entraClientId}']
          defaultAuthorizationPolicy: { allowedApplications: [callerClientId] }
        }
      }
    }
  }
  dependsOn: [settings] // two changes to one Function App must not run at the same time
}

// ---------- code ----------
resource code 'Microsoft.Web/sites/extensions@2024-04-01' = {
  parent: func
  name: 'onedeploy'
  properties: { packageUri: packageUri, remoteBuild: false }
  dependsOn: [rStorage, settings, auth, container, accessList]
}

// ---------- read by the SharePoint app; none is a secret ----------
output apiBaseUrl string = 'https://${func.properties.defaultHostName}/api'
output functionAppName string = func.name
output functionAppResourceId string = func.id
output entraClientId string = entraClientId
output templateVersion string = loadJsonContent('release.json').tag
output nextSteps string = 'Nothing to do here. Go back to the SharePoint app: it connects both AI features and tests them.'
