# Bible MCP

A self-hosted, OAuth-protected Model Context Protocol server for Bible texts supplied as OSIS XML.

**Status:** design and bootstrap; no runnable server yet.

## Goals

- Retrieve verses, chapters and cross-chapter ranges in multiple editions.
- Support German and English references and canonical OSIS identifiers.
- Preserve Hebrew, Aramaic, Greek, poetry and scholarly annotations.
- Return edition-specific, authenticated-user usage permissions and citation notices with every passage.
- Keep licensed source texts private and separate from the software.

## Proposed stack

TypeScript, Node.js LTS, official MCP SDK, Streamable HTTP, SQLite, Docker Compose. Use an external OAuth authorization server initially; evaluate a bundled provider later.

## Documentation

- [Architecture](docs/architecture.md)
- [MCP contract](docs/mcp.md)
- [OSIS ingestion](docs/osis.md)
- [Rights model](docs/rights.md)
- [Implementation roadmap](docs/roadmap.md)
- [Security](SECURITY.md)
- [Quality requirements](QUALITY.md)
- [Contributing](CONTRIBUTING.md)
- [Agent instructions](AGENTS.md)

## License

Software is licensed under GNU GPL version 3 or (at your option) any later version (SPDX: GPL-3.0-or-later). Bible editions are governed by their own rights and are not licensed by this project.

## Docker-first operation

Docker Engine and Docker Compose v2 are the only required application runtime tools on the host. The central executable `./bible-mcp` is the supported entry point for development and administration. See [deployment and CLI contract](docs/deployment.md). These commands are planned, not yet implemented.
