# ADR 0002: Embedded OAuth authorization server for autonomous MCP clients

- Status: accepted
- Date: 2026-12-18
- Supersedes: [ADR 0001](0001-oauth-resource-server.md)

## Context

ADR 0001 made Bible MCP an OAuth protected resource that depended on an
externally provisioned identity provider. That made the deployed application
unable to complete an AI client's MCP connection on its own: discovery pointed
to an issuer that did not exist, `/mcp` stayed disabled, and an administrator
had to supply identity-provider metadata before clients could authorize.

The `aktenplan` project established the required interoperability and security
profile for real Streamable HTTP MCP clients, especially ChatGPT and Codex:
standard authorization-server and protected-resource discovery, RFC 7591
dynamic client registration (DCR) for public clients without a client `scope`
metadata, Authorization Code with mandatory PKCE `S256`, RFC 8707 resource
indicators bound to the canonical MCP resource, refresh tokens for public
clients after consent, disabled Client ID Metadata Documents (CIMD), explicit
scope challenges on `/mcp`, and per-tool OAuth metadata in `tools/list`.
Those learnings also include safe handling of DCR metadata, passkey accounts
with one-time invitations, explicit consent, and immediate revocation.

Bible MCP still needs per-edition rights and an authenticated local user whose
usage is metered. The application can own local accounts and grants without
weakening the edition rights model or accepting anonymous access.

## Decision

Bible MCP embeds an OAuth 2.0 authorization server and protected resource using
`oidc-provider` 9.16.1 with a persistent SQLite adapter and persistent RSA
signing key. `PUBLIC_BASE_URL` is the single canonical public origin. When it is
configured, the application:

- Publishes RFC 9728 Protected Resource Metadata at
  `/.well-known/oauth-protected-resource/mcp` and authorization-server metadata
  at `/.well-known/oauth-authorization-server` and
  `/.well-known/openid-configuration`.
- Uses `${PUBLIC_BASE_URL}/mcp` as the only resource and `OAUTH_REQUIRED_SCOPE`
  (default `bible:read`) as the MCP scope. No other resource is accepted and
  multiple resource indicators are rejected.
- Supports Authorization Code with mandatory PKCE `S256` and public clients
  with `token_endpoint_auth_method: none`.
- Implements explicit RFC 7591 DCR at `/oauth/register`. Registration accepts
  only code response type, `authorization_code`/`refresh_token` grants, public
  authentication, known scopes or no scope metadata, and HTTPS or loopback HTTP
  redirect URIs. Unknown metadata, insecure redirect URIs, implicit grants,
  client credentials and confidential authentication methods are rejected.
  Registration grants no access until the user signs in and consents.
- Issues rotating refresh tokens only after consent for the canonical resource,
  limits their default lifetime to 14 days, rechecks the active account on
  refresh, and revokes the whole token chain when a consumed refresh token is
  replayed.
- Disables implicit grants, client credentials, device flow, introspection,
  userinfo and CIMD. Opaque access tokens are validated on every HTTP operation
  against expiry, resource audience, client, active local grant, active user,
  scope and user groups. ID tokens are not accepted as MCP access tokens.
- Implements a passkey-only local account lifecycle with `@simplewebauthn/server`.
  Accounts are created through one-time, 24-hour invitations created by the
  CLI; only token hashes and WebAuthn challenges are stored. The first account
  is an administrator. Authenticated users can register additional passkeys,
  revoke passkeys, inspect and revoke MCP grants under `/account`, and sign out.
  Administrators manage accounts and groups with the CLI.
- Renders an explicit consent page after passkey sign-in. Consent form
  submissions require same-origin requests and a user- and interaction-bound
  CSRF token. Revoking a local grant immediately removes the provider grant and
  all associated access and refresh tokens.
- Returns RFC 6750 challenges on `/mcp` that include `resource_metadata` and the
  configured scope for missing and invalid tokens; valid tokens with insufficient
  scope receive HTTP 403 `insufficient_scope`.
- Advertises each tool's exact OAuth requirement in `tools/list` via
  `_meta.securitySchemes`.

When `PUBLIC_BASE_URL` is absent, the application starts only the unauthenticated
health endpoint and returns HTTP 503 on `/mcp`, preserving the safe local default.
The public origin is validated as an HTTPS origin or loopback HTTP origin for
development and is never derived from request `Host` or forwarding headers.

Local account IDs and groups replace external token subject/group claims for
entitlement matching. Administrators map edition rights to local account IDs
and groups in `entitlements.json`. Edition rights remain the intersection of
manifest permissions and every matching entitlement; authentication alone
grants no text rights.

`APP_SECRET`, when provided, must contain at least 32 characters. Otherwise the
application creates and persists a random secret under the private data directory
for cookie signing and interaction CSRF. The OAuth signing key is generated once
and persisted with mode 0600. Startup fails closed on malformed signing keys,
secrets or entitlement policy.

## Consequences

- AI clients can connect to `${PUBLIC_BASE_URL}/mcp` and complete discovery,
  dynamic registration, passkey authorization, consent, token refresh and MCP
  tool calls without a separate identity provider.
- Existing external-issuer configuration (`OAUTH_ISSUER`) is no longer used.
  Deployments only need the canonical public URL, imported editions, and an
  administrator-mapped entitlement policy.
- Administrators create the first account with `./bible-mcp invite`, and map
  local account IDs or groups to editions. Revoked accounts, revoked grants,
  expired refresh tokens and disabled or expired passkeys fail closed.
- SQLite backups include accounts, passkey metadata, local grants and provider
  artifacts, but not `.env`, `auth-secret`, the signing key, entitlement policy
  or versification mappings. Those files remain separate private deployment
  material.
- DCR and passkey flows remain covered by containerized unit, integration and
  MCP protocol tests; a real third-party connector installation still requires
  deployment-level verification in that client.
