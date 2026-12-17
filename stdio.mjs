#!/usr/bin/env node
// Run Multi-Store MCP for Shopify locally over stdio (one JSON-RPC message per line), without Cloudflare.
// Used by desktop MCP clients that start a local command, and by Glama's build (mcp-proxy wraps it).
//
//   node stdio.mjs
//
// Configuration comes from environment variables, with the same names as the Worker's secrets and variables:
//   SHOPIFY_<STORE>, APP_<STORE>, BROKER_<STORE>     the stores (see docs/TOKENS.md)
//   WRITES_ENABLED, WRITES_<STORE>                   write switches, off unless "on"
//   LOCAL_POLICY                                     the local agent's policy as JSON (see docs/POLICIES.md);
//                                                    default {"access":"write"}: every tool is listed, but nothing
//                                                    can write until WRITES_ENABLED and WRITES_<STORE> are "on"
// The local process acts as one agent named "local"; no password is needed because only the program that
// started it can talk to it.

import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import worker from "./src/worker.js";

const KEEP = /^(SHOPIFY_|APP_|BROKER_|WRITES_)/;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => KEEP.test(k)));
const password = randomBytes(24).toString("base64url");
env.AGENT_LOCAL = password;
env.POLICY_LOCAL = process.env.LOCAL_POLICY || JSON.stringify({ access: "write" });

// stdout carries protocol messages only; the Worker's log lines go to stderr
console.log = (...args) => process.stderr.write(args.join(" ") + "\n");

async function handle(line) {
  if (!line.trim()) return;
  const res = await worker.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${password}`, "content-type": "application/json" },
      body: line,
    }),
    env
  );
  if (res.status === 202) return; // a notification: no reply
  const text = await res.text();
  if (text) process.stdout.write(text.replace(/\n/g, "") + "\n");
}

// answer in arrival order, one message at a time
let queue = Promise.resolve();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  queue = queue.then(() => handle(line)).catch((e) => process.stderr.write(`error: ${e && e.message ? e.message : e}\n`));
});
rl.on("close", () => queue.then(() => process.exit(0)));
