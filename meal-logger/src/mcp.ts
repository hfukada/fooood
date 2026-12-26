// MCP server at /mcp (Streamable HTTP, stateless). src/oauth.ts checks the bearer token first;
// ctx.props says whose data this is, so every tool touches only that user's rows.
// Read tools cover the stats; write tools (only for grants with the "write" scope) do what the web API does, through src/actions.ts.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker-provider.js";
import * as z from "zod";
import { logMeal, patchMeal, reviseMeal, saveSettings } from "./actions";
import { mayUse } from "./auth";
import { type Env, tz, type User } from "./env";
import { IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_PHOTOS, type Photo } from "./estimate";
import { clearDayGoals, listDayGoals, setDayGoals } from "./daygoals";
import { garminDays, garminStatus } from "./garmin";
import { foodStats, GROUPS, loadCategories, parseFoodQuery } from "./foods";
import { fetchImageUrl, IMAGE_HOSTS } from "./imageurl";
import { InputError, NUTRIENTS, parseGoals, parseProfile, suggestGoals } from "./goals";
import { deleteMeal, editItem, getMeal, parseItemEdit, toBase64 } from "./meals";
import { deleteMyFood, listMyFoods, parseMyFood, saveMyFood } from "./myfoods";
import { dailyTotals, dayRange, MAX_DAYS, mealsInRange, mealView, summarize, userGoals } from "./stats";
import { localDate, parseLocalDateTime } from "./time";

/** What src/oauth.ts stores in each grant. */
export interface McpProps {
  userId: string;
  email: string;
  /** Granted the "write" scope. Grants made before write tools existed lack it and stay read-only. */
  write?: boolean;
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Local date, YYYY-MM-DD");
const range = { from: date.describe("First local date, YYYY-MM-DD"), to: date.describe("Last local date (inclusive), YYYY-MM-DD") };
const nutrient = z.enum(NUTRIENTS);
const readOnly = { readOnlyHint: true, openWorldHint: false } as const;
/** Adds something new. */
const additive = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
/** Changes or removes what is there; repeating the same call changes nothing more. History is kept in meal_edits for meals. */
const overwrite = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;

const id = z.string().min(1).max(100);
const nutrientArgs = (desc: string) =>
  Object.fromEntries(NUTRIENTS.map((k) => [k, z.number().min(0).max(100000).nullable().optional().describe(desc)])) as
    Record<(typeof NUTRIENTS)[number], z.ZodOptional<z.ZodNullable<z.ZodNumber>>>;
const profileShape = {
  weight_kg: z.number().nullable().optional(),
  height_cm: z.number().nullable().optional(),
  age: z.number().nullable().optional(),
  sex: z.enum(["male", "female"]).nullable().optional(),
  training_hours_week: z.number().nullable().optional().describe("Hard training: running, climbing, hard rides"),
  everyday_hours_week: z.number().nullable().optional().describe("Easy movement to get around: walking, biking for transport"),
  target_weight_kg: z.number().nullable().optional(),
};
const rangeArg = z.object({ min: z.number().min(0).nullable(), max: z.number().min(0).nullable() });
const notFound = (what: string) => new InputError(`No ${what} with that id`);

const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });

/** Bad input comes back as a tool error the agent can read and correct, not a protocol failure. */
const tool = <A>(fn: (args: A) => Promise<unknown>) => async (args: A) => {
  try {
    return json(await fn(args));
  } catch (e) {
    if (e instanceof InputError) return { ...json({ error: e.message }), isError: true };
    throw e;
  }
};

