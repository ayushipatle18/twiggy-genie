// The Twiggy MCP server. One stateless server instance per request, bound to the authenticated user.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ServiceError } from "./service.js";

const dishOut = z.object({ id: z.string(), name: z.string(), price: z.number(), veg_type: z.string(), jain_friendly: z.boolean(), spice_level: z.number(), allergens: z.array(z.string()), prep_minutes: z.number(), rating: z.number() });
const cartItemOut = z.object({ dish_id: z.string(), name: z.string(), price: z.number(), quantity: z.number(), line_total: z.number() });
const cartOut = z.object({
  restaurant_id: z.string().nullable(), restaurant_name: z.string().nullable(), restaurant_open: z.boolean().nullable(),
  items: z.array(cartItemOut), subtotal: z.number(), delivery_fee: z.number(), total: z.number(), eta_minutes: z.number().nullable(),
  order_cap: z.number().nullable(), default_budget: z.number(), over_order_cap: z.boolean(), over_default_budget: z.boolean(), over_high_value_limit: z.boolean(),
});
const orderOut = z.object({
  order_id: z.string(), status: z.string(), restaurant: z.string(), items: z.array(z.object({ dish_id: z.string(), name: z.string(), price: z.number(), quantity: z.number() })),
  subtotal: z.number(), delivery_fee: z.number(), total: z.number(), deliver_to: z.string().nullable(), eta_minutes: z.number().nullable(), placed_at: z.string(), status_updated_at: z.string(),
});
const errorFields = { ok: z.boolean(), error_code: z.string().optional(), error: z.string().optional() };

