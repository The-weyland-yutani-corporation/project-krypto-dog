// Dedicated per-secret Key Vault binding for Ed25519 ops-job evidence
// envelope signing. Granted ONLY to the ops managed identity (never runtime
// web app, never scheduler jobs, never Log Analytics readers).
targetScope = 'resourceGroup'

param keyVaultName string
param opsIdentityPrincipalId string

@description('Base64-encoded Ed25519 PKCS#8 DER private key used strictly by ops-job.ts after WORM upload succeeds.')
@secure()
param evidenceSigningPrivateKey string

resource keyVault 'Microsoft.KeyVault/vaults@2024-11-01' existing = {
  name: keyVaultName
}

resource evidenceSigningKeySecret 'Microsoft.KeyVault/vaults/secrets@2024-11-01' = {
  parent: keyVault
  name: 'evidence-signing-key'
  properties: {
    value: evidenceSigningPrivateKey
  }
}

resource opsEvidenceSigningKeyAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, 'evidence-signing-key', opsIdentityPrincipalId, 'ops')
  scope: evidenceSigningKeySecret
  properties: {
    principalId: opsIdentityPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b69e6')
  }
}

output evidenceSigningKeySecretUri string = evidenceSigningKeySecret.properties.secretUri
