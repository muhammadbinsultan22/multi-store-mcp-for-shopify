# Tools

All tools take a `client` argument (the store name) except `graphql_schema`, which needs no store. On a single-store address (`/<store>`), `client` is not needed.

Every reply is Shopify's own answer, passed back unchanged, including Shopify's error messages (for example `Access denied for customers field. Required access: read_customers access scope.`).

## Read tools

| Tool | What it does |
|---|---|
| `list_clients` | The stores this agent can use, its access, and whether writes are on for each. |
| `get_shop_info` | Name, domain, plan, currency, timezone, country. |
| `check_access` | The app token's scopes, and whether this agent may write to this store. |
| `graphql_schema` | Shopify's official Admin schema (API 2026-10), built into the server: `operation: "query"` or `"mutation"` lists names (with `search`), `field_name` shows one with its arguments and **its official filters**, `operation: "schema"` + `type_name` shows a type. No store call. |
| `graphql_query` | Runs **one** read query (several fields in it are fine). Refused before Shopify: mutations, subscriptions, several operations, introspection, `first`/`last` over 100, unknown top-level fields. `first`/`after` fill declared `$first`/`$after` variables. |
| `run_analytics_query` | One ShopifyQL query: `FROM sales SHOW total_sales, orders GROUP BY product_title SINCE -30d UNTIL today ORDER BY total_sales DESC LIMIT 10`. Needs `read_reports`. ShopifyQL has no write commands. |
| `search_collections` | Collections with Shopify's collection filters, up to 50 per call. |
| `get_uploaded_files` | Files in Content → Files with their URLs; filter by `since` and Shopify's file filters. |

## Write tools

Only listed for agents whose policy says `"access": "write"`. A call runs only when `WRITES_ENABLED` and the store's `WRITES_<STORE>` are both `on`, and the agent's policy allows the store and every mutation involved.

| Tool | What it does |
|---|---|
| `graphql_mutation` | One GraphQL operation, which may hold several mutation fields, like the official tool. Writes with `userErrors` are reported as `Mutation failed with N error(s): - message (field)`. |
| `create_collection` | Manual (`productIds`) or smart (`ruleSet`) collection, then publishes it to the Online Store. Rule columns: TAG, TITLE, TYPE, VENDOR, VARIANT_PRICE (in the store's currency), VARIANT_INVENTORY. |
| `update_collection` | Title, description, image or sort order. |
| `add_to_collection` | Up to 50 products into a manual collection. |
| `bulk_update_product_status` | ACTIVE / DRAFT / ARCHIVED on up to 50 products, or a collection's first 50. |
| `create_discount` | Percentage code for products, a collection or everything; all customers or named segments; optional minimum. Without an audience it lists the store's segments and creates nothing. |
| `set_inventory` | Available quantity for one item at one location, with `compareQuantity` so it fails safely if stock changed since you read it. |

### Collections in API 2026-10

Shopify builds collections from "sources". `create_collection` translates the simple rule format above; other rule types and rule changes on an existing collection go through `graphql_mutation` (`collectionCreate` / `collectionUpdate` with `sources`). Look them up with `graphql_schema`.

## Not included

Some tools in Shopify's official MCP run on Shopify's own internal services rather than a store's Admin API, so they cannot be offered here: creating stores, business names, domains, sample catalogs, Shopify Collective, Digital Products, the theme sandbox and screenshots, the upload picker and the docs search.
