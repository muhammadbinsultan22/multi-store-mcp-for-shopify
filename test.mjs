// Local tests with a fake Shopify: node test.mjs   (no keys, no network)
import worker, { checkReadOnly, checkMutation, blockedReason, findAgent, parsePolicy, matches, DEFAULT_POLICY } from "./src/worker.js";

let pass = 0;
let failed = 0;
const ok = (cond, label) => {
  if (cond) pass++;
  else {
    failed++;
    console.log("FAIL:", label);
  }
};

// ---- fake Shopify ----
const calls = [];
const bridgeCalls = [];
const ccCalls = [];
const DENIED = { message: "Access denied for customers field. Required access: `read_customers` access scope.", extensions: { code: "ACCESS_DENIED" } };
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), init });
  if (String(url).endsWith("/admin/oauth/access_token")) {
    const form = new URLSearchParams(init.body);
    ccCalls.push({ url: String(url), form, contentType: init.headers["content-type"] });
    if (form.get("client_secret") !== "cc-secret") return new Response(JSON.stringify({ error: "invalid_client", error_description: "Client credentials are invalid" }), { status: 401 });
    return new Response(JSON.stringify({ access_token: "cc-tok-" + ccCalls.length, scope: "read_products", expires_in: 86399 }), { status: 200 });
  }
  const body = JSON.parse(init.body);
  if (String(url).startsWith("https://tokens.example.com/")) {
    bridgeCalls.push(body);
    if (body.secret !== "bridge-secret") return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, shop: "brokered.myshopify.com", accessToken: "tok-" + bridgeCalls.length, expiresAt: new Date(Date.now() + 50 * 60000).toISOString() }), { status: 200 });
  }
  const reply = (o) => new Response(JSON.stringify(o), { status: 200 });
  if (body.query.includes("theme(id:")) return reply({ data: { theme: { id: body.variables.id, role: body.variables.id.endsWith("/1") ? "MAIN" : "UNPUBLISHED" } } });
  if (body.query.includes("customers(")) return reply({ data: { customers: null }, errors: [DENIED] });
  if (body.query.includes("publications(")) return reply({ data: { publications: { nodes: [{ id: "gid://shopify/Publication/7", name: "Online Store" }] } } });
  if (body.query.includes("segments(")) return reply({ data: { segments: { nodes: [{ id: "gid://shopify/Segment/5", name: "VIP Customers" }] } } });
  if (body.query.includes("collectionCreate")) return reply({ data: { collectionCreate: { collection: { id: "gid://shopify/Collection/42", title: "x", handle: "x" }, userErrors: [] } } });
  if (body.query.includes("shop { currencyCode }")) return reply({ data: { shop: { currencyCode: "PKR" } } });
  if (body.query.includes("productDelete")) return reply({ data: { productDelete: { userErrors: [{ field: ["id"], message: "Product does not exist" }] } } });
  if (body.query.includes("shopifyqlQuery")) {
    return reply(
      body.variables.q.includes("bad_column")
        ? { data: { shopifyqlQuery: { parseErrors: ["Column Not Found: Column 'bad_column' not found"], tableData: null } } }
        : { data: { shopifyqlQuery: { parseErrors: [], tableData: { columns: [{ name: "orders" }], rows: [{ orders: 3 }] } } } }
    );
  }
  return reply({ data: { shop: { name: "Test" } }, extensions: { cost: { actualQueryCost: 2 } } });
};

const CLAUDE = "claude-pass-0123456789";
const READER = "reader-pass-0123456789ab";
const GUARDED = "guarded-pass-0123456789";
const BROKEN = "broken-pass-0123456789";
const env = {
  AGENT_CLAUDE: CLAUDE,
  POLICY_CLAUDE: JSON.stringify({ access: "write", instructions: "Confirm every write with the owner first." }),
  AGENT_READER: READER, // no policy: read-only on every client
  AGENT_GUARDED: GUARDED,
  POLICY_GUARDED: JSON.stringify({
    access: "write",
    clients: ["test-store"],
    writeClients: ["test-store"],
    blockMutations: ["@official"],
    blockQueries: ["customer*"],
    protectLiveTheme: true,
  }),
  AGENT_BROKEN: BROKEN,
  POLICY_BROKEN: "{ access: write", // not valid JSON: the agent is locked out
  AGENT_SHORT: "short", // password too short: never accepted
  WRITES_ENABLED: "on",
  WRITES_TEST_STORE: "on",
  SHOPIFY_TEST_STORE: "test-store.myshopify.com|shpat_fake",
  SHOPIFY_OTHER_STORE: "other-store.myshopify.com|shpat_other", // writes stay off for this one
  SHOPIFY_EVIL: "evil.example.com|shpat_fake", // not a myshopify.com address: must never be used
};

