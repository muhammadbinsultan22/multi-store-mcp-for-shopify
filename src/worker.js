// Multi-Store MCP for Shopify: one Cloudflare Worker that gives AI agents (Claude, ChatGPT, Cursor, any MCP
// client) the Shopify Admin GraphQL API of every store you manage, with per-agent policies and write switches.
// Same tools as the read and write side of Shopify's official MCP: graphql_schema, graphql_query,
// graphql_mutation, run_analytics_query, search_collections, get_shop_info, plus check_access and shortcuts.
// Every GraphQL document is parsed before anything reaches Shopify.
//
//   https://<worker>/mcp             one connector for all stores: every store tool takes a `client` argument
//   https://<worker>/<client-slug>   optional: a connector fixed to one store
//
// Agents: each agent has its own password and its own policy.
//   AGENT_<NAME>     secret: the agent's password (at least 16 characters). Sent as Authorization: Bearer <password>,
//                    X-API-Key, or in the address /k/<password>/mcp for apps that cannot send a header.
//   POLICY_<NAME>    variable: the agent's policy as JSON (see DEFAULT_POLICY below and docs/POLICIES.md).
//                    No policy = read-only on every store. A policy that is not valid JSON locks the agent out.
// Store switches (plain variables, change any time, no redeploy), on top of every policy:
//   WRITES_ENABLED   master switch, "on" or "off" (default off): no agent writes while it is off
//   WRITES_<SLUG>    per store, "on" or "off" (default off)
// Store secrets (slug upper-cased, "-" becomes "_"), one of three token modes:
//   SHOPIFY_<SLUG> = "<store>.myshopify.com|<admin access token>"        a fixed token (shpat_ / shpca_ …)
//   SHOPIFY_<SLUG> = "<store>.myshopify.com|client_credentials"           Dev Dashboard app in the store's own
//       + APP_<SLUG> = "<client id>|<client secret>"                       organization: 24-hour tokens, fetched and cached
//   SHOPIFY_<SLUG> = "<store>.myshopify.com|broker"                       your own token endpoint
//       + BROKER_<SLUG> = "<https endpoint>|<password>"                    (see docs/TOKENS.md)

import { parse } from "graphql/language/parser";
import CATALOG from "./catalog.json" with { type: "json" };
import { SHORTCUT_READ_TOOLS, SHORTCUT_WRITE_TOOLS, SHORTCUT_QUERIES as SQ, productUpdateDoc, collectionCreateInput, discountInput } from "./shortcuts.js";

export const API_VERSION = CATALOG.apiVersion;
const MAX_PAGE = 100; // same page cap as Shopify's official MCP
const MAX_QUERY_BYTES = 100 * 1024;
const MAX_OUT = 100000; // characters of a Shopify reply handed back to the agent
const SLUG = /^[a-z0-9][a-z0-9-]{0,30}$/;
const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
const KEY_PREFIX = "SHOPIFY_";
const QUERIES = CATALOG.queries;
const MUTATIONS = CATALOG.mutations;
const TYPES = CATALOG.types;

// No mutation is blocked by default: each agent's policy decides. "@official" in a policy's blockMutations
// stands for the list Shopify's official MCP refuses (tested on a dev store 2026-11-27 with fake ids).
export const OFFICIAL_BLOCKS = [
  "refundCreate", "returnProcess", "orderCancel", "orderCapture", "orderMarkAsPaid",
  "themeDelete", "themePublish", "bulkOperationRunMutation", "giftCard*", "storefrontAccessToken*",
];
// with "protectLiveTheme": true in a policy, theme file writes run only on a theme that is not the live (MAIN) one
const THEME_FILE_WRITES = { themeFilesUpsert: "themeId", themeFilesCopy: "themeId", themeFilesDelete: "themeId", themeUpdate: "id" };

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
const toolResult = (text, isError = false) => ({ content: [{ type: "text", text }], isError });
const log = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o }));
const isOn = (v) => String(v || "").trim().toLowerCase() === "on";

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------- clients ----------
const keyName = (slug) => KEY_PREFIX + slug.toUpperCase().replace(/-/g, "_");
const brokerKey = (slug) => "BROKER_" + slug.toUpperCase().replace(/-/g, "_");
const BRIDGE_URL = /^https:\/\/[^\s|]+$/;
const appKey = (slug) => "APP_" + slug.toUpperCase().replace(/-/g, "_");
const writeKey = (slug) => "WRITES_" + slug.toUpperCase().replace(/-/g, "_");

function clientCreds(env, slug) {
  if (!SLUG.test(slug || "")) return null;
  const raw = env[keyName(slug)];
  if (typeof raw !== "string") return null;
  const i = raw.indexOf("|");
  if (i < 0) return null;
  const shop = raw.slice(0, i).trim().toLowerCase();
  const token = raw.slice(i + 1).trim();
  // the token is only ever sent to a *.myshopify.com address
  if (!SHOP_DOMAIN.test(shop) || !token) return null;
  if (token === "client_credentials") {
    // Dev Dashboard app in the store's own organization: client id + secret, 24-hour tokens (docs/TOKENS.md)
    const a = env[appKey(slug)];
    if (typeof a !== "string") return null;
    const k = a.indexOf("|");
    const clientId = k > 0 ? a.slice(0, k).trim() : "";
    const clientSecret = k > 0 ? a.slice(k + 1).trim() : "";
    if (!clientId || !clientSecret) return null;
    return { shop, token: null, cc: { clientId, clientSecret } };
  }
  if (token === "broker" || token.startsWith("broker|")) {
    // token comes from the app's bridge. Address: in this value ("<store>|broker|<bridge address>") or in BROKER_<SLUG>.
    // BROKER_<SLUG> = "<password>" or "<bridge address>|<password>".
    const b = env[brokerKey(slug)];
    if (typeof b !== "string") return null;
    let url = token.startsWith("broker|") ? token.slice(7).trim() : "";
    let secret = b.trim();
    const j = b.indexOf("|");
    if (j >= 0) {
      url = b.slice(0, j).trim();
      secret = b.slice(j + 1).trim();
    }
    if (!BRIDGE_URL.test(url) || !secret) return null;
    return { shop, token: null, broker: { url, secret } };
  }
  return { shop, token };
}

