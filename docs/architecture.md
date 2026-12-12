# Architecture

Proposed stack: Node.js LTS, strict TypeScript, official MCP SDK, SQLite and Docker Compose. Separate domain, reference parser, OSIS importer, repository, rights evaluator, OAuth resource server and MCP adapter. Dependencies point inward; domain code is independent of transport and storage.

Import OSIS into a rebuildable indexed database via an administrative CLI. Use atomic transactions and immutable edition identifiers; retain source checksums and import diagnostics. Store canonical order and edition-specific verse identifiers, not lexicographic sorting. Serve read-only queries through Streamable HTTP at /mcp. Keep health checks free of protected data.

Use an external OAuth provider initially. Implement protected resource metadata and authorization-server discovery according to the supported MCP specification; support authorization code with PKCE and compatible client registration mechanisms. Validate resource-bound tokens and per-edition entitlements on every request. Explicitly configure public base URL behind Caddy or other reverse proxies. Record protocol and dependency versions in an ADR before implementation.

Docker is the primary supported runtime and development environment, not optional packaging. Use multi-stage images and separate development and production targets. The root `./bible-mcp` wrapper is the stable operational interface; see deployment.md.
