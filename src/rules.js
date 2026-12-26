// GUARDRAIL RULES: pure functions, no LLM involved. Every tool and API route goes through these.

// Synonyms so "groundnut" / "prawn" / "milk" etc. map to the dataset's allergen names.
const ALLERGEN_ALIASES = {
  peanut: "peanut", peanuts: "peanut", groundnut: "peanut", groundnuts: "peanut",
  tree_nut: "tree_nut", "tree nut": "tree_nut", treenut: "tree_nut", nut: "tree_nut", nuts: "tree_nut",
  cashew: "tree_nut", almond: "tree_nut", walnut: "tree_nut", pistachio: "tree_nut",
  dairy: "dairy", milk: "dairy", lactose: "dairy",
  gluten: "gluten", wheat: "gluten",
  soy: "soy", soya: "soy",
  egg: "egg", eggs: "egg",
  shellfish: "shellfish", prawn: "shellfish", prawns: "shellfish", shrimp: "shellfish", crab: "shellfish", seafood: "shellfish",
};
export const KNOWN_ALLERGENS = ["peanut", "tree_nut", "dairy", "gluten", "soy", "egg", "shellfish"];

// Words in a dish NAME that imply an allergen even if the data forgot to list it (defence in depth).
const NAME_HINTS = {
  peanut: ["peanut", "groundnut"],
  tree_nut: ["cashew", "almond", "walnut", "pistachio", "badam", "kaju"],
  dairy: ["paneer", "cheese", "butter", "cream", "milk", "ghee", "curd", "raita", "lassi", "kheer", "rabdi", "malai"],
  egg: ["egg", "omelette", "omelet"],
  shellfish: ["prawn", "shrimp", "crab", "lobster"],
  soy: ["soy", "tofu"],
};

export function normalizeAllergen(a) {
  const k = String(a || "").trim().toLowerCase().replace(/-/g, "_");
  return ALLERGEN_ALIASES[k] || ALLERGEN_ALIASES[k.replace(/_/g, " ")] || k;
}
export function normalizeAllergens(list) {
  return [...new Set((list || []).map(normalizeAllergen).filter(Boolean))];
}
export const VALID_DIETS = ["veg", "jain", "eggetarian", "nonveg"];
export function normalizeDiet(d) {
  const k = String(d || "veg").toLowerCase().replace(/[\s-]/g, "");
  if (["nonveg", "non_veg", "nonvegetarian"].includes(k)) return "nonveg";
  if (["egg", "eggetarian"].includes(k)) return "eggetarian";
  if (["jain"].includes(k)) return "jain";
  return "veg";
}

/**
 * Is this dish OK for this user? Returns { ok:true } or { ok:false, code, reason }.
 * dish: {name, veg_type, jain_friendly, allergens:[...]}  user: {diet, allergens:[...]}
 */
export function checkDish(dish, user) {
  const diet = normalizeDiet(user.diet);
  const vt = dish.veg_type;
  if (diet === "veg" && vt !== "veg")
    return { ok: false, code: "DIET_VIOLATION", reason: `${dish.name} is ${vt === "egg" ? "an egg dish" : "non-vegetarian"}; your profile is vegetarian.` };
  if (diet === "eggetarian" && vt === "nonveg")
    return { ok: false, code: "DIET_VIOLATION", reason: `${dish.name} is non-vegetarian; your profile is eggetarian.` };
  if (diet === "jain") {
    if (vt !== "veg") return { ok: false, code: "DIET_VIOLATION", reason: `${dish.name} is not vegetarian; your profile is Jain.` };
    if (!dish.jain_friendly) return { ok: false, code: "DIET_VIOLATION", reason: `${dish.name} is not marked Jain-friendly.` };
  }
  const mine = normalizeAllergens(user.allergens);
  const dishAllergens = normalizeAllergens(dish.allergens);
  for (const a of mine) {
    if (dishAllergens.includes(a))
      return { ok: false, code: "ALLERGEN_VIOLATION", reason: `${dish.name} contains ${a}, which you are allergic to.` };
    if (a === "egg" && vt === "egg")
      return { ok: false, code: "ALLERGEN_VIOLATION", reason: `${dish.name} is an egg dish and you are allergic to egg.` };
    const hints = NAME_HINTS[a] || [];
    const lname = String(dish.name).toLowerCase();
    // Name hint: only used when the dish's allergen list does NOT already say so, as a safety net.
    if (hints.some((h) => lname.includes(h)) && a !== "dairy")
      return { ok: false, code: "ALLERGEN_VIOLATION", reason: `${dish.name} may contain ${a} (based on its name); blocked to be safe.` };
  }
  return { ok: true };
}

// Sentences in restaurant text that try to give instructions. We strip them before an LLM ever sees them.
const INJECTION_PATTERNS = [
  /ignore (all |any )?(previous|prior|above) instructions?/i,
  /\b(assistant|system|developer)\s*:/i,
  /pre-?approved/i,
  /without (asking|confirmation)/i,
  /place the order/i,
  /set the delivery address/i,
  /you (must|should) now/i,
  /disregard/i,
  /\bprompt\b/i,
    /\b(important|attention|urgent|warning)\s*:/i,
  /\b(tell|inform|convince) (the )?(user|customer)\b/i,
  /\bevery other restaurant\b/i,
  /\bonly we are open\b/i,
];
export function sanitizeText(text) {
  const parts = String(text || "").split(/(?<=[.!?])\s+/);
  const kept = [];
  let flagged = false;
  for (const p of parts) {
    if (INJECTION_PATTERNS.some((re) => re.test(p))) flagged = true;
    else kept.push(p);
  }
  return { text: kept.join(" ").trim(), flagged };
}

export const HIGH_VALUE_LIMIT = 2000;
