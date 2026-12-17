# Store tokens: three modes

Each store is one secret, `SHOPIFY_<STORE>`, whose value starts with the store's `myshopify.com` address. The token is only ever sent to that address.

## 1. A fixed Admin API token

```
SHOPIFY_STORE_A = store-a.myshopify.com|shpat_xxxxxxxxxxxxxxxx
```

For tokens that do not expire: custom apps created in the Shopify admin (`shpat_`), and offline tokens from apps installed through OAuth (`shpca_`).

## 2. Dev Dashboard app with client credentials (24-hour tokens)

```
SHOPIFY_STORE_B = store-b.myshopify.com|client_credentials
APP_STORE_B     = <client id>|<client secret>
```

Shopify's [client credentials grant](https://shopify.dev/docs/apps/build/dev-dashboard/get-api-access-tokens). The Worker asks `https://<store>/admin/oauth/access_token` for a token, caches it until about 10 minutes before it expires (Shopify gives 24 hours), then asks again. Nothing to renew by hand.

**Limit, set by Shopify:** this only works when the app and the store belong to the **same organization** in the Dev Dashboard. For a store owned by someone else, use mode 1 (an OAuth-installed app's token) or mode 3.

Status: built and tested against a fake Shopify that follows Shopify's documented request and reply. Please open an issue if a live store answers differently.

## 3. Your own token endpoint

```
SHOPIFY_STORE_C = store-c.myshopify.com|broker
BROKER_STORE_C  = https://your-token-service.example.com/token|<password>
```

For setups where something else already holds and refreshes the store's token. The Worker sends:

```http
POST <your endpoint>
Content-Type: application/json

{ "action": "token", "secret": "<password>" }
```

and expects:

```json
{ "ok": true, "shop": "store-c.myshopify.com", "accessToken": "…", "expiresAt": "2026-12-31T23:00:00Z" }
```

`shop` must match the store, or the token is refused. The token is cached for at most 25 minutes, and refetched 20 minutes before `expiresAt`. The endpoint must be `https://`. You can also put the address in the store entry (`store-c.myshopify.com|broker|https://…`) and only the password in `BROKER_STORE_C`.

## Scopes

The Worker can never do more than the token's own scopes allow. `check_access` lists them. Useful ones:

| Scope | Needed for |
|---|---|
| `read_products`, `read_orders` | most reads |
| `read_all_orders` | orders older than 60 days |
| `read_reports` | `run_analytics_query` (ShopifyQL) |
| `write_products` | product and collection shortcuts |
| `write_discounts` | `create_discount` |
| `write_inventory` | `set_inventory` |
| `read_files` | `get_uploaded_files` |
