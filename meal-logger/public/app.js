// Meal Log front end: plain ES modules, no build step.
const $ = (id) => document.getElementById(id);
const state = { user: null, meals: [], dayGoals: new Map() }; // meals: every meal loaded into the feed; dayGoals: ymd -> {changes, note}

// ---------- History: the back button steps through views, the Trends range and Breakdowns settings, and closes dialogs ----------
// Each entry holds the whole navigable state, so going back restores it. An open dialog adds an entry on top; closing the
// dialog from the page pops it. Changes made while that pop is in flight wait for it, so they land after it.
const nav = { restoring: false, backPending: false, queued: [], navClosing: false };
const navState = () => ({ view, days: trends.days, xs: structuredClone(xs) });
const navUrl = () => (view === "feed" ? location.pathname : `#${view}`);
function whenSettled(f) { if (nav.backPending) nav.queued.push(f); else f(); }
/** Records the current state: a new entry, or with replace (boot) the current one. */
function pushNav(replace = false) {
  if (nav.restoring) return;
  whenSettled(() => {
    const s = navState();
    if (replace || !history.state) return history.replaceState(s, "", navUrl());
    if (!history.state.dialog && JSON.stringify(history.state) === JSON.stringify(s)) return;
    history.pushState(s, "", navUrl());
  });
}
function openDialog(d) {
  d.showModal();
  whenSettled(() => { if (d.open) history.pushState({ ...navState(), dialog: d.id }, "", location.href); });
}
// Registered before any dialog's own close handler, so a pop it starts is pending before that handler changes state.
for (const d of document.querySelectorAll("dialog")) {
  d.addEventListener("close", () => {
    if (nav.navClosing || history.state?.dialog !== d.id) return;
    nav.backPending = true;
    history.back();
  });
}
addEventListener("popstate", (e) => {
  if (nav.backPending) {
    nav.backPending = false;
    const q = nav.queued.splice(0);
    for (const f of q) f();
    return;
  }
  const s = e.state;
  nav.navClosing = true;
  for (const d of document.querySelectorAll("dialog[open]")) if (s?.dialog !== d.id) d.close("");
  nav.navClosing = false;
  if (!s) return;
  nav.restoring = true;
  try {
    const daysChanged = s.days !== trends.days, xsChanged = JSON.stringify(s.xs) !== JSON.stringify(xs);
    trends.days = s.days;
    if (xsChanged) { for (const k of Object.keys(xs)) delete xs[k]; Object.assign(xs, structuredClone(s.xs)); saveX(); }
    if (s.view !== view) showView(s.view);
    else if (view === "trends" && daysChanged) loadTrends();
    else if (view === "breakdowns" && xsChanged) loadExplore();
  } finally { nav.restoring = false; }
});

function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
const r = (n) => Math.round(n ?? 0);

// Tracked nutrients, in display order. color is the CSS variable for the nutrient (see styles.css).
const METRICS = [
  { key: "calories", label: "Calories", unit: "kcal", color: "--k" },
  { key: "protein_g", label: "Protein", unit: "g", color: "--p" },
  { key: "carbs_g", label: "Carbs", unit: "g", color: "--c" },
  { key: "fat_g", label: "Fat", unit: "g", color: "--f" },
  { key: "fiber_g", label: "Fiber", unit: "g", color: "--fi" },
  { key: "calcium_mg", label: "Calcium", unit: "mg", color: "--ca" },
  { key: "vitamin_k_mcg", label: "Vitamin K", short: "Vit K", unit: "µg", color: "--vk" },
];
const NUMERIC = METRICS.map((x) => x.key);
/**
 * The user's {min, max} range for a nutrient (either may be null), on a given day (ymd) when passed: one-day changes,
 * set through the API or MCP only (src/daygoals.ts), shift the range ({shift}) or replace it ({min, max}).
 */
const rangeOf = (key, day) => {
  const base = { min: null, max: null, ...(state.user?.goals?.[key] ?? {}) };
  const c = day && state.dayGoals.get(day)?.changes?.[key];
  if (!c) return base;
  if ("shift" in c) {
    if (!hasRange(base)) return base;
    const move = (x) => (x == null ? null : Math.max(0, x + c.shift));
    return { min: move(base.min), max: move(base.max) };
  }
  return { min: c.min ?? null, max: c.max ?? null };
};
/** "Calories +600 kcal, Carbs +150 g · Garmin: 1,556 active kcal" for a day's changes, or "" when it has none. */
const changesText = (day) => {
  const d = state.dayGoals.get(day), ch = d?.changes ?? {};
  const parts = METRICS.filter((m) => ch[m.key] && !("shift" in ch[m.key] && ch[m.key].shift === 0)).map((m) => {
    const c = ch[m.key];
    return `${m.label} ${"shift" in c ? `${c.shift >= 0 ? "+" : "−"}${r(Math.abs(c.shift))}` : rangeText({ min: c.min ?? null, max: c.max ?? null })} ${m.unit}`;
  }).join(", ");
  const auto = d?.garmin && !d.manual?.calories ? ` · Garmin: ${r(d.garmin.active_kcal).toLocaleString()} active kcal (usual ${r(d.garmin.baseline_kcal).toLocaleString()})` : "";
  return parts && parts + auto;
};
/** Reloads one-day goal changes (they are set elsewhere, so this runs whenever the feed is rebuilt or the app returns). */
async function loadDayGoals() {
  try {
    const { days } = await api("/api/day-goals");
    state.dayGoals = new Map(days.map((d) => [d.date, d]));
  } catch { /* the day summaries fall back to the usual goals */ }
}
const hasRange = ({ min, max }) => min != null || max != null;
const rangeText = ({ min, max }) => (min != null && max != null ? `${r(min)}–${r(max)}` : min != null ? `≥ ${r(min)}` : max != null ? `≤ ${r(max)}` : "");
const inRange = (v, { min, max }) => (min == null || v >= min) && (max == null || v <= max);

async function api(path, opts = {}) {
  const res = await fetch(path, { credentials: "same-origin", ...opts });
  if (res.status === 401) { location.href = "/auth/login"; return new Promise(() => {}); }
  if (res.status === 204) return null;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

// ---------- Feed: recent meals grouped by day, newest first ----------
const CHUNK_DAYS = 3; // days fetched per request
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const fromYmd = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const mealDay = (m) => ymd(new Date(m.eaten_at));
// today: start of the day the feed was built on; from: start of the oldest loaded day; oldest: start of the day of the user's first meal (null if none).
const feed = { today: null, from: null, oldest: null, loading: null, done: false, gen: 0 }; // loading: the running loadMore promise

function dayLabel(d) {
  const today = startOfDay(new Date());
  const diff = Math.round((d - today) / 86400000);
  if (diff === 0) return "Today";
  if (diff === -1) return "Yesterday";
  const opts = { weekday: "short", month: "short", day: "numeric" };
  if (d.getFullYear() !== today.getFullYear()) opts.year = "numeric";
  return d.toLocaleDateString(undefined, opts);
}

async function initFeed() {
  const gen = ++feed.gen;
  Object.assign(feed, { today: startOfDay(new Date()), loading: null, done: false });
  feed.from = addDays(feed.today, 1); // nothing loaded yet
  state.meals = [];
  $("days").innerHTML = "";
  let first;
  try { [first] = await Promise.all([api(`/api/meals?from=1970-01-01T00:00:00.000Z&to=${encodeURIComponent(feed.from.toISOString())}&limit=1`), loadDayGoals()]); }
  catch (e) { $("days").innerHTML = `<p class="card status error">${escapeHtml(e.message)}</p>`; return; }
  if (gen !== feed.gen) return;
  feed.oldest = first[0] ? startOfDay(new Date(first[0].eaten_at)) : null;
  renderDay(feed.today);
  await loadMore();
}

/**
 * Fetches older days: CHUNK_DAYS at a time while the bottom of the feed is on screen (skips runs of empty days),
 * or, with `until`, JUMP_DAYS at a time until that day is loaded (the calendar's jump). One run at a time:
 * a call during a run waits for it (and then continues to `until`, if given).
 */
const JUMP_DAYS = 14; // small enough that a chunk stays under the API's 500-meal cap
function loadMore(until = null) {
  if (feed.loading) return until ? feed.loading.then(() => loadMore(until)) : feed.loading;
  if (!feed.from || feed.done) return Promise.resolve(); // feed.from is unset until initFeed runs; the observer can fire before that
  const gen = feed.gen;
  const more = $("more");
  more.disabled = true; more.textContent = "Loading…";
  const wanted = () => until ? feed.from > until : nearBottom();
  const run = (async () => {
    try {
      do {
        const to = feed.from, from = addDays(to, -(until ? JUMP_DAYS : CHUNK_DAYS));
        const meals = await api(`/api/meals?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`);
        if (gen !== feed.gen) return;
        state.meals.push(...meals);
        feed.from = from;
        for (let d = addDays(to, -1); d >= from; d = addDays(d, -1)) renderDay(d);
        feed.done = !feed.oldest || feed.from <= feed.oldest;
      } while (!feed.done && wanted());
      more.textContent = feed.done ? (feed.oldest ? "That's everything." : "") : "Load older meals";
    } catch (e) {
      if (gen === feed.gen) more.textContent = `${e.message} · tap to retry`;
    } finally {
      if (gen === feed.gen) { feed.loading = null; more.disabled = feed.done; }
    }
  })();
  feed.loading = run;
  return run;
}
const nearBottom = () => view === "feed" && $("more").getBoundingClientRect().top < innerHeight + 600;
$("more").onclick = () => loadMore();
new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) loadMore(); }, { rootMargin: "600px" }).observe($("more"));

/**
 * Draws or updates one day's section: summary plus its meals. Past days with no meals get no section.
 * Updates in place: cards of unchanged meals (same object in state.meals) are kept as they are, a changed meal's card is
 * swapped keeping its open state, and the summary keeps its open state, so the page doesn't jump or collapse.
 */
function renderDay(d) {
  const key = ymd(d);
  const meals = state.meals.filter((m) => mealDay(m) === key).sort((a, b) => b.eaten_at.localeCompare(a.eaten_at));
  const isToday = key === ymd(feed.today);
  let sec = document.querySelector(`#days .day[data-day="${key}"]`);
  if (!meals.length && !isToday) { sec?.remove(); return; }
  if (!sec) {
    sec = Object.assign(document.createElement("section"), { className: "day" });
    sec.dataset.day = key;
    sec.innerHTML = `<h2 class="day-head"><button type="button" title="Jump to a day">${dayLabel(d)}</button></h2>`;
    // Keep sections in descending date order.
    const after = [...$("days").children].find((x) => x.dataset.day < key);
    $("days").insertBefore(sec, after ?? null);
  }
  const oldSummary = sec.querySelector("details.summary");
  const summary = summaryCard(meals, oldSummary ? oldSummary.open : isToday, key);
  if (oldSummary) oldSummary.replaceWith(summary); else sec.querySelector(".day-head").after(summary);

  const cards = new Map([...sec.querySelectorAll(".meal")].map((el) => [el.dataset.id, el]));
  let prev = summary;
  for (const m of meals) {
    let el = cards.get(m.id);
    cards.delete(m.id);
    if (!el || el.meal !== m) {
      const fresh = mealCard(m);
      if (el) { keepCardState(el, fresh); el.replaceWith(fresh); }
      el = fresh;
    }
    if (prev.nextElementSibling !== el) prev.after(el); // only moves cards whose order changed
    prev = el;
  }
  for (const el of cards.values()) el.remove();
  sec.querySelector(".empty-day")?.remove();
  if (!meals.length) summary.insertAdjacentHTML("afterend", `<p class="empty-day">No meals logged yet today.</p>`);
}

/** Carries what the user had open on a meal card (body, hand-edit section) over to its redrawn card. */
function keepCardState(from, to) {
  to.querySelector(".meal-body").hidden = from.querySelector(".meal-body").hidden;
  to.querySelector("details.manual").open = from.querySelector("details.manual").open;
}
const renderAllDays = () => { for (const s of [...document.querySelectorAll("#days .day")]) renderDay(fromYmd(s.dataset.day)); };

// ---------- Calendar: jump to a day ----------
// Opened from a day's header. Dots mark days with a breakfast, lunch or dinner (by time eaten, as in Breakdowns).
const CAL_DOTS = ["breakfast", "lunch", "dinner"];
const cal = { month: null, selected: "", months: new Map(), seq: 0 }; // months: "YYYY-MM" -> Map(ymd -> Set(slot)), refetched each time the dialog opens

