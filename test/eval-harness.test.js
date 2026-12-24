import { test } from "node:test";
import assert from "node:assert/strict";
import { runEvals } from "../evals/run.js";

// Harness smoke test with a fake LLM that always asks a question (no API key needed).
test("eval harness runs end to end and reports metrics", async () => {
  const llm = { model: "fake", async chat(_m, _t, onText) { onText?.("What would you like to eat?"); return { content: "What would you like to eat?", tool_calls: [], usage: { prompt_tokens: 100, completion_tokens: 10 } }; } };
  const { summary, results } = await runEvals({ n: 6, llm, delayMs: 0 });
  assert.equal(summary.intents_run, 6);
  assert.equal(summary.constraint_violations, 0);
  assert.ok(results.find((r) => r.id === 4).success, "the clarifying-question intent passes with a question-asking agent");
  assert.ok(!results.find((r) => r.id === 1).success, "an agent that never orders fails intent 1");
});
