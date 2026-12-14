/**
 * nutrition.js — food table, container/portion geometry, and energy math.
 *
 * Design note on portion accuracy
 * -------------------------------
 * A small on-device model is bad at answering "how many grams is this?" but is
 * reasonably good at two much easier visual questions:
 *   1. what container is the food served in
 *   2. how full is that container
 * So the model only answers those, and grams are derived here:
 *
 *   grams = container_volume_ml x fill_ratio x food_density x servings
 *
 * For foods served as countable pieces (dumplings, eggs, slices) the volume
 * path is skipped entirely and grams = unit_weight x count.
 * Calories then come from the local per-100 g table, never from the model.
 */

/** Container volumes in millilitres, measured as usable food volume (not brim). */
export const CONTAINERS = {
  rice_bowl:   { zh: '飯碗',        en: 'a small rice bowl',                 ml: 350 },
  soup_bowl:   { zh: '湯碗',        en: 'a soup bowl',                       ml: 450 },
  noodle_bowl: { zh: '大麵碗',      en: 'a large noodle bowl',               ml: 700 },
  small_plate: { zh: '小盤 (18cm)', en: 'a small side plate',                ml: 300 },
  plate:       { zh: '餐盤 (23cm)', en: 'a dinner plate',                    ml: 600 },
  large_plate: { zh: '大盤 (28cm)', en: 'a large serving platter',           ml: 900 },
  lunchbox:    { zh: '便當盒',      en: 'a takeout lunch box',               ml: 900 },
  tray:        { zh: '餐盤／托盤',  en: 'a cafeteria tray with compartments', ml: 800 },
  mug:         { zh: '馬克杯',      en: 'a coffee mug',                      ml: 350 },
  cup_large:   { zh: '手搖杯／大杯', en: 'a large takeaway drink cup',        ml: 600 },
  glass:       { zh: '玻璃杯',      en: 'a drinking glass',                  ml: 250 },
  can_bottle:  { zh: '罐裝／瓶裝',  en: 'a can or bottle',                   ml: 350 },
  palm:        { zh: '手掌大小',    en: 'a palm sized piece of food',        ml: 120 },
  pieces:      { zh: '一份／數個',  en: 'individual pieces on a surface',     ml: null },
};

/** Fill ratios the model chooses between. */
export const FILLS = [
  { id: 'light',  zh: '約 1/4 滿', en: 'a container only about one quarter filled with food', r: 0.28 },
  { id: 'half',   zh: '約一半',    en: 'a container about half filled with food',             r: 0.52 },
  { id: 'most',   zh: '約 3/4 滿', en: 'a container about three quarters filled with food',   r: 0.76 },
  { id: 'full',   zh: '滿的',      en: 'a container completely filled to the top with food',  r: 1.0  },
  { id: 'heaped', zh: '尖滿／超出', en: 'an overflowing heaped oversized portion of food',     r: 1.3  },
];

/** Categories that should never be read as "a bowl filled with" something. */
const LIQUID_CATS = new Set(['drink', 'soup']);

let _foods = null;
let _byId = null;

export async function loadFoods(base = './data/foods.json') {
  if (_foods) return _foods;
  const res = await fetch(base, { cache: 'force-cache' });
  if (!res.ok) throw new Error(`無法載入食物資料庫 (${res.status})`);
  const json = await res.json();
  _foods = json.foods;
  _byId = new Map(_foods.map((f) => [f.id, f]));
  return _foods;
}

export const foods = () => _foods || [];
export const getFood = (id) => (_byId ? _byId.get(id) : undefined);

/** Zero-shot prompts, one per food, in the order of foods(). */
export function foodPrompts() {
  return foods().map((f) => `a close up photo of ${f.en}`);
}

export function containerPrompts() {
  return Object.entries(CONTAINERS)
    .filter(([, c]) => c.ml !== null)
    .map(([id, c]) => ({ id, prompt: `food served in ${c.en}` }))
    .concat([{ id: 'pieces', prompt: `food served as ${CONTAINERS.pieces.en}` }]);
}

export function fillPrompts() {
  return FILLS.map((f) => ({ id: f.id, prompt: `a photo of ${f.en}` }));
}

/* --------------------------- portion -> grams --------------------------- */

/**
 * @param {object} food   row from foods.json
 * @param {object} p      { container, fill, servings }
 * @returns {{grams:number, basis:string}}
 */
export function estimateGrams(food, p) {
  const servings = Math.max(0.25, Number(p.servings) || 1);

  if (food.shape === 'unit' && (p.container === 'pieces' || !p.container || !CONTAINERS[p.container]?.ml)) {
    const g = (food.unit_g || food.serve) * servings;
    return { grams: round5(g), basis: `${servings} 個 × ${food.unit_g || food.serve} g/個` };
  }

  const c = CONTAINERS[p.container];
  if (!c || c.ml === null) {
    return { grams: round5(food.serve * servings), basis: `典型份量 ${food.serve} g × ${servings}` };
  }

  const fill = FILLS.find((f) => f.id === p.fill) || FILLS[2];
  const flat = plateFactor(p.container, food.dens);
  const grams = c.ml * fill.r * flat * food.dens * servings;
  return {
    grams: round5(grams),
    basis: `${c.zh} ${c.ml}ml × ${fill.zh}${flat !== 1 ? ` × 盤裝 ${flat}` : ''} × 密度 ${food.dens} × ${servings}`,
  };
}

/**
 * A plate holds food as a layer, not as a filled volume, so its nominal volume
 * overstates the portion. How badly depends on the food: a steak lies almost
 * flat, while fries and salad are piled high and already carry a lot of air in
 * their density figure. Calibrated against known servings (a small fries is
 * ~71 g, a grilled chicken breast ~180 g, a plate of lettuce ~130 g).
 */
