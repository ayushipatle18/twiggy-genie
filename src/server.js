import "dotenv/config";
import express from "express";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { openDb } from "./db.js";
import { makeService, ServiceError } from "./service.js";
import { makeAuth } from "./auth.js";
import { buildMcpServer } from "./mcp.js";
import { runAgent } from "./agent.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATUS_HTTP = { NOT_FOUND: 404, BAD_CREDENTIALS: 401, EMAIL_TAKEN: 409, INTERNAL: 500 };

export async function start({ port = Number(process.env.PORT) || 3000, dbFile, stepSeconds = Number(process.env.ORDER_STEP_SECONDS) || 20, llm } = {}) {
  const db = openDb(dbFile);
  const svc = makeService(db);
  const auth = makeAuth(db);
  const bus = new EventEmitter();
  const app = express();
  app.use(express.json({ limit: "100kb" }));

  // --- tiny CORS for browser-based MCP clients ---
  app.use("/mcp", (req, res, next) => {
    res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type, mcp-session-id, mcp-protocol-version, accept", "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS", "Access-Control-Expose-Headers": "mcp-session-id" });
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

  const needUser = (req, res, next) => {
    const uid = auth.userFromToken(auth.bearer(req) || req.query.token);
    if (!uid) return res.status(401).set("WWW-Authenticate", 'Bearer realm="twiggy"').json({ error: "Missing or invalid bearer token" });
    req.userId = uid; req.token = auth.bearer(req) || req.query.token; next();
  };
  const route = (fn) => async (req, res) => {
    try { res.json(await fn(req)); }
    catch (e) {
      if (e instanceof ServiceError) return res.status(STATUS_HTTP[e.code] || 400).json({ ok: false, error_code: e.code, error: e.message });
      console.error(e); res.status(500).json({ ok: false, error_code: "INTERNAL", error: "Server error" });
    }
  };

  app.get("/healthz", (_q, r) => r.json({ ok: true }));

  // ---- auth + profile (M1) ----
  app.post("/api/auth/signup", route((req) => { const { id, token } = auth.signup(req.body || {}); return { token, user: svc.publicProfile(svc.getUser(id)) }; }));
  app.post("/api/auth/login", route((req) => { const { id, token } = auth.login(req.body || {}); return { token, user: svc.publicProfile(svc.getUser(id)) }; }));
  app.get("/api/profile", needUser, route((req) => svc.publicProfile(svc.getUser(req.userId))));
  app.put("/api/profile", needUser, route((req) => svc.updateProfile(req.userId, req.body || {})));

  // ---- test token for automated tests ----
  app.post("/api/eval/token", route((req) => { const { token } = auth.evalUser(req.body || {}); return { token }; }));

  // ---- commerce API (M2) ----
  const num = (v) => (v === undefined || v === "" ? undefined : Number(v));
  app.get("/api/restaurants", needUser, route((req) => {
    const q = req.query;
    return svc.search(req.userId, { city: q.city, cuisine: q.cuisine, name: q.name, dish_query: q.dish_query, veg_only: q.veg === "true" || q.veg_only === "true", max_price: num(q.max_price), min_rating: num(q.min_rating), min_spice: num(q.min_spice), max_eta_minutes: num(q.max_eta), limit: num(q.limit) });
  }));
  app.get("/api/restaurants/:id/menu", needUser, route((req) => svc.getMenu(req.userId, req.params.id, { dish_query: req.query.dish_query, max_price: num(req.query.max_price), max_spice: num(req.query.max_spice), min_spice: num(req.query.min_spice) })));
  app.get("/api/cart", needUser, route((req) => svc.viewCart(req.userId)));
  app.post("/api/cart/items", needUser, route((req) => svc.addToCart(req.userId, req.body || {})));
  app.delete("/api/cart", needUser, route((req) => { svc.clearCart(req.userId); return svc.viewCart(req.userId); }));
  app.post("/api/orders/preview", needUser, route((req) => svc.previewOrder(req.userId)));
  app.post("/api/orders", needUser, route((req) => svc.placeOrder(req.userId, req.body || {})));
  app.get("/api/orders", needUser, route((req) => ({ orders: svc.listOrders(req.userId) })));
  app.get("/api/orders/:id", needUser, route((req) => svc.getOrder(req.userId, req.params.id)));
  app.post("/api/orders/:id/cancel", needUser, route((req) => svc.cancelOrder(req.userId, req.params.id)));

  // ---- live order updates for the chat (SSE) ----
  app.get("/api/events", needUser, (req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" }).flushHeaders();
    const onChange = (c) => { if (c.user_id === req.userId) res.write(`data: ${JSON.stringify({ type: "order_status", order_id: c.order_id, status: c.status })}\n\n`); };
    bus.on("order", onChange);
    const ping = setInterval(() => res.write(": ping\n\n"), 25000);
    req.on("close", () => { bus.off("order", onChange); clearInterval(ping); });
  });

  // ---- MCP endpoint (M3): Streamable HTTP, bearer token per user ----
  app.post("/mcp", needUser, async (req, res) => {
    const server = buildMcpServer(svc, req.userId);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close(); server.close(); });
    try { await server.connect(transport); await transport.handleRequest(req, res, req.body); }
    catch (e) { console.error(e); if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null }); }
  });
  const noGet = (_q, res) => res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server: use POST)" }, id: null });
  app.get("/mcp", noGet); app.delete("/mcp", noGet);

  // ---- Genie chat (M4): streams events with SSE ----
  const hits = new Map();
  app.post("/api/chat", needUser, async (req, res) => {
    const m = String(req.body?.message || "").trim().slice(0, 2000);
    if (!m) return res.status(400).json({ error: "message required" });
    const t = Date.now(), list = (hits.get(req.userId) || []).filter((x) => t - x < 60000);
    if (list.length >= 12) return res.status(429).json({ error: "Slow down a little (12 messages/minute)." });
    hits.set(req.userId, [...list, t]);
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" }).flushHeaders();
    const emit = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    try {
      await runAgent({ svc, userId: req.userId, token: req.token, mcpUrl: `http://127.0.0.1:${server.address().port}/mcp`, userMessage: m, emit, llm });
    } catch (e) { console.error(e); emit({ type: "error", message: "The assistant had a problem. Check your LLM_API_KEY / model settings." }); }
    res.end();
  });

  app.use(express.static(path.join(__dirname, "..", "public")));

  const server = http.createServer(app);
  await new Promise((r) => server.listen(port, r));
  const timer = setInterval(() => { for (const c of svc.simulatorTick(stepSeconds)) bus.emit("order", c); }, 1000);
  timer.unref();
  const url = `http://127.0.0.1:${server.address().port}`;
  return { server, url, svc, db, auth, close: () => { clearInterval(timer); server.closeAllConnections?.(); return new Promise((r) => server.close(r)); } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const s = await start({ dbFile: process.env.DB_FILE || ":memory:" });
  console.log(`Twiggy running at ${s.url}  (MCP: ${s.url}/mcp)`);
}
