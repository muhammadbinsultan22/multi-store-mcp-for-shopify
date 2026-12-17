# FAQ

**Is this made by Shopify?**
No. It is an independent open-source project built on Shopify's public Admin GraphQL API. It copies the shape of the tools in Shopify's official MCP so agents that know one feel at home in the other.

**Why not just use Shopify's official MCP?**
Use it if you are one merchant with one store and want your AI to act as you. Use this when you manage several stores, run several agents, or need read-only agents, per-agent rules and a write kill switch.

**Which AI apps work with it?**
Any app that supports remote MCP servers over HTTP: Claude (claude.ai, desktop, Claude Code), ChatGPT where custom connectors are available, Cursor and others. If an app cannot send a header, use the `/k/<password>/mcp` address.

**Does it store my store's data?**
No. Each call is passed to Shopify and the reply passed back. The only thing kept is a short-lived token cache in memory (for expiring tokens).

**What does it cost?**
It is a single Cloudflare Worker. Cloudflare's free plan allows 100,000 requests a day at the time of writing; most teams never pay.

**Which Shopify API version?**
2026-10, pinned. To move to a newer one, change `API_VERSION` in `build.py`, run `python build.py --refresh` and `npm test`, then deploy.

**Why are writes off when I just added a write agent?**
Writes need three things: the agent's policy says `"access": "write"`, `WRITES_ENABLED` is `on`, and that store's `WRITES_<STORE>` is `on`. Missing means off.

**Analytics says access denied.**
`run_analytics_query` needs the `read_reports` scope on the store's app. Add it to the app, or use `graphql_query` instead.

**Old orders are missing.**
Orders older than 60 days need the `read_all_orders` scope.

**"This app's IP restrictions don't allow requests from …"**
Add Cloudflare's network to the app's IP allowlist. See [SETUP.md](SETUP.md#ip-allowlists).

**Can I use it for client stores my agency does not own?**
Yes, with each store owner's permission and an app installed on their store. You are responsible for following Shopify's terms and your agreements with your clients.
