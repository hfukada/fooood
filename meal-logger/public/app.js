// Meal Log front end: plain ES modules, no build step.
const $ = (id) => document.getElementById(id);
const state = { day: startOfDay(new Date()), user: null, meals: [], photo: null };

function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
const r = (n) => Math.round(n ?? 0);

async function api(path, opts = {}) {
  const res = await fetch(path, { credentials: "same-origin", ...opts });
  if (res.status === 204) return null;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

// ---------- Day navigation ----------
function dayLabel(d) {
  const today = startOfDay(new Date());
  const diff = Math.round((d - today) / 86400000);
  if (diff === 0) return "Today";
  if (diff === -1) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}
$("prevDay").onclick = () => { state.day = addDays(state.day, -1); load(); };
$("nextDay").onclick = () => { state.day = addDays(state.day, 1); load(); };
$("dayLabel").onclick = () => { state.day = startOfDay(new Date()); load(); };

async function load() {
  $("dayLabel").textContent = dayLabel(state.day);
  $("nextDay").disabled = state.day >= startOfDay(new Date());
  const from = state.day.toISOString();
  const to = addDays(state.day, 1).toISOString();
  try {
    state.meals = await api(`/api/meals?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  } catch (e) {
    $("meals").innerHTML = `<p class="card status error">${escapeHtml(e.message)}</p>`;
    return;
  }
  render();
}

// ---------- Summary ----------
function renderSummary() {
  const t = state.meals.reduce((a, m) => ({
    calories: a.calories + (m.calories || 0), protein_g: a.protein_g + (m.protein_g || 0),
    carbs_g: a.carbs_g + (m.carbs_g || 0), fat_g: a.fat_g + (m.fat_g || 0), fiber_g: a.fiber_g + (m.fiber_g || 0),
  }), { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0, fiber_g: 0 });
  const u = state.user || {};
  const bar = (label, cls, val, goal, unit) => {
    const pct = goal ? Math.min(100, (val / goal) * 100) : 0;
    const over = goal && val > goal ? " over" : "";
    return `<div class="bar"><span>${label}</span><div class="track"><div class="fill ${cls}${over}" style="width:${goal ? pct : 0}%"></div></div>
      <span>${r(val)}${goal ? ` / ${r(goal)}` : ""} ${unit}</span></div>`;
  };
  const left = u.calorie_goal ? `<span class="muted">${r(u.calorie_goal - t.calories) >= 0 ? `${r(u.calorie_goal - t.calories)} left` : `${r(t.calories - u.calorie_goal)} over`}</span>` : "";
  $("summary").innerHTML = `
    <div class="kcal"><b>${r(t.calories)}</b><span>kcal</span> ${left}</div>
    <div class="bars">
      ${u.calorie_goal ? bar("Calories", "k", t.calories, u.calorie_goal, "") : ""}
      ${bar("Protein", "p", t.protein_g, u.protein_goal_g, "g")}
      ${bar("Carbs", "c", t.carbs_g, u.carbs_goal_g, "g")}
      ${bar("Fat", "f", t.fat_g, u.fat_goal_g, "g")}
    </div>
    <p class="muted" style="margin:8px 0 0;font-size:.85rem">${state.meals.length} meal${state.meals.length === 1 ? "" : "s"} · fiber ${r(t.fiber_g)} g${u.calorie_goal ? "" : ' · <a href="#" id="setGoals">set goals</a>'}</p>`;
  const sg = $("setGoals"); if (sg) sg.onclick = (e) => { e.preventDefault(); openGoals(); };
}

// ---------- Meal list ----------
function render() {
  renderSummary();
  const list = $("meals");
  list.innerHTML = "";
  if (state.meals.length === 0) { list.innerHTML = `<p class="empty-day">No meals logged ${dayLabel(state.day) === "Today" ? "yet today" : "this day"}.</p>`; return; }
  for (const m of [...state.meals].reverse()) list.append(mealCard(m));
}

function mealCard(m) {
  const el = $("mealTpl").content.firstElementChild.cloneNode(true);
  const thumb = el.querySelector(".thumb");
  if (m.photo_url) thumb.src = m.photo_url;
  else { const ph = document.createElement("div"); ph.className = "thumb empty"; ph.textContent = "📝"; thumb.replaceWith(ph); }
  el.querySelector(".meal-title").textContent = m.title || "Meal";
  const time = new Date(m.eaten_at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  el.querySelector(".meal-sub").innerHTML =
    `${time} · P ${r(m.protein_g)} · C ${r(m.carbs_g)} · F ${r(m.fat_g)}` +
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
  for (const k of ["title", "calories", "protein_g", "carbs_g", "fat_g", "fiber_g"]) edit[k].value = m[k] ?? "";
  edit.onsubmit = async (e) => {
    e.preventDefault();
    const payload = { title: edit.title.value };
    for (const k of ["calories", "protein_g", "carbs_g", "fat_g", "fiber_g"]) if (String(m[k] ?? "") !== edit[k].value) payload[k] = edit[k].value === "" ? null : Number(edit[k].value);
    try { replaceMeal(await api(`/api/meals/${m.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }), true, "Saved."); }
    catch (err) { setStatus(err.message, true); }
  };

  el.querySelector(".delete").onclick = async () => {
    if (!confirm(`Delete “${m.title || "this meal"}”?`)) return;
    try { await api(`/api/meals/${m.id}`, { method: "DELETE" }); state.meals = state.meals.filter((x) => x.id !== m.id); render(); }
    catch (err) { setStatus(err.message, true); }
  };
  el.dataset.id = m.id;
  return el;
}