async function rpc(msg, { token = CLAUDE, path = "/mcp", e = env } = {}) {
  const res = await worker.fetch(
    new Request("https://w.example" + path, {
      method: "POST",
      headers: token ? { authorization: `Bearer ${token}`, "content-type": "application/json" } : { "content-type": "application/json" },
      body: JSON.stringify(msg),
    }),
    e
  );
  return { status: res.status, body: res.status === 202 ? null : await res.json() };
}
const call = async (name, args, opts) => (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, opts)).body.result;
const text = (r) => r.content[0].text;

// ---- agents ----
ok((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { token: "wrong-password-xxxxxxxx" })).status === 401, "wrong password is refused");
ok((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { token: "short" })).status === 401, "a password under 16 characters is never accepted");
ok(findAgent(env, CLAUDE).name === "claude" && findAgent(env, CLAUDE).policy.access === "write", "claude agent has write access from its policy");
ok(findAgent(env, READER).policy.access === "read", "an agent with no policy is read-only");
const broken = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { token: BROKEN });
ok(broken.status === 403 && /locked because its policy is not valid JSON/.test(broken.body.error), "a broken policy locks the agent out (fails closed)");

// ---- policy parsing ----
ok(parsePolicy(undefined).policy.access === "read", "missing policy = read-only defaults");
ok(parsePolicy('{"access":"admin"}').error, "unknown access value is refused");
ok(parsePolicy('{"acess":"write"}').error, "a misspelt field is refused, never ignored");
ok(parsePolicy('{"clients":"all"}').error, "list fields must be lists");
ok(parsePolicy('{"blockMutations":["@official"]}').policy.blockMutations.includes("orderCancel"), "@official expands to the official list");
ok(matches(["giftCard*"], "giftCardCreate") && !matches(["giftCard*"], "productCreate") && matches(["*"], "x"), "wildcards match by prefix");
ok(Object.keys(DEFAULT_POLICY).length === 10, "policy has 10 fields");
ok((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { token: null, path: `/k/${READER}/mcp` })).status === 200, "password in the address works for apps without headers");
ok((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { token: null, path: `/k/nope-nope-nope-nope/mcp` })).status === 401, "wrong password in the address is refused");

// ---- tool lists ----
const READ_NAMES = ["check_access", "get_shop_info", "get_uploaded_files", "graphql_query", "graphql_schema", "list_clients", "run_analytics_query", "search_collections"];
const WRITE_NAMES = ["add_to_collection", "bulk_update_product_status", "create_collection", "create_discount", "graphql_mutation", "set_inventory", "update_collection"];
const readerList = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { token: READER })).body.result.tools;
ok(JSON.stringify(readerList.map((t) => t.name).sort()) === JSON.stringify(READ_NAMES), "read agent: exact read tool list");
ok(readerList.every((t) => t.annotations.readOnlyHint === true), "read agent: every tool is read-only");
const list = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).body.result.tools;
ok(JSON.stringify(list.map((t) => t.name).sort()) === JSON.stringify([...READ_NAMES, ...WRITE_NAMES].sort()), "write agent: every read and write tool");
ok(list.find((t) => t.name === "graphql_mutation").annotations.destructiveHint === true, "graphql_mutation is marked destructive so the client asks first");
const offList = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { e: { ...env, WRITES_ENABLED: "off" } })).body.result.tools;
ok(WRITE_NAMES.every((n) => offList.some((t) => t.name === n)), "master switch off: write tools still listed for a write agent (calls refuse)");
const offCall = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "graphql_mutation", arguments: { client: "test-store", query: 'mutation { tagsAdd(id: "1", tags: ["x"]) { userErrors { message } } }' } } }, { e: { ...env, WRITES_ENABLED: "off" } })).body.result;
ok(offCall.isError && /master switch WRITES_ENABLED/.test(offCall.content[0].text), "master switch off: a write call is refused and says why");
ok(list.find((t) => t.name === "graphql_query").inputSchema.properties.client.enum.join() === "other-store,test-store", "client list holds only valid stores");

