# Docker-first deployment and CLI

## Host requirements and data layout

Docker Engine, Docker Compose v2 and a POSIX-compatible shell are required. No host Node.js, npm, SQLite or build toolchain is used. Linux is the supported host platform until other platforms are tested.

`./bible-mcp setup` creates `.env` only if missing and creates private `var/data`, `var/backups` and `var/config` directories. It also creates an empty deny-all `var/config/entitlements.json` policy and empty `var/config/versification-mappings.json` file if absent. Configuration files are owner/group readable (directory mode 0750, file mode 0640); the wrapper supplies the host primary group ID to the non-root production container for read-only access. Edit the entitlement file only after validating the relevant edition rights and authenticated subject identifiers from the OAuth issuer. Add mappings only when their exact OSIS correspondences have been verified against both editions.

Development and production store SQLite under `var/data`; both use the same private host bind mount so editions imported during development are available to the production resource server. Production mounts data read-write and entitlements plus versification mappings read-only at `/config`. `.dockerignore` excludes environment files, private data, databases, OSIS/XML files and build output. Never copy Bible sources into images or build contexts. Production runs as non-root with a read-only root filesystem and no published port. Put a TLS reverse proxy in front of the container and set `PUBLIC_BASE_URL` to its canonical HTTPS origin; proxy forwarding headers are not used to construct security metadata.

## OAuth setup

Configure `PUBLIC_BASE_URL` and `OAUTH_ISSUER` together in `.env`. The issuer must provide OIDC discovery metadata whose `issuer` exactly matches, and a JWKS endpoint over HTTPS. The service is a resource server: it does not issue tokens, implement authorization code or PKCE, register clients, or introspect opaque access tokens. The authorization server must issue signed JWT access tokens with `typ=at+jwt`, `iss`, `sub`, `aud` matching `${PUBLIC_BASE_URL}/mcp`, `exp`, `scope` or `scp`, and optional string-array `groups`. `OAUTH_REQUIRED_SCOPE` defaults to `bible:read`.

Optionally set `ARCHIVE_URL` to an absolute HTTPS URL serving the sermon archive as UTF-8 text. The authenticated `get_sermon_archive` MCP tool passes that response through unchanged. It rejects redirects, times out after 10 seconds, and accepts at most 16 MiB. Leave it blank to keep Bible tools available without archive access. The tool does not infer a reuse license for archive content.

`var/config/versification-mappings.json` is an array of explicit mapping records, each shaped like `{ "fromEdition": "source-id", "toEdition": "target-id", "fromOsisId": "Ps.3.1", "toOsisIds": ["Ps.3.1", "Ps.3.2"] }`. A source reference may map to multiple target references and multiple source references may explicitly share a target. Duplicate source mappings and repeated targets within one record are invalid. `compare_editions` requires a map entry for every requested source verse and an existing target verse for every mapped ID; it returns no text when the map has a gap.

Generate a persistent quota HMAC key outside the repository and set `USAGE_HMAC_KEY` to its canonical unpadded base64url representation (minimum 32 bytes). Keep `.env`, the entitlement policy and the Docker data volume private. Without a HMAC key, unlimited and per-request quotation limits work; persistent per-user and aggregate limits deny retrieval.

## Central command interface

`./bible-mcp` resolves the project directory relative to itself, preserves arguments and child exit status, and works from another current directory.

| Command                    | Behavior                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `setup`                    | Create missing configuration and private local directories; never overwrite existing `.env` or entitlement policy.      |
| `build`                    | Build development and production images.                                                                                |
| `up [OPTIONS]`             | Start the development service.                                                                                          |
| `down [OPTIONS]`           | Stop services without deleting volumes.                                                                                 |
| `restart [OPTIONS]`        | Restart Compose services.                                                                                               |
| `status [OPTIONS]`         | Show Compose service status.                                                                                            |
| `logs [OPTIONS]`           | Forward Compose log options.                                                                                            |
| `shell`                    | Open a shell in the development container.                                                                              |
| `test [OPTIONS]`           | Run Vitest in the development container.                                                                                |
| `lint`                     | Run ESLint in the development container.                                                                                |
| `quality`                  | Run format, lint, type, tests, coverage, audit, build, wrapper checks and production lifecycle gates.                   |
| `import FILE MANIFEST`     | Parse OSIS and import it transactionally. Both host files are mounted read-only into a temporary development container. |
| `versions`                 | List locally imported edition summaries from the development database.                                                  |
| `backup DESTINATION`       | Create a private SQLite online backup without overwriting an existing file.                                             |
| `restore BACKUP --confirm` | Restore a validated backup; requires app shutdown and retains the prior database file.                                  |
| `update`                   | Not implemented; no implicit image pull or Git operation.                                                               |

Import never changes or stores the source OSIS file. Edition identifiers are immutable; a duplicate import fails. Backup uses SQLite's online backup API and refuses to overwrite a destination. Restore validates SQLite integrity, schema, foreign keys and edition records, requires `--confirm`, stops the production app first, and retains the prior database beside the restored file. Backups do not include `.env` or entitlement policy; protect and back up those separately. Normal shutdown never removes persistent data.

Start the resource server with `COMPOSE_PROFILES=production ./bible-mcp up -d app`. The internal health check is at `/health`; no port is published. Attach a TLS reverse proxy to the Compose network or a deployment-specific network override and route it to container port 3000. CI invokes `./bible-mcp quality` on pinned Node 24 and 26 container images, using the same developer command.
