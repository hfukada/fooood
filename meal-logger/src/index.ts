import { type Context, Hono } from "hono";
import { type Env, tz, type User } from "./env";
import { authenticate, authRoutes, crossOrigin, getOrCreateUser, purgeExpiredSessions } from "./auth";
import { estimateMyFood, isImageType, MAX_IMAGE_BYTES, MAX_PHOTOS, type Photo } from "./estimate";
import { deleteMeal, editItem, getMeal, listMeals, type MealRow, parseItemEdit, recentMealsAt, toApi, toBase64 } from "./meals";
import { copyMeal, logMeal, patchMeal, reviseMeal, saveSettings } from "./actions";
import { handleDiscord } from "./discord/handler";
import { type Goals, InputError, parseGoals, parseProfile, type Profile, suggestGoals } from "./goals";
import { foodStats, loadCategories, parseFoodQuery } from "./foods";
import { deleteMyFood, listMyFoods, parseMyFood, saveMyFood } from "./myfoods";
import { addHabit, deleteHabit, listHabits } from "./habits";
import { clearDayGoals, listDayGoals, setDayGoals } from "./daygoals";
import { connectGarmin, disconnectGarmin, garminStatus, syncAll, syncUser } from "./garmin";
import { getPhoto, PHOTO_DAYS, photoIds, purgeOldPhotos } from "./photos";
import { oauthProvider, oauthRoutes } from "./oauth";
import { logOnce, purgeOldSubmissions, validKey } from "./submissions";

type Ctx = { Bindings: Env; Variables: { user: User } };
const app = new Hono<Ctx>();

// Discord interactions. Discord signs its own requests, so this path needs a Cloudflare Access bypass policy.
app.post("/discord/interactions", (c) => handleDiscord(c.req.raw, c.env, c.executionCtx));

app.route("/auth", authRoutes);
app.route("/oauth", oauthRoutes); // the MCP OAuth consent page; the rest of OAuth is in the provider below

app.use("/api/*", async (c, next) => {
  if (crossOrigin(c.req.raw)) return c.json({ error: "Cross-origin request refused" }, 403);
  const auth = await authenticate(c);
  if ("status" in auth) {
    return c.json({ error: auth.status === 401 ? "Not signed in" : "This account is not allowed" }, auth.status);
  }
  c.set("user", await getOrCreateUser(c.env, auth.email));
  await next();
});

// Details stay in the logs; messages meant for the user come back as 400s (InputError) instead.
app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "Server error" }, 500);
});

/** The user as the front end sees it: profile and goals parsed. */
const userApi = (u: User) => {
  const { profile_json, goals_json, ...rest } = u;
  return { ...rest, profile: profile_json ? JSON.parse(profile_json) : null, goals: goals_json ? JSON.parse(goals_json) : {} };
};

// garmin: link status and measured activity (no key), so the Profile page and its projection can use it.
app.get("/api/me", async (c) => c.json({ ...userApi(c.get("user")), garmin: await garminStatus(c.env, c.get("user").id, tz(c.env)) }));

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
  const saved = await saveSettings(c.env, c.get("user").id, profile, goals);
  return c.json({ ...userApi(saved), garmin: await garminStatus(c.env, saved.id, tz(c.env)) });
});

