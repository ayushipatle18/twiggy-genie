import { test } from "node:test";
import assert from "node:assert/strict";
import { boot, evalToken } from "./helpers.js";
import { runAgent, sessions } from "../src/agent.js";

// A scripted fake LLM: lets us test the agent loop + the "must wait for the user's yes" code gate without an API key.
function scripted(steps) {
  let i = 0;
  return { model: "fake", async chat(_m, _t, onText) {
    const s = steps[i++]; if (s.text) onText?.(s.text);
    return { content: s.text || "", tool_calls: (s.calls || []).map((c, k) => ({ id: `c${i}_${k}`, type: "function", function: { name: c[0], arguments: JSON.stringify(typeof c[1] === "function" ? c[1]() : c[1]) } })), usage: { prompt_tokens: 10, completion_tokens: 5 } };
  } };
}

test("agent cannot place an order in the same turn as the preview, even if the LLM tries", async () => {
  const s = await boot();
  const token = await evalToken(s.url, { diet: "nonveg", allergens: [], city: "Mumbai", budget: 5000 });
  const uid = s.auth.userFromToken(token);
  const d = s.db.prepare("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND r.city='Mumbai' LIMIT 1").get();
  let conf;
  const events = [];
  const llm = scripted([
    { calls: [["add_to_cart", { dish_id: d.id }]] },
    { calls: [["preview_order", {}]] },
    { calls: [["place_order", () => ({ confirmation_id: [...sessions.get(uid).previews.keys()][0] })]] }, // sneaky: same turn
    { text: "Shall I place this order?" },
  ]);
  const r1 = await runAgent({ svc: s.svc, userId: uid, token, mcpUrl: `${s.url}/mcp`, userMessage: "order something", emit: (e) => events.push(e), llm });
  assert.equal(s.svc.listOrders(uid).length, 0, "no order may exist after turn 1");
  assert.ok(events.some((e) => e.type === "tool_result" && e.error_code === "USER_CONFIRMATION_REQUIRED"));
  assert.ok(events.some((e) => e.type === "cart"));
  // turn 2: the user says yes -> now it is allowed
  const llm2 = scripted([{ calls: [["place_order", () => ({ confirmation_id: [...sessions.get(uid).previews.keys()][0] })]] }, { text: "Done!" }]);
  await runAgent({ svc: s.svc, userId: uid, token, mcpUrl: `${s.url}/mcp`, userMessage: "yes", emit: () => {}, llm: llm2 });
  assert.equal(s.svc.listOrders(uid).length, 1);
  assert.equal(r1.stats.tool_calls, 3);
  await s.close();
});