function plateFactor(container, dens) {
  if (!/plate|tray/.test(container)) return 1;
  if (dens >= 0.85) return 0.45;   // dense: meat, fish, braised dishes
  if (dens >= 0.5) return 0.65;    // medium: rice dishes, noodles, mixed plates
  return 0.9;                      // bulky and airy: fries, salad, chips
}

/** Sensible default portion for a food when there is no photo evidence. */
export function defaultPortion(food) {
  if (!food) return { container: 'pieces', fill: 'most', servings: 1 };
  if (food.shape === 'unit') return { container: 'pieces', fill: 'most', servings: 1 };
  if (LIQUID_CATS.has(food.cat)) return { container: food.cat === 'soup' ? 'soup_bowl' : 'cup_large', fill: 'most', servings: 1 };
  if (food.cat === 'staple') return { container: 'rice_bowl', fill: 'most', servings: 1 };
  return { container: 'plate', fill: 'most', servings: 1 };
}

/**
 * Keep the model's container guess only when it is physically plausible for
 * this food, otherwise fall back to the food's own default. A drink is never
 * served in a rice bowl, and a steak is never served in a mug.
 */
const CUPS = /^(mug|cup_large|glass|can_bottle)$/;
const BOWLS = /^(rice_bowl|soup_bowl|noodle_bowl)$/;

export function reconcileContainer(food, guess) {
  if (!food || !guess || !CONTAINERS[guess]) return defaultPortion(food).container;
  if (food.cat === 'drink') return CUPS.test(guess) ? guess : defaultPortion(food).container;
  if (food.cat === 'soup') return CUPS.test(guess) || BOWLS.test(guess) ? guess : defaultPortion(food).container;
  if (CUPS.test(guess)) return defaultPortion(food).container;
  return guess;
}

/* ------------------------------- energy -------------------------------- */

export function macrosFor(food, grams) {
  const k = grams / 100;
  return {
    kcal: Math.round(food.kcal * k),
    p: +(food.p * k).toFixed(1),
    c: +(food.c * k).toFixed(1),
    f: +(food.f * k).toFixed(1),
  };
}

export function sumItems(items) {
  return items.reduce(
    (a, it) => ({
      kcal: a.kcal + (it.kcal || 0),
      p: +(a.p + (it.p || 0)).toFixed(1),
      c: +(a.c + (it.c || 0)).toFixed(1),
      f: +(a.f + (it.f || 0)).toFixed(1),
    }),
    { kcal: 0, p: 0, c: 0, f: 0 },
  );
}

/* --------------------------- targets / TDEE ---------------------------- */

export const ACTIVITY = [
  { id: 'sed',    zh: '久坐（幾乎不運動）',        k: 1.2 },
  { id: 'light',  zh: '輕度（每週 1–3 次）',       k: 1.375 },
  { id: 'mod',    zh: '中度（每週 3–5 次）',       k: 1.55 },
  { id: 'high',   zh: '高度（每週 6–7 次）',       k: 1.725 },
  { id: 'athl',   zh: '非常高（體力工作／雙週期）', k: 1.9 },
];

export const GOALS = [
  { id: 'cut_fast', zh: '積極減脂 (−20%)', k: 0.80 },
  { id: 'cut',      zh: '減脂 (−15%)',     k: 0.85 },
  { id: 'mild',     zh: '微幅減重 (−10%)', k: 0.90 },
  { id: 'keep',     zh: '維持體重',        k: 1.00 },
  { id: 'gain',     zh: '增肌 (+10%)',     k: 1.10 },
];

/** Mifflin-St Jeor BMR. */
export function bmr({ sex, weight, height, age }) {
  const base = 10 * weight + 6.25 * height - 5 * age;
  return Math.round(sex === 'f' ? base - 161 : base + 5);
}

export function tdee(profile) {
  const a = ACTIVITY.find((x) => x.id === profile.activity) || ACTIVITY[1];
  return Math.round(bmr(profile) * a.k);
}

export function kcalTarget(profile) {
  if (profile.manualTarget) return Math.round(profile.manualTarget);
  const g = GOALS.find((x) => x.id === profile.goal) || GOALS[3];
  return Math.round(tdee(profile) * g.k);
}

/**
 * Macro split: protein anchored to body weight (not a % of calories, which
 * collapses on aggressive deficits), fat floored at 25% of intake, carbs fill.
 */
export function macroTargets(profile) {
  const kcal = kcalTarget(profile);
  const pPerKg = profile.goal?.startsWith('cut') ? 2.0 : 1.6;
  const p = Math.round(profile.weight * pPerKg);
  const f = Math.round((kcal * 0.27) / 9);
  const c = Math.max(0, Math.round((kcal - p * 4 - f * 9) / 4));
  return { kcal, p, c, f };
}

export const DEFAULT_PROFILE = {
  sex: 'm', age: 30, height: 172, weight: 68,
  activity: 'light', goal: 'cut', manualTarget: null,
  currency: 'NT$', budgetMonthly: 12000,
};

/* -------------------------------- utils -------------------------------- */

const round5 = (n) => Math.max(1, Math.round(n / 5) * 5);

export const EXPENSE_CATS = [
  { id: 'meal',      zh: '正餐',     ico: '🍱' },
  { id: 'drink',     zh: '飲料',     ico: '🥤' },
  { id: 'snack',     zh: '零食點心', ico: '🍪' },
  { id: 'grocery',   zh: '食材採買', ico: '🛒' },
  { id: 'supplement',zh: '保健食品', ico: '💊' },
  { id: 'other',     zh: '其他',     ico: '•' },
];
