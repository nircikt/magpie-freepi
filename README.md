# magpie-freepi

Hardened nircikt build of the FreePi provider plugin for magpie. Provider: `freepi` (free-pi). Login, ad keep-alive, daily check-in, quota routing and streaming pass-through run in the plugin; no Python proxy is needed. No MCP tools.

Authoritative install (pinned to this release):

```powershell
magpie plugin add github:nircikt/magpie-freepi#v0.2.14
magpie provider on freepi
```

Back up `plugin-auth.json`, `providers.json` and `plugins.json` before switching. Verify with: `magpie plugin list`, `magpie providers`, `magpie provider test freepi`, `magpie models`.

Sign in with GitHub device code, read an existing login state from a local Chrome / Edge / Brave / Chromium profile, or paste an existing free-pi Bearer token. Reading the browser profile only works when the browser holds a FreePi API token; free-pi's web app uses a Clerk session cookie for `/me`, so if only that session is found the login method automatically falls back to the GitHub device-code flow (leveraging an already signed-in GitHub browser session). Tokens stay in magpie's `plugin-auth.json`; the upstream token is a 90-day JWT with no refresh endpoint. Signing in means accepting [free-pi's terms](https://freepi.ai/terms) and [privacy policy](https://freepi.ai/privacy).

Each account allows one concurrent request. The plugin keeps the free tier alive with per-turn ads, claims the daily streak with a minimal free-model request, reads the live model catalog from `/client-version`, and streams responses through without buffering. Agent-facing request spellings are normalised to free-pi's CLI contract (`developer` → `system`, `max_completion_tokens` → `max_tokens`, reasoning/tool-turn fields) and model windows match the CLI's per-model context sizes, so long context and local file tools behave as the harness expects. Multiple accounts and routing stay in magpie.

MCP tools: none.

Development: `node scripts/check.mjs && node --test tests/*.test.mjs` (109 tests). Live probe: `FREEPI_TOKEN=... node scripts/probe-live.mjs`. Protocol and implementation details: [docs/protocol.md](docs/protocol.md).

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for the full history.

## License

MIT. Unaffiliated with free-pi.
