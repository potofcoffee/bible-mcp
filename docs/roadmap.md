# Implementation roadmap

1. Foundation: initialize TypeScript package, lockfile, strict lint/format/typecheck, Vitest, CI and license headers. Acceptance: all quality gates run locally and in CI.
2. Bible engine: manifest validation, safe OSIS import, SQLite schema, reference parsing and ordered range retrieval. Acceptance: synthetic multilingual fixtures cover milestone/container verses, cross-chapter ranges and missing verses.
3. Rights and MCP: implement entitlement evaluator, structured tool schemas, citation notices and response limits. Acceptance: every text-bearing response includes correct effective rights; unknown rights fail closed.
4. OAuth and deployment: external provider integration, discovery, resource-bound token validation, Docker Compose, reverse proxy and end-to-end MCP tests. Acceptance: unauthorized requests fail; authorized users see only permitted editions; public discovery URLs are correct.
5. Scholarly extensions: formatted output, morphology, search, explicit versification mapping and client interoperability. Acceptance: no silent text loss or edition substitution.

No public deployment before phases 1–4 pass. Update documentation and ADRs with actual implementation decisions.

Phase 1 must also deliver Dockerfile, compose.yaml, development Compose configuration, .env.example and executable ./bible-mcp with development and lifecycle commands. Implement import and version commands with the Bible engine, and backup/restore with deployment readiness. Unimplemented commands must not report success.
