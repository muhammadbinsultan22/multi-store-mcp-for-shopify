// Checks the local stdio entry point end to end: node test-stdio.mjs   (no keys, no network)
import { spawn } from "node:child_process";

const msgs = [
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
  { jsonrpc: "2.0", method: "notifications/initialized" },
  { jsonrpc: "2.0", id: 2, method: "tools/list" },
  { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_clients", arguments: {} } },
  { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "graphql_mutation", arguments: { client: "store-a", query: 'mutation { tagsAdd(id: "1", tags: ["x"]) { userErrors { message } } }' } } },
];

function run(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["stdio.mjs"], { env: { PATH: process.env.PATH, ...env } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("close", () => resolve(out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))));
    p.stdin.end(msgs.map((m) => JSON.stringify(m)).join("\n") + "\n");
  });
}

let failed = 0;
const ok = (c, label) => {
  if (!c) failed++;
  console.log((c ? "ok   " : "FAIL ") + label);
};

const a = await run({ SHOPIFY_STORE_A: "store-a.myshopify.com|shpat_fake" });
ok(a.length === 4, "4 replies for 4 requests (the notification gets none)");
ok(a[0].result.serverInfo.name === "multi-store-mcp-for-shopify", "initialize answers with the server name");
ok(a[1].result.tools.length === 15, "default local policy lists all 15 tools");
const lc = JSON.parse(a[2].result.content[0].text);
ok(lc.agent === "local" && lc.clients[0].client === "store-a" && lc.clients[0].writes === "off", "stores come from the environment, writes off by default");
ok(a[3].result.isError && /master switch WRITES_ENABLED/.test(a[3].result.content[0].text), "a write is refused until WRITES_ENABLED is on");

const b = await run({ LOCAL_POLICY: '{"access":"read"}' });
ok(b[1].result.tools.length === 8, "LOCAL_POLICY read lists only the 8 read tools");

console.log(failed ? `${failed} failed` : "stdio: all passed");
process.exit(failed ? 1 : 0);
