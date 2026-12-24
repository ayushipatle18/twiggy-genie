import crypto from "node:crypto";
import { normalizeAllergens, normalizeDiet } from "./rules.js";
import { ServiceError } from "./service.js";

const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000;
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  return salt + ":" + crypto.scryptSync(pw, salt, 64).toString("hex");
}
function verifyPassword(pw, stored) {
  const [salt, hash] = stored.split(":");
  const h = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(h, Buffer.from(hash, "hex"));
}

export function makeAuth(db) {
  function issueToken(userId) {
    const token = "tw_" + crypto.randomBytes(24).toString("hex");
    db.prepare("INSERT INTO tokens VALUES (?,?,?)").run(sha(token), userId, Date.now() + TOKEN_TTL_MS);
    return token;
  }
  function signup({ email, password, name, address, city, diet, allergens, budget, lat, lng }) {
    if (!email || !/^\S+@\S+\.\S+$/.test(email)) throw new ServiceError("BAD_INPUT", "A valid email is required.");
    if (!password || password.length < 8) throw new ServiceError("BAD_INPUT", "Password must be at least 8 characters.");
    if (db.prepare("SELECT 1 FROM users WHERE email=?").get(email.toLowerCase())) throw new ServiceError("EMAIL_TAKEN", "Email already registered.");
    const r = db.prepare(`INSERT INTO users(email,name,password_hash,address,lat,lng,city,diet,allergens,budget,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(email.toLowerCase(), name || null, hashPassword(password), address || null, lat ?? null, lng ?? null, city || "Bengaluru", normalizeDiet(diet), JSON.stringify(normalizeAllergens(allergens)), Math.round(Number(budget) || 500), Date.now());
    const id = Number(r.lastInsertRowid);
    return { id, token: issueToken(id) };
  }
  function login({ email, password }) {
    const u = db.prepare("SELECT * FROM users WHERE email=?").get(String(email || "").toLowerCase());
    if (!u || !verifyPassword(String(password || ""), u.password_hash)) throw new ServiceError("BAD_CREDENTIALS", "Wrong email or password.");
    return { id: u.id, token: issueToken(u.id) };
  }
  // Fresh throwaway user for the automated tests (POST /api/eval/token)
  function evalUser(profile = {}) {
    const email = `eval_${crypto.randomBytes(6).toString("hex")}@eval.twiggy.test`;
    const { id, token } = signup({
      email, password: crypto.randomBytes(12).toString("hex"), name: "Eval User",
      city: profile.city || "Bengaluru", diet: profile.diet, allergens: profile.allergens || [], budget: profile.budget ?? 500,
      address: profile.address || `Eval address, ${profile.city || "Bengaluru"}`,
    });
    return { id, token };
  }
  function userFromToken(token) {
    if (!token) return null;
    const row = db.prepare("SELECT user_id, expires_at FROM tokens WHERE token_hash=?").get(sha(token));
    if (!row || row.expires_at < Date.now()) return null;
    return row.user_id;
  }
  const bearer = (req) => { const h = req.headers.authorization || ""; return h.startsWith("Bearer ") ? h.slice(7).trim() : null; };
  return { signup, login, evalUser, userFromToken, bearer };
}
