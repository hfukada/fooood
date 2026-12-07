import { type Context, Hono } from "hono";
import type { Env, User } from "./env";
import { authenticate, authRoutes, getOrCreateUser } from "./auth";
import { estimateMeal, isImageType, MAX_IMAGE_BYTES, type ImageType } from "./estimate";
import { applyEstimate, deleteMeal, editItem, getMeal, insertMeal, listMeals, rowToEstimate, parseItemEdit, toApi, toBase64, updateMeal, type Editable } from "./meals";
import { handleDiscord } from "./discord/handler";
import { type Goals, InputError, parseGoals, parseProfile, type Profile, suggestGoals } from "./goals";
import { foodStats, loadCategories, parseFoodQuery } from "./foods";
import { deleteMyFood, listMyFoods, parseMyFood, saveMyFood } from "./myfoods";
import { oauthProvider, oauthRoutes } from "./oauth";

type Ctx = { Bindings: Env; Variables: { user: User } };
const app = new Hono<Ctx>();

// Discord interactions. Discord signs its own requests, so this path needs a Cloudflare Access bypass policy.
app.post("/discord/interactions", (c) => handleDiscord(c.req.raw, c.env, c.executionCtx));

app.route("/auth", authRoutes);
app.route("/oauth", oauthRoutes); // the MCP OAuth consent page; the rest of OAuth is in the provider below

app.use("/api/*", async (c, next) => {
  const auth = await authenticate(c);
  if ("status" in auth) {
    return c.json({ error: auth.status === 401 ? "Not signed in" : "This account is not allowed" }, auth.status);
  }
  c.set("user", await getOrCreateUser(c.env, auth.email));
  await next();
});

app.onError((err, c) => {
  console.error(err);
  return c.json({ error: err.message || "Server error" }, 500);
});

/** The user as the front end sees it: profile and goals parsed. */
const userApi = (u: User) => {
  const { profile_json, goals_json, ...rest } = u;
  return { ...rest, profile: profile_json ? JSON.parse(profile_json) : null, goals: goals_json ? JSON.parse(goals_json) : {} };
};

app.get("/api/me", (c) => c.json(userApi(c.get("user"))));

// Save profile and goal ranges together (the settings dialog).
app.put("/api/me/settings", async (c) => {
  const b = await c.req.json<{ profile?: unknown; goals?: unknown }>();
  let profile: Profile, goals: Goals;
  try {
    profile = parseProfile(b.profile);
    goals = parseGoals(b.goals);
  } catch (e) {
    if (e instanceof InputError) return c.json({ error: e.message }, 400);
    throw e;
  }
  const user = c.get("user");
  await c.env.DB.prepare("UPDATE users SET profile_json = ?, goals_json = ? WHERE id = ?")
    .bind(JSON.stringify(profile), JSON.stringify(goals), user.id).run();
  return c.json(userApi((await c.env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first<User>())!));
});

// Suggested ranges for a profile. Nothing is saved.
app.post("/api/goals/suggest", async (c) => {
  try {
    return c.json(suggestGoals(parseProfile(await c.req.json())));
  } catch (e) {
    if (e instanceof InputError) return c.json({ error: e.message }, 400);
    throw e;
  }
});

// List meals in [from, to), oldest first, at most `limit` (default and cap 500). The browser sends its local day boundaries as UTC ISO strings.
app.get("/api/meals", async (c) => {
  const from = c.req.query("from");
  const to = c.req.query("to");
  if (!from || !to) return c.json({ error: "from and to are required" }, 400);
  const limit = Math.min(500, Math.max(1, Math.trunc(Number(c.req.query("limit"))) || 500)); // oldest first, so limit=1 is the earliest meal
  return c.json((await listMeals(c.env, c.get("user").id, from, to, limit)).map(toApi));
});

