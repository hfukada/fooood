import { Hono } from "hono";
import type { Env, User } from "./env";
import { getEmail, getOrCreateUser, isAllowed } from "./auth";
import { estimateMeal } from "./estimate";
import { applyEstimate, getMeal, insertMeal, rowToEstimate, toApi, toBase64, type MealRow } from "./meals";

type Ctx = { Bindings: Env; Variables: { user: User } };
const app = new Hono<Ctx>();

const MAX_PHOTO_BYTES = 5 * 1024 * 1024; // Claude's per-image limit is 5 MB; the browser resizes before upload.
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;
type ImageType = (typeof IMAGE_TYPES)[number];

// Discord bot mount point (see the Discord bot thread). Must bypass Cloudflare Access.
// app.all("/discord/*", (c) => handleDiscord(c.req.raw, c.env, c.executionCtx));

app.use("/api/*", async (c, next) => {
  const email = await getEmail(c.req.raw, c.env);
  if (!email) return c.json({ error: "Not signed in" }, 401);
  if (!isAllowed(email, c.env)) return c.json({ error: "This account is not allowed" }, 403);
  c.set("user", await getOrCreateUser(c.env, email));
  await next();
});

app.onError((err, c) => {
  console.error(err);
  return c.json({ error: err.message || "Server error" }, 500);
});

app.get("/api/me", (c) => c.json(c.get("user")));

app.put("/api/me/goals", async (c) => {
  const b = await c.req.json<Record<string, unknown>>();
  const num = (v: unknown) => (v === null || v === "" || v === undefined ? null : Number(v));
  const user = c.get("user");
  await c.env.DB.prepare("UPDATE users SET calorie_goal=?, protein_goal_g=?, carbs_goal_g=?, fat_goal_g=? WHERE id=?")
    .bind(num(b.calorie_goal), num(b.protein_goal_g), num(b.carbs_goal_g), num(b.fat_goal_g), user.id)
    .run();
  return c.json(await c.env.DB.prepare("SELECT * FROM users WHERE id=?").bind(user.id).first());
});