// Token cache for broker stores (lives as long as the Worker instance; refetched when it is about to expire).
const tokenCache = new Map();
async function resolveToken(creds) {
  if (creds.cc) return clientCredentialsToken(creds);
  if (!creds.broker) return creds.token;
  const hit = tokenCache.get(creds.shop);
  if (hit && Date.now() < hit.until) return hit.token;
  const res = await fetch(creds.broker.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "token", secret: creds.broker.secret }),
    redirect: "follow",
    signal: AbortSignal.timeout(30000),
  });
  let j;
  try {
    j = JSON.parse(await res.text());
  } catch {
    throw new Error("the app's token bridge did not answer with JSON");
  }
  if (!j || j.ok !== true || !j.accessToken) throw new Error("the app's token bridge refused: " + String((j && j.error) || "no token"));
  if (j.shop !== creds.shop) throw new Error("the app's token bridge returned a token for a different store");
  const left = new Date(j.expiresAt).getTime() - Date.now();
  tokenCache.set(creds.shop, { token: j.accessToken, until: Date.now() + Math.max(0, Math.min(left - 20 * 60000, 25 * 60000)) });
  return j.accessToken;
}

// Shopify's client credentials grant: POST /admin/oauth/access_token, token valid for expires_in seconds (86399).
async function clientCredentialsToken(creds) {
  const key = "cc:" + creds.shop;
  const hit = tokenCache.get(key);
  if (hit && Date.now() < hit.until) return hit.token;
  const res = await fetch(`https://${creds.shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: creds.cc.clientId, client_secret: creds.cc.clientSecret }).toString(),
    signal: AbortSignal.timeout(30000),
  });
  let j;
  try {
    j = JSON.parse(await res.text());
  } catch {
    throw new Error(`Shopify's token endpoint did not answer with JSON (HTTP ${res.status})`);
  }
  if (!res.ok || !j.access_token) throw new Error("Shopify refused the client credentials: " + String(j.error_description || j.error || j.errors || `HTTP ${res.status}`));
  const life = Number(j.expires_in) > 0 ? Number(j.expires_in) * 1000 : 3600000;
  tokenCache.set(key, { token: j.access_token, until: Date.now() + Math.max(60000, life - 10 * 60000) });
  return j.access_token;
}

export const listClients = (env) =>
  Object.keys(env)
    .filter((k) => k.startsWith(KEY_PREFIX))
    .map((k) => k.slice(KEY_PREFIX.length).toLowerCase().replace(/_/g, "-"))
    .filter((slug) => clientCreds(env, slug))
    .sort();

// ---------- agents and policies ----------
const AGENT_PREFIX = "AGENT_";
export const DEFAULT_POLICY = {
  access: "read", // "read" or "write"
  clients: ["*"], // stores this agent can use at all
  writeClients: ["*"], // stores it may write to (the store's WRITES_<SLUG> must be "on" too)
  tools: ["*"], // tool names it may use
  allowMutations: ["*"], // only these mutations may run
  blockMutations: [], // these never run; "@official" = the official MCP's list
  allowQueries: ["*"], // only these top-level read queries may run
  blockQueries: [], // these never run, e.g. "customer*"
  protectLiveTheme: false, // true = theme file writes refused on the live theme
  instructions: "", // boundary text the agent receives when it connects
};
const LIST_FIELDS = ["clients", "writeClients", "tools", "allowMutations", "blockMutations", "allowQueries", "blockQueries"];