// Daily totals for charts/history: groups by local date using the client's UTC offset in minutes.
app.get("/api/summary", async (c) => {
  const from = c.req.query("from");
  const to = c.req.query("to");
  const offset = Number(c.req.query("tz_offset_min") ?? 0); // e.g. -480 for PST
  if (!from || !to) return c.json({ error: "from and to are required" }, 400);
  const { results } = await c.env.DB.prepare(
    `SELECT date(eaten_at, ? || ' minutes') AS day, COUNT(*) AS meals,
            ROUND(SUM(calories)) AS calories, ROUND(SUM(protein_g),1) AS protein_g,
            ROUND(SUM(carbs_g),1) AS carbs_g, ROUND(SUM(fat_g),1) AS fat_g, ROUND(SUM(fiber_g),1) AS fiber_g,
            ROUND(SUM(calcium_mg)) AS calcium_mg, ROUND(SUM(vitamin_k_mcg)) AS vitamin_k_mcg
     FROM meals WHERE user_id = ? AND eaten_at >= ? AND eaten_at < ? GROUP BY day ORDER BY day`,
  )
    .bind(String(offset), c.get("user").id, from, to)
    .all();
  return c.json(results);
});

// Top contributing foods or categories for one nutrient in [from, to); optional search ("ice cream") gives that food's total and share.
app.get("/api/foods", async (c) => {
  let q;
  try {
    q = parseFoodQuery(c.req.query());
  } catch (e) {
    if (e instanceof InputError) return c.json({ error: e.message }, 400);
    throw e;
  }
  return c.json(await foodStats(c.env, c.get("user").id, q));
});

// Raw data for the Explore view: every meal in [from, to) with its items, plus category labels. The browser filters and aggregates.
app.get("/api/explore", async (c) => {
  const from = c.req.query("from");
  const to = c.req.query("to");
  if (!from || !to) return c.json({ error: "from and to are required" }, 400);
  const [meals, categories] = await Promise.all([
    c.env.DB.prepare(
      `SELECT id, eaten_at, title, calories, protein_g, carbs_g, fat_g, fiber_g, calcium_mg, vitamin_k_mcg, items_json
       FROM meals WHERE user_id = ? AND eaten_at >= ? AND eaten_at < ? ORDER BY eaten_at LIMIT 20000`,
    ).bind(c.get("user").id, from, to).all<Record<string, unknown> & { items_json: string | null }>(),
    loadCategories(c.env),
  ]);
  return c.json({
    categories,
    meals: meals.results.map(({ items_json, ...m }) => ({ ...m, items: items_json ? JSON.parse(items_json) : [] })),
  });
});

// Log a meal: photo and/or note -> Claude estimate -> saved row. The photo is used for the estimate only, not stored.
app.post("/api/meals", async (c) => {
  const user = c.get("user");
  const form = await c.req.formData();
  const photo = form.get("photo");
  const note = (form.get("note") as string | null)?.trim() || null;
  const eatenAt = (form.get("eaten_at") as string | null) || new Date().toISOString();

  let imageBase64: string | undefined;
  let mediaType: ImageType | undefined;
  if (photo && typeof photo !== "string" && photo.size > 0) {
    if (!isImageType(photo.type)) return c.json({ error: `Unsupported image type ${photo.type}` }, 400);
    if (photo.size > MAX_IMAGE_BYTES) return c.json({ error: "Photo is larger than 5 MB" }, 400);
    imageBase64 = toBase64(await photo.arrayBuffer());
    mediaType = photo.type;
  }
  if (!imageBase64 && !note) return c.json({ error: "Add a photo or a note" }, 400);

  const estimate = await estimateMeal(c.env, { imageBase64, mediaType, note: note ?? undefined, userId: user.id });

  const row = await insertMeal(c.env, { id: crypto.randomUUID(), userId: user.id, eatenAt, note, source: "web" }, estimate, "logged from web");
  return c.json({ ...toApi(row), notes: estimate.notes }, 201);
});

// Ask Claude to revise a meal from a plain-language correction ("half portion", "no rice, add an egg").
// Works from the previous estimate and note; the original photo isn't kept.
app.post("/api/meals/:id/revise", async (c) => {
  const user = c.get("user");
  const meal = await getMeal(c.env, user.id, c.req.param("id"));
  if (!meal) return c.json({ error: "Not found" }, 404);
  const { correction } = await c.req.json<{ correction?: string }>();
  if (!correction?.trim()) return c.json({ error: "Say what to change" }, 400);

  const estimate = await estimateMeal(c.env, {
    note: meal.note ?? undefined,
    previous: rowToEstimate(meal),
    correction: correction.trim(),
    userId: user.id,
  });
  const row = await applyEstimate(c.env, user.id, meal.id, estimate, { reason: `revise: ${correction.trim()}`, source: "web" });
  if (!row) return c.json({ error: "Not found" }, 404);
  return c.json({ ...toApi(row), notes: estimate.notes });
});