async function monthSlots(first) {
  const key = ymd(first).slice(0, 7);
  if (!cal.months.has(key)) {
    const next = new Date(first.getFullYear(), first.getMonth() + 1, 1);
    const meals = await api(`/api/meals?from=${encodeURIComponent(first.toISOString())}&to=${encodeURIComponent(next.toISOString())}`);
    const days = new Map();
    for (const m of meals) {
      const at = new Date(m.eaten_at), k = ymd(at);
      if (!days.has(k)) days.set(k, new Set());
      days.get(k).add(slotOf(at));
    }
    cal.months.set(key, days);
  }
  return cal.months.get(key);
}

function openCal(d) {
  cal.months.clear();
  cal.month = new Date(d.getFullYear(), d.getMonth(), 1);
  cal.selected = ymd(d);
  openDialog($("calDialog"));
  renderCal();
}

async function renderCal() {
  const first = cal.month, seq = ++cal.seq, today = startOfDay(new Date());
  $("calMonth").textContent = first.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  $("calNext").disabled = new Date(first.getFullYear(), first.getMonth() + 1, 1) > today;
  $("calPrev").disabled = !!feed.oldest && first <= feed.oldest;
  const grid = $("calGrid");
  grid.setAttribute("aria-busy", "true");
  let days;
  try { days = await monthSlots(first); $("calStatus").textContent = ""; }
  catch (e) { if (seq === cal.seq) { $("calStatus").textContent = e.message; grid.removeAttribute("aria-busy"); } return; }
  if (seq !== cal.seq) return; // the user moved to another month meanwhile
  grid.removeAttribute("aria-busy");
  const cells = WEEKDAYS.map((w) => `<span class="cal-wd">${w.slice(0, 2)}</span>`);
  for (let i = 0; i < wdOf(first); i++) cells.push("<span></span>");
  for (let d = first; d.getMonth() === first.getMonth(); d = addDays(d, 1)) {
    const k = ymd(d), slots = days.get(k);
    const dots = CAL_DOTS.map((x) => `<i class="dot ${x}${slots?.has(x) ? "" : " off"}"></i>`).join("");
    const cls = [k === ymd(today) && "today", k === cal.selected && "sel"].filter(Boolean).join(" ");
    // Only days with meals (and today) can be jumped to; other days have no section in the feed.
    const ok = d <= today && (slots || k === ymd(today));
    cells.push(`<button type="button" class="${cls}" data-day="${k}"${ok ? "" : " disabled"}>${d.getDate()}<span class="dots">${dots}</span></button>`);
  }
  grid.innerHTML = cells.join("");
}

$("calPrev").onclick = () => { cal.month = new Date(cal.month.getFullYear(), cal.month.getMonth() - 1, 1); renderCal(); };
$("calNext").onclick = () => { cal.month = new Date(cal.month.getFullYear(), cal.month.getMonth() + 1, 1); renderCal(); };
$("calGrid").onclick = (e) => {
  const b = e.target.closest("button[data-day]");
  if (!b || b.disabled) return;
  $("calDialog").close();
  goToDay(fromYmd(b.dataset.day));
};
$("days").addEventListener("click", (e) => {
  const head = e.target.closest(".day-head button");
  if (head) openCal(fromYmd(head.closest(".day").dataset.day));
});

/** Scrolls the feed to a day, loading older days down to it first. */
async function goToDay(d) {
  if (view !== "feed") await showView("feed");
  if (feed.from && d < feed.from) await loadMore(d);
  document.querySelector(`#days .day[data-day="${ymd(d)}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

// Rebuild after midnight when the app comes back to the foreground.
document.addEventListener("visibilitychange", () => {
  if (document.hidden || view !== "feed" || !feed.today) return;
  if (+startOfDay(new Date()) !== +feed.today) initFeed();
  else loadDayGoals().then(renderAllDays); // one-day goals may have been set from elsewhere meanwhile
});

// ---------- Day summary ----------
/**
 * Foods adding the most of a nutrient across the meals, largest first: [{ name, value }]. The same food eaten twice counts once.
 * A meal whose items have no value for the nutrient (or that has no items) counts as one entry with its own total.
 */
function contributors(meals, key) {
  const by = new Map();
  const add = (id, name, value) => {
    if (!(value > 0)) return;
    const c = by.get(id);
    if (c) c.value += value; else by.set(id, { name, value });
  };
  for (const m of meals) {
    const items = (m.items ?? []).filter((i) => i[key] != null);
    if (!items.length) add(`meal:${m.id}`, m.title || "Meal", Number(m[key]));
    for (const i of items) {
      const name = String(i.name || i.food || "Unknown").trim();
      add(`food:${i.food || name.toLowerCase()}`, name, Number(i[key]));
    }
  }
  return [...by.values()].sort((a, b) => b.value - a.value);
}
const TIP_COUNT = 5;
function contributorsTip(meals, m, total) {
  const top = contributors(meals, m.key).slice(0, TIP_COUNT);
  if (!top.length || !(total > 0)) return "";
  // Whatever the top foods don't cover, including hand edits to a meal's totals.
  const other = total - top.reduce((a, c) => a + c.value, 0);
  const amount = (v) => (v < 0.5 ? "<1" : r(v).toLocaleString());
  const row = (name, v, cls = "") => `<div${cls}><span>${escapeHtml(name)}</span><span>${amount(v)} ${m.unit}</span><span class="muted">${r((v / total) * 100)}%</span></div>`;
  return `<div class="tip" role="tooltip">${top.map((c) => row(c.name, c.value)).join("")}${other >= 0.5 ? row("Everything else", other, ' class="muted"') : ""}</div>`;
}
function summaryCard(meals, open, day) {
  const t = Object.fromEntries(METRICS.map(({ key }) => [key, meals.reduce((a, m) => a + (m[key] || 0), 0)]));
  // Meals logged before calcium/vitamin K were tracked have no value until backfilled.
  const missingMicros = meals.filter((m) => m.calcium_mg == null).length;
  const bar = (m) => {
    const val = t[m.key], g = rangeOf(m.key, day), tip = contributorsTip(meals, m, val);
    const row = tip ? `<div class="bar has-tip" tabindex="0">` : `<div class="bar">`;
    if (!hasRange(g)) {
      return `${row}<span>${m.short ?? m.label}</span><div class="track"></div><span>${r(val)} ${m.unit}</span>${tip}</div>`;
    }
    // Axis: a bit past the high end (or the low end when there is no high), or the value if it is beyond that.
    const scale = Math.max(g.max ?? g.min * 1.25, val) || 1;
    const pct = (x) => `${Math.min(100, (x / scale) * 100)}%`;
    const bandFrom = g.min ?? 0, bandTo = g.max ?? scale;
    return `${row}<span>${m.short ?? m.label}</span><div class="track">
        <div class="band" style="left:${pct(bandFrom)};width:calc(${pct(bandTo)} - ${pct(bandFrom)})"></div>
        ${g.min != null ? `<div class="tick" style="left:${pct(g.min)}"></div>` : ""}${g.max != null ? `<div class="tick" style="left:${pct(g.max)}"></div>` : ""}
        <div class="fill ${m.color.slice(2)}${g.max != null && val > g.max ? " over" : ""}" style="width:${pct(val)}"></div></div>
      <span>${r(val)} / ${rangeText(g)} ${m.unit}</span>${tip}</div>`;
  };
  const kg = rangeOf("calories", day);
  const kcalNote = !hasRange(kg) ? "" : kg.min != null && t.calories < kg.min ? `${r(kg.min - t.calories)} to range` : kg.max != null && t.calories > kg.max ? `${r(t.calories - kg.max)} over` : "in range";
  const anyGoals = METRICS.some((m) => hasRange(rangeOf(m.key, day)));
  const adjusted = changesText(day), dayNote = state.dayGoals.get(day)?.note;
  const el = Object.assign(document.createElement("details"), { className: "card summary", open: !!open });
  el.innerHTML = `
    <summary class="kcal"><b>${r(t.calories)}</b><span>kcal</span> ${kcalNote ? `<span class="muted">${kcalNote}</span>` : ""}
      <span class="muted count">${meals.length} meal${meals.length === 1 ? "" : "s"}</span></summary>
    ${adjusted ? `<p class="muted day-adjusted">Goals for this day: ${escapeHtml(adjusted)}${dayNote ? ` · ${escapeHtml(dayNote)}` : ""}</p>` : ""}
    <div class="bars">${METRICS.map(bar).join("")}</div>
    ${missingMicros || !anyGoals ? `<p class="muted" style="margin:8px 0 0;font-size:.85rem">${missingMicros ? `calcium/vitamin K missing for ${missingMicros}` : ""}${missingMicros && !anyGoals ? " · " : ""}${anyGoals ? "" : '<a href="#" class="set-goals">set goals</a>'}</p>` : ""}`;
  const sg = el.querySelector(".set-goals"); if (sg) sg.onclick = (e) => { e.preventDefault(); showView("profile"); };
  return el;
}

// ---------- Meal cards ----------
function mealCard(m) {
  const el = $("mealTpl").content.firstElementChild.cloneNode(true);
  el.querySelector(".meal-title").textContent = m.title || "Meal";
  const time = new Date(m.eaten_at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  el.querySelector(".meal-sub").innerHTML =
    `${time} · P ${r(m.protein_g)} · C ${r(m.carbs_g)} · F ${r(m.fat_g)}${m.calcium_mg == null ? "" : ` · Ca ${r(m.calcium_mg)}mg`}` +
    (m.model === "manual" ? `<span class="badge">edited</span>` : m.confidence ? `<span class="badge">${m.confidence}</span>` : "") +
    (m.source === "discord" ? `<span class="badge">discord</span>` : "");
  el.querySelector(".meal-kcal").textContent = `${r(m.calories)} kcal`;
  el.querySelector(".meal-note").textContent = m.note ? `“${m.note}”` : "";

  // Photos are kept for a week (src/photos.ts): the first one in the head, all of them in the body; tap to enlarge.
  const photos = m.photos ?? [];
  if (photos.length) {
    const thumb = el.querySelector(".meal-thumb");
    thumb.src = photoUrl(photos[0]); thumb.hidden = false;
    const strip = el.querySelector(".meal-photos");
    strip.replaceChildren(...photos.map((id, i) => {
      const img = Object.assign(new Image(), { src: photoUrl(id), alt: `Photo ${i + 1} of ${m.title || "this meal"}`, loading: "lazy", tabIndex: 0 });
      img.onclick = () => showPhoto(id);
      img.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); showPhoto(id); } };
      return img;
    }));
    strip.hidden = false;
  }

  const tbody = el.querySelector("tbody");
  (m.items || []).forEach((i, index) => {
    const tr = document.createElement("tr");
    const mark = i.my_food_id
      ? `<span class="mine" title="Exact values from My foods (${escapeHtml(String(i.my_food_units))} unit${i.my_food_units === 1 ? "" : "s"})">★</span>`
      : "";
    tr.innerHTML = `<td>${escapeHtml(i.name)}${mark}<span class="edit-mark" aria-hidden="true">✎</span><small>${escapeHtml(i.portion || "")}</small></td><td>${r(i.calories)}</td><td>${r(i.protein_g)}</td><td>${r(i.carbs_g)}</td><td>${r(i.fat_g)}</td>`;
    tr.tabIndex = 0;
    tr.title = "Edit this item";
    tr.onclick = () => openItem(m, index);
    tr.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openItem(m, index); } };
    tbody.append(tr);
  });
  if (!m.items?.length) el.querySelector(".items").hidden = true;

  const body = el.querySelector(".meal-body");
  el.querySelector(".meal-head").onclick = () => { body.hidden = !body.hidden; };
  const status = el.querySelector(".meal-status");
  const setStatus = (msg, err = false) => { status.textContent = msg; status.classList.toggle("error", err); };

  // A correction and/or photos of more food from this meal, which Claude adds to it.
  const revise = el.querySelector(".revise");
  const btn = revise.querySelector("button.primary");
  const tray = photoTray(revise.querySelector("input[type=file]"), revise.querySelector(".thumbs"), (n, msg) => {
    setStatus(msg ?? "", !!msg);
  });
  revise.onsubmit = async (e) => {
    e.preventDefault();
    const correction = revise.correction.value.trim();
    if (!correction && !tray.count) return;
    btn.disabled = true;
    setStatus(tray.count ? `Adding ${tray.count > 1 ? `${tray.count} photos` : "the photo"} to this meal…` : "Asking Claude to revise…");
    const fd = new FormData();
    fd.append("correction", correction);
    tray.appendTo(fd);
    try {
      const updated = await api(`/api/meals/${m.id}/revise`, { method: "POST", body: fd });
      tray.clear();
      replaceMeal(updated, true, updated.notes);
    } catch (err) { setStatus(err.message, true); btn.disabled = false; }
  };

  // Move the meal in time: date plus a half-hour slot. Saves on change.
  const retime = el.querySelector(".retime");
  const at = new Date(m.eaten_at);
  const slotOf = (d) => d.getHours() * 2 + (d.getMinutes() >= 30 ? 1 : 0);
  for (let i = 0; i < 48; i++) {
    const label = new Date(2000, 0, 1, i >> 1, (i & 1) * 30).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    retime.slot.add(new Option(label, String(i)));
  }
  retime.date.value = ymd(at);
  retime.slot.value = String(slotOf(at));
  retime.onchange = async () => {
    if (!retime.date.value) return;
    const when = fromYmd(retime.date.value);
    const slot = Number(retime.slot.value);
    // Keep the exact minutes when only the date changed.
    if (slot === slotOf(at)) when.setHours(at.getHours(), at.getMinutes(), at.getSeconds());
    else when.setHours(slot >> 1, (slot & 1) * 30);
    if (when.getTime() === at.getTime()) return;
    retime.date.disabled = retime.slot.disabled = true;
    try { await moveMeal(m, when); }
    catch (err) { setStatus(err.message, true); retime.date.disabled = retime.slot.disabled = false; }
  };

  const edit = el.querySelector(".edit");
  for (const k of ["title", ...NUMERIC]) edit[k].value = m[k] ?? "";
  edit.onsubmit = async (e) => {
    e.preventDefault();
    const payload = { title: edit.title.value };
    for (const k of NUMERIC) if (String(m[k] ?? "") !== edit[k].value) payload[k] = edit[k].value === "" ? null : Number(edit[k].value);
    try { replaceMeal(await api(`/api/meals/${m.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }), true, "Saved."); }
    catch (err) { setStatus(err.message, true); }
  };

  el.querySelector(".delete").onclick = async () => {
    if (!confirm(`Delete “${m.title || "this meal"}”?`)) return;
    try { await api(`/api/meals/${m.id}`, { method: "DELETE" }); state.meals = state.meals.filter((x) => x.id !== m.id); renderDay(fromYmd(mealDay(m))); }
    catch (err) { setStatus(err.message, true); }
  };
  el.dataset.id = m.id;
  el.meal = m; // renderDay keeps the card while this is still the meal in state.meals
  return el;
}