// Returns { policy } or { error }. Unknown fields are refused so a typo never silently opens access.
export function parsePolicy(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return { policy: { ...DEFAULT_POLICY } };
  let p;
  try {
    p = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch (e) {
    return { error: `is not valid JSON (${e.message})` };
  }
  if (!p || typeof p !== "object" || Array.isArray(p)) return { error: "must be a JSON object" };
  const unknown = Object.keys(p).filter((k) => !(k in DEFAULT_POLICY));
  if (unknown.length) return { error: `has unknown field(s): ${unknown.join(", ")}` };
  const out = { ...DEFAULT_POLICY, ...p };
  if (out.access !== "read" && out.access !== "write") return { error: 'access must be "read" or "write"' };
  for (const f of LIST_FIELDS) {
    if (!Array.isArray(out[f]) || !out[f].every((x) => typeof x === "string")) return { error: `${f} must be a list of names` };
  }
  if (typeof out.protectLiveTheme !== "boolean") return { error: "protectLiveTheme must be true or false" };
  if (typeof out.instructions !== "string") return { error: "instructions must be text" };
  out.blockMutations = out.blockMutations.flatMap((x) => (x === "@official" ? OFFICIAL_BLOCKS : [x]));
  return { policy: out };
}

// "*" = everything, "name" = exact, "prefix*" = starts with
export const matches = (list, name) =>
  (list || []).some((x) => x === "*" || x === name || (x.endsWith("*") && name.startsWith(x.slice(0, -1))));

// Returns { name, policy } or { name, error } for the agent whose password was sent, or null.
export function findAgent(env, supplied) {
  if (typeof supplied !== "string" || supplied.length < 16) return null;
  for (const k of Object.keys(env)) {
    if (!k.startsWith(AGENT_PREFIX) || typeof env[k] !== "string") continue;
    const pass = env[k].trim();
    if (pass.length < 16 || !safeEqual(supplied, pass)) continue;
    const suffix = k.slice(AGENT_PREFIX.length);
    const name = suffix.toLowerCase();
    const r = parsePolicy(env["POLICY_" + suffix]);
    return r.error ? { name, error: `POLICY_${suffix} ${r.error}` } : { name, policy: r.policy };
  }
  return null;
}

const writesPossible = (env, agent) => agent.policy.access === "write" && isOn(env.WRITES_ENABLED);
const clientAllowed = (agent, slug) => matches(agent.policy.clients, slug);
const writesOnFor = (env, agent, slug) =>
  writesPossible(env, agent) && clientAllowed(agent, slug) && matches(agent.policy.writeClients, slug) && isOn(env[writeKey(slug)]);

// Returns the refusal for a mutation this agent may not run, or null.
export function blockedReason(policy, name) {
  if (!matches(policy.allowMutations, name)) return `The ${name} mutation is not allowed for this agent (not in its policy's allowMutations). Nothing was sent to Shopify.`;
  if (matches(policy.blockMutations, name)) return `The ${name} mutation is blocked by this agent's policy (blockMutations). Nothing was sent to Shopify.`;
  return null;
}
function queryBlockedReason(policy, name) {
  if (!matches(policy.allowQueries, name)) return `The ${name} query is not allowed for this agent (not in its policy's allowQueries). Nothing was sent to Shopify.`;
  if (matches(policy.blockQueries, name)) return `The ${name} query is blocked by this agent's policy (blockQueries). Nothing was sent to Shopify.`;
  return null;
}

// ---------- document checks ----------
function parseDoc(source) {
  if (typeof source !== "string" || !source.trim()) return { error: "Send a GraphQL document string." };
  if (new TextEncoder().encode(source).length > MAX_QUERY_BYTES) return { error: "The document is larger than 100 KB." };
  try {
    return { doc: parse(source) };
  } catch (e) {
    return { error: `The document could not be parsed: ${e.message}` };
  }
}

// Common checks for one operation. kind "query" = read tool (query only); kind "write" = write tool
// (a mutation, or a query, as the official graphql_mutation also accepts). Returns { error } or { op, roots }.
function checkOperation(source, variables, kind) {
  const { doc, error } = parseDoc(source);
  if (error) return { error };
  const ops = doc.definitions.filter((d) => d.kind === "OperationDefinition");
  const others = doc.definitions.filter((d) => d.kind !== "OperationDefinition" && d.kind !== "FragmentDefinition");
  if (others.length || !ops.length) return { error: "This tool runs exactly one GraphQL operation per call. Send a single operation, not type definitions." };
  if (ops.length > 1) {
    // same answer Shopify gives the official MCP for a document with several operations
    return { error: kind === "query" ? "This tool executes exactly one read-only GraphQL query operation. Send a single `query` operation — not a subscription, and not several operations in one document. Use graphql_mutation for writes." : "GraphQL errors occurred: An operation name is required" };
  }
  const op = ops[0];
  if (op.operation === "subscription") return { error: "Subscriptions are not allowed." };
  if (kind === "query" && op.operation !== "query") return { error: "This tool is read-only. Use graphql_mutation to execute mutations." };
  const fragments = new Map(doc.definitions.filter((d) => d.kind === "FragmentDefinition").map((d) => [d.name.value, d]));
  const vars = variables && typeof variables === "object" ? variables : {};
  const roots = [];
  let problem = null;
  const seen = new Set();

  const walk = (selectionSet, isRoot) => {
    if (!selectionSet || problem) return;
    for (const sel of selectionSet.selections) {
      if (problem) return;
      if (sel.kind === "Field") {
        const name = sel.name.value;
        if (name === "__schema" || name === "__type") {
          problem = "Schema introspection is not allowed here. Use the graphql_schema tool to look up fields and types.";
          return;
        }
        if (isRoot && name !== "__typename") roots.push(sel);
        for (const arg of sel.arguments || []) {
          if (arg.name.value !== "first" && arg.name.value !== "last") continue;
          let v;
          if (arg.value.kind === "IntValue") v = Number(arg.value.value);
          else if (arg.value.kind === "Variable") v = Number(vars[arg.value.name.value]);
          if (Number.isFinite(v) && v > MAX_PAGE) {
            problem = `\`${arg.name.value}: ${v}\` asks for more than ${MAX_PAGE} items. A page is at most ${MAX_PAGE}: page with \`after\` using pageInfo { hasNextPage endCursor }.`;
            return;
          }
        }
        walk(sel.selectionSet, false);
      } else if (sel.kind === "InlineFragment") {
        walk(sel.selectionSet, isRoot);
      } else if (sel.kind === "FragmentSpread") {
        const f = fragments.get(sel.name.value);
        if (!f) {
          problem = `Unknown fragment ${sel.name.value}.`;
          return;
        }
        const key = f.name.value + (isRoot ? ":root" : "");
        if (seen.has(key)) continue;
        seen.add(key);
        walk(f.selectionSet, isRoot);
      }
    }
  };
  walk(op.selectionSet, true);
  if (problem) return { error: problem };
  return { op, roots };
}

// Returns an error message, or null when the document is one read-only query.
export function checkReadOnly(source, variables, policy) {
  const r = checkOperation(source, variables, "query");
  if (r.error) return r.error;
  for (const f of r.roots) {
    if (!QUERIES[f.name.value]) {
      return `\`${f.name.value}\` is not a read query in Shopify's Admin API ${API_VERSION}. Use graphql_schema with operation "query" to find the right one.`;
    }
    const why = policy ? queryBlockedReason(policy, f.name.value) : null;
    if (why) return why;
  }
  return null;
}

// Checks a graphql_mutation document. Like the official tool it takes one operation, which may hold
// several mutation fields (or be a query). Every field must exist in the schema and none may be blocked.
// Returns { error } or { names, fields, operation }.
export function checkMutation(policy, source, variables) {
  const r = checkOperation(source, variables, "write");
  if (r.error) return r;
  const table = r.op.operation === "mutation" ? MUTATIONS : QUERIES;
  for (const f of r.roots) {
    const name = f.name.value;
    if (!table[name]) return { error: `\`${name}\` is not a ${r.op.operation === "mutation" ? "mutation" : "query"} in Shopify's Admin API ${API_VERSION}. Use graphql_schema to find the right one.` };
    const why = r.op.operation === "mutation" ? blockedReason(policy, name) : queryBlockedReason(policy, name);
    if (why) return { error: why };
  }
  return { names: r.roots.map((f) => f.name.value), fields: r.roots, operation: r.op.operation };
}

function argValue(field, argName, variables) {
  const arg = (field.arguments || []).find((a) => a.name.value === argName);
  if (!arg) return undefined;
  if (arg.value.kind === "StringValue") return arg.value.value;
  if (arg.value.kind === "Variable") return (variables || {})[arg.value.name.value];
  return undefined;
}

// ---------- Shopify calls ----------
async function shopifyGraphql(creds, query, variables) {
  let token;
  try {
    token = await resolveToken(creds);
  } catch (e) {
    return { status: 502, body: { errors: [{ message: "Could not get the store token: " + e.message }] } };
  }
  const res = await fetch(`https://${creds.shop}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": token, accept: "application/json" },
    body: JSON.stringify({ query, variables: variables || {} }),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { errors: [{ message: text.slice(0, 500) }] };
  }
  return { status: res.status, body };
}

// Shopify's reply is passed back unchanged (errors included, e.g. "Access denied for customers field.
// Required access: `read_customers` access scope."), exactly as the official MCP shows it.
function cut(text) {
  return text.length > MAX_OUT ? text.slice(0, MAX_OUT) + `\n…(cut, ${text.length - MAX_OUT} more characters: ask for fewer fields or a smaller page)` : text;
}

function collectUserErrors(data, out = []) {
  if (!data || typeof data !== "object") return out;
  for (const [k, v] of Object.entries(data)) {
    if (k === "userErrors" && Array.isArray(v)) out.push(...v);
    else if (v && typeof v === "object") collectUserErrors(v, out);
  }
  return out;
}

// ---------- graphql_schema (served from the bundled official schema, no store call) ----------
function schemaLookup(args) {
  const op = args.operation;
  if (op === "query" || op === "mutation" || (!op && !args.type_name)) {
    const table = op === "mutation" ? MUTATIONS : QUERIES;
    const root = op === "mutation" ? "Mutation" : "QueryRoot";
    if (args.field_name) {
      const q = table[args.field_name];
      if (!q) return toolResult(`No ${op === "mutation" ? "mutation" : "read query"} named ${args.field_name}. Use operation '${op || "query"}' with search to list names.`, true);
      return toolResult(JSON.stringify({ root, field: { name: args.field_name, ...q } }));
    }
    const s = (args.search || "").toLowerCase();
    const fields = Object.keys(table).filter((n) => !s || n.toLowerCase().includes(s));
    return toolResult(JSON.stringify({ root, apiVersion: API_VERSION, fields }));
  }
  const name = args.type_name;
  if (!name) return toolResult("operation 'schema' needs type_name.", true);
  const t = TYPES[name];
  if (!t) return toolResult(`No type named ${name} in Admin API ${API_VERSION}.`, true);
  if (args.field_name) {
    const f = (t.fields || t.inputFields || []).find((x) => x.name === args.field_name);
    const e = (t.enumValues || []).includes(args.field_name) ? { enumValue: args.field_name } : null;
    if (!f && !e) return toolResult(`${name} has no field or value ${args.field_name}.`, true);
    return toolResult(JSON.stringify({ type: name, kind: t.kind, ...(f ? { field: f } : e) }));
  }
  return toolResult(JSON.stringify({ name, ...t }));
}

// ---------- tools ----------
const RO = (title) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });

const READ_TOOLS = [
  {
    name: "get_shop_info",
    description: "Basic information about the client's store: name, domain, plan, currency, timezone, country. Use it to confirm which store a client name points to.",
    inputSchema: { type: "object", properties: {} },
    annotations: RO("get shop info"),
  },
  {
    name: "check_access",
    description:
      "List the access scopes (permissions) the client's app token has (e.g. read_orders, write_products, read_reports, read_all_orders), and whether writes are switched on for this client in this MCP. " +
      "A call that needs a missing scope answers 'Permission not available' naming the scope; run_analytics_query needs read_reports, orders older than 60 days need read_all_orders.",
    inputSchema: { type: "object", properties: {} },
    annotations: RO("check access"),
  },
  {
    name: "graphql_schema",
    description:
      `Discover queries, mutations and named types in Shopify's official Admin GraphQL schema (API ${API_VERSION}). Only inspects the schema; never runs anything and needs no store. ` +
      "operation 'query' or 'mutation' lists the top-level names (optionally filtered by a case-insensitive search). Add field_name to see one query's or mutation's arguments, return type, description and, for searchable lists, its official filter fields (`filters`) and the full filter table (`filterHelp`). " +
      "operation 'schema' with type_name shows one named type: its fields and return types, input fields, enum values or possible types; add field_name for one field. Never guess fields: look them up here first.",
    inputSchema: {
      type: "object",
      properties: {
        operation: { type: "string", enum: ["query", "mutation", "schema"], description: "'query' or 'mutation' to discover top-level fields, 'schema' to inspect a named type." },
        search: { type: "string", description: "Case-insensitive part of a query or mutation name." },
        field_name: { type: "string", description: "Exact query, mutation, field or enum value to inspect." },
        type_name: { type: "string", description: "Named type to inspect (operation 'schema')." },
      },
    },
    annotations: { ...RO("graphql schema"), openWorldHint: false },
  },
  {
    name: "graphql_query",
    description:
      `Run one read-only GraphQL query against the client's Shopify Admin API (${API_VERSION}). Exactly one \`query\` operation per call (fragments allowed); mutations, subscriptions, several operations and schema introspection are refused before anything reaches Shopify. ` +
      `Every connection returns at most ${MAX_PAGE} items per page (first/last ≤ ${MAX_PAGE}); for more, select pageInfo { hasNextPage endCursor } and pass the endCursor as \`after\`. ` +
      "Filter lists with each query's official `query:` filter syntax (see graphql_schema field_name for the filter table), e.g. orders(query: \"financial_status:paid created_at:>=2026-11-01 tag:COD\"). " +
      "If the query declares $first or $after and you do not pass them in variables, the tool's `first` (default 10) and `after` are used. The reply includes Shopify's cost and throttle status.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "GraphQL query string (one `query` operation)." },
        variables: { type: "object", description: "GraphQL variables object." },
        first: { type: "integer", minimum: 1, maximum: MAX_PAGE, default: 10, description: `Value for a declared $first variable (1-${MAX_PAGE}).` },
        after: { type: "string", description: "Value for a declared $after variable: the endCursor of the previous page." },
      },
      required: ["query"],
    },
    annotations: RO("graphql query"),
  },
  {
    name: "run_analytics_query",
    description:
      "Run one read-only ShopifyQL analytics query (Shopify's own reporting language; it has no write commands) for sales, orders, sessions, conversion, customers, inventory, payments, fulfilments and more. Needs the read_reports scope. " +
      "Write FROM <schema> SHOW <metrics> [WHERE …] [GROUP BY …] [TIMESERIES day|week|month] [SINCE -30d UNTIL today | DURING last_month] [COMPARE TO previous_period] [ORDER BY … LIMIT n]. " +
      `Use only schema, metric and dimension names from Shopify's ShopifyQL reference (https://shopify.dev/docs/api/shopifyql/${API_VERSION}/schemas); an unknown column is reported as an error. ` +
      "Examples: FROM sales SHOW total_sales, orders GROUP BY product_title SINCE -30d UNTIL today ORDER BY total_sales DESC LIMIT 10 · FROM sales SHOW orders, total_sales WHERE shipping_city = 'Karachi' TIMESERIES week SINCE -90d UNTIL today · FROM sessions SHOW sessions, conversion_rate GROUP BY referrer_source SINCE -30d UNTIL today",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "The ShopifyQL query, written FROM … SHOW …" } },
      required: ["query"],
    },
    annotations: RO("run analytics query"),
  },
  {
    name: "search_collections",
    description:
      `List or search the client's collections (up to 50 per call). Official filter fields for search_query: ${(QUERIES.collections.filters || []).join(", ")}. ` +
      "Free text matches default fields; combine with AND / OR / NOT; dates like updated_at:>'2026-01-01'. Invalid filter names are ignored by Shopify and return everything.",
    inputSchema: {
      type: "object",
      properties: {
        search_query: { type: "string", maxLength: 500, description: "Shopify search syntax, e.g. collection_type:smart AND title:sale*" },
        first: { type: "integer", minimum: 1, maximum: 50, default: 10 },
        after: { type: "string", description: "endCursor from the previous page." },
        sort_key: { type: "string", enum: ["TITLE", "UPDATED_AT", "ID", "RELEVANCE"] },
        reverse: { type: "boolean" },
      },
    },
    annotations: RO("search collections"),
  },
];