export function buildMcpServer(svc, userId, hooks = {}) {
  const server = new McpServer({ name: "twiggy", version: "1.0.0" });

  // Wrap a handler: run it, return typed structuredContent, convert ServiceError into a clean tool error.
  const wrap = (fn) => async (args) => {
    try {
      const data = await fn(args);
      const out = { ok: true, ...data };
      return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
    } catch (e) {
      if (!(e instanceof ServiceError)) { console.error(e); e = new ServiceError("INTERNAL", "Something went wrong."); }
      const out = { ok: false, error_code: e.code, error: e.message };
      return { isError: true, content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
    }
  };

  server.registerTool("search_restaurants", {
    title: "Search restaurants",
    description: "Find restaurants (and matching dishes) near the user. Results are already filtered to the user's diet and allergens. Use dish_query for a dish name like 'biryani'.",
    inputSchema: {
      city: z.string().optional().describe("Defaults to the user's city"),
      cuisine: z.string().optional(), name: z.string().optional().describe("Restaurant name contains"),
      dish_query: z.string().optional().describe("Dish name contains, e.g. 'paneer'"),
      veg_only: z.boolean().optional(), max_price: z.number().optional().describe("Max price of ONE dish in rupees"),
      min_rating: z.number().optional(), min_spice: z.number().int().min(1).max(5).optional().describe("1 mild .. 5 very spicy"),
      max_eta_minutes: z.number().optional().describe("Max delivery time = prep + travel"), limit: z.number().int().optional(),
    },
    outputSchema: {
      ...errorFields,
      restaurants: z.array(z.object({ id: z.string(), name: z.string(), city: z.string(), cuisine: z.string(), rating: z.number(), is_open: z.boolean(), distance_km: z.number(), eta_minutes: z.number(), description: z.string(), description_had_suspicious_text: z.boolean(), matching_dishes: z.array(dishOut) })).optional(),
      total_matches: z.number().optional(), dishes_hidden_for_your_diet_or_allergens: z.number().optional(),
    },
    annotations: { readOnlyHint: true },
  }, wrap((a) => svc.search(userId, a)));

  server.registerTool("get_menu", {
    title: "Get menu", description: "Menu of one restaurant (only dishes safe for this user are listed).",
    inputSchema: { restaurant_id: z.string().describe("e.g. R001"), dish_query: z.string().optional(), max_price: z.number().optional(), min_spice: z.number().optional(), max_spice: z.number().optional(), limit: z.number().int().optional() },
    outputSchema: { ...errorFields,
      restaurant: z.object({ id: z.string(), name: z.string(), cuisine: z.string(), rating: z.number(), is_open: z.boolean(), open_hours: z.string(), description: z.string(), description_had_suspicious_text: z.boolean() }).optional(),
      travel_minutes: z.number().optional(), dishes: z.array(dishOut).optional(), dishes_hidden_for_your_diet_or_allergens: z.number().optional() },
    annotations: { readOnlyHint: true },
  }, wrap((a) => svc.getMenu(userId, a.restaurant_id, a)));

  server.registerTool("add_to_cart", {
    title: "Add to cart", description: "Add a dish, or change its quantity. mode='add' adds quantity; mode='set' sets the exact quantity (0 removes). Blocked in code if the dish breaks the user's diet/allergens, the restaurant is closed, or the user's stated limit would be exceeded. Pass max_total when the user states a budget for this order.",
    inputSchema: { dish_id: z.string().describe("e.g. D0001"), quantity: z.number().int().min(0).max(50).default(1), mode: z.enum(["add", "set"]).default("add"), max_total: z.number().optional().describe("The user's stated spending limit for this order, in rupees, delivery included"), replace_cart: z.boolean().optional().describe("Only after the user agreed to drop the current cart (other restaurant)") },
    outputSchema: { ...errorFields, cart: cartOut.optional() },
  }, wrap((a) => ({ cart: svc.addToCart(userId, a) })));

  server.registerTool("view_cart", {
    title: "View cart", description: "Show the user's current cart with totals.", inputSchema: {},
    outputSchema: { ...errorFields, cart: cartOut.optional() }, annotations: { readOnlyHint: true },
  }, wrap(() => ({ cart: svc.viewCart(userId) })));

  server.registerTool("preview_order", {
    title: "Preview order", description: "Re-checks the cart and returns a summary plus a confirmation_id (valid 5 minutes). Show the summary to the user and WAIT for their explicit yes before calling place_order.",
    inputSchema: {},
    outputSchema: { ...errorFields, confirmation_id: z.string().optional(), expires_in_seconds: z.number().optional(), restaurant: z.string().nullable().optional(),
      items: z.array(cartItemOut).optional(), subtotal: z.number().optional(), delivery_fee: z.number().optional(), total: z.number().optional(), deliver_to: z.string().optional(), eta_minutes: z.number().nullable().optional(),
      requires_acknowledgement: z.boolean().optional(), warnings: z.array(z.string()).optional() },
  }, wrap(() => { const r = svc.previewOrder(userId); hooks.onPreview?.(r); return r; }));

  server.registerTool("place_order", {
    title: "Place order", description: "Places the order. Requires the confirmation_id from preview_order AFTER the user said yes. Fails without a valid, unexpired, unused id for the unchanged cart. If requires_acknowledgement was true, ask the user again and pass acknowledged=true.",
    inputSchema: { confirmation_id: z.string().optional(), acknowledged: z.boolean().optional() },
    outputSchema: { ...errorFields, order: orderOut.optional() },
  }, wrap((a) => { hooks.beforePlace?.(a); return { order: svc.placeOrder(userId, a) }; }));

  server.registerTool("track_order", {
    title: "Track order", description: "Status of an order (latest order if order_id is omitted).",
    inputSchema: { order_id: z.string().optional() }, outputSchema: { ...errorFields, order: orderOut.optional() }, annotations: { readOnlyHint: true },
  }, wrap((a) => ({ order: svc.getOrder(userId, a.order_id) })));

  server.registerTool("cancel_order", {
    title: "Cancel order", description: "Cancel an order that is still PLACED or ACCEPTED.",
    inputSchema: { order_id: z.string() }, outputSchema: { ...errorFields, order: orderOut.optional() },
    annotations: { destructiveHint: true },
  }, wrap((a) => ({ order: svc.cancelOrder(userId, a.order_id) })));

  return server;
}
