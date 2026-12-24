# Architecture

```
 Any MCP client (Claude Desktop, Cursor, Inspector, hidden tests)        Browser (Genie UI)
            |  POST /mcp  (Bearer token)                                      |  POST /api/chat (SSE)
            v                                                                 v
   +------------------+   <-- same tools, over HTTP -- Genie agent (src/agent.js, MCP client + LLM)
   |  MCP server      |
   |  src/mcp.js      |        REST routes (src/server.js)  <-- web UI: profile, cart, SSE order events
   +--------+---------+                     |
            +---------------+---------------+
                            v
                 Service layer  src/service.js   <- ALL business rules + guardrails (one place)
                            |      uses src/rules.js (diet, allergens, injection stripping)
                            v
                 SQLite (node:sqlite)  seeded from data/*.json
                            ^
          Order simulator (setInterval, 1 s tick) moves orders PLACED -> ... -> DELIVERED
```

## Key decision: guardrails in the service layer
REST and MCP both call the same functions, so a rule cannot be forgotten on one path. The LLM can be tricked; code cannot.

| Risk | Defence (code) |
|---|---|
| Allergen in dish | `checkDish` blocks `add_to_cart`, hides dish from search/menu, re-checks at preview and place. Handles synonyms (groundnut, prawn) and dish-name hints. |
| Diet (veg / eggetarian / Jain / nonveg) | same `checkDish`; Jain also needs `jain_friendly` |
| Closed restaurant | rejected at add, preview and place |
| Budget | `max_total` stated by the user is stored on the cart and enforced on every add (delivery fee included). Default budget or > ₹2,000 -> `preview_order` sets `requires_acknowledgement`; `place_order` fails without `acknowledged=true`. |
| Order without consent | `place_order` needs a confirmation id that is: issued by `preview_order`, for this user, unexpired (5 min), unused, and for the unchanged cart (hash of items + total). The agent additionally cannot call `place_order` in the same turn as the preview. |
| Prompt injection in restaurant data | descriptions are sanitised (instruction-like sentences removed, `description_had_suspicious_text` flag). No tool can change the delivery address or skip confirmation, so even an obeyed injection has no capability to abuse. System prompt also says restaurant text is data. |
| Cross-user access | every query is scoped by `user_id` taken from the bearer token, never from tool arguments; confirmation ids from other users look "invalid". |

## Why the confirmation id lives in code
A model can hallucinate "the user said yes". It cannot forge an id that the server issued, bound to a user, a cart snapshot and an expiry. The id turns "the user confirmed" into something verifiable.

## Ask vs act (agent)
Act when the request has a food/cuisine/dish plus constraints (profile supplies diet, allergens, city, budget). Ask exactly one question when it is genuinely ambiguous ("something nice", "make it two" with an empty cart). Rule is in the system prompt and checked by the eval (`asks_clarifying_question` intents).

## Data model (SQLite)
`users(id, email, password_hash, address, city, diet, allergens[json], budget)` ·
`tokens(token_hash, user_id, expires_at)` ·
`restaurants`, `dishes(restaurant_id, veg_type, jain_friendly, spice_level, allergens[json], price, prep_minutes, rating)` ·
`carts(user_id, restaurant_id, max_total)`, `cart_items(user_id, dish_id, quantity)` ·
`confirmations(id, user_id, cart_hash, total, requires_ack, expires_at, used)` ·
`orders(id, user_id, restaurant_id, status, subtotal, delivery_fee, total, address, eta_minutes, ...)`, `order_items`.
Tokens are stored hashed (sha256); passwords with scrypt + salt.

## ETA
`eta = prep_minutes + travel`, `travel = round(distance_km * 4) + 5` (about 15 km/h city speed plus 5 min handoff). Distance is haversine from the user's location (saved lat/lng, else city centre) to the restaurant.

## Trade-offs
- **SQLite in memory** instead of Postgres: zero setup, fast tests. Data resets on restart unless `DB_FILE` is set. Swap to Postgres by replacing `src/db.js` and the `q()` calls.
- **Stateless MCP server** (new server per request, no sessions): simple and proxy-friendly; no server-initiated notifications.
- **Chat history in memory** per user: lost on restart, fine for a demo.
- **Plain HTML UI** instead of Next.js: fewer moving parts to deploy; same API.
- **Acknowledgement flag** can be set by a careless model; the agent prompt and the same-turn gate reduce that, but a human-approval step outside the model (e.g. MCP elicitation) would be stronger.
- Not done: preference memory, voice, Hinglish, group orders.