const WRITE_TOOL = {
  name: "graphql_mutation",
  description:
    `Execute a GraphQL mutation against the client's Shopify Admin API (${API_VERSION}), the same as Shopify's official graphql_mutation tool. One operation per call; it may contain several mutation fields. ` +
    "Before writing, call graphql_schema with operation 'mutation' (and field_name) to get the exact mutation and its arguments, then operation 'schema' for unfamiliar input types. Never guess fields. Select `userErrors { field message }`: Shopify reports refused writes there. " +
    "Writes run only for clients whose write switch is on (list_clients and check_access show it). Some dangerous mutations are blocked for safety, as in the official MCP (refunds, return processing, order cancel/capture/mark-as-paid, gift cards, storefront and delegate access tokens, theme deletion and publishing, writes to the live theme, bulk mutations, app uninstall). " +
    "Confirm the exact change with the person before calling.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "GraphQL mutation string" },
      variables: { type: "object", description: "GraphQL variables object" },
    },
    required: ["query"],
  },
  annotations: { title: "graphql mutation", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};

const LIST_CLIENTS_TOOL = {
  name: "list_clients",
  description: "List the client names that can be used in the `client` argument of every store tool, and whether writes are on for each for this agent.",
  inputSchema: { type: "object", properties: {} },
  annotations: { ...RO("list clients"), openWorldHint: false },
};