// ---- read guard (same as the official graphql_query) ----
const refused = [
  ["mutation", 'mutation { tagsAdd(id: "1", tags: ["x"]) { userErrors { message } } }'],
  ["subscription", "subscription { shop { name } }"],
  ["query plus mutation", 'query A { shop { name } } mutation B { tagsAdd(id: "1", tags: ["x"]) { userErrors { message } } }'],
  ["two queries", "query A { shop { name } } query B { shop { id } }"],
  ["write name used as a query field", 'query { productCreate(product: {title: "x"}) { product { id } } }'],
  ["introspection __schema", "query { __schema { types { name } } }"],
  ["introspection __type", 'query { shop { name } __type(name: "Shop") { name } }'],
  ["introspection hidden in fragment", "query { ...F } fragment F on QueryRoot { __schema { queryType { name } } }"],
  ["first over 100", "query { products(first: 150) { edges { node { id } } } }"],
  ["last over 100 nested", "query { products(first: 5) { edges { node { variants(last: 101) { nodes { id } } } } } }"],
  ["unknown root field in fragment", "query { ...F } fragment F on QueryRoot { notARealQuery { id } }"],
  ["type definition", "type X { a: Int } query { shop { name } }"],
  ["not GraphQL", "DROP TABLE orders"],
  ["empty", "   "],
];
for (const [label, q] of refused) ok(checkReadOnly(q, {}) !== null, "read guard refuses: " + label);
ok(checkReadOnly("query($n: Int) { products(first: $n) { nodes { id } } }", { n: 250 }) !== null, "read guard refuses: first over 100 via variable");
ok(checkReadOnly("x".repeat(110 * 1024), {}) !== null, "read guard refuses: document over 100 KB");
ok(/read-only. Use graphql_mutation/.test(checkReadOnly('mutation { tagsAdd(id: "1", tags: ["x"]) { userErrors { message } } }', {})), "read guard uses the official wording for a mutation");
const allowed = [
  ["shorthand query", "{ shop { name } }"],
  ["several read fields in one query (official allows it)", "query { products(first: 5) { nodes { id } } productsCount { count } ordersCount { count } }"],
  ["named query with official filters", 'query Q { orders(first: 100, query: "financial_status:paid tag:COD created_at:>=2026-11-01") { nodes { id name } pageInfo { hasNextPage endCursor } } }'],
  ["fragment and __typename", "query { products(first: 5) { nodes { ...P __typename } } } fragment P on Product { id title }"],
  ["first exactly 100 via variable", "query($first: Int!) { customers(first: $first) { nodes { id } } }"],
];
for (const [label, q] of allowed) ok(checkReadOnly(q, { first: 100 }) === null, "read guard allows: " + label);

