// Daily nutrient ranges from a body/training profile. The results are suggestions: users edit them before saving.
// Sources: Mifflin-St Jeor for resting energy; IOC/ACSM sports nutrition guidance for carbs, protein and fat;
// US Dietary Reference Intakes for fiber, calcium (RDA to upper limit) and vitamin K.

export const NUTRIENTS = ["calories", "protein_g", "carbs_g", "fat_g", "fiber_g", "calcium_mg", "vitamin_k_mcg"] as const;
export type Nutrient = (typeof NUTRIENTS)[number];
export type Range = { min: number | null; max: number | null };
export type Goals = Partial<Record<Nutrient, Range>>;

export interface Profile {
  weight_kg: number | null;
  height_cm: number | null;
  age: number | null;
  sex: "male" | "female" | null;
  /** Hard training: running, climbing, hard rides. */
  training_hours_week: number | null;
  /** Easy movement to get around: walking and biking for transport. */
  everyday_hours_week: number | null;
  target_weight_kg: number | null;
}

export class InputError extends Error {}

const LIMITS: Record<Exclude<keyof Profile, "sex">, [number, number]> = {
  weight_kg: [25, 300], height_cm: [100, 250], age: [13, 110], training_hours_week: [0, 60], everyday_hours_week: [0, 100], target_weight_kg: [25, 300],
};

/** Validates a profile from the client. Blank values become null; out-of-range values throw InputError. */
export function parseProfile(input: unknown): Profile {
  const o = (input ?? {}) as Record<string, unknown>;
  const num = (k: keyof typeof LIMITS) => {
    const v = o[k];
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    const [lo, hi] = LIMITS[k];
    if (!isFinite(n) || n < lo || n > hi) throw new InputError(`${k} must be between ${lo} and ${hi}`);
    return n;
  };
  const sex = o.sex === "" || o.sex == null ? null : o.sex;
  if (sex !== null && sex !== "male" && sex !== "female") throw new InputError("sex must be male or female");
  return {
    weight_kg: num("weight_kg"), height_cm: num("height_cm"), age: num("age"), sex,
    training_hours_week: num("training_hours_week"), everyday_hours_week: num("everyday_hours_week"), target_weight_kg: num("target_weight_kg"),
  };
}

/** Validates goal ranges from the client. Unknown nutrients are dropped; bad numbers or min > max throw InputError. */
export function parseGoals(input: unknown): Goals {
  const o = (input ?? {}) as Record<string, { min?: unknown; max?: unknown } | undefined>;
  const goals: Goals = {};
  for (const k of NUTRIENTS) {
    const g = o[k];
    if (!g) continue;
    const num = (v: unknown, which: string) => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      if (!isFinite(n) || n < 0) throw new InputError(`Bad ${which} for ${k}`);
      return n;
    };
    const min = num(g.min, "low"), max = num(g.max, "high");
    if (min !== null && max !== null && min > max) throw new InputError(`Low is above high for ${k}`);
    if (min !== null || max !== null) goals[k] = { min, max };
  }
  return goals;
}

const round = (n: number, step: number) => Math.round(n / step) * step;

/** Hard training (running, climbing): roughly 9 kcal per kg per hour above resting. */
export const TRAINING_KCAL_PER_KG_HOUR = 9;
/** Easy movement (walking, biking to get around): roughly 3.5 kcal per kg per hour above resting. */
export const EVERYDAY_KCAL_PER_KG_HOUR = 3.5;
// Sleeping, sitting and chores; all movement is added on top, from hours or from Garmin. Resting × 1.2 matches the
// "resting" figure Garmin reports (which already includes daily life) to within 1-2% for the people checked.
export const DAILY_LIFE_FACTOR = 1.2;

/** Measured burn from Garmin (src/garmin.ts): average active kcal per worn day over `days` days. */
export interface MeasuredActivity { active_kcal: number; days: number }

