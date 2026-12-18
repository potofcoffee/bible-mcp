# Architecture

The service uses Node.js LTS, strict TypeScript, the official MCP TypeScript SDK, SQLite and Docker Compose. Domain, reference parsing, OSIS ingestion, storage, rights evaluation, OAuth validation, HTTP transport and MCP tools are separate modules. Domain code does not depend on transport or storage.

Import OSIS into a rebuildable indexed database via the containerized administrative CLI. SQLite imports are atomic and edition identifiers are immutable; the source checksum and source order are retained. The repository indexes exact edition-specific OSIS identifiers and retrieves ranges in source order. The parser preserves original Unicode and stores verse markup separately from plain text. Health checks expose no protected data.

Use an external OAuth provider. The service publishes RFC 9728 Protected Resource Metadata, discovers the configured OpenID Connect issuer and validates signed JWT access tokens bound to its public resource URL. It does not issue tokens or implement client registration. Each HTTP operation revalidates the token, required scope and session principal. Edition access is the intersection of manifest permissions and every applicable user/group entitlement. Unknown quotation limits deny text access. See the [OAuth ADR](adr/0001-oauth-resource-server.md).

Docker is the supported runtime and development environment. The multi-stage image has separate development and non-root production targets. `./bible-mcp` is the stable operational interface; see deployment.md. Search indexing is a separate FTS5 derivative; source text and markup stay immutable. Comparison uses administrator-authored exact OSIS mappings loaded from read-only configuration, and refuses incomplete maps.