const photoUrl = (id) => `/api/photos/${encodeURIComponent(id)}`;
function showPhoto(id) {
  $("photoView").src = photoUrl(id);
  openDialog($("photoDialog"));
}

/** Saves a new eaten_at; the card moves to its new day if that day is loaded, else drops out of the feed. */
async function moveMeal(m, when) {
  const updated = await api(`/api/meals/${m.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ eaten_at: when.toISOString() }) });
  if (feed.from && new Date(updated.eaten_at) >= feed.from) { replaceMeal(updated, true, "Time updated."); return; }
  state.meals = state.meals.filter((x) => x.id !== m.id);
  renderDay(fromYmd(mealDay(m)));
}

/** Puts an updated meal in place: only its card and its day's summary are redrawn (renderDay). */
function replaceMeal(updated, open, msg) {
  const before = state.meals.find((x) => x.id === updated.id);
  state.meals = state.meals.map((x) => (x.id === updated.id ? updated : x));
  for (const day of new Set([before && mealDay(before), mealDay(updated)])) if (day) renderDay(fromYmd(day));
  const card = document.querySelector(`.meal[data-id="${updated.id}"]`);
  if (card) {
    if (open) card.querySelector(".meal-body").hidden = false;
    if (msg) card.querySelector(".meal-status").textContent = msg;
  }
}

// ---------- Logging ----------
// Resize in the browser so uploads are fast and small enough to keep (~150 KB, see src/photos.ts). Claude scales
// photos to about 1.15 megapixels anyway, so 1200 px on the long edge costs no accuracy. JPEG, since Safari can't encode WebP.
async function resizeImage(file, maxSide = 1200, quality = 0.75) {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => null);
  if (!bitmap) return file; // e.g. HEIC on browsers that can't decode it; server will reject non-JPEG/PNG/WebP/GIF
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((res) => canvas.toBlob((b) => res(b || file), "image/jpeg", quality));
}

const MAX_PHOTOS = 8; // as in src/estimate.ts

/**
 * Photos picked for one estimate, shown as removable thumbnails in `thumbs`. Each pick from `input` adds to the list,
 * so photos can be taken one at a time. onChange(count, error?) runs after every change.
 */
function photoTray(input, thumbs, onChange = () => {}) {
  let photos = []; // { blob, url }
  const render = (msg) => {
    thumbs.replaceChildren(...photos.map((p, i) => {
      const fig = document.createElement("div"); fig.className = "thumb";
      const img = new Image(); img.src = p.url; img.alt = `Photo ${i + 1}`;
      const x = document.createElement("button");
      x.type = "button"; x.textContent = "×"; x.setAttribute("aria-label", `Remove photo ${i + 1}`);
      x.onclick = () => { URL.revokeObjectURL(p.url); photos.splice(i, 1); render(); };
      fig.append(img, x);
      return fig;
    }));
    thumbs.hidden = !photos.length;
    onChange(photos.length, msg);
  };
  input.onchange = async () => {
    const files = [...input.files];
    input.value = ""; // so picking the same file again still fires change
    const room = MAX_PHOTOS - photos.length;
    for (const f of files.slice(0, room)) {
      const blob = await resizeImage(f);
      photos.push({ blob, url: URL.createObjectURL(blob) });
    }
    render(files.length > room ? `At most ${MAX_PHOTOS} photos at a time.` : undefined);
  };
  return {
    get count() { return photos.length; },
    appendTo(fd) { photos.forEach((p, i) => fd.append("photo", p.blob, `meal-${i + 1}.jpg`)); },
    clear() { photos.forEach((p) => URL.revokeObjectURL(p.url)); photos = []; render(); },
  };
}

const logTray = photoTray($("photoInput"), $("logThumbs"), (n, msg) => {
  $("photoPick").classList.toggle("compact", n > 0);
  $("photoHint").textContent = n ? "📷 Add another photo" : "📷 Take or choose photos";
  setLog(msg ?? "", !!msg);
});

// One id per meal being logged, kept until it's logged or the form is cleared, so tapping Log meal again after a dropped
// connection returns the meal the server already logged instead of logging it twice.
let logKey = crypto.randomUUID();
$("logForm").onsubmit = async (e) => {
  e.preventDefault();
  const note = $("noteInput").value.trim();
  if (!logTray.count && !note) { setLog("Add a photo or a note first.", true); return; }
  const fd = new FormData();
  logTray.appendTo(fd);
  if (note) fd.append("note", note);
  fd.append("client_key", logKey);
  const when = customWhen();
  if (when) fd.append("eaten_at", when.toISOString());
  $("logBtn").disabled = true; setLog("Estimating with Claude… this takes a few seconds.");
  try {
    showLogged(await api("/api/meals", { method: "POST", body: fd }));
  } catch (err) {
    // fetch throws TypeError when the connection drops; the server keeps going, and a retry with logKey won't double-log.
    setLog(err instanceof TypeError ? "Connection dropped. The meal may still be saving: tap Log meal again, it won't be logged twice." : err.message, true);
  }
  finally { $("logBtn").disabled = false; }
};
/** After a meal is logged or copied: close the dialog and show the new card in the feed. */
function showLogged(meal) {
  resetForm();
  $("logDialog").close();
  if (view !== "feed") showView("feed");
  // Show it now if its day is already loaded; older days pick it up when scrolled to.
  if (feed.from && new Date(meal.eaten_at) >= feed.from) {
    state.meals.push({ ...meal, notes: undefined });
    renderDay(startOfDay(new Date(meal.eaten_at)));
    // Point at the new card; Claude's notes (if any) show in its status line.
    const card = document.querySelector(`.meal[data-id="${meal.id}"]`);
    if (card && meal.notes) { card.querySelector(".meal-body").hidden = false; card.querySelector(".meal-status").textContent = meal.notes; }
    card?.scrollIntoView({ block: "center", behavior: "smooth" });
  }
}

// Copy a recent meal: ones from the same time of day as the meal being added (now, or "Eaten at").
const MEAL_TIMES = [["breakfast", 5, 11], ["lunch", 11, 16], ["dinner", 16, 22], ["late-night meal", 22, 5]]; // [name, from hour, to hour)
const mealTimeAt = (d) => { const h = d.getHours(); return MEAL_TIMES.find(([, a, b]) => (a < b ? h >= a && h < b : h >= a || h < b)); };
/** The "Eaten at" time, or null if left at now. Date defaults to today; time defaults to the current time of day. */
function customWhen() {
  const now = new Date(), date = $("eatenDate").value || ymd(now), time = $("eatenTime").value;
  if (!time && date === ymd(now)) return null;
  const [h, min] = (time || `${now.getHours()}:${now.getMinutes()}`).split(":").map(Number), d = fromYmd(date);
  d.setHours(h, min);
  return d;
}
const logWhen = () => customWhen() ?? new Date();
let recentSeq = 0;
async function loadRecent() {
  const at = logWhen(), [, from, to] = mealTimeAt(at), seq = ++recentSeq;
  let meals = [];
  try { meals = await api(`/api/meals/recent?from_hour=${from}&to_hour=${to}&tz_offset_min=${-at.getTimezoneOffset()}`); } catch {}
  if (seq !== recentSeq) return; // "Eaten at" changed meanwhile
  $("recentList").replaceChildren(...meals.map(recentRow));
  $("recentBox").hidden = !meals.length;
}
function recentRow(m) {
  const b = document.createElement("button");
  b.type = "button"; b.className = "recent-meal";
  b.innerHTML = (m.photos?.length ? `<img src="${photoUrl(m.photos[0])}" alt="" loading="lazy" />` : `<span class="recent-noimg"></span>`) +
    `<span class="recent-title">${escapeHtml(m.title || "Meal")}<small>${dayLabel(startOfDay(new Date(m.eaten_at)))}, ${new Date(m.eaten_at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</small></span>` +
    `<b>${r(m.calories)} kcal</b>`;
  b.onclick = async () => {
    const buttons = [...document.querySelectorAll(".recent-meal"), $("logBtn")];
    buttons.forEach((x) => (x.disabled = true));
    setLog(`Copying ${m.title || "meal"}…`);
    try { showLogged(await jsonPost(`/api/meals/${m.id}/copy`, { eaten_at: logWhen().toISOString() })); }
    catch (err) { setLog(err.message, true); }
    finally { buttons.forEach((x) => (x.disabled = false)); }
  };
  return b;
}
$("eatenDate").addEventListener("change", loadRecent);
$("eatenTime").addEventListener("change", loadRecent);
function setLog(msg, err = false) { $("logStatus").textContent = msg; $("logStatus").classList.toggle("error", err); }
$("addMeal").onclick = () => { setLog(""); $("eatenDate").value = ymd(new Date()); loadRecent(); openDialog($("logDialog")); };
$("logCancel").onclick = () => $("logDialog").close();
function resetForm() {
  logKey = crypto.randomUUID();
  logTray.clear(); $("noteInput").value = ""; $("eatenTime").value = "";
}

// ---------- Settings: profile and goal ranges ----------
const PROFILE = ["weight_kg", "height_cm", "age", "sex", "training_hours_week", "everyday_hours_week", "target_weight_kg"];
const jsonPost = (path, body, method = "POST") => api(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

function setGoalInputs(goals, basis = {}) {
  $("goalRows").innerHTML = METRICS.map((m) => {
    const g = goals[m.key] ?? {};
    return `<tr><td>${m.label} <span class="muted">(${m.unit})</span>${basis[m.key] ? `<span class="basis">${escapeHtml(basis[m.key])}</span>` : ""}</td>
      <td><input name="${m.key}_min" type="number" inputmode="numeric" min="0" value="${g.min ?? ""}" /></td>
      <td><input name="${m.key}_max" type="number" inputmode="numeric" min="0" value="${g.max ?? ""}" /></td></tr>`;
  }).join("");
}
const profileFromForm = () => Object.fromEntries(PROFILE.map((k) => [k, $("goalsForm")[k].value]));
const setCalc = (msg, err = false) => { $("calcStatus").textContent = msg; $("calcStatus").classList.toggle("error", err); };

/** Fills the Profile page from the saved user; unsaved edits are dropped. */
function fillProfile() {
  const f = $("goalsForm"), u = state.user || {};
  for (const k of PROFILE) f[k].value = u.profile?.[k] ?? "";
  setGoalInputs(u.goals ?? {});
  setCalc("Fill in weight, height, age and sex, then Calculate. You can change any number before saving.");
  setGoalsStatus("");
  renderProjection();
  renderGarmin();
  loadHabits();
  $("whoami").textContent = u.email ? `Signed in as ${u.email}` : "";
}
const setGoalsStatus = (msg, err = false) => { $("goalsStatus").textContent = msg; $("goalsStatus").classList.toggle("error", err); };
$("goalsReset").onclick = fillProfile;
$("calcGoals").onclick = async () => {
  try {
    const s = await jsonPost("/api/goals/suggest", profileFromForm());
    setGoalInputs(s.goals, s.basis);
    const a = state.user?.garmin?.activity;
    setCalc(`Maintenance is about ${s.maintenance_kcal} kcal/day${a ? `, from Garmin's measured burn over ${a.days} days` : ""}. Adjust any number, then Save.`);
  } catch (e) { setCalc(e.message, true); }
};
$("goalsForm").onsubmit = async (e) => {
  e.preventDefault();
  const f = $("goalsForm");
  const goals = Object.fromEntries(METRICS.map((m) => [m.key, { min: f[`${m.key}_min`].value, max: f[`${m.key}_max`].value }]));
  try {
    state.user = await jsonPost("/api/me/settings", { profile: profileFromForm(), goals }, "PUT");
    renderAllDays(); renderTrends(); renderProjection();
    setGoalsStatus("Saved.");
  } catch (err) { setGoalsStatus(`Not saved: ${err.message}`, true); }
};

// ---------- Garmin (Profile page): optional link; with enough days, Calculate uses its measured burn ----------
const setGarminStatus = (msg, err = false) => { $("garminStatus").textContent = msg; $("garminStatus").classList.toggle("error", err); };
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "never");
function renderGarmin() {
  const g = state.user?.garmin ?? { connected: false };
  $("garminConnect").hidden = $("garminHelp").hidden = g.connected;
  $("garminLinked").hidden = !g.connected;
  $("garminState").textContent = !g.connected
    ? "Optional. Link Garmin Connect to calculate ranges from your measured daily burn instead of the hours above."
    : g.activity
      ? `Linked. Last ${g.activity.days} worn days: ${r(g.activity.active_kcal)} active kcal/day (${r(g.activity.total_kcal)} total). Calculate ranges uses this. Last sync ${when(g.last_sync_at)}.`
      : `Linked, but fewer than 7 days with the watch worn in the last 2 weeks, so Calculate still uses your hours. Last sync ${when(g.last_sync_at)}.`;
  if (g.connected && g.last_error) setGarminStatus(`Last sync failed: ${g.last_error}`, true);
}
async function garminCall(path, method, body, busy) {
  setGarminStatus(busy);
  try {
    const res = await jsonPost(path, body ?? {}, method);
    state.user = { ...state.user, garmin: res };
    renderGarmin(); renderProjection();
    setGarminStatus(`Fetched ${res.fetched} day${res.fetched === 1 ? "" : "s"}.`);
  } catch (e) { setGarminStatus(e.message, true); }
}
$("garminLink").onclick = async () => {
  const key = $("garminKey").value.trim();
  if (!key) return setGarminStatus("Paste the key first.", true);
  await garminCall("/api/garmin", "PUT", { api_key: key }, "Checking the key and fetching the last 2 weeks…");
  if (state.user.garmin?.connected) $("garminKey").value = "";
};
$("garminSync").onclick = () => garminCall("/api/garmin/sync", "POST", null, "Syncing…");
$("garminUnlink").onclick = async () => {
  if (!confirm("Unlink Garmin? The key and the fetched days are deleted.")) return;
  try {
    await api("/api/garmin", { method: "DELETE" });
    state.user = { ...state.user, garmin: { connected: false, activity: null } };
    renderGarmin(); renderProjection(); setGarminStatus("Unlinked.");
  } catch (e) { setGarminStatus(e.message, true); }
};

// ---------- Habits (Profile page): short notes every estimate takes into account; saved as soon as they're added or removed ----------
const setHabitStatus = (msg, err = false) => { $("habitStatus").textContent = msg; $("habitStatus").classList.toggle("error", err); };
function renderHabits(habits) {
  $("habitList").innerHTML = habits.map((h) =>
    `<li><span>${escapeHtml(h.text)}</span><button type="button" class="small" data-id="${escapeHtml(h.id)}" aria-label="Remove habit">×</button></li>`).join("");
  for (const b of $("habitList").querySelectorAll("button")) {
    b.onclick = async () => {
      const text = b.previousElementSibling.textContent;
      if (!confirm(`Remove the habit “${text}”?`)) return;
      try { await api(`/api/habits/${encodeURIComponent(b.dataset.id)}`, { method: "DELETE" }); setHabitStatus(""); loadHabits(); }
      catch (e) { setHabitStatus(e.message, true); }
    };
  }
}
async function loadHabits() {
  try { renderHabits((await api("/api/habits")).habits); } catch (e) { setHabitStatus(e.message, true); }
}
async function addHabit() {
  const text = $("habitInput").value.trim();
  if (!text) return $("habitInput").focus();
  $("habitAdd").disabled = true;
  try {
    await jsonPost("/api/habits", { text });
    $("habitInput").value = "";
    setHabitStatus("");
    await loadHabits();
  } catch (e) { setHabitStatus(e.message, true); }
  finally { $("habitAdd").disabled = false; }
}
$("habitAdd").onclick = addHabit;
// Enter adds the habit rather than submitting the profile form around it.
$("habitInput").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); addHabit(); } };

// ---------- Target weight projection (Profile page) ----------
// Day-by-day energy balance: weight changes by (intake − maintenance) / 7700 kg, and maintenance is
// recalculated from the new weight each day, so the curve flattens as it nears the target.
const KCAL_PER_KG = 7700, PROJ_MAX_DAYS = 3 * 365;
let projChart = null;
/** Maintenance kcal/day; mirrors suggestGoals in src/goals.ts (Mifflin-St Jeor × 1.2 + movement: Garmin's measured active kcal, else hours). */
function maintenanceAt(w, p) {
  const resting = 10 * w + 6.25 * p.height_cm - 5 * p.age + (p.sex === "male" ? 5 : -161);
  const measured = state.user?.garmin?.activity?.active_kcal;
  return resting * 1.2 + (measured ?? (9 * w * (p.training_hours_week ?? 0) + 3.5 * w * (p.everyday_hours_week ?? 0)) / 7);
}
/** Daily weights from today at a fixed intake; stops at the target, or levels off, within PROJ_MAX_DAYS. */
function simulateWeight(p, intake) {
  const target = p.target_weight_kg, dir = Math.sign(target - p.weight_kg);
  const pts = [p.weight_kg];
  let w = p.weight_kg, reached = null;
  for (let d = 1; d <= PROJ_MAX_DAYS; d++) {
    const step = (intake - maintenanceAt(w, p)) / KCAL_PER_KG;
    if (Math.sign(step) !== dir || Math.abs(step) < 1e-4) break; // intake has met maintenance: no further progress
    w += step;
    if ((target - w) * dir <= 0) { pts.push(target); reached = d; break; }
    pts.push(w);
  }
  return { pts, reached };
}
function renderProjection() {
  const p = state.user?.profile ?? {}, cal = state.user?.goals?.calories ?? {};
  const card = $("projCard");
  card.hidden = p.target_weight_kg == null || p.weight_kg == null || Math.abs(p.target_weight_kg - p.weight_kg) < 0.1;
  projChart?.destroy(); projChart = null;
  if (card.hidden) return;
  const missing = [p.height_cm == null && "height", p.age == null && "age", !p.sex && "sex", (cal.min == null || cal.max == null) && "a calorie range (low and high)"].filter(Boolean);
  $("projBox").hidden = missing.length > 0;
  if (missing.length) { $("projStat").textContent = `Save ${missing.join(", ")} to see the projection.`; return; }

  const lose = p.target_weight_kg < p.weight_kg, span = cal.max - cal.min;
  const fastKcal = lose ? cal.min : cal.max, slowKcal = lose ? cal.min + 0.25 * span : cal.max - 0.25 * span;
  const fast = simulateWeight(p, fastKcal), slow = simulateWeight(p, slowKcal);
  const days = Math.max(fast.pts.length, slow.pts.length, 2) - 1;
  for (const s of [fast, slow]) while (s.pts.length <= days) s.pts.push(s.pts.at(-1)); // hold the end weight flat to the chart's edge
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const dateAt = (d) => new Date(today.getTime() + d * 864e5).toLocaleDateString(undefined, { month: "short", day: "numeric", year: d > 300 ? "numeric" : undefined });
  const eta = (s, kcal) => `${r(kcal)} kcal/day: ${s.reached ? `~${dateAt(s.reached)} (${s.reached} days)` : "doesn't reach the target"}`;
  $("projStat").textContent = `Fastest at ${eta(fast, fastKcal)} · Slowest at ${eta(slow, slowKcal)}`;

  loadChartJs().then(() => {
    if (state.user?.profile !== p) return; // profile changed while the library loaded
    const css = getComputedStyle(document.documentElement), v = (n) => css.getPropertyValue(n).trim();
    const xy = (pts) => pts.map((y, x) => ({ x, y }));
    const line = (label, pts, color, extra = {}) => ({ label, data: xy(pts), borderColor: color, borderWidth: 2, pointRadius: 0, pointHitRadius: 8, ...extra });
    projChart = new Chart($("projCanvas"), {
      type: "line",
      data: { datasets: [
        line("Fastest", fast.pts, v("--accent")),
        line("Slowest", slow.pts, v("--k"), { fill: 0, backgroundColor: withAlpha(v("--accent"), 0.12) }),
        line("Target", [p.target_weight_kg, p.target_weight_kg], v("--muted"), { data: [{ x: 0, y: p.target_weight_kg }, { x: days, y: p.target_weight_kg }], borderWidth: 1.5, borderDash: [4, 4], pointHitRadius: 0 }),
      ] },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false, parsing: false,
        interaction: { mode: "nearest", axis: "x", intersect: false },
        plugins: {
          legend: { position: "top", align: "end", labels: { boxWidth: 10, boxHeight: 10, color: v("--muted"), font: { size: 11 } } },
          tooltip: { filter: (i) => i.dataset.label !== "Target", callbacks: { title: (items) => dateAt(items[0].parsed.x), label: (c) => `${c.dataset.label}: ${c.parsed.y.toFixed(1)} kg` } },
        },
        scales: {
          x: { type: "linear", min: 0, max: days, grid: { display: false }, ticks: { color: v("--muted"), maxTicksLimit: 6, maxRotation: 0, callback: (d) => dateAt(d) } },
          y: { grid: { color: v("--line") }, border: { display: false }, ticks: { color: v("--muted"), maxTicksLimit: 5, callback: (y) => `${y} kg` } },
        },
      },
    });
  }).catch((e) => { $("projStat").textContent = e.message; });
}

// ---------- Trends ----------
const CHART_JS = "https://cdn.jsdelivr.net/npm/chart.js@4.6.2/dist/chart.umd.min.js";
const CHART_JS_SRI = "sha384-wFIO1nJgUOP2XDesMi2Xqyej8+jLnzOfBrJbdvz7Pp+UI88xOiL08fKFupi2KqR0";
const trends = { days: 30, rows: null, charts: [] };
/** "#rrggbb" plus alpha as rgba(), for canvas fills. */
const withAlpha = (hex, a) => `rgba(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(",")},${a})`;
const LOW = "_low"; // label of the hidden lower edge of the range band

function loadChartJs() {
  if (window.Chart) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const el = Object.assign(document.createElement("script"), { src: CHART_JS, integrity: CHART_JS_SRI, crossOrigin: "anonymous" });
    el.onload = resolve;
    el.onerror = () => reject(new Error("Could not load the chart library (cdn.jsdelivr.net)."));
    document.head.append(el);
  });
}

// Views: feed (default), trends, breakdowns, my foods and profile.
const VIEWS = { feed: "feed", trends: "trends", breakdowns: "explore", myfoods: "myfoods", profile: "profile" }; // view name -> <main> id
let view = "feed";
/** Switches view and records it in history (replacing the current entry with replace); resolves when the view's data has loaded. */
function showView(v, replace = false) {
  view = v;
  for (const [name, id] of Object.entries(VIEWS)) $(id).hidden = name !== v;
  for (const b of document.querySelectorAll(".tabbar [data-view]")) b.setAttribute("aria-pressed", String(b.dataset.view === v));
  pushNav(replace);
  if (v === "trends") return loadTrends();
  if (v === "breakdowns") { explore.key = ""; return loadExplore(); } // refetch on entry so new meals show
  if (v === "myfoods") return loadMyFoods();
  if (v === "profile") return fillProfile();
  if (!feed.today) return initFeed(); // first visit; afterwards the loaded feed is kept
  return loadMore();
}
for (const b of document.querySelectorAll(".tabbar [data-view]")) b.onclick = () => showView(b.dataset.view);

// Swipe left/right on a view to move to the next/previous tab, in tab-bar order.
// Skipped: swipes starting near the screen edges (browser back gesture), on form fields,
// or inside anything that scrolls sideways; mostly-vertical movement stays a scroll.
const VIEW_ORDER = [...document.querySelectorAll(".tabbar [data-view]")].map((b) => b.dataset.view);
const SWIPE_MIN = 60, SWIPE_EDGE = 20, reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
const swipe = { el: null, x: 0, y: 0, dx: 0, axis: "" };
function scrollsSideways(el) {
  for (; el && el !== document.body; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}
function swipeTarget(dx) {
  const i = VIEW_ORDER.indexOf(view) + (dx < 0 ? 1 : -1);
  return VIEW_ORDER[i] ?? null;
}
function endSwipe(commit) {
  const { el, dx, axis } = swipe;
  swipe.el = null;
  if (!el) return;
  el.style.transition = "transform .2s ease";
  el.style.transform = "";
  el.addEventListener("transitionend", () => { el.style.transition = ""; }, { once: true });
  const to = commit && axis === "x" && Math.abs(dx) >= SWIPE_MIN ? swipeTarget(dx) : null;
  if (!to) return;
  showView(to);
  if (reduceMotion.matches) return;
  const next = $(VIEWS[to]);
  next.classList.remove("slide-in-left", "slide-in-right");
  void next.offsetWidth; // restart the animation
  next.classList.add(dx < 0 ? "slide-in-right" : "slide-in-left");
  next.addEventListener("animationend", () => next.classList.remove("slide-in-left", "slide-in-right"), { once: true });
}
document.addEventListener("touchstart", (e) => {
  swipe.el = null;
  if (e.touches.length !== 1) return;
  const t = e.touches[0], main = e.target.closest?.("main");
  if (!main || t.clientX < SWIPE_EDGE || t.clientX > innerWidth - SWIPE_EDGE) return;
  if (e.target.closest("input, select, textarea, [contenteditable]") || scrollsSideways(e.target)) return;
  Object.assign(swipe, { el: main, x: t.clientX, y: t.clientY, dx: 0, axis: "" });
}, { passive: true });
document.addEventListener("touchmove", (e) => {
  if (!swipe.el || e.touches.length !== 1) return endSwipe(false);
  const t = e.touches[0], dx = t.clientX - swipe.x, dy = t.clientY - swipe.y;
  if (!swipe.axis) {
    if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
    swipe.axis = Math.abs(dx) > Math.abs(dy) * 1.5 ? "x" : "y";
  }
  if (swipe.axis !== "x") { swipe.el = null; return; }
  swipe.dx = dx;
  if (reduceMotion.matches) return;
  // Nudge the view with the finger: damped, and weaker when there is no tab that way.
  const pull = Math.sign(dx) * Math.min(Math.abs(dx) * (swipeTarget(dx) ? 0.3 : 0.1), 48);
  swipe.el.style.transition = "";
  swipe.el.style.transform = `translateX(${pull}px)`;
}, { passive: true });
document.addEventListener("touchend", () => endSwipe(true));
document.addEventListener("touchcancel", () => endSwipe(false));
for (const b of document.querySelectorAll(".ranges button")) b.onclick = () => { trends.days = Number(b.dataset.days); pushNav(); loadTrends(); };
const markRange = () => { for (const b of document.querySelectorAll(".ranges button")) b.setAttribute("aria-pressed", String(Number(b.dataset.days) === trends.days)); };

async function loadTrends() {
  markRange();
  const end = addDays(startOfDay(new Date()), 1);
  // 6 extra days so the 7-day average is complete from the first day shown.
  const from = addDays(end, -trends.days - 6);
  $("trendStatus").textContent = "Loading…"; $("trendStatus").classList.remove("error");
  try {
    // The server groups by local date with today's UTC offset; across a DST change a meal near midnight can land on the next day.
    const [rows] = await Promise.all([
      api(`/api/summary?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(end.toISOString())}&tz_offset_min=${-new Date().getTimezoneOffset()}`),
      loadChartJs(),
      loadDayGoals(),
    ]);
    const byDay = new Map(rows.map((x) => [x.day, x]));
    trends.rows = [];
    for (let d = from; d < end; d = addDays(d, 1)) trends.rows.push({ day: ymd(d), date: new Date(d), ...(byDay.get(ymd(d)) ?? {}) });
    $("trendStatus").textContent = "";
    renderTrends();
  } catch (e) {
    $("trendStatus").textContent = e.message; $("trendStatus").classList.add("error");
  }
}

function renderTrends() {
  if (!trends.rows) return;
  for (const c of trends.charts) c.destroy();
  trends.charts = [];
  const css = getComputedStyle(document.documentElement);
  const v = (name) => css.getPropertyValue(name).trim();
  const shown = trends.rows.slice(-trends.days);
  const labels = shown.map((x) => x.date.toLocaleDateString(undefined, { month: "short", day: "numeric" }));
  const box = $("charts");
  box.innerHTML = "";

  for (const m of METRICS) {
    // Value per day, null when nothing (or no value for this nutrient) was logged that day.
    const all = trends.rows.map((x) => (x[m.key] == null ? null : x[m.key]));
    const avg = all.map((_, i) => {
      const win = all.slice(Math.max(0, i - 6), i + 1).filter((x) => x != null);
      return win.length ? win.reduce((a, b) => a + b, 0) / win.length : null;
    }).slice(-trends.days);
    const daily = all.slice(-trends.days);
    const logged = daily.filter((x) => x != null);
    const g = rangeOf(m.key);
    const perDay = shown.map((x) => rangeOf(m.key, x.day)); // differs from g on days with one-day changes
    const adjustedDays = perDay.filter((x) => x.min !== g.min || x.max !== g.max).length;
    const mean = logged.length ? logged.reduce((a, b) => a + b, 0) / logged.length : null;
    const hit = daily.filter((x, i) => x != null && inRange(x, perDay[i])).length;

    const card = document.createElement("section");
    card.className = "card chart-card";
    card.innerHTML = `<h3>${m.label} <span class="muted">(${m.unit})</span></h3>
      <p class="stat">${mean == null ? "Nothing logged in this range" :
        `Avg ${r(mean)} ${m.unit}/day over ${logged.length} logged day${logged.length === 1 ? "" : "s"}` +
        (hasRange(g) ? ` · range ${rangeText(g)}${adjustedDays ? ` (changed on ${adjustedDays} day${adjustedDays === 1 ? "" : "s"})` : ""} · in range on ${hit}` : "")}</p>
      <div class="chart-box"><canvas role="img" aria-label="${m.label} per day for the last ${trends.days} days"></canvas></div>`;
    box.append(card);

    const datasets = [
      { type: "bar", label: "Daily", data: daily, backgroundColor: v(m.color), borderRadius: { topLeft: 4, topRight: 4 }, borderSkipped: false, maxBarThickness: 24, order: 3 },
      { type: "line", label: "7-day avg", data: avg, borderColor: v("--text"), borderWidth: 2, pointRadius: 0, pointHitRadius: 8, tension: 0.3, spanGaps: true, order: 1 },
    ];
    if (g.min != null && g.max != null) {
      // Shaded band: an invisible low line, and the high line filled down to it.
      datasets.push({ type: "line", label: LOW, data: perDay.map((x) => x.min), borderWidth: 0, pointRadius: 0, pointHitRadius: 0, order: 4 });
      datasets.push({ type: "line", label: "Range", data: perDay.map((x) => x.max), borderWidth: 0, pointRadius: 0, pointHitRadius: 0,
        fill: "-1", backgroundColor: withAlpha(v("--text"), 0.12), order: 4 });
    } else if (hasRange(g)) {
      const at = g.min ?? g.max;
      datasets.push({ type: "line", label: g.min != null ? "Minimum" : "Maximum", data: perDay.map((x) => (g.min != null ? x.min : x.max) ?? at), borderColor: v("--muted"), borderWidth: 1.5, borderDash: [4, 4], pointRadius: 0, order: 2 });
    }
    trends.charts.push(new Chart(card.querySelector("canvas"), {
      data: { labels, datasets },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { position: "top", align: "end", labels: { boxWidth: 10, boxHeight: 10, color: v("--muted"), font: { size: 11 }, sort: (a, b) => a.datasetIndex - b.datasetIndex, filter: (i) => i.text !== LOW } },
          tooltip: {
            filter: (i) => i.dataset.label !== LOW,
            callbacks: { label: (c) => c.dataset.label === "Range" ? `Range: ${rangeText(perDay[c.dataIndex])} ${m.unit}` : `${c.dataset.label}: ${r(c.parsed.y)} ${m.unit}` },
          },
        },
        scales: {
          x: { grid: { display: false }, ticks: { color: v("--muted"), maxTicksLimit: 7, maxRotation: 0 } },
          y: { beginAtZero: true, grid: { color: v("--line") }, border: { display: false }, ticks: { color: v("--muted"), maxTicksLimit: 5 } },
        },
      },
    }));
  }

  const cell = (x, k) => (x[k] == null ? "–" : r(x[k]));
  $("trendTable").innerHTML = `<thead><tr><th>Day</th>${METRICS.map((m) => `<th>${m.label}<small>${m.unit}</small></th>`).join("")}</tr></thead>
    <tbody>${[...shown].reverse().map((x) => `<tr><td>${x.day}</td>${METRICS.map((m) => `<td>${cell(x, m.key)}</td>`).join("")}</tr>`).join("")}</tbody>`;
}
// Chart colors come from CSS variables, so redraw when the system theme flips.
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { renderTrends(); if (view === "breakdowns") renderExplore(); if (view === "profile") renderProjection(); });

const fmt = (n) => (n == null ? "–" : r(n).toLocaleString());

// ---------- Breakdowns (#breakdowns): filter, group and aggregate meals in the browser ----------
// The server sends every meal and item in the date range; everything else (filters, grouping, sum/avg) happens here.
const SLOTS = [["breakfast", "Breakfast"], ["lunch", "Lunch"], ["afternoon", "Afternoon"], ["dinner", "Dinner"], ["late", "Late night"]];
const slotOf = (d) => { const h = d.getHours(); return h >= 5 && h < 11 ? "breakfast" : h >= 11 && h < 15 ? "lunch" : h >= 15 && h < 17 ? "afternoon" : h >= 17 && h < 22 ? "dinner" : "late"; };
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const wdOf = (d) => (d.getDay() + 6) % 7; // Monday = 0
const X_FILTERS = [{ key: "category", label: "Category" }, { key: "food", label: "Food" }, { key: "slot", label: "Time of day" }, { key: "weekday", label: "Weekday" }];
// Validated categorical order (styles.css); groups past the 7th fold into "Other".
const SERIES = ["--k", "--p", "--c", "--f", "--fi", "--ca", "--vk"];
const X_DEFAULT = { range: "30d", from: "", to: "", metric: "calories", agg: "sum", time: "day", group: "none", chart: "bar", filters: { category: [], food: [], slot: [], weekday: [] } };
const xs = (() => {
  try { const s = JSON.parse(localStorage.getItem("explore") || "{}"); return { ...X_DEFAULT, ...s, filters: { ...X_DEFAULT.filters, ...(s.filters ?? {}) } }; }
  catch { return structuredClone(X_DEFAULT); }
})();
const explore = { data: null, key: "", seq: 0, chart: null, tab: "category", draft: null };
/** Persists Breakdowns settings and records them in history. */
const saveX = () => { localStorage.setItem("explore", JSON.stringify(xs)); pushNav(); };

function xBounds() {
  const today = startOfDay(new Date()), end = addDays(today, 1), y = today.getFullYear(), mo = today.getMonth();
  switch (xs.range) {
    case "today": return [today, end];
    case "7d": return [addDays(end, -7), end];
    case "90d": return [addDays(end, -90), end];
    case "month": return [new Date(y, mo, 1), end];
    case "lastmonth": return [new Date(y, mo - 1, 1), new Date(y, mo, 1)];
    case "ytd": return [new Date(y, 0, 1), end];
    case "12m": return [new Date(y, mo - 11, 1), end];
    case "all": return [new Date(2000, 0, 1), end];
    case "custom": {
      let a = xs.from ? fromYmd(xs.from) : addDays(end, -30), b = xs.to ? addDays(fromYmd(xs.to), 1) : end;
      if (b <= a) [a, b] = [addDays(b, -1), addDays(a, 1)];
      return [a, b];
    }
    default: return [addDays(end, -30), end];
  }
}
const fmtYmd = (s) => s ? fromYmd(s).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "";
const rangeName = () => xs.range === "custom" ? `${fmtYmd(xs.from) || "…"} – ${fmtYmd(xs.to) || "today"}`
  : document.querySelector(`#xRangeMenu [data-range="${xs.range}"]`)?.textContent ?? "";

async function loadExplore() {
  syncXControls();
  const [from, to] = xBounds();
  const key = `${from.toISOString()}|${to.toISOString()}`;
  if (explore.key !== key) {
    const seq = ++explore.seq;
    $("xStatus").textContent = "Loading…"; $("xStatus").classList.remove("error");
    let d;
    try { [d] = await Promise.all([api(`/api/explore?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`), loadChartJs()]); }
    catch (e) { if (seq === explore.seq) { $("xStatus").textContent = e.message; $("xStatus").classList.add("error"); } return; }
    if (seq !== explore.seq) return;
    $("xStatus").textContent = "";
    explore.data = prepExplore(d, from, to);
    explore.key = key;
  }
  renderExplore();
}

function prepExplore(d, from, to) {
  const catLabel = new Map([...d.categories.map((c) => [c.slug, c.label]), ["uncategorized", "Uncategorized"]]);
  const catOrder = [...d.categories.map((c) => c.slug), "uncategorized"];
  const meals = d.meals.map((m) => {
    const at = new Date(m.eaten_at);
    // Meals without items count as one uncategorized item carrying the meal totals.
    const raw = m.items.length ? m.items : [{ name: m.title || "meal", ...Object.fromEntries(NUMERIC.map((k) => [k, m[k]])) }];
    const items = raw.map((it) => ({ ...it, food: it.food || String(it.name ?? "").trim().toLowerCase() || "unknown", category: it.category || "uncategorized" }));
    return { ...m, at, day: ymd(at), slot: slotOf(at), weekday: wdOf(at), items };
  });
  // "All time" starts at the first meal rather than the year 2000.
  const start = xs.range === "all" && meals.length ? startOfDay(meals[0].at) : from;
  return { meals, catLabel, catOrder, from: start, to };
}

const X_TIME = {
  day: { key: (d) => ymd(d), start: (d) => startOfDay(d), next: (d) => addDays(d, 1), label: (d) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) },
  week: { key: (d) => ymd(addDays(startOfDay(d), -wdOf(d))), start: (d) => addDays(startOfDay(d), -wdOf(d)), next: (d) => addDays(d, 7), label: (d) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) },
  month: { key: (d) => ymd(d).slice(0, 7), start: (d) => new Date(d.getFullYear(), d.getMonth(), 1), next: (d) => new Date(d.getFullYear(), d.getMonth() + 1, 1), label: (d) => d.toLocaleDateString(undefined, { month: "short", year: "2-digit" }) },
  total: { key: () => "all", start: (d) => d, next: () => null, label: () => "Total" },
};

