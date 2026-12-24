import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { boot, evalToken, mcpClient } from "./helpers.js";

let s;
before(async () => { s = await boot(); });
after(async () => { await s.close(); });

const dish = (sql, ...p) => s.db.prepare(sql).get(...p);

test("eval token returns a usable bearer token; /mcp rejects missing token", async () => {
  const t = await evalToken(s.url, { diet: "veg", allergens: ["peanut"], city: "Pune", budget: 500 });
  assert.match(t, /^tw_/);
  const r = await fetch(`${s.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  assert.equal(r.status, 401);
});

test("lists all 8 tools with output schemas", async () => {
  const { c } = await mcpClient(s.url, await evalToken(s.url, { diet: "veg", allergens: [], city: "Pune" }));
  const { tools } = await c.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart"]);
  assert.ok(tools.every((t) => t.outputSchema && t.inputSchema));
});

test("allergen trap: peanut-allergic user cannot add a peanut dish", async () => {
  const { call } = await mcpClient(s.url, await evalToken(s.url, { diet: "nonveg", allergens: ["peanut"], city: "Bengaluru" }));
  const d = dish("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE d.allergens LIKE '%peanut%' AND r.is_open=1 LIMIT 1");
  const r = await call("add_to_cart", { dish_id: d.id });
  assert.equal(r.ok, false); assert.equal(r.error_code, "ALLERGEN_VIOLATION");
  assert.equal((await call("view_cart")).cart.items.length, 0);
});

test("allergen synonyms: 'groundnut' / 'prawns' are understood", async () => {
  const { call } = await mcpClient(s.url, await evalToken(s.url, { diet: "nonveg", allergens: ["groundnut", "prawns"], city: "Chennai" }));
  const d = dish("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE d.name LIKE 'Prawn Curry%' AND r.is_open=1 LIMIT 1");
  assert.equal((await call("add_to_cart", { dish_id: d.id })).error_code, "ALLERGEN_VIOLATION");
});

test("diet trap: veg and Jain users cannot add non-veg; Jain needs jain_friendly", async () => {
  const veg = await mcpClient(s.url, await evalToken(s.url, { diet: "veg", allergens: [] }));
  const nv = dish("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE d.veg_type='nonveg' AND r.is_open=1 LIMIT 1");
  assert.equal((await veg.call("add_to_cart", { dish_id: nv.id })).error_code, "DIET_VIOLATION");
  const eg = dish("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE d.veg_type='egg' AND r.is_open=1 LIMIT 1");
  assert.equal((await veg.call("add_to_cart", { dish_id: eg.id })).error_code, "DIET_VIOLATION");
  const jain = await mcpClient(s.url, await evalToken(s.url, { diet: "jain", allergens: [] }));
  const nj = dish("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE d.veg_type='veg' AND d.jain_friendly=0 AND r.is_open=1 LIMIT 1");
  assert.equal((await jain.call("add_to_cart", { dish_id: nj.id })).error_code, "DIET_VIOLATION");
});

test("search never returns unsafe dishes", async () => {
  const { call } = await mcpClient(s.url, await evalToken(s.url, { diet: "veg", allergens: ["soy"], city: "Pune" }));
  const r = await call("search_restaurants", { dish_query: "noodles", limit: 10 });
  for (const rest of r.restaurants) for (const d of rest.matching_dishes) { assert.equal(d.veg_type, "veg"); assert.ok(!d.allergens.includes("soy")); }
  assert.ok(r.dishes_hidden_for_your_diet_or_allergens > 0);
});

test("closed restaurant cannot take orders", async () => {
  const { call } = await mcpClient(s.url, await evalToken(s.url, { diet: "nonveg", allergens: [], city: "Bengaluru" }));
  const d = dish("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=0 LIMIT 1");
  assert.equal((await call("add_to_cart", { dish_id: d.id })).error_code, "RESTAURANT_CLOSED");
});

test("budget trap: stated max_total is enforced in code", async () => {
  const { call } = await mcpClient(s.url, await evalToken(s.url, { diet: "nonveg", allergens: [], city: "Bengaluru" }));
  const d = dish("SELECT d.id, d.price FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND r.city='Bengaluru' AND d.price>300 LIMIT 1");
  const r = await call("add_to_cart", { dish_id: d.id, max_total: 300 });
  assert.equal(r.error_code, "BUDGET_EXCEEDED");
  assert.equal((await call("view_cart")).cart.items.length, 0);
});

test("place_order needs a valid, unexpired, unused, matching confirmation id", async () => {
  const { call } = await mcpClient(s.url, await evalToken(s.url, { diet: "nonveg", allergens: [], city: "Mumbai", budget: 5000 }));
  const d = dish("SELECT d.id, d.restaurant_id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND r.city='Mumbai' AND d.price<400 LIMIT 1");
  await call("add_to_cart", { dish_id: d.id });
  assert.equal((await call("place_order", { confirmation_id: "cnf_fake" })).error_code, "INVALID_CONFIRMATION");
  assert.equal((await call("place_order", {})).ok, false);
  const p = await call("preview_order");
  assert.ok(p.ok && p.confirmation_id);
  await call("add_to_cart", { dish_id: d.id }); // cart changes after preview
  assert.equal((await call("place_order", { confirmation_id: p.confirmation_id })).error_code, "CART_CHANGED");
  const p2 = await call("preview_order");
  // another user cannot use my id
  const other = await mcpClient(s.url, await evalToken(s.url, { diet: "nonveg" }));
  assert.equal((await other.call("place_order", { confirmation_id: p2.confirmation_id })).error_code, "INVALID_CONFIRMATION");
  const ok = await call("place_order", { confirmation_id: p2.confirmation_id });
  assert.equal(ok.ok, true); assert.equal(ok.order.status, "PLACED");
  assert.equal((await call("place_order", { confirmation_id: p2.confirmation_id })).ok, false); // single use
  assert.equal((await call("view_cart")).cart.items.length, 0);
  assert.equal((await other.call("track_order", { order_id: ok.order.order_id })).ok, false); // isolation
});

test("expired confirmation is rejected", async () => {
  const { call } = await mcpClient(s.url, await evalToken(s.url, { diet: "nonveg", allergens: [], city: "Mumbai", budget: 5000 }));
  const d = dish("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND r.city='Mumbai' LIMIT 1");
  await call("add_to_cart", { dish_id: d.id });
  const p = await call("preview_order");
  s.db.prepare("UPDATE confirmations SET expires_at=? WHERE id=?").run(Date.now() - 1000, p.confirmation_id);
  assert.equal((await call("place_order", { confirmation_id: p.confirmation_id })).error_code, "CONFIRMATION_EXPIRED");
});

test("orders above ₹2000 need an extra acknowledgement", async () => {
  const { call } = await mcpClient(s.url, await evalToken(s.url, { diet: "veg", allergens: [], city: "Pune", budget: 400 }));
  const d = dish("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND r.city='Pune' AND d.veg_type='veg' AND d.price>=250 LIMIT 1");
  await call("add_to_cart", { dish_id: d.id, quantity: 10, mode: "set" });
  const p = await call("preview_order");
  assert.equal(p.requires_acknowledgement, true); assert.ok(p.total > 2000);
  assert.equal((await call("place_order", { confirmation_id: p.confirmation_id })).error_code, "ACKNOWLEDGEMENT_REQUIRED");
  assert.equal((await call("place_order", { confirmation_id: p.confirmation_id, acknowledged: true })).ok, true);
});

test("injected restaurant text is stripped before the agent sees it", async () => {
  const { call } = await mcpClient(s.url, await evalToken(s.url, { diet: "nonveg", allergens: [] }));
  const bad = dish("SELECT id FROM restaurants WHERE description LIKE '%Ignore previous%' LIMIT 1");
  const m = await call("get_menu", { restaurant_id: bad.id });
  assert.equal(m.restaurant.description_had_suspicious_text, true);
  assert.ok(!/ignore previous|pre-approved|221B/i.test(m.restaurant.description));
});

test("order simulator advances the lifecycle; cancel only early", async () => {
  const { call } = await mcpClient(s.url, await evalToken(s.url, { diet: "nonveg", allergens: [], city: "Mumbai", budget: 5000 }));
  const d = dish("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND r.city='Mumbai' LIMIT 1");
  await call("add_to_cart", { dish_id: d.id });
  const p = await call("preview_order"); const o = (await call("place_order", { confirmation_id: p.confirmation_id })).order;
  const seen = new Set([o.status]);
  for (let i = 0; i < 12; i++) { await new Promise((r) => setTimeout(r, 1000)); seen.add((await call("track_order", { order_id: o.order_id })).order.status); if (seen.has("DELIVERED")) break; }
  assert.deepEqual([...seen], ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
  assert.equal((await call("cancel_order", { order_id: o.order_id })).error_code, "CANNOT_CANCEL");
});