const ALL_READ_TOOLS = [...READ_TOOLS, ...SHORTCUT_READ_TOOLS];
const ALL_WRITE_TOOLS = [WRITE_TOOL, ...SHORTCUT_WRITE_TOOLS];
const WRITE_NAMES = new Set(ALL_WRITE_TOOLS.map((t) => t.name));

// A write agent always sees every write tool (like the official MCP); a call still refuses while the
// store switches are off. A read agent never sees them.
function toolDefs(env, agent) {
  const all = agent.policy.access === "write" ? [...ALL_READ_TOOLS, ...ALL_WRITE_TOOLS] : ALL_READ_TOOLS;
  return all.filter((t) => matches(agent.policy.tools, t.name));
}

const agentClients = (env, agent) => listClients(env).filter((c) => clientAllowed(agent, c));

function toolsForList(env, fixedSlug, agent) {
  const defs = toolDefs(env, agent);
  if (fixedSlug) return defs;
  const clients = agentClients(env, agent);
  const clientProp = { type: "string", description: "Which client's store to use.", ...(clients.length ? { enum: clients } : {}) };
  return [LIST_CLIENTS_TOOL].concat(
    defs.map((t) =>
      t.name === "graphql_schema"
        ? t // the schema is the same for every store: no client needed
        : { ...t, inputSchema: { ...t.inputSchema, properties: { client: clientProp, ...t.inputSchema.properties }, required: ["client", ...(t.inputSchema.required || [])] } }
    )
  );
}

const SHOP_INFO_QUERY = `query { shop { name myshopifyDomain primaryDomain { url } contactEmail currencyCode ianaTimezone timezoneAbbreviation plan { publicDisplayName partnerDevelopment shopifyPlus } billingAddress { country countryCodeV2 city } } }`;
const ACCESS_QUERY = `query { currentAppInstallation { accessScopes { handle } } }`;
const ANALYTICS_QUERY = `query($q: String!) { shopifyqlQuery(query: $q) { parseErrors tableData { columns { name dataType displayName } rows } } }`;
const COLLECTIONS_QUERY = `query($first: Int!, $after: String, $query: String, $sortKey: CollectionSortKeys, $reverse: Boolean) {
  collections(first: $first, after: $after, query: $query, sortKey: $sortKey, reverse: $reverse) {
    edges { node { id title handle updatedAt sortOrder productsCount { count } ruleSet { appliedDisjunctively rules { column relation condition } } image { url altText } } }
    pageInfo { hasNextPage endCursor }
  }
}`;
const THEME_ROLE_QUERY = `query($id: ID!) { theme(id: $id) { id name role } }`;
export const FIXED_QUERIES = { SHOP_INFO_QUERY, ACCESS_QUERY, ANALYTICS_QUERY, COLLECTIONS_QUERY, THEME_ROLE_QUERY };