// ---- write guard (same as the official graphql_mutation) ----
const mAllowed = [
  ["one write", 'mutation { tagsAdd(id: "1", tags: ["x"]) { userErrors { message } } }'],
  ["two writes in one operation (official allows it)", 'mutation { a: tagsAdd(id: "1", tags: ["x"]) { userErrors { message } } b: tagsRemove(id: "1", tags: ["y"]) { userErrors { message } } }'],
  ["a query sent to the write tool (official allows it)", "query { shop { name } }"],
  ["productDelete (official allows it)", 'mutation { productDelete(input: {id: "1"}) { userErrors { message } } }'],
  ["transactionVoid (official allows it)", 'mutation { transactionVoid(parentTransactionId: "1") { userErrors { message } } }'],
];
const OPEN = parsePolicy('{"access":"write"}').policy;
const OFFICIAL = parsePolicy('{"access":"write","blockMutations":["@official"]}').policy;
for (const [label, q] of mAllowed) ok(!checkMutation(OPEN, q, {}).error, "write guard allows: " + label);
const formerlyBlocked = [
  'mutation { refundCreate(input: {orderId: "1"}) { userErrors { message } } }',
  'mutation { orderCancel(orderId: "1", reason: OTHER, refund: false, restock: false) { userErrors { message } } }',
  'mutation { orderMarkAsPaid(input: {id: "1"}) { userErrors { message } } }',
  "mutation { appUninstall { userErrors { message } } }",
  'mutation { giftCardDeactivate(id: "1") { userErrors { message } } }',
];
for (const q of formerlyBlocked) ok(!checkMutation(OPEN, q, {}).error, "no default block: " + q.slice(11, 40));
const mRefused = [
  ["two operations (Shopify: operation name required)", 'mutation A { tagsAdd(id: "1", tags: ["x"]) { userErrors { message } } } mutation B { tagsAdd(id: "2", tags: ["x"]) { userErrors { message } } }'],
  ["refund", 'mutation { refundCreate(input: {orderId: "1"}) { userErrors { message } } }'],
  ["blocked field hidden next to a normal one", 'mutation { a: tagsAdd(id: "1", tags: ["x"]) { userErrors { message } } b: refundCreate(input: {orderId: "1"}) { userErrors { message } } }'],
  ["return processing", 'mutation { returnProcess(input: {returnId: "1"}) { userErrors { message } } }'],
  ["order cancel", 'mutation { orderCancel(orderId: "1", reason: OTHER, refund: false, restock: false) { userErrors { message } } }'],
  ["order capture", 'mutation { orderCapture(input: {id: "1"}) { userErrors { message } } }'],
  ["mark as paid", 'mutation { orderMarkAsPaid(input: {id: "1"}) { userErrors { message } } }'],
  ["gift card (prefix)", 'mutation { giftCardDeactivate(id: "1") { userErrors { message } } }'],
  ["storefront token (prefix)", 'mutation { storefrontAccessTokenDelete(input: {id: "1"}) { userErrors { message } } }'],
  ["theme delete", 'mutation { themeDelete(id: "1") { userErrors { message } } }'],
  ["theme publish", 'mutation { themePublish(id: "1") { userErrors { message } } }'],
  ["bulk mutation", 'mutation { bulkOperationRunMutation(mutation: "x", stagedUploadPath: "y") { userErrors { message } } }'],
  ["not a real mutation", "mutation { makeMeRich { ok } }"],
  ["introspection inside a write", 'mutation { tagsAdd(id: "1", tags: ["x"]) { userErrors { message } __type(name: "X") { name } } }'],
  ["subscription", "subscription { shop { name } }"],
];
for (const [label, q] of mRefused) ok(checkMutation(OFFICIAL, q, {}).error, "write guard (@official policy) refuses: " + label);
ok(/blocked by this agent's policy/.test(blockedReason(OFFICIAL, "refundCreate")), "policy block message");
const ONLY_TAGS = parsePolicy('{"access":"write","allowMutations":["tags*"]}').policy;
ok(!checkMutation(ONLY_TAGS, 'mutation { tagsAdd(id: "1", tags: ["x"]) { userErrors { message } } }', {}).error, "allowMutations lets listed writes run");
ok(/not allowed for this agent/.test(checkMutation(ONLY_TAGS, 'mutation { productDelete(input: {id: "1"}) { userErrors { message } } }', {}).error), "allowMutations refuses everything else");
const NO_CUST = parsePolicy('{"blockQueries":["customer*"]}').policy;
ok(/blocked by this agent's policy/.test(checkReadOnly("query { customers(first: 5) { nodes { id } } }", {}, NO_CUST)), "blockQueries refuses a read");
ok(checkReadOnly("query { products(first: 5) { nodes { id } } }", {}, NO_CUST) === null, "blockQueries leaves other reads alone");
ok(checkMutation(NO_CUST, "query { customer(id: \"1\") { id } }", {}).error, "blockQueries also applies to a query sent to the write tool");

// ---- writes through the Worker ----
const TAG = 'mutation { tagsAdd(id: "gid://shopify/Order/9", tags: ["x"]) { userErrors { field message } } }';
calls.length = 0;
let r = await call("graphql_mutation", { client: "test-store", query: TAG }, { token: READER });
ok(r.isError && /not available for agent "reader"/.test(text(r)) && calls.length === 0, "read agent can never write");
r = await call("graphql_mutation", { client: "other-store", query: TAG });
ok(r.isError && /Writes are off for client "other-store": the store switch WRITES_OTHER_STORE/.test(text(r)) && calls.length === 0, "store switch off: refused, nothing sent");
r = await call("graphql_mutation", { client: "test-store", query: TAG });
ok(!r.isError && calls.length === 1, "write agent + client switch on: the write is sent");
r = await call("graphql_mutation", { client: "test-store", query: 'mutation { refundCreate(input: {orderId: "1"}) { userErrors { message } } }' }, { token: GUARDED });
ok(r.isError && /blocked by this agent's policy/.test(text(r)) && calls.length === 1, "a mutation blocked by the agent's policy is never sent");
r = await call("graphql_mutation", { client: "test-store", query: 'mutation { refundCreate(input: {orderId: "1"}) { userErrors { message } } }' });
ok(calls.length === 2, "an agent whose policy blocks nothing can send it (left to its instructions)");
r = await call("graphql_mutation", { client: "test-store", query: 'mutation { productDelete(input: {id: "gid://shopify/Product/1"}) { userErrors { field message } } }' });
ok(r.isError && text(r).startsWith("Mutation failed with 1 error(s):\n- Product does not exist (id)"), "userErrors shown the official way");
const THEME = 'mutation($t: ID!) { themeFilesUpsert(themeId: $t, files: [{filename: "x.liquid", body: {type: TEXT, value: "x"}}]) { userErrors { message } } }';
calls.length = 0;
r = await call("graphql_mutation", { client: "test-store", query: THEME, variables: { t: "gid://shopify/OnlineStoreTheme/1" } }, { token: GUARDED });
ok(r.isError && /live \(MAIN\) theme are blocked/.test(text(r)) && calls.length === 1, "protectLiveTheme: live theme write blocked (only the role check was sent)");
r = await call("graphql_mutation", { client: "test-store", query: THEME, variables: { t: "gid://shopify/OnlineStoreTheme/2" } }, { token: GUARDED });
ok(!r.isError && calls.length === 3, "protectLiveTheme: unpublished theme write goes through");
calls.length = 0;
r = await call("graphql_mutation", { client: "test-store", query: THEME, variables: { t: "gid://shopify/OnlineStoreTheme/1" } });
ok(!r.isError && calls.length === 1, "without protectLiveTheme the write is sent with no role check");

// ---- per-agent clients, tools, queries ----
const gList = JSON.parse(text(await call("list_clients", {}, { token: GUARDED })));
ok(gList.clients.map((c) => c.client).join() === "test-store", "policy clients: the agent sees only its stores");
r = await call("get_shop_info", { client: "other-store" }, { token: GUARDED });
ok(r.isError && /Clients for this agent: test-store/.test(text(r)), "policy clients: another store is refused");
ok((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { token: GUARDED, path: "/other-store" })).status === 404, "policy clients: fixed address to another store is refused");
calls.length = 0;
r = await call("graphql_query", { client: "test-store", query: "query { customers(first: 5) { nodes { id } } }" }, { token: GUARDED });
ok(r.isError && /blocked by this agent's policy/.test(text(r)) && calls.length === 0, "policy blockQueries: refused before Shopify");
const toolsEnv = { ...env, POLICY_READER: JSON.stringify({ tools: ["run_analytics_query", "get_shop_info"] }) };
const tl = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { token: READER, e: toolsEnv })).body.result.tools.map((t) => t.name).sort();
ok(tl.join() === "get_shop_info,list_clients,run_analytics_query", "policy tools: only the listed tools (plus list_clients)");
const tr = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "graphql_query", arguments: { client: "test-store", query: "{ shop { name } }" } } }, { token: READER, e: toolsEnv })).body.result;
ok(tr.isError && /not allowed for agent "reader" by its policy/.test(tr.content[0].text), "policy tools: a tool outside the policy is refused");
const writeEnv = { ...env, POLICY_GUARDED: JSON.stringify({ access: "write", writeClients: [] }) };
const wr = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "graphql_mutation", arguments: { client: "test-store", query: TAG } } }, { token: GUARDED, e: writeEnv })).body.result;
ok(wr.isError && /not in its policy's writeClients/.test(wr.content[0].text), "policy writeClients: refused");
const init = (await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })).body.result.instructions;
ok(init.includes("Your rules for this MCP: Confirm every write with the owner first."), "policy instructions reach the agent on connect");