// Suggested ranges for a profile, using Garmin's measured burn when linked with enough days. Nothing is saved.
app.post("/api/goals/suggest", async (c) => {
  try {
    const { activity } = await garminStatus(c.env, c.get("user").id, tz(c.env));
    return c.json(suggestGoals(parseProfile(await c.req.json()), activity));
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
  return c.json(await withPhotos(c.env, c.get("user").id, await listMeals(c.env, c.get("user").id, from, to, limit)));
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

/** Meals as the front end sees them, each with `photos`: ids for /api/photos/:id, oldest first. */
async function withPhotos(env: Env, userId: string, rows: MealRow[]) {
  const ids = await photoIds(env, userId, rows.map((r) => r.id));
  return rows.map((r) => ({ ...toApi(r), photos: ids.get(r.id) ?? [] }));
}
const mealApi = async (env: Env, userId: string, row: MealRow) => (await withPhotos(env, userId, [row]))[0];

// A stored meal photo. Ids are random and never reused, so the browser may cache it for as long as it is kept.
app.get("/api/photos/:id", async (c) => {
  const p = await getPhoto(c.env, c.get("user").id, c.req.param("id"));
  if (!p) return c.json({ error: "Not found" }, 404);
  return c.body(p.data, 200, { "Content-Type": p.mime, "Cache-Control": `private, max-age=${PHOTO_DAYS * 86400}, immutable` });
});

/** Every "photo" field of a multipart form. Throws InputError. */
async function formPhotos(form: FormData): Promise<Photo[]> {
  const files = form.getAll("photo").filter((p): p is File => typeof p !== "string" && p.size > 0);
  if (files.length > MAX_PHOTOS) throw new InputError(`At most ${MAX_PHOTOS} photos at a time`);
  return Promise.all(files.map(async (f) => {
    if (!isImageType(f.type)) throw new InputError(`Unsupported image type ${f.type}`);
    if (f.size > MAX_IMAGE_BYTES) throw new InputError("Photo is larger than 5 MB");
    return { base64: toBase64(await f.arrayBuffer()), mediaType: f.type };
  }));
}

// Log a meal: photos and/or note -> Claude estimate -> saved row. Photos are kept for PHOTO_DAYS for display.
app.post("/api/meals", async (c) => {
  const user = c.get("user");
  const form = await c.req.formData();
  const note = (form.get("note") as string | null)?.trim() || null;
  const eatenAt = (form.get("eaten_at") as string | null) || new Date().toISOString();
  // client_key: the browser's id for this submission; a retry with the same key returns the meal instead of logging it again.
  const key = form.get("client_key");
  try {
    const images = await formPhotos(form);
    const run = () => logMeal(c.env, user.id, { images, note, eatenAt, source: "web" });
    if (!validKey(key)) {
      const { row, notes } = await run();
      return c.json({ ...(await mealApi(c.env, user.id, row)), notes }, 201);
    }
    let notes: string | undefined;
    const work = logOnce(c.env, user.id, key, async () => { const r = await run(); notes = r.notes; return r.row.id; });
    // Keep estimating if the connection drops, so the retry finds the meal.
    try { c.executionCtx.waitUntil(work.catch(() => {})); } catch { /* no execution context in tests */ }
    const { mealId, created } = await work;
    const row = await getMeal(c.env, user.id, mealId);
    if (!row) return c.json({ error: "That meal was deleted" }, 404);
    return c.json({ ...(await mealApi(c.env, user.id, row)), notes }, created ? 201 : 200);
  } catch (e) {
    if (e instanceof InputError) return c.json({ error: e.message }, 400);
    throw e;
  }
});

// Meals to copy, the latest of each distinct title, at most 10: the last 3 days' meals at any time (leftovers), then older
// ones (up to 90 days) eaten between from_hour and to_hour local time (to_hour may wrap past midnight), each newest first.
// tz_offset_min: minutes the browser's zone is ahead of UTC.
app.get("/api/meals/recent", async (c) => {
  const num = (k: string) => Number(c.req.query(k));
  const fromHour = num("from_hour"), toHour = num("to_hour"), offsetMin = num("tz_offset_min") || 0;
  const hourOk = (h: number) => Number.isInteger(h) && h >= 0 && h <= 24;
  if (!hourOk(fromHour) || !hourOk(toHour) || Math.abs(offsetMin) > 14 * 60) return c.json({ error: "from_hour, to_hour and tz_offset_min are required" }, 400);
  const user = c.get("user");
  return c.json(await withPhotos(c.env, user.id, await recentMealsAt(c.env, user.id, { fromHour, toHour, offsetMin })));
});

// Log a copy of a meal as it is (numbers and items; no Claude call, photos not copied). JSON {eaten_at?}, default now.
app.post("/api/meals/:id/copy", async (c) => {
  const b = await c.req.json<{ eaten_at?: string }>().catch(() => ({} as { eaten_at?: string }));
  const eatenAt = b.eaten_at ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(eatenAt))) return c.json({ error: "eaten_at must be a date" }, 400);
  const user = c.get("user");
  const row = await copyMeal(c.env, user.id, c.req.param("id"), new Date(eatenAt).toISOString(), "web");
  if (!row) return c.json({ error: "Not found" }, 404);
  return c.json(await mealApi(c.env, user.id, row), 201);
});

// Ask Claude to revise a meal from a plain-language correction ("half portion", "no rice, add an egg") and/or photos of
// more food from the same meal, which are added to it. JSON {correction}, or multipart with correction and photo fields.
// Works from the previous estimate and note; earlier photos aren't sent again.
app.post("/api/meals/:id/revise", async (c) => {
  try {
    let correction = "", images: Photo[] = [];
    if ((c.req.header("content-type") ?? "").startsWith("multipart/form-data")) {
      const form = await c.req.formData();
      correction = (form.get("correction") as string | null) ?? "";
      images = await formPhotos(form);
    } else {
      correction = (await c.req.json<{ correction?: string }>()).correction ?? "";
    }
    const r = await reviseMeal(c.env, c.get("user").id, c.req.param("id"), correction, "web", images);
    if (!r) return c.json({ error: "Not found" }, 404);
    return c.json({ ...(await mealApi(c.env, c.get("user").id, r.row)), notes: r.notes });
  } catch (e) {
    if (e instanceof InputError) return c.json({ error: e.message }, 400);
    throw e;
  }
});

// Manual edits (any subset of fields). Marks the row model='manual' when numbers change.
app.patch("/api/meals/:id", async (c) => {
  try {
    const row = await patchMeal(c.env, c.get("user").id, c.req.param("id"), await c.req.json(), "web");
    if (!row) return c.json({ error: "Not found" }, 404);
    return c.json(await mealApi(c.env, c.get("user").id, row));
  } catch (e) {
    if (e instanceof InputError) return c.json({ error: e.message }, 400);
    throw e;
  }
});

// Hand edit of one item ({name, portion, units, nutrients, library}); optionally also saves it to My foods.
app.put("/api/meals/:id/items/:index", async (c) => {
  try {
    const edit = parseItemEdit(await c.req.json());
    const slugs = (await loadCategories(c.env)).map((x) => x.slug);
    const r = await editItem(c.env, c.get("user").id, c.req.param("id"), Number(c.req.param("index")), edit, slugs, "web");
    if (!r) return c.json({ error: "Not found" }, 404);
    return c.json({ ...(await mealApi(c.env, c.get("user").id, r.row)), my_food: r.saved });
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
// Draft entry from photos (food, package or nutrition label) and/or a name and description. Nothing is saved; photos aren't kept.
app.post("/api/my-foods/estimate", async (c) => {
  try {
    const form = await c.req.formData();
    const text = (k: string) => ((form.get(k) as string | null) ?? "").trim().slice(0, 1000) || undefined;
    const images = await formPhotos(form);
    const name = text("name"), description = text("description");
    if (!images.length && !name && !description) throw new InputError("Add a photo, a name or a description first");
    return c.json(await estimateMyFood(c.env, { images, name, description, userId: c.get("user").id }));
  } catch (e) {
    if (e instanceof InputError) return c.json({ error: e.message }, 400);
    throw e;
  }
});
app.post("/api/my-foods", (c) => saveFood(c));
app.put("/api/my-foods/:id", (c) => saveFood(c, c.req.param("id")));
app.delete("/api/my-foods/:id", async (c) => {
  if (!(await deleteMyFood(c.env, c.get("user").id, c.req.param("id")))) return c.json({ error: "Not found" }, 404);
  return c.body(null, 204);
});

// Eating habits (Profile page): short notes every estimate takes into account. Added and removed one at a time.
app.get("/api/habits", async (c) => c.json({ habits: await listHabits(c.env, c.get("user").id) }));
app.post("/api/habits", async (c) => {
  try {
    const b = await c.req.json<{ text?: unknown }>();
    return c.json(await addHabit(c.env, c.get("user").id, b.text), 201);
  } catch (e) {
    if (e instanceof InputError) return c.json({ error: e.message }, 400);
    throw e;
  }
});
app.delete("/api/habits/:id", async (c) => {
  if (!(await deleteHabit(c.env, c.get("user").id, c.req.param("id")))) return c.json({ error: "Not found" }, 404);
  return c.body(null, 204);
});

/** Runs a handler, answering an InputError with 400 and its message. */
const inputErrors = async (c: Context<Ctx>, f: () => Promise<Response>) => {
  try {
    return await f();
  } catch (e) {
    if (e instanceof InputError) return c.json({ error: e.message }, 400);
    throw e;
  }
};

// One-day goal changes (src/daygoals.ts). The web app only reads them; agents and scripts set them here or through MCP.
// GET ?from&to (local YYYY-MM-DD, both optional). PUT body: {goals: {calories: {shift: 600} | {min, max} | null, ...}, note?}.
app.get("/api/day-goals", (c) => inputErrors(c, async () =>
  c.json({ days: await listDayGoals(c.env, c.get("user"), tz(c.env), c.req.query("from") || undefined, c.req.query("to") || undefined) })));
app.put("/api/day-goals/:date", (c) => inputErrors(c, async () => {
  const b = await c.req.json<{ goals?: unknown; note?: string | null }>().catch(() => ({}) as { goals?: unknown; note?: string | null });
  const date = c.req.param("date");
  return c.json((await setDayGoals(c.env, c.get("user"), tz(c.env), date, b.goals, b.note)) ?? { date, cleared: true });
}));
app.delete("/api/day-goals/:date", (c) => inputErrors(c, async () => {
  if (!(await clearDayGoals(c.env, c.get("user").id, c.req.param("date")))) return c.json({ error: "Not found" }, 404);
  return c.body(null, 204);
}));

// Optional Garmin link (src/garmin.ts). PUT {api_key} checks the key, stores it encrypted and pulls the last 14 days.
app.get("/api/garmin", async (c) => c.json(await garminStatus(c.env, c.get("user").id, tz(c.env))));
app.put("/api/garmin", (c) => inputErrors(c, async () => {
  const b = await c.req.json<{ api_key?: unknown }>().catch(() => ({}) as { api_key?: unknown });
  const fetched = await connectGarmin(c.env, c.get("user").id, b.api_key, tz(c.env));
  return c.json({ fetched, ...(await garminStatus(c.env, c.get("user").id, tz(c.env))) });
}));
app.post("/api/garmin/sync", (c) => inputErrors(c, async () => {
  const fetched = await syncUser(c.env, c.get("user").id, tz(c.env));
  return c.json({ fetched, ...(await garminStatus(c.env, c.get("user").id, tz(c.env))) });
}));
app.delete("/api/garmin", async (c) => {
  await disconnectGarmin(c.env, c.get("user").id);
  return c.body(null, 204);
});

app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

/** The web app alone, without OAuth or /mcp (tests call it directly). */
export { app };

// Static files get theirs from public/_headers; these go on everything the Worker answers.
// Worker pages (consent, sign-out) have inline CSS only and no scripts.
const WORKER_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";
export function securityHeaders(res: Response): Response {
  const out = new Response(res.body, res);
  out.headers.set("X-Content-Type-Options", "nosniff");
  out.headers.set("Referrer-Policy", "same-origin");
  out.headers.set("X-Frame-Options", "DENY");
  if ((out.headers.get("content-type") ?? "").startsWith("text/html") && !out.headers.has("content-security-policy")) {
    out.headers.set("Content-Security-Policy", WORKER_CSP);
  }
  return out;
}

// OAuthProvider serves /mcp (bearer token required), OAuth discovery, registration and tokens; everything else goes to app.
export default {
  fetch: async (req: Request, env: Env, ctx: ExecutionContext) => securityHeaders(await oauthProvider(env, app).fetch(req, env, ctx)),
  // wrangler.jsonc triggers. Daily: drop meal photos older than PHOTO_DAYS and expired sessions. Every run: pull Garmin days that aren't final yet.
  scheduled: async (event: ScheduledController, env: Env) => {
    if (event.cron === "23 19 * * *") {
      console.log(`purged ${await purgeOldPhotos(env)} old meal photos`);
      console.log(`purged ${await purgeExpiredSessions(env)} expired sessions`);
      console.log(`purged ${await purgeOldSubmissions(env)} old meal submissions`);
    }
    const g = await syncAll(env, tz(env));
    console.log(`garmin: synced ${g.synced}, failed ${g.failed}`);
  },
} satisfies ExportedHandler<Env>;
