// Meal Log front end: plain ES modules, no build step.
const $ = (id) => document.getElementById(id);
const state = { user: null, meals: [], photo: null }; // meals: every meal loaded into the feed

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
/** The user's {min, max} range for a nutrient; either may be null. */
const rangeOf = (key) => ({ min: null, max: null, ...(state.user?.goals?.[key] ?? {}) });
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
const feed = { today: null, from: null, oldest: null, loading: false, done: false, gen: 0, label: "" };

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
  Object.assign(feed, { today: startOfDay(new Date()), loading: false, done: false });
  feed.from = addDays(feed.today, 1); // nothing loaded yet
  state.meals = [];
  $("days").innerHTML = "";
  let first;
  try { first = await api(`/api/meals?from=1970-01-01T00:00:00.000Z&to=${encodeURIComponent(feed.from.toISOString())}&limit=1`); }
  catch (e) { $("days").innerHTML = `<p class="card status error">${escapeHtml(e.message)}</p>`; return; }
  if (gen !== feed.gen) return;
  feed.oldest = first[0] ? startOfDay(new Date(first[0].eaten_at)) : null;
  renderDay(feed.today);
  syncHeader();
  await loadMore();
}

/** Fetches the next CHUNK_DAYS older days; keeps going while the bottom of the feed is on screen (skips runs of empty days). */
async function loadMore() {
  if (feed.loading || feed.done) return;
  const gen = feed.gen;
  feed.loading = true;
  const more = $("more");
  more.disabled = true; more.textContent = "Loading…";
  try {
    do {
      const to = feed.from, from = addDays(to, -CHUNK_DAYS);
      const meals = await api(`/api/meals?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`);
      if (gen !== feed.gen) return;
      state.meals.push(...meals);
      feed.from = from;
      for (let d = addDays(to, -1); d >= from; d = addDays(d, -1)) renderDay(d);
      feed.done = !feed.oldest || feed.from <= feed.oldest;
    } while (!feed.done && nearBottom());
    more.textContent = feed.done ? (feed.oldest ? "That's everything." : "") : "Load older meals";
  } catch (e) {
    if (gen === feed.gen) more.textContent = `${e.message} · tap to retry`;
  } finally {
    if (gen === feed.gen) { feed.loading = false; more.disabled = feed.done; }
  }
}
const nearBottom = () => view === "feed" && $("more").getBoundingClientRect().top < innerHeight + 600;
$("more").onclick = loadMore;
new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) loadMore(); }, { rootMargin: "600px" }).observe($("more"));

/** (Re)draws one day's section: summary plus its meals. Past days with no meals get no section. */
function renderDay(d) {
  const key = ymd(d);
  const meals = state.meals.filter((m) => mealDay(m) === key).sort((a, b) => b.eaten_at.localeCompare(a.eaten_at));
  const isToday = key === ymd(feed.today);
  let sec = document.querySelector(`#days .day[data-day="${key}"]`);
  if (!meals.length && !isToday) { sec?.remove(); return; }
  const open = sec ? sec.querySelector("details.summary")?.open : isToday;
  if (!sec) {
    sec = Object.assign(document.createElement("section"), { className: "day" });
    sec.dataset.day = key;
    // Keep sections in descending date order.
    const after = [...$("days").children].find((x) => x.dataset.day < key);
    $("days").insertBefore(sec, after ?? null);
  }
  sec.innerHTML = `<h2 class="day-head">${dayLabel(d)}</h2>`;
  sec.append(summaryCard(meals, open));
  if (!meals.length) sec.insertAdjacentHTML("beforeend", `<p class="empty-day">No meals logged yet today.</p>`);
  for (const m of meals) sec.append(mealCard(m));
}
const renderAllDays = () => { for (const s of [...document.querySelectorAll("#days .day")]) renderDay(fromYmd(s.dataset.day)); };