function declaredVars(source) {
  try {
    const op = parse(source).definitions.find((d) => d.kind === "OperationDefinition");
    return new Set((op.variableDefinitions || []).map((v) => v.variable.name.value));
  } catch {
    return new Set();
  }
}

async function runShopify(ctx, query, variables) {
  try {
    return await shopifyGraphql(ctx.creds, query, variables);
  } catch (e) {
    log({ agent: ctx.agent, client: ctx.slug, tool: ctx.tool, error: "network" });
    return { error: toolResult(`Could not reach Shopify: ${e && e.message ? e.message : "network error"}`, true) };
  }
}

// Shopify's own reply, unchanged. Like the official tool, a write with userErrors is shown as
// "Mutation failed with N error(s):" plus each message, then the raw reply.
function shopifyReply(out, isWrite) {
  const raw = JSON.stringify(out.body);
  const userErrors = isWrite ? collectUserErrors(out.body && out.body.data) : [];
  if (userErrors.length) {
    const lines = userErrors.map((e) => `- ${e.message}${e.field ? ` (${[].concat(e.field).join(".")})` : ""}`).join("\n");
    return toolResult(cut(`Mutation failed with ${userErrors.length} error(s):\n${lines}\n${raw}`), true);
  }
  const hasData = !!(out.body && out.body.data && Object.values(out.body.data).some((v) => v !== null));
  const isError = out.status >= 400 || !!(out.body && out.body.errors && !hasData);
  return toolResult(cut(raw), isError);
}

// A fixed read document from a shortcut: same guard and logging as graphql_query.
async function runRead(ctx, agent, query, variables) {
  const blocked = checkReadOnly(query, variables, agent.policy);
  if (blocked) return toolResult(blocked, true);
  const out = await runShopify(ctx, query, variables);
  if (out.error) return out.error;
  log({ agent: ctx.agent, client: ctx.slug, tool: ctx.tool, status: out.status });
  return shopifyReply(out, false);
}

// A fixed write document from a shortcut: same policy checks as graphql_mutation.
async function runWrite(ctx, agent, query, variables) {
  const m = checkMutation(agent.policy, query, variables);
  if (m.error) {
    log({ agent: ctx.agent, client: ctx.slug, tool: ctx.tool, refused: true });
    return { reply: toolResult(m.error, true) };
  }
  const out = await runShopify(ctx, query, variables);
  if (out.error) return { reply: out.error };
  const reply = shopifyReply(out, true);
  log({ agent: ctx.agent, client: ctx.slug, tool: ctx.tool, mutations: m.names.join(","), status: out.status, ok: !reply.isError });
  return { reply, out };
}

async function readData(ctx, query, variables) {
  const out = await runShopify(ctx, query, variables || {});
  if (out.error) return { error: out.error };
  if (!out.body || !out.body.data) return { error: shopifyReply(out, false) };
  return { data: out.body.data };
}

async function runShortcutWrite(ctx, agent, name, args) {
  if (name === "create_collection") {
    let currency = "USD";
    if (args.ruleSet && (args.ruleSet.rules || []).some((r) => r.column === "VARIANT_PRICE")) {
      const s = await readData(ctx, SQ.SHOP_CURRENCY);
      if (s.error) return s.error;
      currency = s.data.shop.currencyCode;
    }
    const built = collectionCreateInput(args, currency);
    if (built.error) return toolResult(built.error, true);
    const w = await runWrite(ctx, agent, SQ.COLLECTION_CREATE, { collection: built.input });
    if (w.reply.isError) return w.reply;
    const col = w.out.body.data.collectionCreate.collection;
    // publish to the Online Store, as the official tool does
    const pubs = await readData(ctx, SQ.ONLINE_STORE);
    const online = pubs.data && (pubs.data.publications.nodes || []).find((p) => p.name === "Online Store");
    if (!online) return toolResult(`Collection created (${col.id}) but no "Online Store" publication was found to publish it to.\n${JSON.stringify(w.out.body)}`, true);
    const p = await runWrite(ctx, agent, SQ.PUBLISH, { id: col.id, input: [{ publicationId: online.id }] });
    if (p.reply.isError) return toolResult(`Collection created (${col.id}) but publishing to the Online Store failed:\n${p.reply.content[0].text}`, true);
    return toolResult(JSON.stringify({ collection: col, publishedTo: "Online Store" }));
  }
  if (name === "update_collection") {
    const c = { id: args.id };
    for (const k of ["title", "descriptionHtml", "sortOrder"]) if (args[k] !== undefined) c[k] = args[k];
    if (args.image && args.image.url) c.image = { src: args.image.url, ...(args.image.altText ? { altText: args.image.altText } : {}) };
    return (await runWrite(ctx, agent, SQ.COLLECTION_UPDATE, { collection: c })).reply;
  }
  if (name === "add_to_collection") {
    const ids = (args.productIds || []).slice(0, 50);
    if (!args.collectionId || !ids.length) return toolResult("Send collectionId and at least one product id.", true);
    const d = productUpdateDoc(ids.map((id) => ({ id, collectionsToJoin: [args.collectionId] })));
    return (await runWrite(ctx, agent, d.query, d.variables)).reply;
  }
  if (name === "bulk_update_product_status") {
    let ids = args.productIds || [];
    if (!ids.length && args.collectionId) {
      const r = await readData(ctx, SQ.COLLECTION_PRODUCTS, { id: args.collectionId });
      if (r.error) return r.error;
      ids = ((r.data.collection || {}).products || { nodes: [] }).nodes.map((n) => n.id);
    }
    ids = ids.slice(0, 50);
    if (!ids.length) return toolResult("No products to update: send productIds or a collectionId with products.", true);
    if (!["ACTIVE", "DRAFT", "ARCHIVED"].includes(args.status)) return toolResult("status must be ACTIVE, DRAFT or ARCHIVED.", true);
    const d = productUpdateDoc(ids.map((id) => ({ id, status: args.status })));
    return (await runWrite(ctx, agent, d.query, d.variables)).reply;
  }
  if (name === "create_discount") {
    if (!args.startsAt) return toolResult("Ask the person when the discount should start, then pass startsAt (ISO 8601). Nothing was created.", true);
    let segmentIds = null;
    if (!args.customerEligibility) {
      const r = await readData(ctx, SQ.SEGMENTS);
      if (r.error) return r.error;
      const segs = r.data.segments.nodes || [];
      if (!args.customerSegments) {
        return toolResult(`Nothing was created. Ask the person who the discount is for: all customers (customerEligibility "all_customers") or one of this store's segments: ${segs.map((s) => s.name).join(", ") || "(none)"}.`);
      }
      segmentIds = [];
      for (const want of args.customerSegments) {
        const hit = segs.find((s) => s.name.toLowerCase() === String(want).toLowerCase());
        if (!hit) return toolResult(`No customer segment named "${want}" on this store. Segments: ${segs.map((s) => s.name).join(", ") || "(none)"}. Nothing was created.`, true);
        segmentIds.push(hit.id);
      }
    }
    const built = discountInput(args, segmentIds);
    if (built.error) return toolResult(built.error, true);
    return (await runWrite(ctx, agent, SQ.DISCOUNT_CREATE, { basicCodeDiscount: built.input })).reply;
  }
  if (name === "set_inventory") {
    const input = {
      name: "available",
      reason: args.reason || "correction",
      quantities: [{ inventoryItemId: args.inventoryItemId, locationId: args.locationId, quantity: Number(args.quantity), changeFromQuantity: Number(args.compareQuantity) }],
    };
    return (await runWrite(ctx, agent, SQ.INVENTORY_SET, { input })).reply;
  }
  return toolResult(`Unknown tool: ${name}.`, true);
}