function replaceMeal(updated, open, msg) {
  state.meals = state.meals.map((x) => (x.id === updated.id ? updated : x));
  render();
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
  else if (state.day < startOfDay(new Date())) {
    // Logging on a past day without a time: put it at noon of that day.
    const noon = new Date(state.day); noon.setHours(12); fd.append("eaten_at", noon.toISOString());
  }
  $("logBtn").disabled = true; setLog("Estimating with Claude… this takes a few seconds.");
  try {
    const meal = await api("/api/meals", { method: "POST", body: fd });
    resetForm();
    setLog(`Logged ${meal.title}: ${r(meal.calories)} kcal.${meal.notes ? " " + meal.notes : ""}`);
    const d = startOfDay(new Date(meal.eaten_at));
    if (+d !== +state.day) state.day = d;
    await load();
  } catch (err) { setLog(err.message, true); }
  finally { $("logBtn").disabled = false; }
};
function setLog(msg, err = false) { $("logStatus").textContent = msg; $("logStatus").classList.toggle("error", err); }
function resetForm() {
  state.photo = null; $("photoInput").value = ""; $("noteInput").value = ""; $("eatenAt").value = "";
  $("photoPreview").hidden = true; $("photoHint").hidden = false;
}

// ---------- Goals ----------
function openGoals() {
  const f = $("goalsForm"), u = state.user || {};
  for (const k of ["calorie_goal", "protein_goal_g", "carbs_goal_g", "fat_goal_g"]) f[k].value = u[k] ?? "";
  $("whoami").textContent = u.email ? `Signed in as ${u.email}` : "";
  $("goalsDialog").showModal();
}
$("openGoals").onclick = openGoals;
$("goalsDialog").addEventListener("close", async () => {
  if ($("goalsDialog").returnValue !== "save") return;
  const f = $("goalsForm"); const body = {};
  for (const k of ["calorie_goal", "protein_goal_g", "carbs_goal_g", "fat_goal_g"]) body[k] = f[k].value;
  try { state.user = await api("/api/me/goals", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); renderSummary(); }
  catch (e) { alert(e.message); }
});

function escapeHtml(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

(async () => {
  try { state.user = await api("/api/me"); }
  catch (e) { $("summary").innerHTML = `<p class="status error">${escapeHtml(e.message)}</p>`; return; }
  load();
})();