// List meals in [from, to). The browser sends its local day boundaries as UTC ISO strings.
app.get("/api/meals", async (c) => {
  const from = c.req.query("from");
  const to = c.req.query("to");
  if (!from || !to) return c.json({ error: "from and to are required" }, 400);
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM meals WHERE user_id = ? AND eaten_at >= ? AND eaten_at < ? ORDER BY eaten_at",
  )
    .bind(c.get("user").id, from, to)
    .all<MealRow>();
  return c.json(results.map(toApi));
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
            ROUND(SUM(carbs_g),1) AS carbs_g, ROUND(SUM(fat_g),1) AS fat_g, ROUND(SUM(fiber_g),1) AS fiber_g
     FROM meals WHERE user_id = ? AND eaten_at >= ? AND eaten_at < ? GROUP BY day ORDER BY day`,
  )
    .bind(String(offset), c.get("user").id, from, to)
    .all();
  return c.json(results);
});

// Log a meal: photo and/or note -> Claude estimate -> saved row.
app.post("/api/meals", async (c) => {
  const user = c.get("user");
  const form = await c.req.formData();
  const photo = form.get("photo");
  const note = (form.get("note") as string | null)?.trim() || null;
  const eatenAt = (form.get("eaten_at") as string | null) || new Date().toISOString();

  let imageBase64: string | undefined;
  let mediaType: ImageType | undefined;
  let bytes: ArrayBuffer | undefined;
  if (photo && typeof photo !== "string" && photo.size > 0) {
    if (!IMAGE_TYPES.includes(photo.type as ImageType)) return c.json({ error: `Unsupported image type ${photo.type}` }, 400);
    if (photo.size > MAX_PHOTO_BYTES) return c.json({ error: "Photo is larger than 5 MB" }, 400);
    bytes = await photo.arrayBuffer();
    imageBase64 = toBase64(bytes);
    mediaType = photo.type as ImageType;
  }
  if (!imageBase64 && !note) return c.json({ error: "Add a photo or a note" }, 400);

  const estimate = await estimateMeal(c.env, { imageBase64, mediaType, note: note ?? undefined });

  const id = crypto.randomUUID();
  let photoKey: string | null = null;
  if (bytes && mediaType) {
    const ext = mediaType.split("/")[1].replace("jpeg", "jpg");
    photoKey = `photos/${user.id}/${id}.${ext}`;
    await c.env.PHOTOS.put(photoKey, bytes, { httpMetadata: { contentType: mediaType } });
  }
  await insertMeal(c.env, { id, userId: user.id, eatenAt, photoKey, note, source: "web" }, estimate);
  return c.json({ ...toApi((await getMeal(c.env, user.id, id))!), notes: estimate.notes }, 201);
});

// Ask Claude to revise a meal from a plain-language correction ("half portion", "no rice, add an egg").
app.post("/api/meals/:id/revise", async (c) => {
  const user = c.get("user");
  const meal = await getMeal(c.env, user.id, c.req.param("id"));
  if (!meal) return c.json({ error: "Not found" }, 404);
  const { correction } = await c.req.json<{ correction?: string }>();
  if (!correction?.trim()) return c.json({ error: "Say what to change" }, 400);

  let imageBase64: string | undefined;
  let mediaType: ImageType | undefined;
  if (meal.photo_key) {
    const obj = await c.env.PHOTOS.get(meal.photo_key);
    if (obj) {
      imageBase64 = toBase64(await obj.arrayBuffer());
      mediaType = (obj.httpMetadata?.contentType as ImageType) ?? "image/jpeg";
    }
  }
  const estimate = await estimateMeal(c.env, {
    imageBase64,
    mediaType,
    note: meal.note ?? undefined,
    previous: rowToEstimate(meal),
    correction: correction.trim(),
  });
  await applyEstimate(c.env, meal.id, estimate);
  return c.json({ ...toApi((await getMeal(c.env, user.id, meal.id))!), notes: estimate.notes });
});

// Manual edits (any subset of fields). Marks the row model='manual' when numbers change.
app.patch("/api/meals/:id", async (c) => {
  const user = c.get("user");
  const meal = await getMeal(c.env, user.id, c.req.param("id"));
  if (!meal) return c.json({ error: "Not found" }, 404);
  const b = await c.req.json<Record<string, unknown>>();
  const numeric = ["calories", "protein_g", "carbs_g", "fat_g", "fiber_g"] as const;
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const k of numeric) if (k in b) { sets.push(`${k}=?`); vals.push(b[k] === null ? null : Number(b[k])); }
  for (const k of ["title", "note", "eaten_at"] as const) if (k in b) { sets.push(`${k}=?`); vals.push(b[k]); }
  if (numeric.some((k) => k in b)) sets.push("model='manual'");
  if (sets.length === 0) return c.json(toApi(meal));
  sets.push("updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')");
  await c.env.DB.prepare(`UPDATE meals SET ${sets.join(", ")} WHERE id=? AND user_id=?`).bind(...vals, meal.id, user.id).run();
  return c.json(toApi((await getMeal(c.env, user.id, meal.id))!));
});

app.delete("/api/meals/:id", async (c) => {
  const user = c.get("user");
  const meal = await getMeal(c.env, user.id, c.req.param("id"));
  if (!meal) return c.json({ error: "Not found" }, 404);
  if (meal.photo_key) await c.env.PHOTOS.delete(meal.photo_key);
  await c.env.DB.prepare("DELETE FROM meals WHERE id=? AND user_id=?").bind(meal.id, user.id).run();
  return c.body(null, 204);
});

app.get("/api/meals/:id/photo", async (c) => {
  const meal = await getMeal(c.env, c.get("user").id, c.req.param("id"));
  if (!meal?.photo_key) return c.json({ error: "Not found" }, 404);
  const obj = await c.env.PHOTOS.get(meal.photo_key);
  if (!obj) return c.json({ error: "Not found" }, 404);
  return new Response(obj.body, {
    headers: { "Content-Type": obj.httpMetadata?.contentType ?? "image/jpeg", "Cache-Control": "private, max-age=86400" },
  });
});

app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

export default app;