// ---- Shopify's own errors come back unchanged ----
r = await call("graphql_query", { client: "test-store", query: "query { customers(first: 5) { nodes { id } } }" });
ok(r.isError && text(r).includes("Access denied for customers field. Required access: `read_customers` access scope."), "missing scope: Shopify's own error text");
ok(!/Permission not available/.test(text(r)), "no custom permission wording");

// ---- reads ----
calls.length = 0;
r = await call("graphql_query", { client: "test-store", query: "query($first: Int!) { products(first: $first) { nodes { id } } }", first: 7 }, { token: READER });
ok(!r.isError, "read agent runs a read query");
ok(calls[0].url === "https://test-store.myshopify.com/admin/api/2026-10/graphql.json", "request goes to the client's myshopify.com address and pinned version");
ok(calls[0].init.headers["x-shopify-access-token"] === "shpat_fake", "the client's token is sent as the Shopify header");
ok(JSON.parse(calls[0].init.body).variables.first === 7, "tool `first` fills a declared $first");
await call("graphql_query", { client: "test-store", query: "query($first: Int!) { products(first: $first) { nodes { id } } }", first: 500 });
ok(JSON.parse(calls.at(-1).init.body).variables.first === 100, "tool `first` is capped at 100");
calls.length = 0;
r = await call("graphql_query", { client: "test-store", query: 'mutation { tagsAdd(id: "1", tags: ["x"]) { userErrors { message } } }' });
ok(r.isError && calls.length === 0, "a mutation sent to graphql_query sends nothing, even for a write agent");