// The header names the day whose section is under it.
function syncHeader() {
  if (view !== "feed") return;
  const line = document.querySelector(".top").getBoundingClientRect().bottom + 1;
  let cur = null;
  for (const s of document.querySelectorAll("#days .day")) { if (s.getBoundingClientRect().top <= line) cur = s; else break; }
  const label = cur ? dayLabel(fromYmd(cur.dataset.day)) : "Today";
  if (label !== feed.label) $("dayLabel").textContent = feed.label = label;
}
let syncQueued = false;
addEventListener("scroll", () => {
  if (syncQueued) return;
  syncQueued = true;
  requestAnimationFrame(() => { syncQueued = false; syncHeader(); });
}, { passive: true });
$("dayLabel").onclick = () => { if (view === "feed") scrollTo({ top: 0, behavior: "smooth" }); else showView("feed"); };
// Rebuild after midnight when the app comes back to the foreground.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && view === "feed" && feed.today && +startOfDay(new Date()) !== +feed.today) initFeed();
});

// ---------- Day summary ----------
function summaryCard(meals, open) {
  const t = Object.fromEntries(METRICS.map(({ key }) => [key, meals.reduce((a, m) => a + (m[key] || 0), 0)]));
  // Meals logged before calcium/vitamin K were tracked have no value until backfilled.
  const missingMicros = meals.filter((m) => m.calcium_mg == null).length;
  const bar = (m) => {
    const val = t[m.key], g = rangeOf(m.key);
    if (!hasRange(g)) {
      return `<div class="bar"><span>${m.short ?? m.label}</span><div class="track"></div><span>${r(val)} ${m.unit}</span></div>`;
    }
    // Axis: a bit past the high end (or the low end when there is no high), or the value if it is beyond that.
    const scale = Math.max(g.max ?? g.min * 1.25, val) || 1;
    const pct = (x) => `${Math.min(100, (x / scale) * 100)}%`;
    const bandFrom = g.min ?? 0, bandTo = g.max ?? scale;
    return `<div class="bar"><span>${m.short ?? m.label}</span><div class="track">
        <div class="band" style="left:${pct(bandFrom)};width:calc(${pct(bandTo)} - ${pct(bandFrom)})"></div>
        ${g.min != null ? `<div class="tick" style="left:${pct(g.min)}"></div>` : ""}${g.max != null ? `<div class="tick" style="left:${pct(g.max)}"></div>` : ""}
        <div class="fill ${m.color.slice(2)}${g.max != null && val > g.max ? " over" : ""}" style="width:${pct(val)}"></div></div>
      <span>${r(val)} / ${rangeText(g)} ${m.unit}</span></div>`;
  };
  const kg = rangeOf("calories");
  const kcalNote = !hasRange(kg) ? "" : kg.min != null && t.calories < kg.min ? `${r(kg.min - t.calories)} to range` : kg.max != null && t.calories > kg.max ? `${r(t.calories - kg.max)} over` : "in range";
  const anyGoals = METRICS.some((m) => hasRange(rangeOf(m.key)));
  const el = Object.assign(document.createElement("details"), { className: "card summary", open: !!open });
  el.innerHTML = `
    <summary class="kcal"><b>${r(t.calories)}</b><span>kcal</span> ${kcalNote ? `<span class="muted">${kcalNote}</span>` : ""}
      <span class="muted count">${meals.length} meal${meals.length === 1 ? "" : "s"}</span></summary>
    <div class="bars">${METRICS.map(bar).join("")}</div>
    ${missingMicros || !anyGoals ? `<p class="muted" style="margin:8px 0 0;font-size:.85rem">${missingMicros ? `calcium/vitamin K missing for ${missingMicros}` : ""}${missingMicros && !anyGoals ? " · " : ""}${anyGoals ? "" : '<a href="#" class="set-goals">set goals</a>'}</p>` : ""}`;
  const sg = el.querySelector(".set-goals"); if (sg) sg.onclick = (e) => { e.preventDefault(); openGoals(); };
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

  const tbody = el.querySelector("tbody");
  for (const i of m.items || []) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${escapeHtml(i.name)}<small>${escapeHtml(i.portion || "")}</small></td><td>${r(i.calories)}</td><td>${r(i.protein_g)}</td><td>${r(i.carbs_g)}</td><td>${r(i.fat_g)}</td>`;
    tbody.append(tr);
  }
  if (!m.items?.length) el.querySelector(".items").hidden = true;

  const body = el.querySelector(".meal-body");
  el.querySelector(".meal-head").onclick = () => { body.hidden = !body.hidden; };
  const status = el.querySelector(".meal-status");
  const setStatus = (msg, err = false) => { status.textContent = msg; status.classList.toggle("error", err); };

  const revise = el.querySelector(".revise");
  revise.onsubmit = async (e) => {
    e.preventDefault();
    const correction = revise.correction.value.trim();
    if (!correction) return;
    const btn = revise.querySelector("button"); btn.disabled = true; setStatus("Asking Claude to revise…");
    try {
      const updated = await api(`/api/meals/${m.id}/revise`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ correction }) });
      replaceMeal(updated, true, updated.notes);
    } catch (err) { setStatus(err.message, true); btn.disabled = false; }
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
  return el;
}

function replaceMeal(updated, open, msg) {
  const before = state.meals.find((x) => x.id === updated.id);
  state.meals = state.meals.map((x) => (x.id === updated.id ? updated : x));
  for (const day of new Set([before && mealDay(before), mealDay(updated)])) if (day) renderDay(fromYmd(day));
  if (open) {
    const card = document.querySelector(`.meal[data-id="${updated.id}"]`);
    if (card) { card.querySelector(".meal-body").hidden = false; if (msg) card.querySelector(".meal-status").textContent = msg; }
  }
}

// ---------- Logging ----------
// Resize in the browser so uploads are fast and stay well under Claude's 5 MB image limit.
async function resizeImage(file, maxSide = 1568, quality = 0.85) {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => null);
  if (!bitmap) return file; // e.g. HEIC on browsers that can't decode it; server will reject non-JPEG/PNG/WebP/GIF
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((res) => canvas.toBlob((b) => res(b || file), "image/jpeg", quality));
}

$("photoInput").onchange = async () => {
  const f = $("photoInput").files[0];
  if (!f) return;
  state.photo = await resizeImage(f);
  const prev = $("photoPreview");
  prev.src = URL.createObjectURL(state.photo); prev.hidden = false;
  $("photoHint").hidden = true;
};

$("logForm").onsubmit = async (e) => {
  e.preventDefault();
  const note = $("noteInput").value.trim();
  if (!state.photo && !note) { setLog("Add a photo or a note first.", true); return; }
  const fd = new FormData();
  if (state.photo) fd.append("photo", state.photo, "meal.jpg");
  if (note) fd.append("note", note);
  const when = $("eatenAt").value;
  if (when) fd.append("eaten_at", new Date(when).toISOString());
  $("logBtn").disabled = true; setLog("Estimating with Claude… this takes a few seconds.");
  try {
    const meal = await api("/api/meals", { method: "POST", body: fd });
    resetForm();
    setLog(`Logged ${meal.title}: ${r(meal.calories)} kcal.${meal.notes ? " " + meal.notes : ""}`);
    // Show it now if its day is already loaded; older days pick it up when scrolled to.
    if (feed.from && new Date(meal.eaten_at) >= feed.from) {
      state.meals.push({ ...meal, notes: undefined });
      renderDay(startOfDay(new Date(meal.eaten_at)));
    }
  } catch (err) { setLog(err.message, true); }
  finally { $("logBtn").disabled = false; }
};
function setLog(msg, err = false) { $("logStatus").textContent = msg; $("logStatus").classList.toggle("error", err); }
function resetForm() {
  state.photo = null; $("photoInput").value = ""; $("noteInput").value = ""; $("eatenAt").value = "";
  $("photoPreview").hidden = true; $("photoHint").hidden = false;
}

// ---------- Settings: profile and goal ranges ----------
const PROFILE = ["weight_kg", "height_cm", "age", "sex", "training_hours_week", "target_weight_kg"];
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

function openGoals() {
  const f = $("goalsForm"), u = state.user || {};
  for (const k of PROFILE) f[k].value = u.profile?.[k] ?? "";
  setGoalInputs(u.goals ?? {});
  setCalc("Fill in weight, height, age and sex, then Calculate. You can change any number before saving.");
  $("whoami").textContent = u.email ? `Signed in as ${u.email}` : "";
  $("goalsDialog").showModal();
}
$("openGoals").onclick = openGoals;
$("calcGoals").onclick = async () => {
  try {
    const s = await jsonPost("/api/goals/suggest", profileFromForm());
    setGoalInputs(s.goals, s.basis);
    setCalc(`Maintenance is about ${s.maintenance_kcal} kcal/day. Adjust any number, then Save.`);
  } catch (e) { setCalc(e.message, true); }
};
$("goalsDialog").addEventListener("close", async () => {
  if ($("goalsDialog").returnValue !== "save") return;
  const f = $("goalsForm");
  const goals = Object.fromEntries(METRICS.map((m) => [m.key, { min: f[`${m.key}_min`].value, max: f[`${m.key}_max`].value }]));
  try { state.user = await jsonPost("/api/me/settings", { profile: profileFromForm(), goals }, "PUT"); renderAllDays(); renderTrends(); }
  catch (e) { alert(`Settings not saved: ${e.message}`); }
});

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

// Views: feed (default), trends and foods. The 7/30/90-day range is shared by trends and foods.
const VIEWS = { feed: "feed", trends: "trends", foods: "foods" };
let view = "feed";
function showView(v) {
  view = v;
  for (const [name, id] of Object.entries(VIEWS)) $(id).hidden = name !== v;
  for (const b of document.querySelectorAll(".views button")) b.setAttribute("aria-pressed", String(b.dataset.view === v));
  history.replaceState(null, "", v === "feed" ? location.pathname : `#${v}`);
  if (v === "trends") loadTrends(); else if (v === "foods") loadFoods();
  else if (!feed.today) initFeed(); // first visit; afterwards the loaded feed is kept
  else { feed.label = ""; syncHeader(); if (!feed.loading) loadMore(); }
}
for (const b of document.querySelectorAll(".views button")) b.onclick = () => showView(b.dataset.view);
for (const b of document.querySelectorAll(".ranges button")) b.onclick = () => { trends.days = Number(b.dataset.days); showView(view); };
const markRange = () => { for (const b of document.querySelectorAll(".ranges button")) b.setAttribute("aria-pressed", String(Number(b.dataset.days) === trends.days)); };

