// Read-only MCP server at /mcp (Streamable HTTP, stateless). src/oauth.ts checks the bearer token first;
// ctx.props says whose data this is, so every tool reads only that user's rows.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker-provider.js";
import * as z from "zod";
import { mayUse } from "./auth";
import { type Env, tz, type User } from "./env";
import { foodStats, GROUPS, loadCategories, parseFoodQuery } from "./foods";
import { InputError, NUTRIENTS } from "./goals";
import { dailyTotals, dayRange, MAX_DAYS, mealsInRange, summarize, userGoals } from "./stats";
import { localDate } from "./time";

/** What src/oauth.ts stores in each grant. */
export interface McpProps {
  userId: string;
  email: string;
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Local date, YYYY-MM-DD");
const range = { from: date.describe("First local date, YYYY-MM-DD"), to: date.describe("Last local date (inclusive), YYYY-MM-DD") };
const nutrient = z.enum(NUTRIENTS);
const readOnly = { readOnlyHint: true, openWorldHint: false } as const;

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

export function buildServer(env: Env, user: User): McpServer {
  const zone = tz(env);
  const server = new McpServer(
    { name: "fooood", version: "1.0.0" },
    {
      jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
      instructions:
        `Meal log for ${user.email}: calories and nutrients estimated per meal, with per-item foods and categories. ` +
        `Dates are local dates in ${zone}. Call get_profile first for today's date, goals and the category list. ` +
        `Ranges cover at most ${MAX_DAYS} days. Averages are per logged day (days with at least one meal).`,
    },
  );

  server.registerTool("get_profile", {
    title: "Profile and goals",
    description: "The user's profile, daily goal ranges per nutrient, time zone, today's local date, nutrient keys and food categories.",
    annotations: readOnly,
  }, tool(async () => ({
    email: user.email,
    name: user.name,
    timezone: zone,
    today: localDate(new Date(), zone),
    profile: user.profile_json ? JSON.parse(user.profile_json) : null,
    goals: userGoals(user),
    nutrients: NUTRIENTS,
    categories: await loadCategories(env),
  })));

  server.registerTool("daily_totals", {
    title: "Daily totals",
    description: "Meal count and nutrient totals for each local date in the range that has meals. Days with nothing logged are left out.",
    inputSchema: range,
    annotations: readOnly,
  }, tool(async ({ from, to }) => ({ days: await dailyTotals(env, user.id, from, to, zone), goals: userGoals(user) })));

  server.registerTool("period_summary", {
    title: "Period summary",
    description: "For a date range: days logged, meal count, and per nutrient the total, the average per logged day, and how many logged days were below, within or above the goal range.",
    inputSchema: range,
    annotations: readOnly,
  }, tool(async ({ from, to }) => ({ from, to, ...summarize(await dailyTotals(env, user.id, from, to, zone), userGoals(user)) })));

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

  return server;
}

/** apiHandler for /mcp. A new server per request: no MCP sessions, nothing kept between requests. */
export const mcpHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const props = (ctx as ExecutionContext & { props: McpProps }).props;
    const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(props.userId).first<User>();
    // Checked on every request, so removing an email from ALLOWED_EMAILS cuts off its tokens too.
    if (!user || !mayUse(user.email, env)) return Response.json({ error: "This account is not allowed" }, { status: 403 });
    const server = buildServer(env, user);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};