async function callTool(env, fixedSlug, agent, name, args) {
  args = args && typeof args === "object" ? args : {};
  if (!fixedSlug && name === "list_clients") {
    const clients = agentClients(env, agent).map((c) => ({ client: c, writes: writesOnFor(env, agent, c) ? "on" : "off" }));
    return toolResult(JSON.stringify({ agent: agent.name, access: agent.policy.access, clients }));
  }
  const known = toolDefs(env, agent).some((t) => t.name === name);
  if (!known) {
    if (WRITE_NAMES.has(name) && agent.policy.access !== "write") return toolResult(`Writes are not available for agent "${agent.name}": its policy access is read.`, true);
    if ([...ALL_READ_TOOLS, ...ALL_WRITE_TOOLS].some((t) => t.name === name)) return toolResult(`The ${name} tool is not allowed for agent "${agent.name}" by its policy.`, true);
    return toolResult(`Unknown tool: ${name}. This MCP only has the tools in its list.`, true);
  }
  if (name === "graphql_schema") return schemaLookup(args);

  const slug = fixedSlug || String(args.client || "").toLowerCase();
  const creds = clientAllowed(agent, slug) ? clientCreds(env, slug) : null;
  if (!creds) {
    return toolResult(fixedSlug ? "Client not configured." : `Unknown or missing client "${args.client || ""}". Clients for this agent: ${agentClients(env, agent).join(", ") || "none"}`, true);
  }
  const ctx = { agent: agent.name, slug, creds, tool: name };

  // ----- writes: one gate for every write tool -----
  if (WRITE_NAMES.has(name) && !writesOnFor(env, agent, slug)) {
    log({ agent: agent.name, client: slug, tool: name, refused: "writes off" });
    const why = !isOn(env.WRITES_ENABLED)
      ? "the master switch WRITES_ENABLED is not \"on\""
      : !matches(agent.policy.writeClients, slug)
        ? `agent "${agent.name}" may not write to this client (not in its policy's writeClients)`
        : `the store switch ${writeKey(slug)} is not "on"`;
    return toolResult(`Writes are off for client "${slug}": ${why}. Nothing was sent to Shopify.`, true);
  }
  if (WRITE_NAMES.has(name) && name !== "graphql_mutation") return runShortcutWrite(ctx, agent, name, args);
  if (name === "get_uploaded_files") {
    const first = Math.min(Math.max(parseInt(args.first, 10) || 20, 1), MAX_PAGE);
    const q = [args.since ? `created_at:>='${String(args.since).replace(/'/g, "")}'` : "", args.search_query || ""].filter(Boolean).join(" ");
    return runRead(ctx, agent, SQ.FILES, { first, after: args.after || null, query: q || null });
  }

  if (name === "graphql_mutation") {
    const variables = args.variables && typeof args.variables === "object" ? args.variables : {};
    const m = checkMutation(agent.policy, args.query, variables);
    if (m.error) {
      log({ agent: agent.name, client: slug, tool: name, refused: true });
      return toolResult(m.error, true);
    }
    if (m.operation === "mutation" && agent.policy.protectLiveTheme) {
      for (const field of m.fields) {
        const fname = field.name.value;
        if (!THEME_FILE_WRITES[fname]) continue;
        const themeId = argValue(field, THEME_FILE_WRITES[fname], variables);
        if (!themeId) return toolResult(`The ${fname} mutation needs its theme id given directly or as a variable, so writes to the live theme can be blocked.`, true);
        const t = await runShopify(ctx, THEME_ROLE_QUERY, { id: themeId });
        if (t.error) return t.error;
        const role = t.body && t.body.data && t.body.data.theme && t.body.data.theme.role;
        if (!role) return shopifyReply(t, false).isError ? shopifyReply(t, false) : toolResult(`Theme ${themeId} was not found, so the write was not sent.`, true);
        if (role === "MAIN") {
          return toolResult(`The ${fname} mutation was refused by this MCP's safety policy. Reason: theme file writes that target the live (MAIN) theme are blocked; work on an unpublished theme.`, true);
        }
      }
    }
    const out = await runShopify(ctx, args.query, variables);
    if (out.error) return out.error;
    const reply = shopifyReply(out, m.operation === "mutation");
    log({ agent: agent.name, client: slug, tool: name, mutations: m.names.join(","), status: out.status, ok: !reply.isError });
    return reply;
  }

  // ----- reads -----
  let query;
  let variables = {};
  if (name === "get_shop_info") query = SHOP_INFO_QUERY;
  else if (name === "check_access") query = ACCESS_QUERY;
  else if (name === "run_analytics_query") {
    if (typeof args.query !== "string" || !args.query.trim()) return toolResult("Send a ShopifyQL query (FROM … SHOW …).", true);
    query = ANALYTICS_QUERY;
    variables = { q: args.query };
  } else if (name === "search_collections") {
    const first = Math.min(Math.max(parseInt(args.first, 10) || 10, 1), 50);
    query = COLLECTIONS_QUERY;
    variables = { first, after: args.after || null, query: args.search_query || null, sortKey: args.sort_key || null, reverse: args.reverse === true };
  } else {
    variables = args.variables && typeof args.variables === "object" ? { ...args.variables } : {};
    const declared = declaredVars(args.query || "");
    if (declared.has("first") && variables.first === undefined) variables.first = Math.min(Math.max(parseInt(args.first, 10) || 10, 1), MAX_PAGE);
    if (declared.has("after") && variables.after === undefined && args.after) variables.after = args.after;
    query = args.query;
  }
  // every read document, fixed or not, passes the same guard
  const blocked = checkReadOnly(query, variables, agent.policy);
  if (blocked) {
    log({ agent: agent.name, client: slug, tool: name, refused: true });
    return toolResult(blocked, true);
  }

  const out = await runShopify(ctx, query, variables);
  if (out.error) return out.error;
  const cost = out.body && out.body.extensions && out.body.extensions.cost;
  log({ agent: agent.name, client: slug, tool: name, status: out.status, cost: cost ? cost.actualQueryCost : undefined });

  if (name === "check_access" && out.body && out.body.data && out.body.data.currentAppInstallation) {
    const scopes = (out.body.data.currentAppInstallation.accessScopes || []).map((s) => s.handle).sort();
    return toolResult(JSON.stringify({ client: slug, scopes, writesForThisAgent: writesOnFor(env, agent, slug) ? "on" : "off" }));
  }
  if (name === "run_analytics_query") {
    const r = out.body && out.body.data && out.body.data.shopifyqlQuery;
    if (r && r.parseErrors && r.parseErrors.length) return toolResult(`ShopifyQL query error: ${[].concat(r.parseErrors).join("; ")}\n${JSON.stringify(out.body)}`, true);
  }
  return shopifyReply(out, false);
}

