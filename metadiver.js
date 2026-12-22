(function () {
"use strict";
const $ = (id) => document.getElementById(id);
const { esc, num } = Core;

let league = Common.getLeague();
const cupKey = (l) => "metadiver_cup_" + l;
let cup = (() => { try { return localStorage.getItem(cupKey(league)) || "all"; } catch (e) { return "all"; } })();   // "custom" = blank meta, rankings of the open league
let cupTitle = "";
let titleTouched = false;
const TOP_N = 40;
let engine = null, catalog = [], names = {}, lookup = new Map();
let list = [];
let items = null, resultsLeague = null, busy = false;
const memo = new Map();   // league|cup|sorted ids -> items

const storeKey = () => `meta_${league}_${cup}`;
function load() { try { return JSON.parse(localStorage.getItem(storeKey())); } catch (e) { return null; } }
function save() { try { localStorage.setItem(storeKey(), JSON.stringify(list)); } catch (e) {} }
const isCustom = () => cup === "custom";
const engineCup = () => (isCustom() ? "all" : cup);
const nameOf = (id) => names[id] || id;

async function loadLeague(fresh) {
    const r = await Common.fillCupSelect($("cup"), league, cup, [{ cup: "custom", title: "Custom meta" }]);
    cup = r.current;
    cupTitle = r.cups.find((c) => c.cup === cup).title;
    $("paste-sec").classList.toggle("hidden", !isCustom());
    $("btn-reset").classList.toggle("hidden", isCustom());
    $("intro").textContent = isCustom()
        ? `Build your own meta, then see every breakpoint and bulkpoint each Pokémon has against the rest of it in ${Common.LEAGUES[league]}, using live PvPoke rankings and its battle simulator.`
        : `Start from PvPoke's ${cupTitle} rankings (the top ${TOP_N}), add or remove Pokémon, then see every breakpoint and bulkpoint each one has against the rest of the meta.`;
    list = load() || []; renderList();
    $("search").disabled = true; $("btn-add-paste").disabled = true;
    $("search").placeholder = "Loading PvPoke data…";
    $("load-status").innerHTML = "";
    try {
        engine = Common.getEngine(league, engineCup(), fresh);
        await engine.ready;
    } catch (err) {
        $("load-status").innerHTML = `<div class="msg warn">Couldn't load PvPoke's data for ${esc(cupTitle)}. ${esc(err.message)}</div>`;
        return;
    }
    catalog = engine.catalog;
    names = Object.fromEntries(catalog.map((c) => [c.id, c.name]));
    lookup = Core.buildLookup(catalog);
    const saved = load();
    list = (saved === null ? (isCustom() ? [] : catalog.slice(0, TOP_N).map((c) => c.id)) : saved).filter((id) => names[id]);
    save();
    renderList();
    $("search").disabled = false; $("btn-add-paste").disabled = false;
    $("search").placeholder = "Start typing a Pokémon name…";
}

function showPage(p) {
    $("build").classList.toggle("hidden", p !== "build");
    $("resultsPage").classList.toggle("hidden", p !== "results");
    $("bar-build").classList.toggle("hidden", p !== "build");
    $("bar-results").classList.toggle("hidden", p !== "results");
    window.scrollTo(0, 0);
}

// ---- list editing ----
let sortable = null;
function renderList() {
    const n = list.length;
    $("count").textContent = n;
    $("empty").classList.toggle("hidden", n > 0);
    $("drag-note").classList.toggle("hidden", n < 2);
    $("one-note").classList.toggle("hidden", n !== 1);
    $("btn-clear").disabled = n === 0;
    $("btn-go").disabled = n < 2;
    $("btn-go").textContent = n ? `Analyze Meta (${n})` : "Analyze Meta";
    $("list").innerHTML = list.map((id) =>
        `<div class="meta-item" data-id="${esc(id)}"><span>${esc(nameOf(id))}</span><button class="rm" type="button" title="Remove" aria-label="Remove ${esc(nameOf(id))}">✕</button></div>`).join("");
    if (!sortable && window.Sortable) {
        sortable = Sortable.create($("list"), {
            animation: 150, ghostClass: "sortable-ghost", filter: ".rm", preventOnFilter: false,
            delay: 120, delayOnTouchOnly: true,
            onEnd: () => { list = [...$("list").children].map((el) => el.dataset.id); save(); renderList(); },
        });
    }
}
function addIds(ids) {
    let added = 0;
    for (const id of ids) {
        if (list.includes(id)) continue;
        if (list.length >= Core.MAX_META_SIZE) break;
        list.push(id); added++;
    }
    save(); renderList();
    return added;
}
$("list").addEventListener("click", (e) => {
    const b = e.target.closest(".rm"); if (!b) return;
    const id = b.closest(".meta-item").dataset.id;
    list = list.filter((x) => x !== id); save(); renderList();
});
$("btn-reset").onclick = () => { list = catalog.slice(0, TOP_N).map((c) => c.id); save(); renderList(); };
$("cup").addEventListener("change", () => {
    cup = $("cup").value; try { localStorage.setItem(cupKey(league), cup); } catch (e) {}
    titleTouched = false; loadLeague(false);
});
$("btn-clear").onclick = () => { list = []; save(); renderList(); };
$("btn-add-paste").onclick = () => {
    const [found, unmatched] = Core.parseMetaText($("paste").value, lookup);
    const already = found.filter((id) => list.includes(id)).length;
    const added = addIds(found);
    const over = found.length - already - added;
    const bits = [];
    if (added) bits.push(`Added ${added}.`);
    if (already) bits.push(`${already} already in your meta.`);
    if (over > 0) bits.push(`Stopped at ${Core.MAX_META_SIZE} Pokémon (the maximum).`);
    let html = bits.length ? `<div class="msg ok">${esc(bits.join(" "))}</div>` : "";
    if (unmatched.length) html += `<div class="msg warn">Couldn't match: ${esc(unmatched.join(", "))}. They're still in the box above so you can fix the spelling and add them again.</div>`;
    $("paste-result").innerHTML = html;
    $("paste").value = unmatched.join("\n");
};
Common.combo($("search"), $("suggest"), () => catalog.filter((c) => !list.includes(c.id)), (it) => addIds([it.id]));

// ---- analysis ----
async function analyze(fresh) {
    if (busy || list.length < 2) return;
    busy = true;
    showPage("results");
    $("results-body").classList.add("hidden");
    $("btn-pdf").disabled = true;
    if (!titleTouched) $("title").value = isCustom() ? "" : cupTitle;
    const ids = [...list];
    const key = league + "|" + cup + "|" + [...ids].sort().join(",");
    try {
        let result = !fresh && memo.get(key);
        if (!result) {
            Common.showProgress($("run-status"), "Downloading the latest PvPoke data…", 0);
            if (fresh) engine = Common.getEngine(league, engineCup(), true);
            await engine.ready;
            const done = await Common.runEngine(engine, { cmd: "meta", list: ids }, (d, t) =>
                Common.showProgress($("run-status"), `Analyzing matchups… ${num(d)} of ${num(t)}`, d / t));
            result = done.pokemon.map((p) => {
                return { id: p.speciesId, name: (p.results[0] && p.results[0].pokeA) || nameOf(p.speciesId), results: p.results, report: null, failures: p.failures, ok: p.results.length > 0 };
            });
            memo.set(key, result);
        }
        $("run-status").innerHTML = "";
        const byId = Object.fromEntries(result.map((i) => [i.id, i]));
        items = ids.map((id) => byId[id]).filter(Boolean);
        resultsLeague = league;
        renderResults();
    } catch (err) {
        $("run-status").innerHTML = `<div class="msg warn">The analysis failed. ${esc(err.message)}</div>`;
    }
    busy = false;
}

function entriesHtml(entries) {
    if (!entries.length) return '<div class="empty">None</div>';
    return '<div class="entries">' + entries.map((e) =>
        '<div class="entry"><div class="entry-main">'
        + `<span class="opp">${esc(e.opponent)}</span>${e.move ? `<span class="move">${esc(e.move)}</span>` : ""}`
        + `<div class="detail">${esc(e.detail)}</div>`
        + (Core.markNote(e) ? `<div class="mark-note">${esc(Core.markNote(e))}</div>` : "")
        + `</div><div class="chips">${Core.renderChips(e)}</div></div>`).join("") + "</div>";
}

const reportName = () => {
    const t = $("title").value.trim();
    return t ? `${t} IV Deep Dive` : "IV Deep Dive";
};
$("title").addEventListener("input", () => { titleTouched = true; $("rep-title").textContent = reportName(); });

function renderResults() {
    items.forEach((it) => { it.report = Core.buildReport(it.results, Common.getShowAll()); });
    $("rep-title").textContent = reportName();
    const sum = (k) => items.reduce((a, i) => a + i.report[k].length, 0);
    $("summary").innerHTML = '<div class="result-head">'
        + `<div class="result-meta">${esc(isCustom() ? Common.LEAGUES[league] : cupTitle)} · ${items.length} Pokémon · live PvPoke data</div>`
        + '<div class="stats">'
        + `<div class="stat"><span class="stat-num">${sum("breakpoints")}</span><span class="stat-label">Breakpoints</span></div>`
        + `<div class="stat"><span class="stat-num">${sum("bulkpoints")}</span><span class="stat-label">Bulkpoints</span></div>`
        + `<div class="stat"><span class="stat-num">${sum("cmps")}</span><span class="stat-label">CMP</span></div>`
        + "</div></div>";
    const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
    $("items").innerHTML = items.map((it) => {
        const r = it.report;
        if (!it.ok) return `<details class="poke"><summary>${esc(it.name)} · couldn't be analyzed</summary><div class="inner">PvPoke's simulator couldn't analyze this Pokémon in this meta.</div></details>`;
        const bpTitle = r.breakpoint_move ? `${r.breakpoint_move} Breakpoints` : "Breakpoints";
        return `<details class="poke"><summary>${esc(it.name)} · ${plural(r.breakpoints.length, "breakpoint")} · ${plural(r.bulkpoints.length, "bulkpoint")} · ${r.cmps.length} CMP</summary><div class="inner">`
            + `<div class="mini-head">${esc(bpTitle)}<span class="count">${r.breakpoints.length}</span></div>${entriesHtml(r.breakpoints)}`
            + `<div class="mini-head">Bulkpoints<span class="count">${r.bulkpoints.length}</span></div>${entriesHtml(r.bulkpoints)}`
            + `<div class="mini-head">CMP<span class="count">${r.cmps.length}</span></div>${entriesHtml(r.cmps)}`
            + "</div></details>";
    }).join("");
    const skipped = items.reduce((a, i) => a + i.failures.length, 0);
    $("skipped").textContent = skipped ? `${skipped} matchups couldn't be analyzed and were skipped.` : "";
    $("results-body").classList.remove("hidden");
    $("btn-pdf").disabled = false;
}

// ---- PDF ----
function flipText(e) {
    const marks = e.marks || {};
    const star = (s) => (s in marks ? "*" : "");
    return [...e.confirmed.map((s) => s + star(s)), ...e.possible.map((s) => `may flip ${s}${star(s)}`)].join(", ");
}

function buildPdf() {
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: "pt", format: "letter" });
    const title = $("title").value.trim();
    const heading = reportName();
    const W = 612, H = 792, ML = 65, MR = 65, MT = 58, MB = 58;
    const width = W - ML - MR;
    let y = MT;

    function need(h) { if (y + h > H - MB) { doc.addPage(); y = MT; } }
    function text(str, { size = 10, bold = false, indent = 0, color = 0, lead = null, after = 0 } = {}) {
        doc.setFont("helvetica", bold ? "bold" : "normal"); doc.setFontSize(size); doc.setTextColor(color);
        const lh = lead || size * 1.3;
        const lines = doc.splitTextToSize(str, width - indent);
        need(lines.length * lh);
        for (const ln of lines) { y += lh; doc.text(ln, ML + indent, y - lh * 0.25); }
        y += after;
    }

    text(heading, { size: 20, bold: true, after: 10 });
    for (const it of items) {
        const r = it.report;
        y += 10; need(60);
        text(it.name, { size: 14, bold: true, after: 4 });
        if (!it.ok) { text("Could not be analyzed.", { indent: 22 }); continue; }

        const addEntries = (entries, withMove) => {
            if (!entries.length) { text("None", { indent: 22 }); return; }
            for (const e of entries) {
                const head = e.opponent + (withMove && e.move ? ` - ${e.move}` : "");
                need(40);
                text(`${head}: ${e.detail}`, { indent: 22, lead: 13 });
                const ft = flipText(e); if (ft) text(`flips: ${ft}`, { size: 9.5, indent: 36, color: 85, lead: 12 });
                const note = Core.markNote(e); if (note) text(note, { size: 9.5, indent: 36, color: 85, lead: 12 });
            }
        };
        y += 6; need(40);
        text(r.breakpoint_move ? `${r.breakpoint_move} Breakpoints:` : "Breakpoints:", { size: 10.5, bold: true, after: 2 });
        addEntries(r.breakpoints, false);
        y += 6; need(30); text("Bulkpoints:", { size: 10.5, bold: true, after: 2 });
        addEntries(r.bulkpoints, true);
        y += 6; need(30); text("CMP:", { size: 10.5, bold: true, after: 2 });
        addEntries(r.cmps, false);
    }
    const slug = title.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "");
    doc.save(slug ? `${slug}_IV_Deep_Dive.pdf` : "IV_Deep_Dive.pdf");
}

Common.bindShowAll(() => { if (items && !$("results-body").classList.contains("hidden")) renderResults(); });
$("btn-go").onclick = () => analyze(false);
$("btn-back").onclick = () => showPage("build");
$("btn-rerun").onclick = () => analyze(true);
$("btn-pdf").onclick = () => { try { buildPdf(); } catch (e) { alert("Couldn't build the PDF: " + e.message); } };

Common.leagueToggle($("league"), league, (l) => { league = l; try { cup = localStorage.getItem(cupKey(l)) || "all"; } catch (e) { cup = "all"; } titleTouched = false; showPage("build"); loadLeague(false); });
showPage("build");
loadLeague(false);
})();
