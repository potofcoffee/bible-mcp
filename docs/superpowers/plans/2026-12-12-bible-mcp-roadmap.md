# Bible MCP Roadmap Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the documented self-hosted Bible MCP in reviewable roadmap increments, beginning with reproducible Docker-first development and CI.

**Architecture:** Keep domain parsing and rights logic independent of transport/storage, with OSIS ingestion and SQLite behind explicit interfaces. Add MCP and OAuth boundaries only after the engine and rights model exist. Make the root shell wrapper the only supported host entry point and run the same quality command in CI and development.

**Tech Stack:** Strict TypeScript on supported Node LTS, official MCP SDK, SQLite, Docker Compose, npm lockfile, ESLint, Prettier, Vitest, GitHub Actions.

**Spec:** `AGENTS.md`, `README.md`, `QUALITY.md`, `SECURITY.md`, `CONTRIBUTING.md`, and `docs/{architecture,deployment,mcp,osis,rights,roadmap}.md`.

## Global Constraints

- Docker Engine, Docker Compose v2 and a compatible POSIX shell are the only application runtime prerequisites on the host.
- All quality gates run through `./bible-mcp quality`; CI invokes that same containerized entry point.
- Use strict TypeScript including `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`; no `any`, suppressed diagnostics or lint baselines.
- Target 100% coverage for authorization, rights evaluation and reference parsing; minimum 90% statements, branches, functions and lines globally.
- Preserve source Unicode and edition-specific versification; never guess missing verses, licensing facts or ambiguous references.
- Fail closed for unknown rights and validate all external input; never expose protected Bible text or sensitive rights evidence in logs or Git.
- Original source files carry GPL-3.0-or-later SPDX headers. Never include licensed Bible texts, secrets or production databases.
- CI actions are pinned to reviewed commit SHAs and use least-privilege permissions.

## Review Focus

- Wrapper invoked from another directory must resolve the project root and preserve argument boundaries and exit codes; pin with shell integration tests.
- Compose configuration and CI must not rely on host Node, npm, SQLite or a developer-only command; pin by running the same wrapper in CI.
- Container shutdown and backup must not corrupt or delete persistent SQLite data; pin with lifecycle and restore integration tests.
- XML namespaces, milestones, malformed entities and Unicode combining marks must remain exact or produce actionable errors; pin with synthetic OSIS fixtures.
- Rights ambiguity, edition entitlement and OAuth resource/audience mismatches must deny access without leaking edition data; pin with policy and protocol tests.

---

### Task 1: Docker-first quality foundation

**Files:**

- Create: `package.json`, `package-lock.json`, TypeScript, ESLint, Prettier and Vitest configuration
- Create: `Dockerfile`, `compose.yaml`, `compose.dev.yaml`, `.dockerignore`, `.env.example`, executable `bible-mcp`
- Create: `.github/workflows/ci.yml`, shell wrapper tests and minimal TypeScript test entry point
- Modify: `README.md`, `QUALITY.md`, `CONTRIBUTING.md`, `docs/deployment.md`

**Interfaces:**

- `./bible-mcp quality|test|lint|build|shell|setup|up|down|restart|status|logs|help` is the documented host interface.
- CI calls `./bible-mcp quality` and the wrapper's ShellCheck/integration checks in containers.

- [x] Add failing wrapper integration tests for project-root resolution, safe argument forwarding, noninteractive use and child exit-code propagation.
- [x] Establish pinned Node LTS container targets and reproducible `npm ci`; configure all required quality scripts and coverage thresholds.
- [x] Implement wrapper lifecycle/development commands without destructive implicit actions or successful no-op commands.
- [x] Add least-privilege CI with pinned action SHAs and supported Node LTS matrix.
- [x] Document actual prerequisites, commands, development workflow and availability.
- [x] Run ShellCheck and every quality gate through `./bible-mcp quality`.

### Task 2: Bible engine and safe import

**Files:**

- Create: explicit domain types, manifest validation, reference parser, streaming OSIS importer and SQLite repository/schema
- Test: synthetic namespace-aware OSIS fixtures for milestones, container verses, malformed XML, Unicode, duplicate IDs and edition-specific ranges
- Modify: `docs/osis.md`, `docs/rights.md`, `docs/deployment.md`, and roadmap status

**Interfaces:**

- Pure reference parsing returns typed canonical book/chapter/verse coordinates or a typed ambiguity/invalid result.
- Import validates manifest, XML structure and milestone pairing before atomically replacing an immutable edition.
- Repository queries preserve canonical book order and edition-specific source order/identifiers.

- [x] Pin manifest and parser behavior with tests before implementation; cover all branches of reference parsing.
- [x] Add hardened streaming XML parsing with DTD, external entities and network resolution disabled and bounded input.
- [x] Preserve text and scholarly markup separately without destructive Unicode normalization.
- [x] Add transactional import, checksums, diagnostics, edition listing and explicit version details.
- [x] Add cross-chapter range retrieval and explicit missing-verse errors; run engine and wrapper gates.

### Task 3: Rights and MCP contract

**Files:**

- Create: rights evaluator, response-size policy, MCP server adapter and structured result schemas
- Test: rights evaluation, tool schemas, forbidden editions, response limits and text notices
- Modify: `docs/mcp.md`, `docs/rights.md`, roadmap status

**Interfaces:**

- Every text-bearing result includes authenticated-user effective permissions, attribution, limits and usage notice in structured and text content.
- Missing or ambiguous entitlement denies access; comparison results evaluate rights separately per edition.

- [x] Add rights tests first, including 100% authorization and rights branch coverage.
- [x] Implement initial read-only tool set and strict request validation.
- [x] Implement explicit version requirements, bounded ranges, pagination/errors, and no silent substitution/truncation.
- [x] Verify rights notices are generated only from trusted policy and never imported markup.

### Task 4: OAuth interoperability and deployment readiness

**Files:**

- Create: OAuth resource-server integration, metadata discovery, proxy/origin policy and end-to-end MCP tests
- Create: protected backup/restore commands and their documented recovery procedure
- Modify: ADRs, `docs/architecture.md`, `docs/deployment.md`, `SECURITY.md`, roadmap status

**Interfaces:**

- MCP data operations require validated access tokens bound to the configured resource and edition entitlement.
- Backup uses SQLite online backup or documented quiescence; restore validates input and requires explicit confirmation/CI approval.

- [x] Record protocol/dependency versions and interoperability decisions in an ADR.
- [x] Validate issuer, audience/resource, expiry, signature/introspection, scope and entitlement; reject ID tokens.
- [x] Test discovery behind configured reverse proxies, origin policy, authorization failures and concurrency.
- [x] Implement consistent protected backup and validated restore without implicit deletion.
- [x] Run container startup/shutdown, end-to-end protocol, restoration and full quality acceptance gates.

### Task 5: Scholarly extensions

**Files:**

- Create: separately modeled formatted output, morphology, search normalization and explicit versification mapping
- Test: markup fidelity, search separation, mapping collisions/gaps and edition-specific differences
- Modify: `docs/osis.md`, `docs/mcp.md`, roadmap status

- [x] Add each extension only with explicit source fidelity and no silent text loss or edition substitution.
- [x] Achieve the documented coverage and full containerized quality gate before marking the roadmap complete.
