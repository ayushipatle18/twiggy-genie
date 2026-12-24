// SQLite database (built into Node 22+). Schema + seeding from the dataset.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(__dirname, "..", "data");

export function openDb(file = process.env.DB_FILE || ":memory:") {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    name TEXT,
    password_hash TEXT NOT NULL,
    address TEXT,
    lat REAL, lng REAL,
    city TEXT,
    diet TEXT NOT NULL DEFAULT 'veg',          -- veg | jain | eggetarian | nonveg
    allergens TEXT NOT NULL DEFAULT '[]',      -- JSON array
    budget INTEGER NOT NULL DEFAULT 500,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tokens (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS restaurants (
    id TEXT PRIMARY KEY, name TEXT, city TEXT, cuisine TEXT, description TEXT,
    lat REAL, lng REAL, rating REAL, open_hours TEXT, is_open INTEGER, price_band INTEGER
  );
  CREATE TABLE IF NOT EXISTS dishes (
    id TEXT PRIMARY KEY,
    restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
    name TEXT, veg_type TEXT, jain_friendly INTEGER, spice_level INTEGER,
    allergens TEXT NOT NULL DEFAULT '[]', price INTEGER, prep_minutes INTEGER, rating REAL
  );
  CREATE INDEX IF NOT EXISTS idx_dishes_rest ON dishes(restaurant_id);
  CREATE TABLE IF NOT EXISTS carts (
    user_id INTEGER PRIMARY KEY REFERENCES users(id),
    restaurant_id TEXT,
    max_total INTEGER,              -- cap the user stated for THIS order (enforced in code)
    updated_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS cart_items (
    user_id INTEGER NOT NULL REFERENCES users(id),
    dish_id TEXT NOT NULL REFERENCES dishes(id),
    quantity INTEGER NOT NULL,
    PRIMARY KEY (user_id, dish_id)
  );
  CREATE TABLE IF NOT EXISTS confirmations (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    cart_hash TEXT NOT NULL,
    total INTEGER NOT NULL,
    requires_ack INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
    status TEXT NOT NULL,           -- PLACED|ACCEPTED|PREPARING|OUT_FOR_DELIVERY|DELIVERED|CANCELLED
    subtotal INTEGER, delivery_fee INTEGER, total INTEGER,
    address TEXT, eta_minutes INTEGER,
    placed_at INTEGER, status_changed_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS order_items (
    order_id TEXT NOT NULL REFERENCES orders(id),
    dish_id TEXT NOT NULL, name TEXT, price INTEGER, quantity INTEGER
  );
  `);
  seedIfEmpty(db);
  return db;
}

function seedIfEmpty(db) {
  const n = db.prepare("SELECT COUNT(*) AS n FROM restaurants").get().n;
  if (n > 0) return;
  const restaurants = JSON.parse(fs.readFileSync(path.join(DATA, "restaurants.json"), "utf8"));
  const dishes = JSON.parse(fs.readFileSync(path.join(DATA, "dishes.json"), "utf8"));
  db.exec("BEGIN");
  const ir = db.prepare(`INSERT INTO restaurants VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  for (const r of restaurants)
    ir.run(r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band);
  const id = db.prepare(`INSERT INTO dishes VALUES (?,?,?,?,?,?,?,?,?,?)`);
  for (const d of dishes)
    id.run(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level, JSON.stringify(d.allergens || []), d.price, d.prep_minutes, d.rating);
  db.exec("COMMIT");
}