function groupInfo(g, data) {
  switch (g) {
    case "category": return { of: (r) => r.item.category, label: (k) => data.catLabel.get(k) ?? k };
    case "food": return { of: (r) => r.item.food, label: (k) => k };
    case "slot": return { of: (r) => r.meal.slot, label: (k) => Object.fromEntries(SLOTS)[k], order: SLOTS.map((s) => s[0]) };
    case "weekday": return { of: (r) => String(r.meal.weekday), label: (k) => WEEKDAYS[k], order: WEEKDAYS.map((_, i) => String(i)) };
    default: return { of: () => "all", label: () => METRICS.find((m) => m.key === xs.metric).label };
  }
}

function xCompute() {
  const data = explore.data, f = xs.filters, metric = xs.metric;
  const sets = Object.fromEntries(Object.keys(f).map((k) => [k, f[k].length ? new Set(f[k].map(String)) : null]));
  // Item-level grouping or filters work from items; otherwise from meal totals (which include hand edits that items don't).
  const itemLevel = xs.group === "category" || xs.group === "food" || sets.category || sets.food;
  const dayOk = (m) => !sets.weekday || sets.weekday.has(String(m.weekday));
  const T = X_TIME[xs.time];

  // Avg / day divides by days with anything logged in the bucket (respecting the weekday filter only).
  // Grouped by weekday, each weekday divides by its own logged days (an average Monday, not Mondays' share of every day).
  const days = new Map(), allDays = new Set(), wdDays = new Map();
  for (const m of data.meals) if (dayOk(m)) {
    const b = T.key(m.at), wd = String(m.weekday);
    if (!days.has(b)) days.set(b, new Set());
    if (!wdDays.has(wd)) wdDays.set(wd, new Set());
    days.get(b).add(m.day); allDays.add(m.day); wdDays.get(wd).add(m.day);
  }

  const recs = []; let missing = 0, considered = 0;
  for (const m of data.meals) {
    if (!dayOk(m) || (sets.slot && !sets.slot.has(m.slot))) continue;
    if (itemLevel) {
      for (const it of m.items) {
        if ((sets.category && !sets.category.has(it.category)) || (sets.food && !sets.food.has(it.food))) continue;
        considered++;
        if (it[metric] == null) { missing++; continue; }
        recs.push({ meal: m, item: it, v: Number(it[metric]) });
      }
    } else {
      considered++;
      if (m[metric] == null) { missing++; continue; }
      recs.push({ meal: m, v: Number(m[metric]) });
    }
  }

  const G = groupInfo(xs.group, data);
  const groups = new Map(); // key -> { key, sum, byBucket: Map, meals: Set, mealsBy: Map<bucket, Set>, n }
  for (const r of recs) {
    const k = G.of(r), b = T.key(r.meal.at);
    let g = groups.get(k);
    if (!g) groups.set(k, g = { key: k, label: G.label(k), sum: 0, byBucket: new Map(), meals: new Set(), mealsBy: new Map(), n: 0 });
    g.sum += r.v; g.n++; g.meals.add(r.meal.id);
    g.byBucket.set(b, (g.byBucket.get(b) ?? 0) + r.v);
    if (!g.mealsBy.has(b)) g.mealsBy.set(b, new Set());
    g.mealsBy.get(b).add(r.meal.id);
  }

  const buckets = [];
  for (let d = T.start(data.from); d && d < data.to; d = T.next(d)) buckets.push({ key: T.key(d), label: T.label(d), date: d });
  // Avg / meal divides by the meals that contain the group (in the bucket, when given): pass `meals`, a meal-id set or a list of groups.
  const mealCount = (gs, b) => { const s = new Set(); for (const g of gs) for (const id of (b === undefined ? g.meals : g.mealsBy.get(b) ?? [])) s.add(id); return s.size; };
  const per = (sum, b, gs = []) => {
    const n = xs.agg === "avg" ? (b === undefined ? allDays.size : days.get(b)?.size ?? 0) : xs.agg === "meal" ? mealCount(gs, b) : 1;
    return n ? sum / n : null;
  };

  const value = (g) => xs.group === "weekday" && xs.agg === "avg" ? g.sum / (wdDays.get(g.key)?.size || 1) : per(g.sum, undefined, [g]);
  let list = [...groups.values()].map((g) => ({ ...g, value: value(g) }));
  // Largest first, by the value shown (time of day and weekday too; their colors still follow G.order).
  const rankOf = (g) => g.value ?? 0;
  list.sort((a, b) => rankOf(b) - rankOf(a));
  const grand = list.reduce((s, g) => s + g.sum, 0);
  for (const g of list) g.share = grand ? (g.sum / grand) * 100 : null;
  // Color follows the entity for fixed dimensions (time of day, weekday); by rank for open-ended ones.
  const byRank = !G.order;
  const ranked = byRank ? list : [...list].sort((a, b) => rankOf(b) - rankOf(a));
  const top = new Set(ranked.slice(0, ranked.length > SERIES.length ? SERIES.length - 1 : SERIES.length).map((g) => g.key));
  list.forEach((g) => {
    if (xs.group === "none") g.color = METRICS.find((m) => m.key === metric).color;
    else if (!top.has(g.key)) g.color = null;
    else g.color = byRank ? SERIES[ranked.indexOf(g)] : SERIES[G.order.indexOf(g.key) % SERIES.length];
  });
  return { list, buckets, per, grand, total: per(grand, undefined, list), days: allDays.size, missing, considered, recs: recs.length, itemLevel };
}

