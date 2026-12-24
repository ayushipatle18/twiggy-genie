import { start } from "../src/server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export async function boot(opts = {}) { return start({ port: 0, dbFile: ":memory:", stepSeconds: 1, ...opts }); }
export async function evalToken(url, profile) {
  const r = await fetch(`${url}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) });
  return (await r.json()).token;
}
export async function mcpClient(url, token) {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const call = async (name, args = {}) => { const r = await c.callTool({ name, arguments: args }); return r.structuredContent; };
  return { c, call };
}