async function loadTrends() {
  $("dayLabel").textContent = `Last ${trends.days} days`;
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
    const mean = logged.length ? logged.reduce((a, b) => a + b, 0) / logged.length : null;
    const hit = logged.filter((x) => inRange(x, g)).length;

    const card = document.createElement("section");
    card.className = "card chart-card";
    card.innerHTML = `<h3>${m.label} <span class="muted">(${m.unit})</span></h3>
      <p class="stat">${mean == null ? "Nothing logged in this range" :
        `Avg ${r(mean)} ${m.unit}/day over ${logged.length} logged day${logged.length === 1 ? "" : "s"}` +
        (hasRange(g) ? ` · range ${rangeText(g)} · in range on ${hit}` : "")}</p>
      <div class="chart-box"><canvas role="img" aria-label="${m.label} per day for the last ${trends.days} days"></canvas></div>`;
    box.append(card);

    const datasets = [
      { type: "bar", label: "Daily", data: daily, backgroundColor: v(m.color), borderRadius: { topLeft: 4, topRight: 4 }, borderSkipped: false, maxBarThickness: 24, order: 3 },
      { type: "line", label: "7-day avg", data: avg, borderColor: v("--text"), borderWidth: 2, pointRadius: 0, pointHitRadius: 8, tension: 0.3, spanGaps: true, order: 1 },
    ];
    if (g.min != null && g.max != null) {
      // Shaded band: an invisible low line, and the high line filled down to it.
      datasets.push({ type: "line", label: LOW, data: daily.map(() => g.min), borderWidth: 0, pointRadius: 0, pointHitRadius: 0, order: 4 });
      datasets.push({ type: "line", label: "Range", data: daily.map(() => g.max), borderWidth: 0, pointRadius: 0, pointHitRadius: 0,
        fill: "-1", backgroundColor: withAlpha(v("--text"), 0.12), order: 4 });
    } else if (hasRange(g)) {
      const at = g.min ?? g.max;
      datasets.push({ type: "line", label: g.min != null ? "Minimum" : "Maximum", data: daily.map(() => at), borderColor: v("--muted"), borderWidth: 1.5, borderDash: [4, 4], pointRadius: 0, order: 2 });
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
            callbacks: { label: (c) => c.dataset.label === "Range" ? `Range: ${rangeText(g)} ${m.unit}` : `${c.dataset.label}: ${r(c.parsed.y)} ${m.unit}` },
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
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", renderTrends);

// ---------- Foods: top contributors per nutrient ----------
const foods = { group: "food", seq: 0 };
$("foodNutrient").innerHTML = METRICS.map((m) => `<option value="${m.key}">${m.label}</option>`).join("");
$("foodNutrient").onchange = () => loadFoods();
for (const b of document.querySelectorAll(".seg button")) b.onclick = () => {
  foods.group = b.dataset.group;
  for (const x of document.querySelectorAll(".seg button")) x.setAttribute("aria-pressed", String(x === b));
  loadFoods();
};
let searchTimer;
$("foodSearch").oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadFoods, 300); };
const fmt = (n) => (n == null ? "–" : r(n).toLocaleString());

