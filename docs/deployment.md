# Docker-first deployment and CLI

## Host requirements and data layout

Docker Engine, Docker Compose v2 and a POSIX-compatible shell are required. No host Node.js, npm, SQLite or build toolchain is used. Linux is the supported host platform until other platforms are tested.

`./bible-mcp setup` creates `.env` only if missing and creates private `var/data`, `var/backups` and `var/config` directories. It also creates an empty deny-all `var/config/entitlements.json` policy and empty `var/config/versification-mappings.json` file if absent. Configuration files are owner/group readable (directory mode 0750, file mode 0640); the wrapper supplies the host primary group ID to the non-root production container for read-only access. Edit the entitlement file only after validating edition rights and mapping local account IDs or groups created through `./bible-mcp invite` and `./bible-mcp users`. Add mappings only when their exact OSIS correspondences have been verified against both editions.

Development and production store SQLite under `var/data`; both use the same private host bind mount so editions, accounts, passkeys and MCP grants imported or created during development are available to production. Production mounts data read-write and entitlements plus versification mappings read-only at `/config`. `.dockerignore` excludes environment files, private data, databases, OSIS/XML files and build output. Never copy Bible sources into images or build contexts. Production runs as non-root with a read-only root filesystem and no published port. Put a TLS reverse proxy in front of the container and set `PUBLIC_BASE_URL` to its canonical HTTPS origin; proxy forwarding headers are not used to construct security metadata.

## Built-in OAuth, passkeys and accounts

Set `PUBLIC_BASE_URL` in `.env` to the canonical public HTTPS origin (for example `https://bible-mcp.example.org`). When it is blank, `/mcp` returns HTTP 503 and only `/health` is served. `PUBLIC_BASE_URL` is the OAuth issuer and the base for RFC 9728 protected-resource metadata, RFC 8414 authorization-server metadata, WebAuthn RP ID/origin and the canonical `${PUBLIC_BASE_URL}/mcp` resource. No external identity provider is needed. Set `ALLOWED_ORIGINS` to a comma-separated list of additional HTTPS origins when browser-based MCP clients such as ChatGPT call `/mcp` or discovery endpoints from their own origin (for example `https://chatgpt.com,https://chat.openai.com`). `PUBLIC_BASE_URL` is always allowed, and requests without an `Origin` header continue to work for non-browser clients.

The application implements Authorization Code with mandatory PKCE `S256`, public clients with `token_endpoint_auth_method: none`, RFC 7591 dynamic client registration, refresh tokens after consent (rotating, 14-day lifetime, replay chain revocation), resource indicators restricted to the single MCP resource, and disabled CIMD, implicit, client credentials, device flow, introspection and userinfo. `OAUTH_REQUIRED_SCOPE` defaults to `bible:read`. Optional `APP_SECRET` must contain at least 32 characters; if blank, the app generates and persists a random secret in `var/data/auth-secret` (mode 0600). The RSA OAuth signing key is generated once in `var/data/oauth-signing-key.json` (mode 0600). Keep these files private.

Create accounts with one-time 24-hour invitations:

```text
./bible-mcp invite [--admin]
```

The command prints `${PUBLIC_BASE_URL}/invite?token=...`. The first registered account automatically receives administrator rights; use `--admin` for additional administrators. The account is protected by a WebAuthn passkey (no password). The browser then shows an explicit consent page for each OAuth client. Signed-in users can open `/account` to add or revoke passkeys, inspect active MCP grants, revoke a grant immediately, and sign out. Passkey API and consent submissions require same-origin requests; consent also requires a CSRF token. Production cookies use the `__Host-bible_mcp` name with `Secure`, `HttpOnly` and `SameSite=Strict`.

Administrative CLI commands:

| Command                      | Behavior                                                                           |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| `invite [--admin]`           | Create a one-time invitation and print its URL. Requires `PUBLIC_BASE_URL`.        |
| `users`                      | List local accounts with ID, display name, role, status, groups and creation time. |
| `users --revoke ID`          | Revoke an account, its sessions, MCP grants and provider tokens.                   |
| `users --grant-admin ID`     | Grant administrator rights to an active account.                                   |
| `users --groups ID GROUP...` | Replace an active account's group list.                                            |

Local account IDs and groups are the subjects matched by `var/config/entitlements.json`. Authentication alone does not grant edition rights; a missing or incomplete entitlement policy denies access.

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
| `invite [--admin]`         | Print a one-time local account invitation URL.                                                                          |
| `users [OPTIONS]`          | List or administer local accounts and groups.                                                                           |
| `backup DESTINATION`       | Create a private SQLite online backup without overwriting an existing file.                                             |
| `restore BACKUP --confirm` | Restore a validated backup; requires app shutdown and retains the prior database file.                                  |
| `update`                   | Not implemented; no implicit image pull or Git operation.                                                               |

Import never changes or stores the source OSIS file. Edition identifiers are immutable; a duplicate import fails. Backup uses SQLite's online backup API and refuses to overwrite a destination. Restore validates SQLite integrity, schema, foreign keys and edition records, requires `--confirm`, stops the production app first, and retains the prior database file. Backups include edition data, accounts, passkeys, local grants and OAuth artifacts, but do not include `.env`, `auth-secret`, the OAuth signing key, entitlement policy or versification mappings; protect and back up those separately. Normal shutdown never removes persistent data.

Start the resource server with `COMPOSE_PROFILES=production ./bible-mcp up -d app`. The internal health check is at `/health`; no port is published. Attach a TLS reverse proxy to the Compose network or a deployment-specific network override and route it to container port 3000. CI invokes `./bible-mcp quality` on pinned Node 24 and 26 container images, using the same developer command.
