# Security

## What is protected, and how

| Risk | Protection |
|---|---|
| An agent sees a store token | Tokens are Cloudflare secrets. Agents only ever hold their own password. |
| A token is sent somewhere else | A store entry is only valid with a `*.myshopify.com` address; the token goes nowhere else. |
| A read-only agent writes | A read agent never sees the write tools. A mutation sent to `graphql_query` is refused after **parsing** the document, not by searching for words, so disguised, bundled or fragment-hidden mutations are caught. |
| A write agent writes where it should not | Policy (`clients`, `writeClients`, `allowMutations`, `blockMutations`) plus the master and per-store switches. Every write tool, shortcuts included, goes through the same checks. |
| A typo opens access | Unknown policy fields, wrong types and broken JSON lock the agent out. Missing switches mean **off**. |
| An agent pulls the whole store in one call | Pages are capped at 100 items, as in Shopify's official MCP. Batch JSON-RPC requests are refused: one call per request. |
| A password leaks | Replace or delete that agent's `AGENT_<NAME>` secret. Nothing else changes. |
| You cannot see what happened | One log line per call: agent, store, tool, status, cost, mutation names. No data, no tokens. |

## What it does not protect against

- **Someone with access to your Cloudflare account** can read the configuration and replace the code. Use two-factor sign-in on Cloudflare.
- **A write agent you allowed to write.** If a policy lets an agent run `productDelete`, it can delete products. Policies and switches decide; an agent's instructions are guidance, not a lock.
- **The token's own reach.** Shopify scopes are the outer limit. Give each app only the scopes you need.
- **The shared rate limit.** Shopify's API limit is per app per store. An agent using the same app as your other integrations shares their limit.
- **The `/k/<password>/mcp` address.** It puts the password in the URL, where it can appear in logs and browser history. Prefer the header.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's **private vulnerability reporting** on this repository (Security → Report a vulnerability). You will get a reply within a few days.
