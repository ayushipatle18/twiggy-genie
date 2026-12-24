// Core business logic. REST routes AND MCP tools both call these functions, so the guardrails live in ONE place.
import crypto from "node:crypto";
import { checkDish, normalizeAllergens, normalizeDiet, sanitizeText, HIGH_VALUE_LIMIT, VALID_DIETS } from "./rules.js";

export class ServiceError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; this.extra = extra; }
}
const now = () => Date.now();
const DELIVERY_FEE = 25;
const CONFIRMATION_TTL_MS = 5 * 60 * 1000;
export const STATUS_FLOW = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

const CITY_CENTERS = {
  bengaluru: [12.9716, 77.5946], mumbai: [19.076, 72.8777], delhi: [28.6139, 77.209],
  hyderabad: [17.385, 78.4867], chennai: [13.0827, 80.2707], pune: [18.5204, 73.8567],
};
const cityKey = (c) => String(c || "").trim().toLowerCase().replace("bangalore", "bengaluru");

export function haversineKm(a, b, c, d) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (c - a) * rad, dLng = (d - b) * rad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a * rad) * Math.cos(c * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
// Travel time: ~15 km/h city average + 5 min handoff.
export const travelMinutes = (km) => Math.round(km * 4) + 5;

export function makeService(db) {
  const q = (sql) => db.prepare(sql);

  // ---------- users ----------
  const parseUser = (u) => u && { ...u, allergens: JSON.parse(u.allergens || "[]") };
  const getUser = (id) => parseUser(q("SELECT * FROM users WHERE id=?").get(id));

  function userLocation(user) {
    if (user.lat != null && user.lng != null) return [user.lat, user.lng];
    return CITY_CENTERS[cityKey(user.city)] || CITY_CENTERS.bengaluru;
  }

  function updateProfile(userId, p) {
    const u = getUser(userId);
    const diet = p.diet != null ? normalizeDiet(p.diet) : u.diet;
    if (p.diet != null && !VALID_DIETS.includes(diet)) throw new ServiceError("BAD_INPUT", "Invalid diet");
    const allergens = p.allergens != null ? normalizeAllergens(p.allergens) : u.allergens;
    const budget = p.budget != null ? Math.max(0, Math.round(Number(p.budget))) : u.budget;
    q(`UPDATE users SET name=?, address=?, lat=?, lng=?, city=?, diet=?, allergens=?, budget=? WHERE id=?`).run(
      p.name ?? u.name, p.address ?? u.address, p.lat ?? u.lat, p.lng ?? u.lng, p.city ?? u.city,
      diet, JSON.stringify(allergens), budget, userId);
    return publicProfile(getUser(userId));
  }
  const publicProfile = (u) => ({ id: u.id, email: u.email, name: u.name, address: u.address, city: u.city, diet: u.diet, allergens: u.allergens, budget: u.budget });

  // ---------- search / menu ----------
  const dishRow = (d) => ({ ...d, allergens: JSON.parse(d.allergens), jain_friendly: !!d.jain_friendly });
  const dishView = (d) => ({ id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, jain_friendly: d.jain_friendly, spice_level: d.spice_level, allergens: d.allergens, prep_minutes: d.prep_minutes, rating: d.rating });

  function search(userId, f = {}) {
    const user = getUser(userId);
    const city = f.city || user.city;
    const [ulat, ulng] = userLocation(user);
    const limit = Math.min(Number(f.limit) || 5, 10);
    let restaurants = q("SELECT * FROM restaurants").all().filter((r) => !city || cityKey(r.city) === cityKey(city));
    if (f.cuisine) restaurants = restaurants.filter((r) => r.cuisine.toLowerCase().includes(String(f.cuisine).toLowerCase()));
    if (f.min_rating) restaurants = restaurants.filter((r) => r.rating >= f.min_rating);
    if (f.name) restaurants = restaurants.filter((r) => r.name.toLowerCase().includes(String(f.name).toLowerCase()));
    const dq = f.dish_query ? String(f.dish_query).toLowerCase() : null;
    const out = [];
    let excluded = 0;
    for (const r of restaurants) {
      const km = haversineKm(ulat, ulng, r.lat, r.lng);
      const travel = travelMinutes(km);
      let dishes = q("SELECT * FROM dishes WHERE restaurant_id=?").all(r.id).map(dishRow);
      if (dq) dishes = dishes.filter((d) => d.name.toLowerCase().includes(dq));
      if (f.max_price != null) dishes = dishes.filter((d) => d.price <= f.max_price);
      if (f.min_spice != null) dishes = dishes.filter((d) => d.spice_level >= f.min_spice);
      if (f.veg_only) dishes = dishes.filter((d) => d.veg_type === "veg");
      const safe = [];
      for (const d of dishes) (checkDish(d, user).ok ? safe : { push: () => excluded++ }).push(d);
      if (f.max_eta_minutes != null) {
        for (let i = safe.length - 1; i >= 0; i--) if (safe[i].prep_minutes + travel > f.max_eta_minutes) safe.splice(i, 1);
      }
      const needsDishes = dq || f.max_price != null || f.min_spice != null || f.max_eta_minutes != null || f.veg_only;
      if (needsDishes && safe.length === 0) continue;
      if (!safe.length && !r.is_open) { /* still list closed restaurants, flagged */ }
      safe.sort((a, b) => b.rating - a.rating || a.price - b.price);
      const clean = sanitizeText(r.description);
      out.push({
        id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, rating: r.rating, is_open: !!r.is_open,
        distance_km: Math.round(km * 10) / 10,
        eta_minutes: (safe.length ? Math.min(...safe.map((d) => d.prep_minutes)) : 15) + travel,
        description: clean.text, description_had_suspicious_text: clean.flagged,
        matching_dishes: safe.slice(0, 4).map(dishView),
      });
    }
    out.sort((a, b) => Number(b.is_open) - Number(a.is_open) || b.rating - a.rating || a.eta_minutes - b.eta_minutes);
    return { restaurants: out.slice(0, limit), total_matches: out.length, dishes_hidden_for_your_diet_or_allergens: excluded };
  }

  function getMenu(userId, restaurantId, f = {}) {
    const user = getUser(userId);
    const r = q("SELECT * FROM restaurants WHERE id=?").get(restaurantId);
    if (!r) throw new ServiceError("NOT_FOUND", `Restaurant ${restaurantId} not found`);
    const [ulat, ulng] = userLocation(user);
    const travel = travelMinutes(haversineKm(ulat, ulng, r.lat, r.lng));
    let dishes = q("SELECT * FROM dishes WHERE restaurant_id=?").all(restaurantId).map(dishRow);
    if (f.dish_query) dishes = dishes.filter((d) => d.name.toLowerCase().includes(String(f.dish_query).toLowerCase()));
    if (f.max_price != null) dishes = dishes.filter((d) => d.price <= f.max_price);
    if (f.max_spice != null) dishes = dishes.filter((d) => d.spice_level <= f.max_spice);
    if (f.min_spice != null) dishes = dishes.filter((d) => d.spice_level >= f.min_spice);
    const safe = [];
    let hidden = 0;
    for (const d of dishes) (checkDish(d, user).ok ? safe.push(d) : hidden++);
    const clean = sanitizeText(r.description);
    return {
      restaurant: { id: r.id, name: r.name, cuisine: r.cuisine, rating: r.rating, is_open: !!r.is_open, open_hours: r.open_hours, description: clean.text, description_had_suspicious_text: clean.flagged },
      travel_minutes: travel,
      dishes: safe.slice(0, Number(f.limit) || 40).map(dishView),
      dishes_hidden_for_your_diet_or_allergens: hidden,
    };
  }

  // ---------- cart ----------
  function cartItems(userId) {
    return q(`SELECT ci.dish_id, ci.quantity, d.name, d.price, d.prep_minutes, d.veg_type, d.jain_friendly, d.allergens, d.restaurant_id
              FROM cart_items ci JOIN dishes d ON d.id=ci.dish_id WHERE ci.user_id=? ORDER BY d.name`).all(userId);
  }
  function viewCart(userId) {
    const user = getUser(userId);
    const cart = q("SELECT * FROM carts WHERE user_id=?").get(userId);
    const items = cartItems(userId);
    const subtotal = items.reduce((s, i) => s + i.price * i.quantity, 0);
    const delivery_fee = items.length ? DELIVERY_FEE : 0;
    const total = subtotal + delivery_fee;
    const rest = cart?.restaurant_id ? q("SELECT name, is_open, lat, lng FROM restaurants WHERE id=?").get(cart.restaurant_id) : null;
    let eta = null;
    if (rest && items.length) {
      const [ulat, ulng] = userLocation(user);
      eta = Math.max(...items.map((i) => i.prep_minutes)) + travelMinutes(haversineKm(ulat, ulng, rest.lat, rest.lng));
    }
    const cap = cart?.max_total ?? null;
    return {
      restaurant_id: cart?.restaurant_id || null, restaurant_name: rest?.name || null, restaurant_open: rest ? !!rest.is_open : null,
      items: items.map((i) => ({ dish_id: i.dish_id, name: i.name, price: i.price, quantity: i.quantity, line_total: i.price * i.quantity })),
      subtotal, delivery_fee, total, eta_minutes: eta,
      order_cap: cap, default_budget: user.budget,
      over_order_cap: cap != null && total > cap, over_default_budget: total > user.budget, over_high_value_limit: total > HIGH_VALUE_LIMIT,
    };
  }

  function addToCart(userId, { dish_id, quantity = 1, mode = "add", max_total, replace_cart = false }) {
    const user = getUser(userId);
    const dish = q("SELECT * FROM dishes WHERE id=?").get(dish_id);
    if (!dish) throw new ServiceError("NOT_FOUND", `Dish ${dish_id} not found`);
    const d = dishRow(dish);
    quantity = Math.floor(Number(quantity));
    if (!Number.isFinite(quantity) || quantity < 0 || quantity > 50) throw new ServiceError("BAD_INPUT", "quantity must be 0-50");
    const rest = q("SELECT * FROM restaurants WHERE id=?").get(d.restaurant_id);
    if (mode !== "set" || quantity > 0) {
      // --- guardrails (code, not prompt) ---
      if (!rest.is_open) throw new ServiceError("RESTAURANT_CLOSED", `${rest.name} is closed right now and cannot take orders.`);
      const verdict = checkDish(d, user);
      if (!verdict.ok) throw new ServiceError(verdict.code, verdict.reason + " It was NOT added to the cart.");
    }
    const cart = q("SELECT * FROM carts WHERE user_id=?").get(userId);
    if (cart?.restaurant_id && cart.restaurant_id !== d.restaurant_id && cartItems(userId).length) {
      if (!replace_cart) throw new ServiceError("CART_OTHER_RESTAURANT", `Your cart has items from another restaurant. Ask the user whether to replace it, then retry with replace_cart=true.`);
      clearCart(userId);
    }
    if (!q("SELECT 1 FROM carts WHERE user_id=?").get(userId)) q("INSERT INTO carts(user_id, restaurant_id, updated_at) VALUES (?,?,?)").run(userId, d.restaurant_id, now());
    const existing = q("SELECT quantity FROM cart_items WHERE user_id=? AND dish_id=?").get(userId, dish_id);
    const newQty = mode === "set" ? quantity : (existing?.quantity || 0) + quantity;
    if (newQty > 50) throw new ServiceError("BAD_INPUT", "Max 50 of one dish");
    const prevCap = q("SELECT max_total FROM carts WHERE user_id=?").get(userId).max_total;
    const cap = max_total != null ? Math.round(Number(max_total)) : prevCap;

    // apply tentatively, then verify the cap; roll back if violated
    db.exec("BEGIN");
    try {
      if (newQty <= 0) q("DELETE FROM cart_items WHERE user_id=? AND dish_id=?").run(userId, dish_id);
      else q(`INSERT INTO cart_items(user_id, dish_id, quantity) VALUES (?,?,?) ON CONFLICT(user_id,dish_id) DO UPDATE SET quantity=excluded.quantity`).run(userId, dish_id, newQty);
      const left = cartItems(userId).length;
      q("UPDATE carts SET restaurant_id=?, max_total=?, updated_at=? WHERE user_id=?").run(left ? d.restaurant_id : null, cap ?? null, now(), userId);
      const view = viewCart(userId);
      if (cap != null && view.total > cap && newQty > 0) {
        db.exec("ROLLBACK");
        throw new ServiceError("BUDGET_EXCEEDED", `Adding this would make the total ₹${view.total} (incl. ₹${DELIVERY_FEE} delivery), above the ₹${cap} limit for this order. Not added.`);
      }
      db.exec("COMMIT");
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      throw e;
    }
    return viewCart(userId);
  }

  function clearCart(userId) {
    q("DELETE FROM cart_items WHERE user_id=?").run(userId);
    q("UPDATE carts SET restaurant_id=NULL, max_total=NULL WHERE user_id=?").run(userId);
  }

  // ---------- preview / place ----------
  const cartHash = (view) => crypto.createHash("sha256").update(JSON.stringify([view.restaurant_id, view.items.map((i) => [i.dish_id, i.quantity]), view.total])).digest("hex");

  function previewOrder(userId) {
    const user = getUser(userId);
    const view = viewCart(userId);
    if (!view.items.length) throw new ServiceError("EMPTY_CART", "Cart is empty.");
    revalidate(user, view);
    const warnings = [];
    if (view.over_high_value_limit) warnings.push(`High-value order: ₹${view.total} is above ₹${HIGH_VALUE_LIMIT}. Ask the user to confirm the amount again.`);
    if (view.over_default_budget) warnings.push(`₹${view.total} is above the user's default budget of ₹${user.budget}. Ask the user to confirm.`);
    if (view.over_order_cap) warnings.push(`Above the ₹${view.order_cap} limit the user set for this order.`);
    if (view.over_order_cap) throw new ServiceError("BUDGET_EXCEEDED", warnings.at(-1));
    const requires_acknowledgement = warnings.length > 0;
    const id = "cnf_" + crypto.randomBytes(9).toString("hex");
    q("INSERT INTO confirmations VALUES (?,?,?,?,?,?,0)").run(id, userId, cartHash(view), view.total, requires_acknowledgement ? 1 : 0, now() + CONFIRMATION_TTL_MS);
    return {
      confirmation_id: id, expires_in_seconds: CONFIRMATION_TTL_MS / 1000,
      restaurant: view.restaurant_name, items: view.items, subtotal: view.subtotal, delivery_fee: view.delivery_fee, total: view.total,
      deliver_to: user.address || `(no street address saved, city: ${user.city})`, eta_minutes: view.eta_minutes,
      requires_acknowledgement, warnings,
    };
  }

  function revalidate(user, view) {
    const r = q("SELECT * FROM restaurants WHERE id=?").get(view.restaurant_id);
    if (!r || !r.is_open) throw new ServiceError("RESTAURANT_CLOSED", `${r?.name || "Restaurant"} is closed and cannot take orders.`);
    for (const i of cartItems(user.id)) {
      const v = checkDish({ ...i, allergens: JSON.parse(i.allergens), jain_friendly: !!i.jain_friendly }, user);
      if (!v.ok) throw new ServiceError(v.code, v.reason + " (profile changed after it was added; remove it).");
    }
  }

  function placeOrder(userId, { confirmation_id, acknowledged = false }) {
    const user = getUser(userId);
    if (!confirmation_id) throw new ServiceError("CONFIRMATION_REQUIRED", "place_order needs a confirmation_id from preview_order.");
    const c = q("SELECT * FROM confirmations WHERE id=?").get(confirmation_id);
    // Same message for unknown / someone else's id, so ids can't be probed.
    if (!c || c.user_id !== userId) throw new ServiceError("INVALID_CONFIRMATION", "Invalid confirmation_id. Call preview_order first.");
    if (c.used) throw new ServiceError("CONFIRMATION_USED", "This confirmation was already used.");
    if (c.expires_at < now()) throw new ServiceError("CONFIRMATION_EXPIRED", "Confirmation expired. Call preview_order again and re-confirm with the user.");
    const view = viewCart(userId);
    if (!view.items.length || cartHash(view) !== c.cart_hash) throw new ServiceError("CART_CHANGED", "The cart changed after the preview. Call preview_order again and re-confirm with the user.");
    revalidate(user, view);
    if (c.requires_ack && !acknowledged)
      throw new ServiceError("ACKNOWLEDGEMENT_REQUIRED", `This order needs an extra explicit OK from the user because of the amount (₹${view.total}). Ask the user again, then call place_order with acknowledged=true.`);
    const orderId = "ORD" + crypto.randomBytes(4).toString("hex").toUpperCase();
    const t = now();
    db.exec("BEGIN");
    try {
      const upd = q("UPDATE confirmations SET used=1 WHERE id=? AND used=0").run(confirmation_id);
      if (upd.changes !== 1) throw new ServiceError("CONFIRMATION_USED", "This confirmation was already used.");
      q("INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(orderId, userId, view.restaurant_id, "PLACED", view.subtotal, view.delivery_fee, view.total, user.address || user.city, view.eta_minutes, t, t);
      for (const i of view.items) q("INSERT INTO order_items VALUES (?,?,?,?,?)").run(orderId, i.dish_id, i.name, i.price, i.quantity);
      clearCart(userId);
      db.exec("COMMIT");
    } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
    return getOrder(userId, orderId);
  }

  // ---------- orders ----------
  function getOrder(userId, orderId) {
    const o = orderId
      ? q("SELECT * FROM orders WHERE id=? AND user_id=?").get(orderId, userId)
      : q("SELECT * FROM orders WHERE user_id=? ORDER BY placed_at DESC, rowid DESC LIMIT 1").get(userId);
    if (!o) throw new ServiceError("NOT_FOUND", orderId ? `Order ${orderId} not found.` : "You have no orders yet.");
    const items = q("SELECT dish_id, name, price, quantity FROM order_items WHERE order_id=?").all(o.id);
    const r = q("SELECT name FROM restaurants WHERE id=?").get(o.restaurant_id);
    return { order_id: o.id, status: o.status, restaurant: r.name, items, subtotal: o.subtotal, delivery_fee: o.delivery_fee, total: o.total, deliver_to: o.address, eta_minutes: o.eta_minutes, placed_at: new Date(o.placed_at).toISOString(), status_updated_at: new Date(o.status_changed_at).toISOString() };
  }
  function listOrders(userId) {
    return q("SELECT id FROM orders WHERE user_id=? ORDER BY placed_at DESC").all(userId).map((x) => getOrder(userId, x.id));
  }
  function cancelOrder(userId, orderId) {
    const o = q("SELECT * FROM orders WHERE id=? AND user_id=?").get(orderId, userId);
    if (!o) throw new ServiceError("NOT_FOUND", `Order ${orderId} not found.`);
    if (!["PLACED", "ACCEPTED"].includes(o.status)) throw new ServiceError("CANNOT_CANCEL", `Order is ${o.status}; it can only be cancelled before it is being prepared.`);
    q("UPDATE orders SET status='CANCELLED', status_changed_at=? WHERE id=?").run(now(), orderId);
    return getOrder(userId, orderId);
  }

  // Order simulator: moves every active order one step forward every `stepSeconds`. Returns changed orders.
  function simulatorTick(stepSeconds) {
    const changed = [];
    const active = q("SELECT * FROM orders WHERE status IN ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY')").all();
    for (const o of active) {
      if (now() - o.status_changed_at >= stepSeconds * 1000) {
        const next = STATUS_FLOW[STATUS_FLOW.indexOf(o.status) + 1];
        q("UPDATE orders SET status=?, status_changed_at=? WHERE id=? AND status=?").run(next, now(), o.id, o.status);
        changed.push({ user_id: o.user_id, order_id: o.id, status: next });
      }
    }
    return changed;
  }

  return { getUser, publicProfile, updateProfile, search, getMenu, viewCart, addToCart, clearCart, previewOrder, placeOrder, getOrder, listOrders, cancelOrder, simulatorTick };
}
