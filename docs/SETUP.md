# Setup, step by step

About 10 minutes for the first store, about 1 minute for each store after that.

## What you need

- A free [Cloudflare account](https://dash.cloudflare.com/sign-up)
- [Node.js 20 or newer](https://nodejs.org)
- [Python 3](https://www.python.org/downloads/), only if you want to rebuild the Shopify schema catalog yourself (a ready-made one ships in `src/catalog.json`)
- For each store, **one** of:
  - an Admin API access token (`shpat_…` from a custom app, or `shpca_…` from an app installed through OAuth), or
  - the client ID and secret of a **Dev Dashboard app in the same organization as the store** (see [TOKENS.md](TOKENS.md))

## 1. Get the code and check it

```bash
git clone https://github.com/muhammadbinsultan22/multi-store-mcp-for-shopify
cd multi-store-mcp-for-shopify
npm install
npm test
```

`npm test` runs 151 tests against a fake Shopify, plus a check of every built-in GraphQL document against Shopify's real schema. It needs no keys and no network. If you skip `python build.py`, the schema check is skipped; the tests still run.

## 2. Deploy the Worker

```bash
npx wrangler login
npx wrangler deploy
```

Wrangler prints your address, for example `https://multi-store-mcp-for-shopify.<your-subdomain>.workers.dev`. Opening it in a browser shows `{"ok":true,...}`. Right now it refuses every call, because no store and no agent exist yet.

## 3. Add your stores

Pick a short name for each store (`store-a`, `acme`, `brand-uk`…). Lowercase letters, numbers and dashes. In secret names, use capitals and underscores: `brand-uk` → `SHOPIFY_BRAND_UK`.

**With a fixed token:**

```bash
npx wrangler secret put SHOPIFY_STORE_A
# paste:  store-a.myshopify.com|shpat_xxxxxxxxxxxxxxxx
```

**With a Dev Dashboard app (24-hour tokens):**

```bash
npx wrangler secret put SHOPIFY_STORE_B
# paste:  store-b.myshopify.com|client_credentials
npx wrangler secret put APP_STORE_B
# paste:  <client id>|<client secret>
```

Wrangler asks for the value, so it never lands in your shell history or a file. The store shows up at once; no redeploy needed.

## 4. Add your agents

One password per agent, at least 16 random characters, different for each. A password manager or `openssl rand -base64 32` will make one.

```bash
npx wrangler secret put AGENT_CLAUDE
npx wrangler secret put AGENT_CONTENT_BOT
```

**With no policy, an agent is read-only on every store.** To give it more (or less), add a policy: see step 6.

## 5. Connect each AI

| Setting | Value |
|---|---|
| URL | `https://multi-store-mcp-for-shopify.<your-subdomain>.workers.dev/mcp` |
| Authentication | none / no OAuth |
| Header | `Authorization: Bearer <the agent's password>` (or `X-API-Key: <password>`) |

**Claude (claude.ai, desktop, Claude Code):** Settings → Connectors → Add custom connector → paste the URL → Authentication: **No sign-in** → Request header `Authorization` = `Bearer <password>`.

**Apps that cannot send a header:** put the password in the address instead: `https://…workers.dev/k/<password>/mcp`. This is weaker, because now the address is the secret. Prefer it only for read-only agents.

**One store only:** use `/<store-name>` instead of `/mcp`, for example `https://…workers.dev/store-a`. Tools then need no `client` argument.

Test it by asking the agent to run `list_clients`.

## 6. Policies and write switches

Policies are plain JSON variables, so you can edit them in the dashboard: **Workers & Pages → multi-store-mcp-for-shopify → Settings → Variables and Secrets → Add → Text**.

| Variable | Example |
|---|---|
| `POLICY_CLAUDE` | `{"access":"write","instructions":"Confirm every write with me first."}` |
| `WRITES_ENABLED` | `on` |
| `WRITES_STORE_A` | `on` |

A write runs only when the agent's policy says `"access": "write"` **and** `WRITES_ENABLED` is `on` **and** that store's `WRITES_<STORE>` is `on`. To stop every write at once, set `WRITES_ENABLED` to `off`.

`keep_vars = true` in `wrangler.toml` means a later `wrangler deploy` never resets what you set in the dashboard. You can also set variables from the command line: `npx wrangler deploy --var WRITES_ENABLED:on`.

All policy fields: [POLICIES.md](POLICIES.md).

## IP allowlists

Shopify now asks custom apps to use an IP allowlist. If a call answers `This app's IP restrictions don't allow requests from <address>`, add Cloudflare's network to the app: **Dev Dashboard → your app → Settings → IP allowlist → Networks (ASN)**. Cloudflare Workers were seen calling from **ASN 132892** (and Cloudflare's main network is **13335**). Look up the address in the error to confirm (for example on [RIPEstat](https://stat.ripe.net)). The token is still required; the allowlist is an extra check.

## Logs

Cloudflare dashboard → the Worker → **Logs**. Each call is one line: time, agent, store, tool, status, cost, and for writes the mutation names. No store data and no tokens are logged.

## Updating

```bash
git pull
npm install
npm test
npx wrangler deploy
```

Your secrets, policies and switches stay as they are.