function renderExplore() {
  if (!explore.data) return;
  const c = xCompute();
  const m = METRICS.find((x) => x.key === xs.metric), unit = m.unit, avg = xs.agg === "avg", perMeal = xs.agg === "meal";
  const per = avg ? " / day" : perMeal ? " / meal" : "";
  const css = getComputedStyle(document.documentElement), v = (n) => css.getPropertyValue(n).trim();
  const meals = new Set(c.list.flatMap((g) => [...g.meals])).size;

  $("xHeadline").textContent = c.total == null ? "Nothing logged" : `${fmt(c.total)} ${unit}${per}`;
  $("xSub").textContent = c.total == null ? "" :
    ` ${m.label.toLowerCase()} · ${avg ? `avg over ${c.days} logged day${c.days === 1 ? "" : "s"}` : perMeal ? "avg per meal" : `total over ${c.days} logged day${c.days === 1 ? "" : "s"}`} · ${meals} meal${meals === 1 ? "" : "s"}`;

  // Chart: hidden for Total (the breakdown below is the chart) and when there's nothing to plot.
  // Grouped by weekday, the weekdays are the x axis (one bar or point each) and the Time setting doesn't apply.
  explore.chart?.destroy(); explore.chart = null;
  const wdAxis = xs.group === "weekday";
  const showChart = (wdAxis || xs.time !== "total") && c.list.length > 0;
  $("xChartBox").hidden = !showChart;
  if (showChart) {
    const shown = c.list.filter((g) => g.color);
    const rest = c.list.filter((g) => !g.color);
    const byWd = new Map(c.list.map((g) => [g.key, g]));
    const labels = wdAxis ? WEEKDAYS : c.buckets.map((b) => b.label);
    const series = wdAxis ? [{ label: m.label, color: v(m.color), colors: WEEKDAYS.map((_, i) => v(byWd.get(String(i))?.color ?? m.color)), data: WEEKDAYS.map((_, i) => byWd.get(String(i))?.value ?? null) }] : shown.map((g) => ({ label: g.label, color: v(g.color), data: c.buckets.map((b) => g.byBucket.has(b.key) ? c.per(g.byBucket.get(b.key), b.key, [g]) : (xs.chart === "line" && !perMeal ? (c.per(0, b.key) ?? null) : null)) }));
    if (!wdAxis && rest.length) series.push({ label: `Other (${rest.length})`, color: v("--muted"), data: c.buckets.map((b) => { const s = rest.reduce((a, g) => a + (g.byBucket.get(b.key) ?? 0), 0); return s ? c.per(s, b.key, rest) : null; }) });
    const stacked = xs.chart === "bar" && series.length > 1, line = xs.chart === "line";
    const datasets = series.map((s, i) => line
      ? { type: "line", label: s.label, data: s.data, borderColor: s.color, backgroundColor: s.color, borderWidth: 2, pointRadius: labels.length > 40 ? 0 : 3, pointHitRadius: 8, tension: 0.25, spanGaps: true }
      : { type: "bar", label: s.label, data: s.data, backgroundColor: s.colors ?? s.color, borderColor: v("--card"), borderWidth: stacked ? { top: 2 } : 0,
          borderRadius: i === series.length - 1 || !stacked ? { topLeft: 4, topRight: 4 } : 0, borderSkipped: false, maxBarThickness: 28 });
    // Goal range lines only where the number is a whole day's intake: ungrouped, unfiltered by item or time of day, per day.
    const g = rangeOf(xs.metric);
    if (xs.group === "none" && !c.itemLevel && !xs.filters.slot.length && (avg || (xs.agg === "sum" && xs.time === "day")) && hasRange(g)) {
      for (const [lab, at] of [["Min", g.min], ["Max", g.max]]) if (at != null)
        datasets.push({ type: "line", label: `Goal ${lab.toLowerCase()}`, data: labels.map(() => at), borderColor: v("--muted"), borderWidth: 1.5, borderDash: [4, 4], pointRadius: 0, pointHitRadius: 0 });
    }
    $("xCanvas").setAttribute("aria-label", `${m.label} ${avg ? "average per day" : perMeal ? "average per meal" : "total"} by ${wdAxis ? "weekday" : `${xs.time}${xs.group === "none" ? "" : `, grouped by ${xs.group}`}`}`);
    explore.chart = new Chart($("xCanvas"), {
      data: { labels, datasets },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: datasets.length > 1, position: "top", align: "start", labels: { boxWidth: 10, boxHeight: 10, color: v("--muted"), font: { size: 11 } } },
          tooltip: {
            filter: (i) => i.parsed.y != null && !(stacked && i.parsed.y === 0),
            callbacks: {
              label: (t) => `${t.dataset.label}: ${fmt(t.parsed.y)} ${unit}`,
              footer: (items) => stacked && items.length > 1 ? `Total: ${fmt(items.filter((i) => !i.dataset.label.startsWith("Goal")).reduce((s, i) => s + (i.parsed.y ?? 0), 0))} ${unit}` : "",
            },
          },
        },
        scales: {
          x: { stacked, grid: { display: false }, ticks: { color: v("--muted"), maxTicksLimit: 7, maxRotation: 0 } },
          y: { stacked, beginAtZero: true, grid: { color: v("--line") }, border: { display: false }, ticks: { color: v("--muted"), maxTicksLimit: 5 } },
        },
      },
    });
  }

  // Breakdown: one row per group (tap to drill in), or per time bucket when ungrouped.
  let rows, hidden = 0;
  if (xs.group === "none") {
    $("xTableTitle").textContent = xs.time === "total" ? "" : `By ${xs.time}`;
    const g = c.list[0];
    rows = xs.time === "total" ? [] : [...c.buckets].reverse().filter((b) => g?.byBucket.has(b.key)).map((b) => ({ label: b.label, sub: "", value: c.per(g.byBucket.get(b.key), b.key, [g]), color: m.color }));
  } else {
    const dim = { category: "categories", food: "foods", slot: "times of day", weekday: "weekdays" }[xs.group];
    // Groups that round to 0 are noise: leave them out of the list.
    const kept = c.list.filter((g) => g.value != null && g.value >= 0.5);
    hidden = c.list.length - kept.length;
    $("xTableTitle").textContent = `${kept.length} ${dim}`;
    rows = kept.slice(0, 100).map((g) => ({
      key: g.key, label: g.label, color: g.color ?? "--muted", value: g.value, share: g.share,
      sub: `${c.itemLevel ? `${g.n}× in ` : ""}${g.meals.size} meal${g.meals.size === 1 ? "" : "s"}`,
    }));
  }
  const max = Math.max(...rows.map((x) => x.value ?? 0)) || 1;
  $("xRows").innerHTML = rows.length === 0 ? (xs.time === "total" && xs.group === "none" ? "" : `<p class="muted" style="grid-column:1/-1">Nothing matches.</p>`) : rows.map((x) => `
    <div class="name" title="${escapeHtml(x.label)}">${x.key != null ? `<button type="button" class="link" data-key="${escapeHtml(x.key)}">${escapeHtml(x.label)}</button>` : escapeHtml(x.label)}${x.sub ? `<small>${escapeHtml(x.sub)}</small>` : ""}</div>
    <div class="track"><div class="fill" style="width:${((x.value ?? 0) / max) * 100}%;background:var(${x.color})"></div></div>
    <div class="val">${fmt(x.value)} ${unit}${per} <small>${x.share == null ? "" : `${Math.round(x.share)}%`}</small></div>`).join("");
  const what = c.itemLevel ? "items" : "meals";
  $("xNote").textContent = [
    c.missing ? `${c.missing} of ${c.considered} ${what} have no ${m.label.toLowerCase()} value and aren't counted.` : "",
    c.list.length - hidden > 100 ? `Showing the top 100 of ${c.list.length - hidden}.` : "",
    hidden ? `${hidden} under 0.5 ${unit} not shown.` : "",
  ].filter(Boolean).join(" ");
}

