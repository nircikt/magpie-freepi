# magpie-freepi

Hardened nircikt build of the FreePi provider plugin for magpie. Provider: `freepi` (free-pi). Login, ad keep-alive, daily check-in, quota routing and streaming pass-through run in the plugin; no Python proxy is needed. No MCP tools.

Authoritative install (pinned to this release):

```powershell
magpie plugin add github:nircikt/magpie-freepi#v0.2.16
magpie provider on freepi
```

Back up `plugin-auth.json`, `providers.json` and `plugins.json` before switching. Verify with: `magpie plugin list`, `magpie providers`, `magpie provider test freepi`, `magpie models`.

Sign in with GitHub device code, read an existing login state from a local Chrome / Edge / Brave / Chromium profile, or paste an existing free-pi Bearer token / FreePi Inference API key. "Read browser login state" now checks browser Local Storage, `~/.free-pi/agent/credentials.json` (free-pi-cli), `FREEPI_API_KEY` and `FREEPI_TOKEN` for a valid credential and validates it (`/v1/models` for API keys, `/me` for CLI JWTs); when the browser only holds a Clerk web session, it uses freepi.ai's own connect page (`from=dsh`) to exchange that signed-in session for a CLI JWT without a GitHub device code (a CDP-readable `__session` cookie makes it silent). Freepi now restricts unofficial clients on `api.freepi.ai/v1/chat/completions`; this plugin replicates the official `dsh-free-pi-official` install-key + `/dsh/frame/claim` + `/dsh/frame/beat` presence protocol so an existing GitHub CLI JWT works without an API key or visible ad bar, and falls back to `https://inference.freepi.ai/v1` when `FREEPI_API_KEY` is set or pasted. Tokens stay in magpie's `plugin-auth.json`; the upstream CLI JWT is a 90-day JWT with no refresh endpoint. Signing in means accepting [free-pi's terms](https://freepi.ai/terms) and [privacy policy](https://freepi.ai/privacy).

Each account allows one concurrent request. The plugin keeps the free tier alive with per-turn ads, claims the daily streak with a minimal free-model request, reads the live model catalog from `/client-version`, and streams responses through without buffering. Agent-facing request spellings are normalised to free-pi's CLI contract (`developer` → `system`, `max_completion_tokens` → `max_tokens`, reasoning/tool-turn fields) and model windows match the CLI's per-model context sizes, so long context and local file tools behave as the harness expects. Multiple accounts and routing stay in magpie.

MCP tools: none.

Development: `node scripts/check.mjs && node --test tests/*.test.mjs` (135 tests). Live probe: `FREEPI_TOKEN=... node scripts/probe-live.mjs`. Protocol and implementation details: [docs/protocol.md](docs/protocol.md).

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for the full history.

## License

MIT. Unaffiliated with free-pi.