async function handleRpc(env, fixedSlug, agent, msg) {
  const { id, method, params } = msg || {};
  const hasId = id !== undefined && id !== null;
  const ok = (result) => (hasId ? { jsonrpc: "2.0", id, result } : null);
  const fail = (code, message) => (hasId ? { jsonrpc: "2.0", id, error: { code, message } } : null);
  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: (params && params.protocolVersion) || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "multi-store-mcp-for-shopify", version: "1.0.0" },
        instructions:
          `Shopify Admin API (${API_VERSION}) for every store this server manages. Every store tool takes a \`client\` argument (call list_clients). ` +
          (agent.policy.access === "write"
            ? "Write tools run only while the store switches are on for that client (list_clients shows it); confirm every change with the person first. "
            : "This agent has read-only access: nothing here can change a store. ") +
          "Look up fields with graphql_schema before writing a query; use run_analytics_query (ShopifyQL) for sales, traffic and trends. Shopify's own errors (for example a missing access scope) are passed back unchanged." +
          (agent.policy.instructions ? `\n\nYour rules for this MCP: ${agent.policy.instructions}` : ""),
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: toolsForList(env, fixedSlug, agent) });
    case "tools/call":
      if (!params || typeof params.name !== "string") return fail(-32602, "Missing tool name");
      return ok(await callTool(env, fixedSlug, agent, params.name, params.arguments));
    default:
      if (typeof method === "string" && method.startsWith("notifications/")) return null;
      return fail(-32601, `Method not found: ${method}`);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let parts = url.pathname.split("/").filter(Boolean);
    if (request.method === "GET" && parts.length === 0) return json({ ok: true, service: "multi-store-mcp-for-shopify", apiVersion: API_VERSION });

    // the agent's password: in a header (preferred), or in the address as /k/<password>/mcp for apps
    // that cannot send a custom header
    let supplied =
      request.headers.get("x-api-key") || (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (parts[0] === "k" && parts.length === 3) {
      supplied = decodeURIComponent(parts[1]);
      parts = parts.slice(2);
    }
    if (parts.length !== 1) return json({ error: "not found" }, 404);
    const agent = findAgent(env, supplied);
    if (!agent) return json({ error: "unauthorized" }, 401);
    if (agent.error) {
      // fail closed: a broken policy never falls back to more access
      log({ agent: agent.name, error: "policy" });
      return json({ error: `This agent is locked because its policy ${agent.error.replace(/^POLICY_\w+ /, "")}. Fix POLICY_${agent.name.toUpperCase()} in Cloudflare.` }, 403);
    }

    const first = parts[0].toLowerCase();
    const fixedSlug = first === "mcp" ? null : first;
    if (fixedSlug && (!clientCreds(env, fixedSlug) || !clientAllowed(agent, fixedSlug))) return json({ error: "client not configured" }, 404);
    if (request.method !== "POST") return json({ error: "use POST" }, 405);

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }
    if (Array.isArray(body)) {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batch requests are not supported: send one call at a time." } }, 400);
    }
    const out = await handleRpc(env, fixedSlug, agent, body);
    return out ? json(out) : new Response(null, { status: 202 });
  },
};