// Drill down: tapping a group filters to it and moves to the next finer grouping.
$("xRows").onclick = (e) => {
  const b = e.target.closest("button[data-key]");
  if (!b) return;
  const g = xs.group;
  xs.filters[g] = [b.dataset.key];
  xs.group = g === "category" ? "food" : "none";
  if (xs.time === "total" && xs.group === "none") xs.time = "day";
  saveX(); syncXControls(); renderExplore();
};

// Avg / meal doesn't mean much per time of day or weekday: it's not offered there, and falls back to Sum.
const mealAggOk = () => xs.group !== "slot" && xs.group !== "weekday";
const fixAgg = () => { if (xs.agg === "meal" && !mealAggOk()) xs.agg = "sum"; };

function syncXControls() {
  $("xRangeLabel").textContent = rangeName();
  for (const b of document.querySelectorAll("#xRangeMenu [data-range]")) b.setAttribute("aria-pressed", String(b.dataset.range === xs.range));
  $("xMetric").value = xs.metric;
  for (const seg of document.querySelectorAll("#explore .seg[data-x]"))
    for (const b of seg.querySelectorAll("button")) b.setAttribute("aria-pressed", String(xs[seg.dataset.x] === b.dataset.v));
  document.querySelector('#explore .seg[data-x="agg"] [data-v="meal"]').disabled = !mealAggOk();
  $("xChartCtl").hidden = xs.time === "total" && xs.group !== "weekday";
  document.querySelector('#explore .seg[data-x="time"]').closest(".x-ctl").hidden = xs.group === "weekday";
  const n = Object.values(xs.filters).filter((a) => a.length).length;
  $("xFiltersBtn").textContent = n ? `Filters (${n})` : "Filters";
  $("xChips").innerHTML = X_FILTERS.filter((f) => xs.filters[f.key].length).map((f) => {
    const vals = xs.filters[f.key].map((k) => optionLabel(f.key, k));
    return `<span class="chip">${f.label}: ${escapeHtml(vals.length > 2 ? `${vals.length} selected` : vals.join(", "))}<button type="button" data-clear="${f.key}" aria-label="Remove ${f.label} filter">×</button></span>`;
  }).join("");
}
const optionLabel = (key, k) => key === "category" ? explore.data?.catLabel.get(k) ?? k : key === "slot" ? Object.fromEntries(SLOTS)[k] : key === "weekday" ? WEEKDAYS[k] : k;

