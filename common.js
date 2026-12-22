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

function getEngine(league, cup, fresh) {
    const id = league + "|" + cup;
    if (fresh && engines.has(id)) { engines.get(id).worker.terminate(); engines.delete(id); }
    if (engines.has(id)) return engines.get(id);

    const worker = new Worker("worker.js");
    const eng = { worker, handler: null, catalog: null, ready: null };

    worker.onmessage = (ev) => { if (eng.handler) eng.handler(ev.data); };
    worker.onerror = (ev) => { if (eng.handler) eng.handler({ type: "error", message: ev.message || "Worker failed" }); };

    eng.ready = new Promise((resolve, reject) => {
        eng.handler = (m) => {
            if (m.type === "ready") { eng.catalog = m.catalog; eng.base = m.base; resolve(eng); }
            else if (m.type === "error") reject(new Error(m.message));
        };
        worker.postMessage({ cmd: "init", league, cup, bases: absoluteBases() });
    });
    eng.ready.catch(() => { engines.delete(id); });
    engines.set(id, eng);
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

// ---- cups / formats (from PvPoke's formats.php) ----
let formatsPromise = null;

function parseFormats(php) {
    const blocks = php.split(/\n  \d+ => \n  array \(\n/).slice(1);
    return blocks.map((b) => {
        const get = (k) => {
            const m = new RegExp("(?:^|\\n)    '" + k + "' => (.+?),\\n").exec(b);
            if (!m) return null;
            let v = m[1].trim();
            if (v === "true") return true;
            if (v === "false") return false;
            if (v[0] === "'") return v.slice(1, -1).replace(/\\'/g, "'");
            return Number(v);
        };
        return { title: get("title"), cup: get("cup"), cp: get("cp"), showMeta: get("showMeta"),
                 showFormat: get("showFormat"), hideRankings: get("hideRankings") };
    });
}

function loadFormats() {
    if (!formatsPromise) {
        formatsPromise = (async () => {
            for (const base of absoluteBases()) {
                try {
                    const res = await fetch(base + "/data/formats.php");
                    if (!res.ok) continue;
                    const list = parseFormats(await res.text());
                    if (list.length) return list;
                } catch (e) {}
            }
            return [];
        })();
    }
    return formatsPromise;
}

// [{cup, title}] for a league: the open league first, then PvPoke's current cups.
async function cupsFor(league) {
    const open = { cup: "all", title: "Open " + LEAGUES[league] };
    const formats = await loadFormats();
    const seen = new Set(["all"]);
    const cups = [];
    for (const f of formats) {
        if (f.cp !== league || !f.cup || seen.has(f.cup)) continue;
        if (f.cup === "custom" || f.hideRankings || f.showMeta === false || f.showFormat === false) continue;
        seen.add(f.cup);
        cups.push({ cup: f.cup, title: f.title || f.cup });
    }
    return [open, ...cups];
}

function getCup(league) {
    try { return localStorage.getItem("ivdiver_cup_" + league) || "all"; } catch (e) { return "all"; }
}
function setCup(league, cup) { try { localStorage.setItem("ivdiver_cup_" + league, cup); } catch (e) {} }

// fills a <select> with the cups; `extra` = [{cup, title}] appended (metaDiver's custom option)
async function fillCupSelect(sel, league, current, extra) {
    const cups = (await cupsFor(league)).concat(extra || []);
    sel.innerHTML = cups.map((c) => `<option value="${Core.esc(c.cup)}">${Core.esc(c.title)}</option>`).join("");
    if (!cups.some((c) => c.cup === current)) current = "all";
    sel.value = current;
    return { cups, current };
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

// ---- appearance: auto -> light -> dark (shared by both apps) ----
const THEME_LABEL = { auto: "Automatic", light: "Light", dark: "Dark" };
const themeMode = () => { try { return localStorage.getItem("ivd-theme") || "auto"; } catch (e) { return "auto"; } };
function applyTheme() {
    const mode = themeMode(), root = document.documentElement;
    if (mode === "auto") root.removeAttribute("data-theme"); else root.dataset.theme = mode;
    const btn = document.getElementById("theme");
    if (btn) { btn.title = btn.ariaLabel = "Appearance: " + THEME_LABEL[mode]; }
    const meta = document.querySelector("meta[name=theme-color]");
    if (meta) meta.content = getComputedStyle(document.body).backgroundColor;
}
function initTheme() {
    const btn = document.getElementById("theme");
    if (btn) btn.addEventListener("click", () => {
        const next = { auto: "light", light: "dark", dark: "auto" }[themeMode()];
        try { localStorage.setItem("ivd-theme", next); } catch (e) {}
        applyTheme();
    });
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);
    applyTheme();
}
initTheme();

// ---- "show all stats" (shared by both apps; every checkbox.showall stays in sync) ----
const getShowAll = () => { try { return localStorage.getItem("ivd-showall") === "1"; } catch (e) { return false; } };
function bindShowAll(onChange) {
    const boxes = document.querySelectorAll("input.showall");
    boxes.forEach((b) => {
        b.checked = getShowAll();
        b.addEventListener("change", () => {
            try { localStorage.setItem("ivd-showall", b.checked ? "1" : "0"); } catch (e) {}
            boxes.forEach((o) => { o.checked = b.checked; });
            onChange(b.checked);
        });
    });
}

window.Common = { getShowAll, bindShowAll, DATA_BASES, LEAGUES, getLeague, getCup, setCup, cupsFor, fillCupSelect, getEngine, runEngine, leagueToggle, combo, showProgress };
})();
