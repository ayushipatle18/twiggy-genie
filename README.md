# Twiggy Genie

Order food from any AI assistant over MCP, or from Genie, Twiggy's own chat agent.

## Live demo

- Web app (Genie chat): https://twiggy-genie-4c0o.onrender.com
- MCP endpoint (Streamable HTTP, bearer token): https://twiggy-genie-4c0o.onrender.com/mcp
- Get a test token (PowerShell): `Invoke-RestMethod -Method Post -Uri https://twiggy-genie-4c0o.onrender.com/api/eval/token -ContentType "application/json" -Body '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'`
- Get a test token (curl): `curl -X POST https://twiggy-genie-4c0o.onrender.com/api/eval/token -H "content-type: application/json" -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'`
- Hosted on Render's free plan, so it sleeps when idle: the first request after a break can take up to a minute.

Three pieces in one repo:

| Piece | Where | What it does |
|---|---|---|
| Commerce API | `src/service.js`, `src/server.js` (`/api/...`) | restaurants, menus, carts, orders, order-status simulator |
| MCP server | `src/mcp.js` (`POST /mcp`) | the 8 tools, bearer-token auth per user, Streamable HTTP |
| Genie web agent | `src/agent.js`, `public/index.html` | streaming chat, visible tool calls, live cart, live order tracking |

All safety rules (allergens, diet, closed restaurants, budgets, ₹2,000 re-confirmation, confirmation id) live in **code** (`src/rules.js`, `src/service.js`). The prompt only helps the model behave nicely; it is never the safety net.

## Setup (5 minutes)

Requires **Node.js 22.13+** (the database is Node's built-in SQLite, so there is nothing else to install).

```bash
npm install
cp .env.example .env        # then put your own LLM_API_KEY inside .env
npm start                   # http://localhost:3000
```

Free key: https://aistudio.google.com/apikey (Gemini). Groq and OpenRouter also work, see `.env.example`.
The database is in memory and re-seeded from `data/` (120 restaurants, 3,000 dishes) on every start. Set `DB_FILE=./twiggy.db` to keep data.

## Test logins / test token

- **Web app:** open http://localhost:3000, click "Sign up" (open "Set your profile" first), then chat.
- **Test token for automated tests / MCP clients:**

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "content-type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"tw_..."}   use it as:  Authorization: Bearer tw_...
```

`diet` is one of `veg | jain | eggetarian | nonveg`. Each call creates a fresh user.

## Try the MCP server

**MCP Inspector (easiest):**
```bash
npx @modelcontextprotocol/inspector
```
Transport type: *Streamable HTTP*, URL `http://localhost:3000/mcp`, Authentication -> Bearer token -> paste the token. Connect, then *Tools -> List tools*.

**Claude Desktop** (`claude_desktop_config.json`):
```json
{ "mcpServers": { "twiggy": { "command": "npx",
  "args": ["-y", "mcp-remote", "http://localhost:3000/mcp", "--header", "Authorization: Bearer tw_YOURTOKEN"] } } }
```

Tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`. All have typed input and output schemas.

Order flow: `add_to_cart` -> `preview_order` (returns `confirmation_id`, valid 5 min) -> user says yes -> `place_order(confirmation_id)`.

## REST API (all need `Authorization: Bearer`)

`POST /api/auth/signup`, `POST /api/auth/login`, `GET|PUT /api/profile`, `GET /api/restaurants?cuisine=&veg=true&max_price=&min_rating=&max_eta=&dish_query=`, `GET /api/restaurants/:id/menu`, `GET|DELETE /api/cart`, `POST /api/cart/items`, `POST /api/orders/preview`, `POST /api/orders`, `GET /api/orders[/:id]`, `POST /api/orders/:id/cancel`, `GET /api/events` (SSE), `POST /api/chat` (SSE), `POST /api/eval/token`.

## Tests and evals

```bash
npm test            # 15 tests: guardrails, confirmation flow, simulator, agent gate, eval harness (no API key needed)
npm run eval        # runs all 40 sample intents through the REAL agent (needs LLM_API_KEY)
npm run eval -- --n 25
```
The eval checks results against the database (ground truth), not against what the model says. It reports task success, constraint violations, average tool calls, latency and estimated cost, and writes `evals/results.json` and `evals/RESULTS.md`.
### Eval results

Run: `npm run eval -- --n 25` (first 25 of the 40 sample intents), model `gemini-3.5-flash-lite` on Google's free tier. Constraints are checked against the database, not against what the model says.

| Metric | Value |
|---|---|
| model | gemini-3.5-flash-lite |
| intents run | 25 |
| task success rate | 0.96 (24/25) |
| constraint violations | 0 |
| avg tool calls | 3.04 |
| avg latency (s) | 18.6 |
| total tokens | 256,723 |
| est. cost (USD) | 0.0845 |

**Failure 1 and what I changed.** My first run scored 0.80. Four tests (#17 to #20) crashed with `429 quota exceeded` because the free tier allows 15 requests per minute and the eval was too fast. Fix: I added `withRetry` in `src/agent.js` (it waits for the time Google asks for, then retries) and a 4 second pause between tests. The second run scored 0.96.

**Remaining failure (#15).** "Chicken biryani for two" in Delhi. The dataset has no biryani dishes in Delhi (or Pune), so Genie correctly said none was available and offered alternatives. The check expects a cart preview, so this case cannot pass; I kept it in the results instead of removing it.

**Limitation.** Intent #5 (Pune, paneer biryani) probably passed without reaching the ₹2,000 step because Pune has no biryani. That rule is covered by the unit test "orders above ₹2000 need an extra acknowledgement".
One failure and what I changed: _(write it here after your first run)_

## Deploy (Render, free)

1. Push to GitHub. 2. Render -> New -> Blueprint -> pick the repo (`render.yaml` is included). 3. Add `LLM_API_KEY` in the dashboard. 4. MCP URL is `https://YOUR-APP.onrender.com/mcp`. Free instances sleep after inactivity: open the site once before submitting so the first test is not a cold start.

## Feature status

| Item | Status |
|---|---|
| M1 auth, profile (address, diet, allergens, budget), per-user isolation | done |
| M2 search filters (cuisine, veg, price, rating, ETA), menus, cart, lifecycle simulator, closed restaurants | done |
| M3 MCP: typed schemas, bearer auth, confirmation id enforced in code | done (tested with an MCP client in `npm test`; also test in Inspector) |
| M4 Genie: multi-turn, one clarifying question, preview then wait for yes | done, quality depends on your LLM; verify with `npm run eval` |
| M5 guardrails in code | done |
| M6 evals | script done; **results above are yours to fill in** |
| G1 streaming + tool trace | done |
| G3 live order tracking in chat (SSE) | done |
| G2 preference memory ("your usual") | not done |
| Bonus (voice, Hinglish, group orders) | not done |

## AI usage log

- Claude (Anthropic's AI assistant) generated the initial project: database, guardrail rules, MCP server, agent loop, web UI, tests, eval script and docs.
- I installed and ran everything myself, and tested the app and the MCP flow in my browser.
- I fixed two problems that appeared when running it with Gemini: the retired model name (changed to `gemini-3.5-flash-lite`) and the missing `thought_signature` on tool calls (`src/agent.js`).
- I ran the evals twice, found that 4 tests failed because of Google's rate limit, and added retry logic (`withRetry`) with Claude's help. Success went from 0.80 to 0.96.
- I wrote the eval results and failure analysis in this README from my own run output.
- LLM used inside the product: Gemini (`gemini-3.5-flash-lite`) through Google's OpenAI-compatible API.