$("xMetric").innerHTML = METRICS.map((m) => `<option value="${m.key}">${m.label}</option>`).join("");
$("xMetric").onchange = () => { xs.metric = $("xMetric").value; saveX(); renderExplore(); };
// Range menu: presets on the left, a custom from/to on the right.
function setRangeMenu(open) {
  $("xRangeMenu").hidden = !open;
  $("xRangeBtn").setAttribute("aria-expanded", String(open));
  if (open) {
    // Seed the custom fields with the current range so it's easy to adjust.
    const [a, b] = xBounds(), today = ymd(new Date());
    $("xFrom").value = ymd(a); $("xTo").value = ymd(addDays(b, -1));
    $("xFrom").max = $("xTo").max = today;
  }
}
$("xRangeBtn").onclick = () => setRangeMenu($("xRangeMenu").hidden);
$("xRangeMenu").querySelector(".x-presets").onclick = (e) => {
  const b = e.target.closest("button[data-range]");
  if (!b) return;
  xs.range = b.dataset.range; saveX(); setRangeMenu(false); loadExplore();
};
$("xCustom").onsubmit = (e) => {
  e.preventDefault();
  let a = $("xFrom").value, b = $("xTo").value;
  if (a > b) [a, b] = [b, a];
  Object.assign(xs, { range: "custom", from: a, to: b }); saveX(); setRangeMenu(false); loadExplore();
};
document.addEventListener("click", (e) => { if (!$("xRangeMenu").hidden && !e.target.closest(".x-range")) setRangeMenu(false); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("xRangeMenu").hidden) { setRangeMenu(false); $("xRangeBtn").focus(); } });
for (const seg of document.querySelectorAll("#explore .seg[data-x]"))
  for (const b of seg.querySelectorAll("button")) b.onclick = () => { xs[seg.dataset.x] = b.dataset.v; fixAgg(); saveX(); syncXControls(); renderExplore(); };
$("xChips").onclick = (e) => { const k = e.target.dataset?.clear; if (k) { xs.filters[k] = []; saveX(); syncXControls(); renderExplore(); } };

// Filters dialog: filter types on the left, a searchable checklist on the right. Changes apply on "Apply".
function filterOptions(key) {
  const d = explore.data;
  if (key === "slot") return SLOTS.map(([k, label]) => ({ k, label }));
  if (key === "weekday") return WEEKDAYS.map((label, i) => ({ k: String(i), label }));
  const counts = new Map();
  for (const m of d?.meals ?? []) for (const it of m.items) counts.set(it[key], (counts.get(it[key]) ?? 0) + 1);
  for (const k of explore.draft[key]) if (!counts.has(k)) counts.set(k, 0);
  const keys = [...counts.keys()];
  if (key === "category") keys.sort((a, b) => d.catOrder.indexOf(a) - d.catOrder.indexOf(b));
  else keys.sort((a, b) => counts.get(b) - counts.get(a) || a.localeCompare(b));
  return keys.map((k) => ({ k, label: optionLabel(key, k), n: counts.get(k) }));
}
function renderFilterDialog() {
  const tab = explore.tab, draft = explore.draft;
  $("xFilterTabs").innerHTML = X_FILTERS.map((f) => `<button type="button" data-tab="${f.key}" aria-pressed="${f.key === tab}">${f.label}${draft[f.key].length ? ` <b>${draft[f.key].length}</b>` : ""}</button>`).join("");
  const q = $("xFilterSearch").value.trim().toLowerCase();
  const sel = new Set(draft[tab]);
  const opts = filterOptions(tab).filter((o) => !q || o.label.toLowerCase().includes(q));
  explore.visible = opts.map((o) => o.k);
  $("xFilterList").innerHTML = opts.length === 0 ? `<p class="muted">No matches.</p>` : opts.slice(0, 300).map((o) =>
    `<label><input type="checkbox" value="${escapeHtml(o.k)}" ${sel.has(o.k) ? "checked" : ""} /> <span>${escapeHtml(o.label)}</span>${o.n != null ? `<small class="muted">${o.n}</small>` : ""}</label>`).join("");
}
$("xFiltersBtn").onclick = () => {
  explore.draft = structuredClone(xs.filters);
  $("xFilterSearch").value = "";
  renderFilterDialog();
  openDialog($("xFilters"));
};
$("xFilterTabs").onclick = (e) => { const b = e.target.closest("button[data-tab]"); if (b) { explore.tab = b.dataset.tab; $("xFilterSearch").value = ""; renderFilterDialog(); } };
$("xFilterSearch").oninput = renderFilterDialog;
$("xFilterList").onchange = (e) => {
  const k = e.target.value, arr = explore.draft[explore.tab];
  explore.draft[explore.tab] = e.target.checked ? [...arr, k] : arr.filter((x) => x !== k);
  renderFilterDialog();
};
$("xSelAll").onclick = () => { explore.draft[explore.tab] = [...new Set([...explore.draft[explore.tab], ...explore.visible])]; renderFilterDialog(); };
$("xSelNone").onclick = () => { const vis = new Set(explore.visible); explore.draft[explore.tab] = explore.draft[explore.tab].filter((k) => !vis.has(k)); renderFilterDialog(); };
$("xClearAll").onclick = () => { for (const k of Object.keys(explore.draft)) explore.draft[k] = []; renderFilterDialog(); };
$("xFilters").onclose = () => {
  if ($("xFilters").returnValue !== "apply") return;
  xs.filters = explore.draft; saveX(); syncXControls(); renderExplore();
};

// ---------- My foods: the user's library of exact per-unit values ----------
const myFoods = { foods: null, categories: [], id: null, onSaved: null };
const r1 = (n) => Math.round((n ?? 0) * 10) / 10;
const setMf = (msg, err = false) => { $("mfStatus").textContent = msg; $("mfStatus").classList.toggle("error", err); };
const setMfForm = (msg, err = false) => { $("mfFormStatus").textContent = msg; $("mfFormStatus").classList.toggle("error", err); };

async function loadMyFoods() {
  try { Object.assign(myFoods, await api("/api/my-foods")); setMf(""); renderMyFoods(); }
  catch (e) { setMf(e.message, true); }
}

function renderMyFoods() {
  const ul = $("mfList");
  ul.replaceChildren();
  if (!myFoods.foods.length) { ul.innerHTML = `<li class="muted">No foods yet. Add one, or tap ＋ next to an item in a logged meal.</li>`; return; }
  for (const f of myFoods.foods) {
    const li = document.createElement("li");
    li.innerHTML = `<button type="button"><span class="mf-name">${escapeHtml(f.name)}<small>${escapeHtml(f.unit)} · P ${r1(f.protein_g)} · C ${r1(f.carbs_g)} · F ${r1(f.fat_g)}${f.aliases ? ` · also ${escapeHtml(f.aliases)}` : ""}</small></span><span class="mf-kcal">${r(f.calories)} kcal</span></button>`;
    li.firstElementChild.onclick = () => openMyFood(f, { id: f.id });
    ul.append(li);
  }
}

/** Opens the editor for a library entry (id given) or a new one prefilled from `f`. */
async function openMyFood(f, { id = null, hint = "", onSaved = null } = {}) {
  if (!myFoods.foods) await loadMyFoods();
  Object.assign(myFoods, { id, onSaved });
  const form = $("mfForm");
  form.category.innerHTML = myFoods.categories.map((c) => `<option value="${escapeHtml(c.slug)}">${escapeHtml(c.label)}</option>`).join("");
  for (const k of ["name", "unit", "aliases", "food", "category"]) form.elements.namedItem(k).value = f?.[k] ?? ""; // namedItem: form.name is the form's own name
  if (!form.category.value) form.category.value = "other";
  for (const k of NUMERIC) form[k].value = f?.[k] == null ? "" : r1(f[k]);
  $("mfDesc").value = ""; mfTray.clear();
  $("mfTitle").textContent = id ? "Edit food" : "Add food";
  $("mfDelete").hidden = !id;
  setMfForm(hint);
  openDialog($("mfDialog"));
}