// Manual edits (any subset of fields). Marks the row model='manual' when numbers change.
app.patch("/api/meals/:id", async (c) => {
  const user = c.get("user");
  const meal = await getMeal(c.env, user.id, c.req.param("id"));
  if (!meal) return c.json({ error: "Not found" }, 404);
  const b = await c.req.json<Record<string, unknown>>();
  const numeric = ["calories", "protein_g", "carbs_g", "fat_g", "fiber_g", "calcium_mg", "vitamin_k_mcg"] as const;
  const changes: Partial<Record<Editable, string | number | null>> = {};
  for (const k of numeric) if (k in b) changes[k] = b[k] === null ? null : Number(b[k]);
  for (const k of ["title", "note", "eaten_at"] as const) if (k in b) changes[k] = b[k] as string | null;
  const numbersChanged = numeric.some((k) => k in b);
  const row = await updateMeal(c.env, user.id, meal.id, changes, { reason: "edited in web app", source: "web", model: numbersChanged ? "manual" : undefined });
  if (!row) return c.json({ error: "Not found" }, 404);
  return c.json(toApi(row));
});

// Hand edit of one item ({name, portion, units, nutrients, library}); optionally also saves it to My foods.
app.put("/api/meals/:id/items/:index", async (c) => {
  try {
    const edit = parseItemEdit(await c.req.json());
    const slugs = (await loadCategories(c.env)).map((x) => x.slug);
    const r = await editItem(c.env, c.get("user").id, c.req.param("id"), Number(c.req.param("index")), edit, slugs);
    if (!r) return c.json({ error: "Not found" }, 404);
    return c.json({ ...toApi(r.row), my_food: r.saved });
  } catch (e) {
    if (e instanceof InputError) return c.json({ error: e.message }, 400);
    throw e;
  }
});

app.delete("/api/meals/:id", async (c) => {
  const user = c.get("user");
  const gone = await deleteMeal(c.env, user.id, c.req.param("id"), { reason: "deleted in web app", source: "web" });
  if (!gone) return c.json({ error: "Not found" }, 404);
  return c.body(null, 204);
});

// "My foods" library: foods the user eats often, with exact per-unit nutrition. Estimates match items against it.
// GET also returns the category list for the editor's dropdown.
app.get("/api/my-foods", async (c) => {
  const [foods, categories] = await Promise.all([listMyFoods(c.env, c.get("user").id), loadCategories(c.env)]);
  return c.json({ foods, categories });
});

const saveFood = async (c: Context<Ctx>, id?: string) => {
  try {
    const slugs = (await loadCategories(c.env)).map((x) => x.slug);
    const saved = await saveMyFood(c.env, c.get("user").id, parseMyFood(await c.req.json(), slugs), id);
    return saved ? c.json(saved, id ? 200 : 201) : c.json({ error: "Not found" }, 404);
  } catch (e) {
    if (e instanceof InputError) return c.json({ error: e.message }, 400);
    throw e;
  }
};
app.post("/api/my-foods", (c) => saveFood(c));
app.put("/api/my-foods/:id", (c) => saveFood(c, c.req.param("id")));
app.delete("/api/my-foods/:id", async (c) => {
  if (!(await deleteMyFood(c.env, c.get("user").id, c.req.param("id")))) return c.json({ error: "Not found" }, 404);
  return c.body(null, 204);
});

app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

/** The web app alone, without OAuth or /mcp (tests call it directly). */
export { app };

// OAuthProvider serves /mcp (bearer token required), OAuth discovery, registration and tokens; everything else goes to app.
export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => oauthProvider(env, app).fetch(req, env, ctx),
} satisfies ExportedHandler<Env>;