export function buildServer(env: Env, user: User, canWrite = false): McpServer {
  const zone = tz(env);
  const server = new McpServer(
    { name: "fooood", version: "1.0.0" },
    {
      jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
      instructions:
        `Meal log for ${user.email}: calories and nutrients estimated per meal, with per-item foods and categories. ` +
        `Dates are local dates in ${zone}. Call get_profile first for today's date, goals and the category list. ` +
        `Ranges cover at most ${MAX_DAYS} days. Averages are per logged day (days with at least one meal).` +
        (canWrite
          ? " You can also log, revise, edit and delete meals, manage My foods (exact per-unit nutrition the estimator uses), change goals, " +
            "and shift goals for a single day (set_day_goals) for training or rest days. " +
            "Find meal ids and item indexes with list_meals or get_meal."
          : " This connection is read-only."),
    },
  );

  server.registerTool("get_profile", {
    title: "Profile and goals",
    description: "The user's profile, daily goal ranges per nutrient, time zone, today's local date, nutrient keys and food categories. " +
      "When today has one-day goal changes, also today_goals (the ranges that apply today), today_changes and today_note. " +
      "garmin.activity: average Garmin active and total kcal per worn day over the last 14 days, when Garmin is linked.",
    annotations: readOnly,
  }, tool(async () => {
    const today = localDate(new Date(), zone);
    const [day] = await listDayGoals(env, user, zone, today, today);
    const garmin = await garminStatus(env, user.id, zone);
    return {
      email: user.email,
      name: user.name,
      timezone: zone,
      today,
      profile: user.profile_json ? JSON.parse(user.profile_json) : null,
      goals: userGoals(user),
      ...(day && { today_goals: day.goals, today_changes: day.changes, today_note: day.note }),
      garmin: { connected: garmin.connected, last_sync_at: garmin.last_sync_at ?? null, activity: garmin.activity },
      nutrients: NUTRIENTS,
      categories: await loadCategories(env),
    };
  }));

  server.registerTool("daily_totals", {
    title: "Daily totals",
    description: "Meal count and nutrient totals for each local date in the range that has meals. Days with nothing logged are left out. " +
      "goals is the usual daily range; a day with one-day changes also carries day_goals (the ranges that applied) and day_note. " +
      "With Garmin linked, a day also carries burn: Garmin's total, active and resting kcal and steps (worn: false means the watch was off, so burn is only resting).",
    inputSchema: range,
    annotations: readOnly,
  }, tool(async ({ from, to }) => {
    const byDate = new Map((await listDayGoals(env, user, zone, from, to)).map((d) => [d.date, d]));
    const burn = await garminDays(env, user.id, from, to);
    const days = (await dailyTotals(env, user.id, from, to, zone)).map((d) => {
      const g = byDate.get(d.date), b = burn.get(d.date);
      return { ...d, ...(g && { day_goals: g.goals, day_note: g.note }), ...(b && { burn: { total_kcal: b.total_kcal, active_kcal: b.active_kcal, bmr_kcal: b.bmr_kcal, steps: b.steps, worn: b.worn } }) };
    });
    return { days, goals: userGoals(user) };
  }));

  server.registerTool("period_summary", {
    title: "Period summary",
    description: "For a date range: days logged, meal count, and per nutrient the total, the average per logged day, and how many logged days were below, within or above the goal range. " +
      "Each day is judged against its own ranges when it has one-day changes; adjusted_days counts those days.",
    inputSchema: range,
    annotations: readOnly,
  }, tool(async ({ from, to }) => {
    const byDate = new Map((await listDayGoals(env, user, zone, from, to)).map((d) => [d.date, d.goals]));
    return { from, to, ...summarize(await dailyTotals(env, user.id, from, to, zone), userGoals(user), byDate) };
  }));

  server.registerTool("list_day_goals", {
    title: "One-day goal changes",
    description: "Days in a range with one-day goal changes and goals, the ranges that apply that day. changes merges two sources: " +
      "garmin, the automatic calories/carbs shift from that day's Garmin active kcal (75% of the difference from the 14-day average, " +
      "at most ±800 kcal; today only shifts up), and manual, what was set with set_day_goals, which wins per nutrient. " +
      "Days without changes use get_profile's goals.",
    inputSchema: range,
    annotations: readOnly,
  }, tool(async ({ from, to }) => {
    dayRange(from, to, zone);
    return { days: await listDayGoals(env, user, zone, from, to), goals: userGoals(user) };
  }));

  server.registerTool("top_foods", {
    title: "Top foods",
    description: "Which foods or food categories contributed most of one nutrient over a date range, with each one's share of the total. " +
      "Pass search (e.g. \"ice cream\") to also get that food's total and share.",
    inputSchema: {
      ...range,
      nutrient: nutrient.default("calories"),
      group: z.enum(GROUPS).default("food").describe("food: generic food name; category: food category"),
      search: z.string().max(100).optional(),
      limit: z.number().int().min(1).max(50).default(10),
    },
    annotations: readOnly,
  }, tool(async ({ from, to, ...rest }) => {
    const { start, end } = dayRange(from, to, zone);
    return foodStats(env, user.id, parseFoodQuery({ from: start, to: end, ...rest }));
  }));

  server.registerTool("list_meals", {
    title: "List meals",
    description: "Meals in a date range, oldest first, with nutrient totals and per-item foods, portions and categories.",
    inputSchema: { ...range, limit: z.number().int().min(1).max(200).default(50) },
    annotations: readOnly,
  }, tool(async ({ from, to, limit }) => ({ meals: await mealsInRange(env, user.id, from, to, limit, zone) })));

  server.registerTool("get_meal", {
    title: "Get meal",
    description: "One meal by id, with nutrient totals and per-item foods, portions and categories. An item's index is its position in items.",
    inputSchema: { id },
    annotations: readOnly,
  }, tool(async ({ id }) => {
    const m = await getMeal(env, user.id, id);
    if (!m) throw notFound("meal");
    return mealView(m, zone);
  }));

  server.registerTool("list_my_foods", {
    title: "My foods",
    description: "The user's My foods library: foods they eat often, with exact nutrition per unit. Estimates match items against it.",
    annotations: readOnly,
  }, tool(async () => ({ foods: await listMyFoods(env, user.id) })));

  server.registerTool("suggest_goals", {
    title: "Suggest goals",
    description: "Suggested daily ranges per nutrient for a body and training profile, with how each was derived. Saves nothing. " +
      "Omit profile to use the saved one. Needs weight, height, age and sex. With Garmin linked and at least 7 worn days in the last 14, " +
      "movement comes from Garmin's measured active kcal instead of the training and everyday hours (use_garmin: false to use the hours).",
    inputSchema: { profile: z.object(profileShape).optional(), use_garmin: z.boolean().default(true) },
    annotations: readOnly,
  }, tool(async ({ profile, use_garmin }) => suggestGoals(
    parseProfile(profile ?? (user.profile_json ? JSON.parse(user.profile_json) : {})),
    use_garmin ? (await garminStatus(env, user.id, zone)).activity : null,
  )));

  if (!canWrite) return server;

  // Photos as base64 and/or Discord links; all of them go to one estimate.
  const photoArgs = (what: string) => ({
    image_base64: z.string().optional().describe(`${what}, base64 (at most 5 MB decoded)`),
    media_type: z.enum(IMAGE_TYPES).optional().describe("image_base64's type; defaults to image/jpeg"),
    image_url: z.string().max(4000).optional().describe(
      `${what} by link instead of base64: a Discord attachment URL (${IMAGE_HOSTS.join(" or ")}), passed exactly as given`),
    image_urls: z.array(z.string().max(4000)).max(MAX_PHOTOS).optional().describe(
      `More photos by link, like image_url, when there are several (at most ${MAX_PHOTOS} photos in all)`),
  });
  type PhotoArgs = { image_base64?: string; media_type?: Photo["mediaType"]; image_url?: string; image_urls?: string[] };
  const collectPhotos = async ({ image_base64, media_type, image_url, image_urls }: PhotoArgs): Promise<Photo[]> => {
    const urls = [...(image_url ? [image_url] : []), ...(image_urls ?? [])];
    if (urls.length + (image_base64 ? 1 : 0) > MAX_PHOTOS) throw new InputError(`At most ${MAX_PHOTOS} photos`);
    if (image_base64 && image_base64.length * 0.75 > MAX_IMAGE_BYTES) throw new InputError("Photo is larger than 5 MB");
    const fetched = await Promise.all(urls.map(async (u) => {
      const img = await fetchImageUrl(u);
      return { base64: toBase64(img.bytes), mediaType: img.mediaType };
    }));
    return [...(image_base64 ? [{ base64: image_base64, mediaType: media_type ?? "image/jpeg" }] : []), ...fetched];
  };

  server.registerTool("log_meal", {
    title: "Log meal",
    description: "Log a meal from a description and/or one or more photos of it. Claude estimates the foods and nutrients (matching My foods) and saves it. " +
      "Returns the saved meal and the estimator's notes.",
    inputSchema: {
      note: z.string().max(2000).optional().describe("What was eaten, e.g. \"2 slices of shokupan with butter, black coffee\""),
      ...photoArgs("Photo of the meal"),
      eaten_at: z.string().optional().describe(`When it was eaten: local time YYYY-MM-DDTHH:MM in ${zone}, or ISO 8601 with an offset. Defaults to now.`),
    },
    annotations: additive,
  }, tool(async ({ note, eaten_at, ...photos }) => {
    const r = await logMeal(env, user.id, {
      images: await collectPhotos(photos), note: note?.trim() || null, eatenAt: eatenAt(eaten_at, zone), source: "mcp",
    });
    return { meal: mealView(r.row, zone), notes: r.notes };
  }));

  server.registerTool("revise_meal", {
    title: "Revise meal",
    description: "Re-estimate a meal from a plain-language correction (\"half portion\", \"no rice, add an egg\") and/or photos of more food " +
      "from the same meal (a second plate, a dessert), which are added to it. " +
      "Keeps what the correction doesn't dispute. Replaces the meal's items and totals. Give a correction, photos, or both.",
    inputSchema: { id, correction: z.string().max(2000).optional(), ...photoArgs("Photo of more food from this meal") },
    annotations: { ...overwrite, idempotentHint: false },
  }, tool(async ({ id, correction, ...photos }) => {
    const r = await reviseMeal(env, user.id, id, correction ?? "", "mcp", await collectPhotos(photos));
    if (!r) throw notFound("meal");
    return { meal: mealView(r.row, zone), notes: r.notes };
  }));

  server.registerTool("update_meal", {
    title: "Update meal",
    description: "Set a meal's title, note, time or nutrient totals by hand. Only the fields given change. " +
      "Changing a total does not change the items; to fix one food use edit_meal_item.",
    inputSchema: {
      id,
      title: z.string().max(200).nullable().optional(),
      note: z.string().max(2000).nullable().optional(),
      eaten_at: z.string().optional().describe(`Local time YYYY-MM-DDTHH:MM in ${zone}, or ISO 8601 with an offset`),
      ...nutrientArgs("New meal total"),
    },
    annotations: overwrite,
  }, tool(async ({ id, eaten_at, ...rest }) => {
    const body = { ...rest, ...(eaten_at !== undefined && { eaten_at: eatenAt(eaten_at, zone) }) };
    const row = await patchMeal(env, user.id, id, body, "mcp");
    if (!row) throw notFound("meal");
    return mealView(row, zone);
  }));

  server.registerTool("edit_meal_item", {
    title: "Edit meal item",
    description: "Replace one item of a meal with hand-set values; the meal totals move by the item's change. " +
      "Nutrients left out or null keep their current value. library: keep (same My foods entry, only the amount changed), " +
      "drop (numbers set by hand, unlink from My foods), save (also save to My foods as values / units per my_food_unit; updates the entry with the same name).",
    inputSchema: {
      id,
      index: z.number().int().min(0).describe("The item's position in the meal's items, from 0"),
      name: z.string().min(1).max(200),
      portion: z.string().max(200).default(""),
      units: z.number().gt(0).max(10000).default(1).describe("How many units the item is"),
      library: z.enum(["keep", "drop", "save"]).default("drop"),
      my_food_unit: z.string().max(200).optional().describe("What one unit is, e.g. \"1 slice\"; required for library=save"),
      ...nutrientArgs("The item's new value"),
    },
    annotations: overwrite,
  }, tool(async ({ id, index, ...edit }) => {
    const slugs = (await loadCategories(env)).map((c) => c.slug);
    const r = await editItem(env, user.id, id, index, parseItemEdit(edit), slugs, "mcp");
    if (!r) throw new InputError("No meal with that id, or no item at that index");
    return { meal: mealView(r.row, zone), my_food: r.saved };
  }));

  server.registerTool("delete_meal", {
    title: "Delete meal",
    description: "Delete a meal. It stays in the edit history but leaves every total and list.",
    inputSchema: { id },
    annotations: overwrite,
  }, tool(async ({ id }) => {
    if (!(await deleteMeal(env, user.id, id, { reason: "deleted from mcp", source: "mcp" }))) throw notFound("meal");
    return { deleted: id };
  }));

  server.registerTool("save_my_food", {
    title: "Save My food",
    description: "Add a food to My foods, or replace one when id is given. Nutrients are per unit; left out means 0. " +
      "category is one of get_profile's categories (default other); food is the generic name used to group it (default: name).",
    inputSchema: {
      id: id.optional().describe("Entry to replace; omit to add"),
      name: z.string().min(1).max(200),
      unit: z.string().min(1).max(200).describe("What one unit is, e.g. \"1 slice (6-slice loaf)\""),
      aliases: z.string().max(200).optional().describe("Other names, comma-separated"),
      food: z.string().max(200).optional(),
      category: z.string().max(100).optional(),
      ...(Object.fromEntries(NUTRIENTS.map((k) => [k, z.number().min(0).max(10000).optional()])) as Record<(typeof NUTRIENTS)[number], z.ZodOptional<z.ZodNumber>>),
    },
    annotations: { ...overwrite, idempotentHint: false },
  }, tool(async ({ id, ...f }) => {
    const slugs = (await loadCategories(env)).map((c) => c.slug);
    const saved = await saveMyFood(env, user.id, parseMyFood(f, slugs), id);
    if (!saved) throw notFound("My foods entry");
    return saved;
  }));

  server.registerTool("delete_my_food", {
    title: "Delete My food",
    description: "Remove a food from My foods. Meals already logged keep their numbers.",
    inputSchema: { id },
    annotations: overwrite,
  }, tool(async ({ id }) => {
    if (!(await deleteMyFood(env, user.id, id))) throw notFound("My foods entry");
    return { deleted: id };
  }));

  const changeArg = z.union([
    z.object({ shift: z.number().min(-100000).max(100000).describe("Added to both ends of the usual range, e.g. 600 or -300") }).strict(),
    z.object({ min: z.number().min(0).nullable(), max: z.number().min(0).nullable() }).strict(),
  ]).nullable().optional();
  server.registerTool("set_day_goals", {
    title: "Set one-day goals",
    description: "Change the goal ranges for one local date only, e.g. more calories and carbs on a long-run day or fewer on a rest day. " +
      "Per nutrient give {shift} (moves both ends of the usual range; follows later changes to the usual goals) or {min, max} (replaces the range that day). " +
      "Merges into what the day already has: nutrients left out stay as they are, null drops that nutrient's change. " +
      "With Garmin linked, calories and carbs also shift automatically from the day's burn; a hand-set change replaces that per nutrient " +
      "(set {shift: 0} to keep the usual range on a day), and dropping it brings the automatic shift back. " +
      "The web app shows the day's ranges but can't change them.",
    inputSchema: {
      date,
      goals: z.object(Object.fromEntries(NUTRIENTS.map((k) => [k, changeArg])) as Record<(typeof NUTRIENTS)[number], typeof changeArg>),
      note: z.string().max(200).nullable().optional().describe("Why, e.g. \"30 km long run\"; null clears it, omitted keeps it"),
    },
    annotations: overwrite,
  }, tool(async ({ date, goals, note }) => {
    const day = await setDayGoals(env, user, zone, date, goals, note);
    return day ?? { date, cleared: true, goals: userGoals(user) };
  }));

  server.registerTool("clear_day_goals", {
    title: "Clear one-day goals",
    description: "Remove every hand-set goal change for a local date. The automatic Garmin shift, if any, applies again.",
    inputSchema: { date },
    annotations: overwrite,
  }, tool(async ({ date }) => ({ date, cleared: await clearDayGoals(env, user.id, date) })));

  server.registerTool("update_settings", {
    title: "Update profile and goals",
    description: "Change the profile and/or daily goal ranges. Only what is given changes: profile fields merge into the saved profile, " +
      "and goals merge per nutrient ({min, max}, either may be null; both null removes that goal). Returns the saved profile and goals.",
    inputSchema: {
      profile: z.object(profileShape).optional(),
      goals: z.object(Object.fromEntries(NUTRIENTS.map((k) => [k, rangeArg.optional()])) as Record<(typeof NUTRIENTS)[number], z.ZodOptional<typeof rangeArg>>).optional(),
    },
    annotations: overwrite,
  }, tool(async ({ profile, goals }) => {
    const saved = await saveSettings(
      env, user.id,
      parseProfile({ ...(user.profile_json ? JSON.parse(user.profile_json) : {}), ...profile }),
      parseGoals({ ...userGoals(user), ...goals }),
    );
    return { profile: saved.profile_json ? JSON.parse(saved.profile_json) : null, goals: userGoals(saved) };
  }));

  return server;
}

/** An agent's time (local YYYY-MM-DDTHH:MM or ISO with offset) as a UTC ISO string; now when not given. Throws InputError. */
function eatenAt(value: string | undefined, zone: string): string {
  if (!value) return new Date().toISOString();
  const d = parseLocalDateTime(value, zone);
  if (!d) throw new InputError(`eaten_at must be YYYY-MM-DDTHH:MM (${zone}) or ISO 8601 with an offset`);
  return d.toISOString();
}

/** apiHandler for /mcp. A new server per request: no MCP sessions, nothing kept between requests. */
export const mcpHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const props = (ctx as ExecutionContext & { props: McpProps }).props;
    const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(props.userId).first<User>();
    // Checked on every request, so removing an email from ALLOWED_EMAILS cuts off its tokens too.
    if (!user || !mayUse(user.email, env)) return Response.json({ error: "This account is not allowed" }, { status: 403 });
    const server = buildServer(env, user, props.write === true);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};