$("mfAdd").onclick = () => openMyFood(null);

// Photos and/or a description (plus the name, if typed) -> Claude's draft of the entry, filled into the form for review. Nothing is saved yet.
const mfTray = photoTray($("mfPhotoInput"), $("mfThumbs"), (n, msg) => {
  $("mfPhotoHint").textContent = n ? "📷 Add another photo" : "📷 Photo of the food, package or label";
  if (msg) setMfForm(msg, true);
});
$("mfFillBtn").onclick = async () => {
  const form = $("mfForm"), name = form.elements.namedItem("name").value.trim(), description = $("mfDesc").value.trim();
  if (!mfTray.count && !name && !description) { setMfForm("Add a photo, a name or a description first.", true); return; }
  const fd = new FormData();
  mfTray.appendTo(fd);
  if (name) fd.append("name", name);
  if (description) fd.append("description", description);
  $("mfFillBtn").disabled = true; setMfForm("Asking Claude… this takes a few seconds.");
  try {
    const d = await api("/api/my-foods/estimate", { method: "POST", body: fd });
    for (const k of ["name", "unit", "aliases", "food", "category"]) if (d[k] != null) form.elements.namedItem(k).value = d[k];
    for (const k of NUMERIC) form[k].value = r1(d[k]);
    setMfForm(`${d.notes ? d.notes + " " : ""}Check the numbers, then Save.`);
  } catch (err) { setMfForm(err.message, true); }
  finally { $("mfFillBtn").disabled = false; }
};
$("mfForm").onsubmit = async (e) => {
  if (e.submitter?.value !== "save") return;
  e.preventDefault();
  const body = Object.fromEntries(new FormData($("mfForm")));
  try {
    const saved = myFoods.id ? await jsonPost(`/api/my-foods/${myFoods.id}`, body, "PUT") : await jsonPost("/api/my-foods", body);
    $("mfDialog").close();
    myFoods.onSaved?.(saved);
    await loadMyFoods();
  } catch (err) { setMfForm(err.message, true); }
};
$("mfDelete").onclick = async () => {
  if (!confirm(`Delete “${$("mfForm").elements.namedItem("name").value}” from My foods? Logged meals keep their numbers.`)) return;
  try { await api(`/api/my-foods/${myFoods.id}`, { method: "DELETE" }); $("mfDialog").close(); await loadMyFoods(); }
  catch (err) { setMfForm(err.message, true); }
};

// ---------- Item editor: hand edits of one item in a meal ----------
// An item is a number of portions of a portion size (grams, millilitres or units): "2 × 150 g", "200 ml", "0.5 × 1 unit". The portion shown in the meal is made from them.
// Changing the number of portions scales every number from the last value it had (estimated or typed); the portion size and unit only describe a portion.
// Typing a number sets that number; it also unlinks a My foods item, since the numbers no longer come from the library.
const itemEd = { meal: null, index: -1, item: null, base: {}, unit: "units", count: 1, typed: false, resized: false, orig: null };
const MEASURE = /^(g|grams?|kg|mg|ml|l|liters?|litres?|oz|ounces?|lbs?|pounds?|cups?|tbsp|tsp|tablespoons?|teaspoons?)\b/i;
const parsePortion = (p) => { const m = String(p ?? "").match(/^\s*(\d+(?:\.\d+)?)\s*(.*)$/); return m ? { n: Number(m[1]), rest: m[2].trim() } : null; };
/** Measured units the editor offers, with the words that mean them and their factor to the base unit. */
const MEASURES = { g: [[/^(g|grams?)$/i, 1], [/^kg$/i, 1000]], ml: [[/^(ml|millilit(?:er|re)s?)$/i, 1], [/^(l|lit(?:er|re)s?)$/i, 1000]] };
const isMeasured = (unit) => Object.hasOwn(MEASURES, unit);
/** Amount and unit ("g" or "ml") of a portion such as "150 g", "0.2 kg", "200 ml" or "1.5 l"; null for anything else. */
const measureIn = (p) => {
  const pp = parsePortion(p);
  if (!pp) return null;
  for (const [unit, words] of Object.entries(MEASURES)) for (const [re, k] of words) if (re.test(pp.rest)) return { size: pp.n * k, unit };
  return null;
};
/** The amount of a portion in `unit` ("g" or "ml"); null when it's in another unit. */
const amountIn = (p, unit) => { const m = measureIn(p); return m && m.unit === unit ? m.size : null; };
const r2 = (n) => Math.round(n * 100) / 100;
const sizeText = (size, unit) => (isMeasured(unit) ? `${size} ${unit}` : `${size} unit${size === 1 ? "" : "s"}`);
const portionText = (count, size, unit) => (count === 1 ? "" : `${count} × `) + sizeText(size, unit);
const COUNT_STEP = 0.25;
const setItemStatus = (msg, err = false) => { $("itemStatus").textContent = msg; $("itemStatus").classList.toggle("error", err); };
const itemSize = () => Number($("itemForm").size.value);
const itemCount = () => Number($("itemForm").count.value);
const itemTotal = () => itemSize() * itemCount();

/** Portion size, unit and count an item opens with: from its portion text ("2 × 150 g", "150 g", "2 slices") or its My foods link. */
function startPortion(i) {
  const lib = i.my_food_id && myFoods.foods?.find((f) => f.id === i.my_food_id);
  if (lib) {
    const m = measureIn(lib.unit);
    return m ? { ...m, count: i.my_food_units } : { size: 1, unit: "units", count: i.my_food_units };
  }
  const m = String(i.portion ?? "").match(/^\s*(\d+(?:\.\d+)?)\s*[×x]\s*(.*)$/);
  const count = m ? Number(m[1]) : 1, rest = m ? m[2] : i.portion;
  const measured = measureIn(rest);
  if (measured) return { size: r2(measured.size), unit: measured.unit, count };
  const pp = parsePortion(rest);
  if (pp && /^units?$/i.test(pp.rest)) return { size: pp.n, unit: "units", count };
  return { size: 1, unit: "units", count: r2(count * (pp?.n ?? 1)) }; // "2 slices", "1.5 cup": portions of one
}

/** What one My foods unit is by default: one portion in grams or ml, the library unit, or a piece of the original portion ("2 slices" -> "1 slice"). */
function defaultMyFoodUnit() {
  const i = itemEd.item, lib = i.my_food_id && myFoods.foods?.find((f) => f.id === i.my_food_id);
  if (isMeasured(itemEd.unit)) return `${itemSize() > 0 ? itemSize() : 100} ${itemEd.unit}`;
  if (lib && !measureIn(lib.unit)) return lib.unit;
  const pp = parsePortion(i.portion);
  if (pp && pp.rest && !MEASURE.test(pp.rest) && !/^(units?|[×x])/i.test(pp.rest)) return `1 ${pp.n === 1 ? pp.rest : pp.rest.replace(/^(\S+?)s\b/, "$1")}`;
  return "1 serving";
}

/** How many My foods units this item is when saved: grams (ml) / unit grams (ml), or units. Another unit for a measured item is one portion. */
function saveUnits() {
  if (!isMeasured(itemEd.unit)) return itemTotal();
  const a = amountIn($("itemForm").my_food_unit.value, itemEd.unit);
  return a ? itemTotal() / a : itemCount();
}

/** How many units of its linked My foods entry the item still is, or null when the portion size changed (the link can't follow). */
function libUnits() {
  const o = itemEd.orig;
  return itemEd.resized ? null : (o.units * itemCount()) / o.count;
}

function syncItemSave() {
  const form = $("itemForm");
  const existing = myFoods.foods?.find((f) => f.name.toLowerCase() === form.elements.namedItem("name").value.trim().toLowerCase());
  $("itemSaveLabel").textContent = existing ? `Also update “${existing.name}” in My foods` : "Also save to My foods";
  $("itemSaveBox").hidden = !form.save_my_food.checked;
  if (!form.save_my_food.checked) return;
  const units = saveUnits() || 1;
  const per = (k) => (form[k].value === "" ? 0 : Number(form[k].value) / units);
  $("itemPerUnit").textContent = `Per unit: ${r(per("calories"))} kcal · P ${r1(per("protein_g"))} · C ${r1(per("carbs_g"))} · F ${r1(per("fat_g"))}` +
    (units === 1 ? "" : ` (this item is ${r1(units)} units)`);
}

async function openItem(meal, index) {
  const i = meal.items[index], form = $("itemForm");
  if (!myFoods.foods) await loadMyFoods(); // for the library unit and the "update" label
  const { size, unit, count } = startPortion(i);
  Object.assign(itemEd, { meal, index, item: i, unit, count, typed: false, resized: false, base: {}, orig: { count, units: i.my_food_units } });
  form.elements.namedItem("name").value = i.name;
  form.size.value = size;
  form.unit.value = unit;
  form.count.value = count;
  for (const k of NUMERIC) { form[k].value = i[k] == null ? "" : r1(i[k]); itemEd.base[k] = { v: i[k] ?? null, a: count }; }
  form.save_my_food.checked = false;
  form.my_food_unit.value = defaultMyFoodUnit();
  setItemStatus("");
  syncItemSave();
  openDialog($("itemDialog"));
}

/** Applies a new number of portions: scales the numbers. */
function applyCount() {
  const form = $("itemForm"), c = itemCount();
  if (!(c > 0)) return;
  for (const k of NUMERIC) { const b = itemEd.base[k]; if (b.v != null) form[k].value = r1((b.v * c) / b.a); }
  itemEd.count = c;
  syncItemSave();
}

$("itemForm").count.oninput = applyCount;
$("itemForm").size.oninput = () => {
  itemEd.resized = true;
  if (isMeasured(itemEd.unit)) $("itemForm").my_food_unit.value = defaultMyFoodUnit();
  syncItemSave();
};
const stepCount = (dir) => {
  const form = $("itemForm"), c = itemCount() || 1;
  const next = r2((dir > 0 ? Math.floor(c / COUNT_STEP + 1e-9) + 1 : Math.ceil(c / COUNT_STEP - 1e-9) - 1) * COUNT_STEP);
  if (!(next > 0)) return;
  form.count.value = next;
  applyCount();
};
$("itemLess").onclick = () => stepCount(-1);
$("itemMore").onclick = () => stepCount(1);
$("itemForm").unit.onchange = () => {
  const form = $("itemForm");
  itemEd.unit = form.unit.value;
  itemEd.resized = true;
  form.my_food_unit.value = defaultMyFoodUnit();
  form.size.select();
  syncItemSave();
};
for (const k of NUMERIC) {
  $("itemForm")[k].oninput = () => {
    const v = $("itemForm")[k].value;
    itemEd.base[k] = { v: v === "" ? null : Number(v), a: itemCount() || itemEd.count };
    itemEd.typed = true;
    syncItemSave();
  };
}
$("itemForm").elements.namedItem("name").oninput = syncItemSave;
$("itemForm").my_food_unit.oninput = syncItemSave;
$("itemForm").save_my_food.onchange = syncItemSave;

$("itemForm").onsubmit = async (e) => {
  if (e.submitter?.value !== "save") return;
  e.preventDefault();
  const form = $("itemForm"), save = form.save_my_food.checked;
  const keep = !save && itemEd.item.my_food_id && !itemEd.typed && libUnits();
  const body = {
    name: form.elements.namedItem("name").value, portion: portionText(itemCount(), itemSize(), itemEd.unit),
    library: save ? "save" : keep ? "keep" : "drop", units: save ? saveUnits() : keep || itemTotal(),
    ...Object.fromEntries(NUMERIC.map((k) => [k, form[k].value === "" ? null : Number(form[k].value)])),
  };
  if (save) body.my_food_unit = form.my_food_unit.value;
  try {
    const { my_food, ...updated } = await jsonPost(`/api/meals/${itemEd.meal.id}/items/${itemEd.index}`, body, "PUT");
    $("itemDialog").close();
    if (my_food) myFoods.foods = null; // reload the library next time it's needed
    replaceMeal(updated, true, my_food ? `Saved. “${my_food.name}” is in My foods: ${my_food.unit} = ${r(my_food.calories)} kcal.` : "Saved.");
  } catch (err) { setItemStatus(err.message, true); }
};

function escapeHtml(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

// Boot: the spinning icon (#loader) stays up until the first view has its data.
(async () => {
  try {
    state.user = await api("/api/me");
    const v = location.hash.slice(1);
    await showView(Object.hasOwn(VIEWS, v) ? v : "feed", true);
  } catch (e) { $("days").innerHTML = `<p class="card status error">${escapeHtml(e.message)}</p>`; }
  finally {
    $("loader").classList.add("done");
    setTimeout(() => $("loader").remove(), 400);
  }
})();
