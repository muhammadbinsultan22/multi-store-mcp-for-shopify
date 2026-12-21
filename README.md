<div align="center">

# Multi-Store MCP for Shopify

### Plug every Shopify store you run into Claude, ChatGPT and Cursor. Give each AI exactly the access you choose. Keep a kill switch for writes.

**One URL. Every store. Every AI agent. Its own rules.**

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Runs on Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![MCP](https://img.shields.io/badge/Model%20Context%20Protocol-server-111)](https://modelcontextprotocol.io)
[![Shopify Admin API 2026-10](https://img.shields.io/badge/Shopify%20Admin%20API-2026--10-95BF47?logo=shopify&logoColor=white)](https://shopify.dev/docs/api/admin-graphql)
[![Tests](https://img.shields.io/badge/tests-151%20passing-brightgreen)](test.mjs)

[![Multi-Store MCP for Shopify on Glama](https://glama.ai/mcp/servers/muhammadbinsultan22/multi-store-mcp-for-shopify/badges/score.svg)](https://glama.ai/mcp/servers/muhammadbinsultan22/multi-store-mcp-for-shopify)
[![M8ven Score](https://m8ven.ai/badge/mcp/muhammadbinsultan22-multi-store-mcp-for-shopify-wd9hhy?v=e0a1232fcd6546e5fbaa4fb512c30f31&variant=verified)](https://m8ven.ai/mcp/muhammadbinsultan22-multi-store-mcp-for-shopify-wd9hhy?s=readme)

</div>

---

**Multi-Store MCP for Shopify is a free, open-source MCP (Model Context Protocol) server that connects AI assistants such as Claude, ChatGPT and Cursor to many Shopify stores at once, through the Shopify Admin GraphQL API, with a separate access policy for each AI agent.** It runs as a single Cloudflare Worker that you deploy to your own account, and it is MIT licensed.

> *"Which of my 10 stores sold the most last week, and what was its best seller?"*
>
> One question. Ten stores. Answered from live Shopify data in seconds, by the AI you already use.

Shopify's own MCP is great when you are one merchant with one store. The moment you run **an agency, several brands, or a team of AI agents**, it stops fitting:

- It connects **one store at a time**, signed in as **you**, with **your** full permissions.
- There is no way to say *"this bot may only read"* or *"this one may change products but never touch orders."*
- Handing an AI a raw Admin API token gives it **everything that token can do**, with no brakes.

**Multi-Store MCP for Shopify** is one small server you deploy to your own Cloudflare account in about ten minutes. It holds your stores' tokens, so your AI agents never see them, and it gives every agent its own password and its own policy.

## What you get

| | |
|---|---|
| 🏪 **Every store, one connector** | Add a store with one secret. Your agent picks the store per question: `client: "store-a"`. |
| 🔐 **Per-agent policies** | Claude can write; the content bot can only read; ChatGPT sees two stores and no customer data. A few lines of JSON each. |
| 🛑 **Kill switches for writes** | A master switch and one per store, both **off by default**. Flip them in the Cloudflare dashboard; it takes effect instantly, with no redeploy. |
| 🧠 **The official tool set** | `graphql_schema`, `graphql_query`, `graphql_mutation`, `run_analytics_query` (ShopifyQL), collections, shop info, plus 6 write shortcuts: the same shapes as Shopify's official MCP. |
| 🧾 **The whole Admin API** | Generated from Shopify's own schema: **298 read queries, 537 mutations, 696 official filters**. Nothing hand-maintained, nothing missing. |
| 🧱 **Reads can't write** | Every GraphQL document is **parsed**, not pattern-matched. Disguised mutations, bundled operations, introspection and 10,000-row pages are refused before anything reaches Shopify. |
| 🔑 **Tokens never leave the server** | Stored as Cloudflare secrets and sent only to `*.myshopify.com`. Agents get a password you can revoke in one click. |
| 🔄 **Expiring tokens handled** | Fixed tokens, **Dev Dashboard client credentials** (24-hour tokens, fetched and cached automatically) or your own token endpoint. |
| 📜 **Audit log** | Every call logs which agent, which store, which tool, the result and the cost. Never data, never tokens. |
| 💸 **Free to run for most teams** | A single Cloudflare Worker. Cloudflare's free plan allows 100,000 requests a day at the time of writing. |

## Ask your stores anything

Once it is connected, just talk to your agent:

- *"Compare sales across all my stores this month, and flag any that dropped more than 20%."*
- *"Which products are out of stock in store-b but selling fast in store-c?"*
- *"Show orders from Karachi tagged COD in the last 7 days."* (uses Shopify's own filters and ShopifyQL)
- *"Draft every product in the 'Winter 2025' collection."* (a write: only if that agent's policy and the store's switch allow it)
- *"Create a 15% code for the Bundles collection starting Friday, for VIP customers only."*

## How it compares

| | Raw Admin API token | Shopify's official MCP | **Multi-Store MCP for Shopify** |
|---|---|---|---|
| Stores per connection | 1 | 1 | **All of them** |
| Signs in as | the token | you (full access) | **each agent separately** |
| Read-only agents | ❌ | ❌ | ✅ |
| Per-agent store, tool and mutation rules | ❌ | ❌ | ✅ |
| Write kill switch | ❌ | ❌ | ✅ master + per store |
| Mutations hidden inside "read" calls blocked | ❌ | ✅ | ✅ |
| Self-hosted, tokens in your own account | ✅ | ❌ | ✅ |

## Quick start (about 10 minutes)

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up), [Node.js 20+](https://nodejs.org) and an Admin API access token (or Dev Dashboard app credentials) for each store.

```bash
git clone https://github.com/muhammadbinsultan22/multi-store-mcp-for-shopify
cd multi-store-mcp-for-shopify
npm install
npm test                       # 151 tests + stdio check + schema checks, no keys, no network needed
npx wrangler login
npx wrangler deploy
```

Add a store (paste the value when asked; it is never stored in a file):

```bash
npx wrangler secret put SHOPIFY_STORE_A      # value:  store-a.myshopify.com|shpat_xxxxxxxx
```

Add an agent and its password (16+ random characters):

```bash
npx wrangler secret put AGENT_CLAUDE         # value:  a long random password
```

Then connect your AI: **URL** `https://multi-store-mcp-for-shopify.<you>.workers.dev/mcp`, **header** `Authorization: Bearer <that password>`. Ask it to run `list_clients`. Done.

**Agents are read-only until you say otherwise.** Full walkthrough, step by step: [docs/SETUP.md](docs/SETUP.md).

## Run it locally instead (stdio or Docker)

Prefer to keep everything on your own computer? The same server runs locally over stdio for MCP clients that start a command, such as Claude Desktop or Cursor. Clone the repo, run `npm install`, then add this to your client's MCP config:

```json
{
  "mcpServers": {
    "multi-store-shopify": {
      "command": "node",
      "args": ["/path/to/multi-store-mcp-for-shopify/stdio.mjs"],
      "env": {
        "SHOPIFY_STORE_A": "store-a.myshopify.com|shpat_xxxxxxxx",
        "LOCAL_POLICY": "{\"access\":\"read\"}"
      }
    }
  }
}
```

Stores, switches and the policy come from environment variables with the same names as the Worker's settings (`SHOPIFY_<STORE>`, `WRITES_ENABLED`, `WRITES_<STORE>`, and `LOCAL_POLICY` for the one local agent). Without `LOCAL_POLICY`, every tool is listed but nothing can write until `WRITES_ENABLED` and the store's `WRITES_<STORE>` are `on`.

Or run it in Docker, served over HTTP by [mcp-proxy](https://github.com/punkpeye/mcp-proxy) at `http://localhost:8080/mcp`:

```bash
docker build -t multi-store-mcp-for-shopify .
docker run --rm -p 8080:8080 -e SHOPIFY_STORE_A="store-a.myshopify.com|shpat_xxx" multi-store-mcp-for-shopify
```

The local modes have no password: only the program that starts the server (or whoever can reach port 8080) can use it. For shared or remote use, deploy the Worker.

## Policies in 30 seconds

Each agent gets an optional `POLICY_<AGENT>` variable. No policy means read-only on every store.

```json
{
  "access": "write",
  "clients": ["store-a", "store-b"],
  "writeClients": ["store-a"],
  "blockMutations": ["@official", "productDelete"],
  "blockQueries": ["customer*"],
  "instructions": "Always confirm a write with me first."
}
```

- `@official` pulls in the list of mutations Shopify's own MCP refuses: refunds, order cancel and capture, mark-as-paid, gift cards, theme publish and delete, bulk mutations.
- Wildcards (`giftCard*`, `customer*`) work everywhere.
- A typo in a policy **locks that agent out** instead of quietly giving it more access.

Every field, with ready-made examples: [docs/POLICIES.md](docs/POLICIES.md) · [examples/policies](examples/policies).

## The tools

| Read | Write (write agents only, switches on) |
|---|---|
| `list_clients` · `get_shop_info` · `check_access` | `graphql_mutation` |
| `graphql_schema` · `graphql_query` | `create_collection` · `update_collection` · `add_to_collection` |
| `run_analytics_query` (ShopifyQL) | `bulk_update_product_status` |
| `search_collections` · `get_uploaded_files` | `create_discount` · `set_inventory` |

What each one does and accepts: [docs/TOOLS.md](docs/TOOLS.md).

## Safety model

1. **Agent password**: which agent is this? Unknown passwords get `401`.
2. **Agent policy**: may this agent use this store, this tool, this query or this mutation?
3. **Store switches**: is writing switched on globally, and for this store?
4. **Document guard**: is this really one query, or one mutation, within the page limits?
5. **Shopify itself**: the token's own scopes. Shopify's errors come back word for word.

A write runs only if **all five** say yes. Details, the threat model and how to report a vulnerability: [docs/SECURITY.md](docs/SECURITY.md).

## Listed on Glama

Multi-Store MCP for Shopify is listed in the [Glama MCP server directory](https://glama.ai/mcp/servers/muhammadbinsultan22/multi-store-mcp-for-shopify). There you can browse the server's tools and check its quality score, and try MCP servers online with Glama's [MCP Inspector](https://glama.ai/mcp/inspector).

[![Multi-Store MCP for Shopify MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/muhammadbinsultan22/multi-store-mcp-for-shopify/badges/card.svg)](https://glama.ai/mcp/servers/muhammadbinsultan22/multi-store-mcp-for-shopify)

## FAQ

### How do I connect Claude to multiple Shopify stores?
Deploy Multi-Store MCP for Shopify to Cloudflare, add each store's Admin API token as a secret (`SHOPIFY_<STORE>`), and add it to Claude as a custom connector with one URL. Claude then picks the store per question with the `client` argument. See the [quick start](#quick-start-about-10-minutes).

### How do I give an AI agent read-only access to a Shopify store?
Give that agent its own password with no policy: agents without a policy are read-only on every store. A read-only agent never sees the write tools, and every query it sends is parsed so a hidden mutation cannot get through.

### Can ChatGPT or Cursor use my Shopify store data?
Yes. Any AI app that supports remote MCP servers can connect with the same URL and its own password. Apps that cannot send a header can use the `/k/<password>/mcp` address.

### How is this different from Shopify's official MCP server?
Shopify's official MCP connects one store at a time, signed in as you. Multi-Store MCP for Shopify connects many stores through one URL, gives each AI agent its own password and policy, and adds write kill switches. Its tools copy the official ones (`graphql_query`, `graphql_mutation`, `graphql_schema`, `run_analytics_query`…).

### Is it safe to let an AI write to my Shopify store?
Writes are off by default. A write runs only when the agent's policy allows it, the master switch is on, that store's switch is on, and the token's Shopify scopes allow it. You can block refunds, cancellations, gift cards and theme publishing with one word: `@official`.

### Is this an official Shopify product?
No. It is an independent open-source project that uses Shopify's public Admin API. See the [trademark note](#trademarks).

### Does it store my data?
No. It passes each request through to Shopify and keeps nothing except a short-lived token cache in memory.

### My store's app has an IP allowlist.
Add Cloudflare's network to it (Dev Dashboard → app → Settings → IP allowlist → Networks). See [docs/SETUP.md](docs/SETUP.md#ip-allowlists).

More questions answered in [docs/FAQ.md](docs/FAQ.md).

## Contributing

Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Run `npm test` before opening a PR. If this saves you time, **a ⭐ helps other store owners find it.**

## License

[MIT](LICENSE). Use it, change it, sell services on top of it. Just keep the copyright notice.

## Trademarks

Shopify is a trademark of Shopify Inc. This project is not affiliated with, endorsed by or sponsored by Shopify Inc. Claude, ChatGPT, Cursor and Cloudflare are trademarks of their respective owners.
