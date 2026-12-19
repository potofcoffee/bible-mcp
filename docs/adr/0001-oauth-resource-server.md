# ADR 0001: External OAuth resource server and JWT access-token profile

- Status: superseded by [ADR 0002](0002-embedded-oauth-authorization-server.md)
- Date: 2026-12-12

## Context

The MCP service must authenticate the user and bind each request to the intended public resource. The project does not need to own user credentials or authorization-code flows. Administrators may already have an identity provider, and entitlement policy is edition-specific and remains local to this service.

## Decision

The service acts only as an OAuth protected resource. It does not issue tokens, authenticate users, register clients, implement authorization code/PKCE, or introspect opaque tokens. The configured issuer must provide OIDC discovery metadata with an exact issuer match and a secure JWKS URI. The service validates signed JWT access tokens using an asymmetric algorithm allowlist; tokens require `typ=at+jwt`, `iss`, `sub`, `aud`, `exp`, and `scope` or `scp`. The `aud` value must identify the configured MCP resource URL. Optional `groups` must be a string array. ID-token type markers are rejected. The required OAuth scope defaults to `bible:read`.

The public resource URL and RFC 9728 metadata URL derive only from the configured HTTPS `PUBLIC_BASE_URL`; request Host and forwarded headers do not affect them. The service accepts only same-origin browser requests. Session state is bounded and bound to the verified subject and groups; each HTTP request revalidates the token.

The direct protocol/security dependencies are pinned in `package.json` and `package-lock.json`: `@modelcontextprotocol/sdk` 1.32.2, `jose` 6.3.1, and `zod` 4.6.7. The MCP server uses the SDK's Streamable HTTP transport. OIDC issuer discovery and JWT validation are implemented with `jose` remote JWKS support.

## Consequences

The chosen identity provider must issue the access-token profile above and expose compatible discovery/JWKS endpoints. Providers with opaque access tokens are not supported. Provider-specific mapping of `sub` and `groups` into the entitlement file is an administrator responsibility. Token claims do not grant edition rights by themselves; access is the intersection of manifest policy and all applicable local user/group entitlements. Missing entitlements deny access. Persistent per-user and aggregate quotation counters use a keyed HMAC pseudonym; without a valid HMAC key those cumulative limits deny text retrieval.

The server publishes Protected Resource Metadata but does not publish an authorization server. OAuth client onboarding and reverse-proxy/TLS configuration remain external deployment responsibilities. Token introspection or additional identity-provider interoperability requires a future ADR and corresponding security tests.
