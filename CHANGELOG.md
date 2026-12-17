# Changelog

## 1.1.0 (2026-12)

- Run locally over stdio (`node stdio.mjs`) for MCP clients that start a command, configured with environment variables; one local agent with `LOCAL_POLICY`.
- Dockerfile: the server behind mcp-proxy over HTTP on port 8080, as a non-root user.
- `glama.json`, Dependabot updates and the Glama card badge.
- `test-stdio.mjs`: end-to-end check of the stdio mode.

## 1.0.0 (2026-12) - Multi-Store MCP for Shopify

First public release.

- One MCP server for many Shopify stores, on Cloudflare Workers.
- Tools: `list_clients`, `get_shop_info`, `check_access`, `graphql_schema`, `graphql_query`, `run_analytics_query`, `search_collections`, `get_uploaded_files`, `graphql_mutation` and 6 write shortcuts.
- Shopify Admin API 2026-10 catalog generated from Shopify's schema: 298 queries, 537 mutations, 696 official filters.
- Per-agent passwords and JSON policies; master and per-store write switches, off by default.
- Token modes: fixed token, Dev Dashboard client credentials (24-hour tokens), own token endpoint.
- 151 tests, plus schema validation of every built-in document.