/** Carbs in g/kg/day by weekly training hours (IOC/ACSM). */
function carbBand(hours: number): [number, number] {
  if (hours < 3) return [3, 5];
  if (hours < 7) return [5, 7];
  if (hours < 14) return [6, 10];
  return [8, 12];
}

export interface Suggestion {
  goals: Required<Goals>;
  /** One line per nutrient on how its range was derived. */
  basis: Record<Nutrient, string>;
  maintenance_kcal: number;
}

/** With `measured`, movement comes from Garmin's active kcal instead of the profile's hours. */
export function suggestGoals(p: Profile, measured: MeasuredActivity | null = null): Suggestion {
  const { weight_kg: w, height_cm: h, age, sex } = p;
  if (w == null || h == null || age == null || sex == null) throw new InputError("Weight, height, age and sex are needed to calculate");
  const hours = p.training_hours_week ?? 0;

  const resting = 10 * w + 6.25 * h - 5 * age + (sex === "male" ? 5 : -161);
  const fromHours = (TRAINING_KCAL_PER_KG_HOUR * w * hours + EVERYDAY_KCAL_PER_KG_HOUR * w * (p.everyday_hours_week ?? 0)) / 7;
  const training = measured ? measured.active_kcal : fromHours;
  const maintenance = resting * DAILY_LIFE_FACTOR + training;

  // Gentle, training-safe change toward a target weight: about 0.25-0.5 kg/week.
  const diff = p.target_weight_kg == null ? 0 : p.target_weight_kg - w;
  const mode = diff <= -1 ? "lose" : diff >= 1 ? "gain" : "maintain";
  const floor = resting + training; // never plan to eat below resting energy plus what training burns
  const kcal = mode === "lose" ? Math.max(floor, maintenance - 350) : mode === "gain" ? maintenance + 300 : maintenance;

  const [cLo, cHi] = carbBand(hours);
  const [pLo, pHi] = mode === "lose" ? [1.8, 2.2] : [1.6, 2.0];
  const older = age >= 51;
  const calcium: [number, number] =
    age < 19 ? [1300, 3000] : (sex === "female" && older) || age >= 71 ? [1200, 2000] : older ? [1000, 2000] : [1000, 2500];
  const vitK = sex === "male" ? 120 : 90;

  const shift = mode === "lose" ? `; ${Math.round(kcal - maintenance)} toward target weight` : mode === "gain" ? "; +300 toward target weight" : "";
  return {
    maintenance_kcal: round(maintenance, 10),
    goals: {
      calories: { min: round(kcal * 0.95, 50), max: round(kcal * 1.05, 50) },
      protein_g: { min: round(pLo * w, 5), max: round(pHi * w, 5) },
      carbs_g: { min: round(cLo * w, 5), max: round(cHi * w, 5) },
      fat_g: { min: round((kcal * 0.2) / 9, 5), max: round((kcal * 0.35) / 9, 5) },
      fiber_g: { min: Math.round((kcal / 1000) * 10), max: Math.round((kcal / 1000) * 14) },
      calcium_mg: { min: calcium[0], max: calcium[1] },
      vitamin_k_mcg: { min: vitK, max: null },
    },
    basis: {
      calories: `Maintenance about ${round(maintenance, 10)} kcal (resting ${Math.round(resting)} × ${DAILY_LIFE_FACTOR} + ` +
        (measured ? `Garmin active ${Math.round(training)}/day over ${measured.days} days` : `movement ${Math.round(training)}/day from training and everyday hours`) +
        `)${shift}; ±5%`,
      protein_g: `${pLo.toFixed(1)}–${pHi.toFixed(1)} g/kg${mode === "lose" ? " (higher to keep muscle while losing)" : ""}`,
      carbs_g: `${cLo}–${cHi} g/kg for ${hours} h/week of training`,
      fat_g: "20–35% of calories",
      fiber_g: "10–14 g per 1000 kcal",
      calcium_mg: "Recommended amount to safe upper limit for your age and sex",
      vitamin_k_mcg: "Adequate intake; no upper limit",
    },
  };
}
