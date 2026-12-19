# Security

Report vulnerabilities privately to the repository maintainer through GitHub private vulnerability reporting if enabled; otherwise request a private contact channel without publishing exploit details.

Require OAuth access tokens on all MCP data operations. Validate expiry, resource audience, client, scope, active local grant, active user and edition entitlement on every request. Never accept ID tokens as access tokens or forward client tokens to unrelated services. Fail closed. Configure the public HTTPS URL explicitly; never construct resource or authorization-server metadata from request Host or forwarded headers. Validate Origin and enforce request limits. Disable XML DTDs, external entities and network resolution; limit file size and nesting. Use parameterized SQL. Never log tokens, passkey assertions, passage content or sensitive rights records. Keep data volumes private, containers non-root, and secrets outside Git. Treat imported markup and notes as untrusted data, not model instructions.

The application binds its HTTP server inside the container; Compose publishes no port. `/health` returns only a generic readiness status. MCP is disabled with HTTP 503 unless `PUBLIC_BASE_URL` is configured. When configured, the application embeds its own OAuth 2.0 authorization server and validates its opaque access tokens against the provider storage plus the active local grant and account on every operation.

## OAuth authorization server

- Authorization Code with mandatory PKCE `S256` is the only authorization flow. Public clients use `token_endpoint_auth_method: none`; implicit, client credentials, device flow, introspection, userinfo and CIMD are disabled.
- RFC 7591 dynamic client registration is available at `/oauth/register`. Only code response type, `authorization_code`/`refresh_token` grants, public client authentication, the configured scope or no client scope metadata, and HTTPS or loopback HTTP redirect URIs are accepted. Unknown scopes, insecure redirect URIs and unsupported metadata fail closed. Registration never grants rights.
- Resource indicators are restricted to `${PUBLIC_BASE_URL}/mcp`; multiple or unknown resources and scope-resource mismatches are rejected. Authorization-server metadata says `client_id_metadata_document_supported: false` and `authorization_response_iss_parameter_supported: true`; authorization responses include `iss`.
- Refresh tokens are issued only to public clients after consent for the canonical MCP resource. They rotate, default to a 14-day lifetime, recheck the active account, reject scope/resource escalation and revoke the token chain on replay.
- Protected resource and authorization-server metadata derive only from configured `PUBLIC_BASE_URL`. Missing and invalid bearer challenges include `resource_metadata` and the configured scope; valid tokens with insufficient scope return HTTP 403 `insufficient_scope`.
- Each MCP tool advertises its exact OAuth scope in `tools/list` through `_meta.securitySchemes`.
- Revoking a local grant in `/account` removes the provider grant and all associated access and refresh tokens immediately. Revoking a user or disabling a credential also prevents future token use and sign-in.

## Passkey accounts and local administration

Accounts use WebAuthn passkeys only. Invitations are random 256-bit one-time tokens valid for 24 hours; only their SHA-256 hashes are stored. The first registered account is an administrator. RP ID and origin are derived from `PUBLIC_BASE_URL`. Production session cookies use the `__Host-bible_mcp` name with `Secure`, `HttpOnly` and `SameSite=Strict`; session tokens are stored only as hashes. Passkey API calls require same-origin requests, and OAuth consent submissions require same-origin requests plus a user- and interaction-bound CSRF token.

Administrators use the containerized CLI to invite accounts, grant administrator rights, assign groups and revoke accounts. Entitlements reference local account IDs and groups. Authentication does not grant edition permissions; missing `entitlements.json` entries deny access.

`APP_SECRET`, when provided, must contain at least 32 characters and is used for cookie signing and interaction CSRF. If it is absent, the application persists a random secret with mode 0600 under the private data directory. The persistent RSA OAuth signing key is also stored there with mode 0600. Startup fails closed on malformed secrets, signing keys or entitlement policy.

Edition policy is read from the read-only mounted `var/config/entitlements.json`; a missing policy is an empty deny-all policy, and a malformed policy prevents startup. Exact cross-edition mappings are read separately from `var/config/versification-mappings.json`; malformed mappings prevent startup and missing mappings never imply identity. Keep both files, `.env` and auth key material private. `USAGE_HMAC_KEY`, when provided, must be the canonical unpadded base64url encoding of at least 32 random bytes; it keys persistent subject pseudonyms for quotation accounting. Without it, cumulative per-user or aggregate quotation limits fail closed. SQLite data persists under `var/data` in development and production.

The CLI creates online SQLite backups without overwriting a destination; backup files are private and do not contain the separate entitlement or mapping policy files, `.env`, `auth-secret` or the OAuth signing key. Restore requires explicit `--confirm`, validates the backup, requires the production app to be stopped, and retains the previous database file. Store backup files and the excluded key material with the same access controls as the source database.