// ---- shortcut tools ----
const sent = () => JSON.parse(calls.at(-1).init.body);
calls.length = 0;
r = await call("create_collection", { client: "test-store", title: "Summer", productIds: ["gid://shopify/Product/1", "gid://shopify/Product/2"] });
ok(!r.isError && /Online Store/.test(text(r)), "create_collection creates and publishes");
const created = JSON.parse(calls.find((c) => c.init.body.includes("collectionCreate")).init.body);
ok(created.variables.collection.sources[0].source.inclusion.selections.length === 2, "manual collection uses 2026-10 sources with product selections");
ok(sent().query.includes("publishablePublish") && sent().variables.input[0].publicationId === "gid://shopify/Publication/7", "published to the Online Store publication");
calls.length = 0;
r = await call("create_collection", { client: "test-store", title: "Cheap", ruleSet: { appliedDisjunctively: false, rules: [{ column: "TAG", relation: "EQUALS", condition: "sale" }, { column: "VARIANT_PRICE", relation: "LESS_THAN", condition: "500" }] } });
const smart = JSON.parse(calls.find((c) => c.init.body.includes("collectionCreate")).init.body).variables.collection.sources[0].source.inclusion;
ok(smart.matchType === "ALL" && smart.conditions[0].productTag.relation === "TAGGED_WITH" && smart.conditions[1].variantPrice.value.currencyCode === "PKR", "smart rules map to 2026-10 conditions with the shop currency");
r = await call("create_collection", { client: "test-store", title: "X", ruleSet: { appliedDisjunctively: true, rules: [{ column: "TAG", relation: "CONTAINS", condition: "a" }] } });
ok(r.isError && /not supported by this shortcut/.test(text(r)), "an unsupported rule says to use graphql_mutation");
r = await call("create_collection", { client: "test-store", title: "X", productIds: ["gid://shopify/Product/1"], ruleSet: { appliedDisjunctively: true, rules: [] } });
ok(r.isError && /mutually exclusive/.test(text(r)), "productIds and ruleSet together are refused");
calls.length = 0;
r = await call("bulk_update_product_status", { client: "test-store", productIds: ["gid://shopify/Product/1", "gid://shopify/Product/2"], status: "DRAFT" });
ok(calls.length === 1 && /p1: productUpdate/.test(sent().query) && sent().variables.p1.status === "DRAFT", "bulk status: one request, one aliased productUpdate per product");
calls.length = 0;
r = await call("add_to_collection", { client: "test-store", collectionId: "gid://shopify/Collection/42", productIds: ["gid://shopify/Product/1"] });
ok(sent().variables.p0.collectionsToJoin[0] === "gid://shopify/Collection/42", "add_to_collection joins the collection via productUpdate");
calls.length = 0;
r = await call("create_discount", { client: "test-store", title: "T", code: "VIP10", percentage: 10, startsAt: "2026-12-01T00:00:00Z" });
ok(!r.isError && /VIP Customers/.test(text(r)) && !calls.some((c) => c.init.body.includes("discountCodeBasicCreate")), "create_discount with no audience lists segments and creates nothing");
r = await call("create_discount", { client: "test-store", title: "T", code: "VIP10", percentage: 10, startsAt: "2026-12-01T00:00:00Z", customerSegments: ["vip customers"] });
ok(sent().variables.basicCodeDiscount.context.customerSegments.add[0] === "gid://shopify/Segment/5" && sent().variables.basicCodeDiscount.customerGets.value.percentage === 0.1, "create_discount: segment by name, 10% = 0.1");
r = await call("create_discount", { client: "test-store", title: "T", code: "ALL", percentage: 20, customerEligibility: "all_customers" });
ok(r.isError && /startsAt/.test(text(r)), "create_discount without startsAt asks for it");
calls.length = 0;
r = await call("set_inventory", { client: "test-store", inventoryItemId: "gid://shopify/InventoryItem/1", locationId: "gid://shopify/Location/1", quantity: 5, compareQuantity: 3 });
ok(sent().variables.input.quantities[0].changeFromQuantity === 3 && sent().variables.input.name === "available", "set_inventory sends compareQuantity as changeFromQuantity");
calls.length = 0;
r = await call("bulk_update_product_status", { client: "other-store", productIds: ["gid://shopify/Product/1"], status: "DRAFT" });
ok(r.isError && /Writes are off/.test(text(r)) && calls.length === 0, "shortcut writes obey the store switch");
const blockEnv = { ...env, POLICY_CLAUDE: JSON.stringify({ access: "write", blockMutations: ["productUpdate"] }) };
const blk = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bulk_update_product_status", arguments: { client: "test-store", productIds: ["gid://shopify/Product/1"], status: "DRAFT" } } }, { e: blockEnv })).body.result;
ok(blk.isError && /productUpdate mutation is blocked by this agent's policy/.test(blk.content[0].text) && calls.length === 0, "shortcut writes obey the agent policy's blocked mutations");
r = await call("create_collection", { client: "test-store", title: "x" }, { token: READER });
ok(r.isError && /policy access is read/.test(text(r)), "a read agent cannot call a write shortcut");
calls.length = 0;
r = await call("get_uploaded_files", { client: "test-store", since: "2026-11-01T00:00:00Z", search_query: "media_type:IMAGE" }, { token: READER });
ok(!r.isError && sent().variables.query === "created_at:>='2026-11-01T00:00:00Z' media_type:IMAGE", "get_uploaded_files filters by since and search");

// ---- clients ----
calls.length = 0;
r = await call("get_shop_info", { client: "evil" });
ok(r.isError && calls.length === 0, "a secret pointing outside myshopify.com is never used");
r = await call("get_shop_info", { client: "nobody" });
ok(r.isError && /Clients for this agent: other-store, test-store/.test(text(r)), "unknown client lists the agent's clients");
const lcW = JSON.parse(text(await call("list_clients", {})));
ok(lcW.agent === "claude" && lcW.access === "write", "list_clients names the agent and its access");
ok(lcW.clients.find((c) => c.client === "test-store").writes === "on" && lcW.clients.find((c) => c.client === "other-store").writes === "off", "list_clients shows each client's write switch");
const lcR = JSON.parse(text(await call("list_clients", {}, { token: READER })));
ok(lcR.clients.every((c) => c.writes === "off"), "for a read agent every client shows writes off");

// ---- fixed tools ----
ok(!(await call("get_shop_info", { client: "test-store" })).isError, "get_shop_info works");
ok(!(await call("check_access", { client: "test-store" })).isError, "check_access works");
ok(!(await call("search_collections", { client: "test-store", search_query: "title:sale*", first: 80 })).isError, "search_collections works");
ok(JSON.parse(calls.at(-1).init.body).variables.first === 50, "search_collections caps first at 50 like the official tool");
r = await call("run_analytics_query", { client: "test-store", query: "FROM sales SHOW orders WHERE shipping_city = 'Karachi' SINCE -30d UNTIL today" });
ok(!r.isError && text(r).includes('"orders":3'), "run_analytics_query returns rows");
r = await call("run_analytics_query", { client: "test-store", query: "FROM sales SHOW bad_column" });
ok(r.isError && /Column Not Found/.test(text(r)), "run_analytics_query passes Shopify's ShopifyQL error");

// ---- schema lookup (no store call) ----
calls.length = 0;
const orders = JSON.parse(text(await call("graphql_schema", { operation: "query", field_name: "orders" }))).field;
ok(orders.filters.length >= 40 && orders.filters.includes("financial_status") && orders.filters.includes("tag_not"), "orders has the official filters");
ok(JSON.parse(text(await call("graphql_schema", { operation: "query", search: "product" }))).fields.includes("products"), "query search works");
ok(!(await call("graphql_schema", { operation: "schema", type_name: "Order", field_name: "displayFinancialStatus" })).isError, "type field lookup works");
ok(JSON.parse(text(await call("graphql_schema", { operation: "mutation", field_name: "productCreate" }))).field.args.length > 0, "mutation lookup works");
ok(calls.length === 0, "schema lookups never call Shopify");

// ---- protocol ----
ok((await rpc([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "ping" }])).status === 400, "batch requests are refused: one call per request");
r = await call("delete_everything", { client: "test-store" });
ok(r.isError && /Unknown tool/.test(text(r)), "a tool outside the list cannot be called");
ok((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/test-store" })).status === 200, "fixed-client address works");
ok((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/evil" })).status === 404, "fixed-client address refuses a bad store");

// ---- stores whose token comes from the app's bridge ----
const BR = "https://tokens.example.com/shopify-token";
const benv = { ...env, SHOPIFY_BROKERED: "brokered.myshopify.com|broker", BROKER_BROKERED: BR + "|bridge-secret", WRITES_BROKERED: "on" };
r = await call("get_shop_info", { client: "brokered" }, { e: benv });
ok(!r.isError && bridgeCalls.length === 1 && bridgeCalls[0].action === "token", "broker store: the Worker asks the bridge for a token");
ok(calls.at(-1).init.headers["x-shopify-access-token"] === "tok-1", "broker store: the bridge token is sent to Shopify");
await call("get_shop_info", { client: "brokered" }, { e: benv });
ok(bridgeCalls.length === 1, "broker store: the token is cached, not fetched again");
const badEnv = { ...env, SHOPIFY_BADPW: "badpw.myshopify.com|broker", BROKER_BADPW: BR + "|wrong" };
r = await call("get_shop_info", { client: "badpw" }, { e: badEnv });
ok(r.isError && /Could not get the store token/.test(text(r)) && /unauthorized/.test(text(r)), "broker store: a wrong bridge password gives a clear error, nothing is sent to Shopify");
ok((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/brokered", e: { ...benv, BROKER_BROKERED: "http://plain.example.com/x|s" } })).status === 404, "broker store: a token endpoint that is not https is refused");
ok((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/brokered", e: { ...benv, BROKER_BROKERED: undefined } })).status === 404, "broker store: no password set means the store is not configured");

const penv = { ...env, SHOPIFY_PWONLY: "pwonly.myshopify.com|broker|" + BR, BROKER_PWONLY: "bridge-secret", WRITES_PWONLY: "on" };
ok((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/pwonly", e: penv })).status === 200, "broker store: address in the store entry and password alone in BROKER_ works");
ok((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/pwonly", e: { ...penv, SHOPIFY_PWONLY: "pwonly.myshopify.com|broker" } })).status === 404, "broker store: password alone without any address is not configured");

// ---- stores using Shopify's client credentials grant (Dev Dashboard apps) ----
const cenv = { ...env, SHOPIFY_CCSTORE: "ccstore.myshopify.com|client_credentials", APP_CCSTORE: "my-client-id|cc-secret", WRITES_CCSTORE: "on" };
calls.length = 0;
r = await call("get_shop_info", { client: "ccstore" }, { e: cenv });
ok(!r.isError && ccCalls.length === 1, "client credentials: the Worker asks Shopify for a token");
ok(ccCalls[0].url === "https://ccstore.myshopify.com/admin/oauth/access_token" && ccCalls[0].contentType === "application/x-www-form-urlencoded", "client credentials: token request goes to the store's own token endpoint as a form");
ok(ccCalls[0].form.get("grant_type") === "client_credentials" && ccCalls[0].form.get("client_id") === "my-client-id", "client credentials: grant type and client id are sent");
ok(calls.at(-1).init.headers["x-shopify-access-token"] === "cc-tok-1", "client credentials: the fetched token is used for the API call");
await call("get_shop_info", { client: "ccstore" }, { e: cenv });
ok(ccCalls.length === 1, "client credentials: the token is cached, not fetched again");
const ccBad = { ...env, SHOPIFY_CCBAD: "ccbad.myshopify.com|client_credentials", APP_CCBAD: "id|wrong" };
r = await call("get_shop_info", { client: "ccbad" }, { e: ccBad });
ok(r.isError && /Client credentials are invalid/.test(text(r)), "client credentials: Shopify's refusal is shown");
ok((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/ccstore", e: { ...cenv, APP_CCSTORE: undefined } })).status === 404, "client credentials: no APP_ secret means the store is not configured");
ok((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/ccstore", e: { ...cenv, APP_CCSTORE: "only-an-id" } })).status === 404, "client credentials: id without secret is not configured");

console.log(`${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
