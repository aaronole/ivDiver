// Shared by ivDiver and metaDiver: data sources, the analysis worker, league toggle, search box.
(function () {
"use strict";

// Where PvPoke's files come from, tried in order. Each must have the same layout as
// PvPoke's repo "src" folder (js/..., data/...). To use your own copy, put those files in a
// "pvpoke" folder in this repo and it is used automatically if GitHub can't be reached.
const DATA_BASES = [
    "https://raw.githubusercontent.com/pvpoke/pvpoke/master/src",
    "./pvpoke",
];

const LEAGUES = { 1500: "Great League", 2500: "Ultra League" };

function getLeague() {
    try { const v = parseInt(localStorage.getItem("ivdiver_league"), 10); if (LEAGUES[v]) return v; } catch (e) {}
    return 1500;
}
function setLeague(l) { try { localStorage.setItem("ivdiver_league", String(l)); } catch (e) {} }

// ---- analysis engine: one worker per league, reused until "re-run with latest data" ----
const engines = new Map();

function absoluteBases() {
    return (window.PVPOKE_BASES || DATA_BASES).map((b) => new URL(b, location.href).href.replace(/\/$/, ""));
}

function getEngine(league, fresh) {
    if (fresh && engines.has(league)) { engines.get(league).worker.terminate(); engines.delete(league); }
    if (engines.has(league)) return engines.get(league);

    const worker = new Worker("worker.js");
    const eng = { worker, handler: null, catalog: null, ready: null };

    worker.onmessage = (ev) => { if (eng.handler) eng.handler(ev.data); };
    worker.onerror = (ev) => { if (eng.handler) eng.handler({ type: "error", message: ev.message || "Worker failed" }); };

    eng.ready = new Promise((resolve, reject) => {
        eng.handler = (m) => {
            if (m.type === "ready") { eng.catalog = m.catalog; eng.base = m.base; resolve(eng); }
            else if (m.type === "error") reject(new Error(m.message));
        };
        worker.postMessage({ cmd: "init", league, bases: absoluteBases() });
    });
    eng.ready.catch(() => { engines.delete(league); });
    engines.set(league, eng);
    return eng;
}

// Runs one command in the worker; resolves with its "done" message.
function runEngine(eng, msg, onProgress) {
    return new Promise((resolve, reject) => {
        eng.handler = (m) => {
            if (m.type === "progress" && onProgress) onProgress(m.done, m.total);
            else if (m.type === "done") resolve(m);
            else if (m.type === "error") reject(new Error(m.message));
        };
        eng.worker.postMessage(msg);
    });
}

// ---- league toggle ----
function leagueToggle(container, current, onChange) {
    container.innerHTML = Object.entries(LEAGUES)
        .map(([v, name]) => `<button type="button" data-l="${v}" aria-pressed="${+v === current}">${name}</button>`)
        .join("");
    container.addEventListener("click", (e) => {
        const b = e.target.closest("button"); if (!b) return;
        const l = +b.dataset.l;
        container.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(+x.dataset.l === l)));
        setLeague(l);
        onChange(l);
    });
}

// ---- search box with suggestions ----
// getItems() -> [{id, name}]; onPick(item) is called when one is chosen.
function combo(input, listEl, getItems, onPick) {
    let shown = [], active = -1;
    const norm = (t) => t.toLowerCase().replace(/[^a-z0-9]/g, "");

    function render() {
        listEl.innerHTML = shown.map((it, i) =>
            `<div data-i="${i}" class="${i === active ? "active" : ""}">${Core.esc(it.name)}</div>`).join("");
        listEl.classList.toggle("hidden", !shown.length);
    }
    function update() {
        const q = norm(input.value);
        if (!q) { shown = []; return render(); }
        const items = getItems();
        const starts = [], has = [];
        for (const it of items) {
            const n = norm(it.name);
            if (n.startsWith(q)) starts.push(it); else if (n.includes(q) || norm(it.id).includes(q)) has.push(it);
        }
        shown = starts.concat(has).slice(0, 8); active = shown.length ? 0 : -1; render();
    }
    function pick(i) {
        const it = shown[i]; if (!it) return;
        input.value = ""; shown = []; render(); onPick(it);
    }
    input.addEventListener("input", update);
    input.addEventListener("focus", update);
    input.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown") { active = Math.min(active + 1, shown.length - 1); render(); e.preventDefault(); }
        else if (e.key === "ArrowUp") { active = Math.max(active - 1, 0); render(); e.preventDefault(); }
        else if (e.key === "Enter") { pick(active); e.preventDefault(); }
        else if (e.key === "Escape") { shown = []; render(); }
    });
    listEl.addEventListener("mousedown", (e) => {
        const d = e.target.closest("div[data-i]"); if (d) { e.preventDefault(); pick(+d.dataset.i); }
    });
    input.addEventListener("blur", () => setTimeout(() => { shown = []; render(); }, 120));
}

function showProgress(el, text, frac) {
    el.innerHTML = `<div class="progress-label">${Core.esc(text)}</div><div class="progress"><div style="width:${Math.round((frac || 0) * 100)}%"></div></div>`;
}

window.Common = { DATA_BASES, LEAGUES, getLeague, getEngine, runEngine, leagueToggle, combo, showProgress };
})();