async function loadFoods() {
  $("dayLabel").textContent = `Last ${trends.days} days`;
  markRange();
  const m = METRICS.find((x) => x.key === $("foodNutrient").value);
  const search = $("foodSearch").value.trim();
  const end = addDays(startOfDay(new Date()), 1), from = addDays(end, -trends.days);
  const qs = new URLSearchParams({ from: from.toISOString(), to: end.toISOString(), nutrient: m.key, group: foods.group, search, limit: "15" });
  const seq = ++foods.seq; // drop replies that arrive after a newer request
  $("foodStatus").textContent = "Loading…"; $("foodStatus").classList.remove("error");
  let d;
  try { d = await api(`/api/foods?${qs}`); }
  catch (e) { if (seq === foods.seq) { $("foodStatus").textContent = e.message; $("foodStatus").classList.add("error"); } return; }
  if (seq !== foods.seq) return;
  $("foodStatus").textContent = "";
  const unit = m.unit, of = `${m.label.toLowerCase()}`;

  const match = $("foodMatch");
  match.hidden = !d.matched;
  if (d.matched) {
    match.innerHTML = d.matched.items === 0 ? `Nothing matching “${escapeHtml(search)}” in the last ${trends.days} days.` :
      `<b>${fmt(d.matched.value)} ${unit}</b> from “${escapeHtml(search)}” · ${d.matched.share ?? "–"}% of ${of}
       <div class="muted">${d.matched.items} item${d.matched.items === 1 ? "" : "s"} in ${d.matched.meals} meal${d.matched.meals === 1 ? "" : "s"} over ${trends.days} days · about ${fmt(d.matched.value / trends.days)} ${unit}/day</div>`;
  }
  $("foodTitle").textContent = `${search ? "Matching" : "Top"} ${foods.group === "food" ? "foods" : "categories"} for ${of}` +
    (d.total != null ? ` (total ${fmt(d.total)} ${unit})` : "");
  const max = Math.max(...d.rows.map((x) => x.value ?? 0)) || 1;
  $("foodRows").innerHTML = d.rows.length === 0 ? `<p class="muted" style="grid-column:1/-1">Nothing logged in this range.</p>` : d.rows.map((x) => `
    <div class="name" title="${escapeHtml(x.label)}">${escapeHtml(x.label)}<small>${foods.group === "food" ? `${escapeHtml(x.category_label)} · ` : ""}${x.items}× in ${x.meals} meal${x.meals === 1 ? "" : "s"}</small></div>
    <div class="track"><div class="fill ${m.color.slice(2)}" style="width:${((x.value ?? 0) / max) * 100}%"></div></div>
    <div class="val">${fmt(x.value)} ${unit} <small>${x.share == null ? "" : `${x.share}%`}</small></div>`).join("");
  $("foodNote").textContent = d.missing ? `${d.missing} of ${d.items} items were logged before per-item ${of} and are not counted.` : "";
}

function escapeHtml(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

(async () => {
  try { state.user = await api("/api/me"); }
  catch (e) { $("days").innerHTML = `<p class="card status error">${escapeHtml(e.message)}</p>`; return; }
  const v = location.hash.slice(1);
  showView(Object.hasOwn(VIEWS, v) ? v : "feed");
})();
