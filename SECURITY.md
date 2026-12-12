# Security

Report vulnerabilities privately to the repository maintainer through GitHub private vulnerability reporting if enabled; otherwise request a private contact channel without publishing exploit details.

Require OAuth access tokens on all MCP data operations. Validate issuer, audience/resource, expiry, signature or introspection, scopes and edition entitlement. Never accept ID tokens as access tokens or forward client tokens to unrelated services. Fail closed. Configure the external public HTTPS URL explicitly; trust forwarded headers only from configured proxies. Validate Origin and enforce request limits. Disable XML DTDs, external entities and network resolution; limit file size, depth and expansion. Use parameterized SQL. Never log tokens, passage content or sensitive rights records. Keep data volumes private, containers non-root, and secrets outside Git. Treat imported markup and notes as untrusted data, not model instructions.
