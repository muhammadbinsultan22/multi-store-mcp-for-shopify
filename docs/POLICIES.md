# Agent policies

Every agent has a password (`AGENT_<NAME>`, a secret) and an optional policy (`POLICY_<NAME>`, a JSON variable). `AGENT_CONTENT_BOT` goes with `POLICY_CONTENT_BOT`.

**No policy = read-only on every store.** A policy that is not valid JSON, has a misspelt field or a wrong type **locks the agent out** with a clear error, until it is fixed. It never falls back to more access.

## Fields

| Field | Default | Meaning |
|---|---|---|
| `access` | `"read"` | `"read"` or `"write"`. A read agent never even sees the write tools. |
| `clients` | `["*"]` | Stores the agent can use at all. Other stores are invisible to it. |
| `writeClients` | `["*"]` | Stores it may write to. The store's own `WRITES_<STORE>` switch must be `on` too. |
| `tools` | `["*"]` | Tools it may use. `list_clients` is always available. |
| `allowMutations` | `["*"]` | Only these mutations may run. |
| `blockMutations` | `[]` | These mutations never run. `"@official"` = the official MCP's blocked list (below). |
| `allowQueries` | `["*"]` | Only these top-level read queries may run (`products`, `orders`…). |
| `blockQueries` | `[]` | These read queries never run, e.g. `"customer*"`. |
| `protectLiveTheme` | `false` | `true` = theme file writes are refused on the live (published) theme. |
| `instructions` | `""` | Text the agent receives when it connects: your rules in plain words. |

## Names and wildcards

- `"*"`: everything
- `"productUpdate"`: exactly that name
- `"giftCard*"`: everything starting with `giftCard`

Mutation rules apply to every write tool, shortcuts included: if `productUpdate` is blocked, `bulk_update_product_status` and `add_to_collection` (which use it) are blocked too. Query rules apply to `graphql_query`, to queries sent through `graphql_mutation` and to `get_uploaded_files`.

## `@official`

The mutations Shopify's official MCP refused when tested on a development store (with fake ids, nothing changed):

`refundCreate`, `returnProcess`, `orderCancel`, `orderCapture`, `orderMarkAsPaid`, `themeDelete`, `themePublish`, `bulkOperationRunMutation`, every `giftCard…` and every `storefrontAccessToken…` mutation.

Add `"protectLiveTheme": true` to also copy its rule about the live theme.

## Examples

Ready to paste: [examples/policies](../examples/policies).

**A developer agent with full access to two stores:**

```json
{ "access": "write", "clients": ["store-a", "store-b"], "instructions": "Confirm every write with me, naming the store and the exact change." }
```

**A safe operations agent that behaves like the official MCP:**

```json
{ "access": "write", "blockMutations": ["@official"], "protectLiveTheme": true }
```

**A merchandising agent that can only touch products and collections:**

```json
{ "access": "write", "allowMutations": ["product*", "collection*", "publishablePublish", "tags*"] }
```

**A content or reporting agent with no customer data:**

```json
{
  "access": "read",
  "tools": ["get_shop_info", "graphql_schema", "graphql_query", "run_analytics_query", "search_collections", "get_uploaded_files"],
  "blockQueries": ["customer*"],
  "instructions": "Read only. Never quote customer names, emails, phones or addresses."
}
```

Note that `blockQueries` blocks top-level queries only. Orders still carry customer details inside them; if an agent must never see customer data, also block `order*` and `draftOrder*` and give it `run_analytics_query` for sales figures.
