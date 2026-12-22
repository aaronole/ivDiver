(function () {
"use strict";
const $ = (id) => document.getElementById(id);
const { esc, num, f2 } = Core;

let league = Common.getLeague();
let cup = Common.getCup(league);
let cupTitle = "";
let engine = null;
let cur = null;          // {species, league, entry, report, spreads, action}
let busy = false;
let lastSpecies = null;

function intro() {
    $("intro").textContent = `Pick a Pokémon to see every breakpoint and bulkpoint that matters against the full ${cupTitle || Common.LEAGUES[league]} meta, using live PvPoke rankings and its battle simulator.`;
}

async function setupCups() {
    const r = await Common.fillCupSelect($("cup"), league, cup);
    cup = r.current;
    cupTitle = r.cups.find((c) => c.cup === cup).title;
}

function status(html) { $("status").innerHTML = html || ""; }

async function loadLeague(fresh) {
    await setupCups();
    intro();
    $("search").disabled = true;
    $("search").placeholder = "Loading PvPoke data…";
    status("");
    $("report").innerHTML = ""; $("results").innerHTML = ""; $("bar").classList.add("hidden");
    cur = null;
    try {
        engine = Common.getEngine(league, cup, fresh);
        await engine.ready;
    } catch (err) {
        status(`<div class="msg warn">Couldn't load PvPoke's data for ${esc(cupTitle)}. ${esc(err.message)}</div>`);
        return false;
    }
    $("search").disabled = false;
    $("search").placeholder = "Start typing a Pokémon name…";
    return true;
}

async function switchLeague(l) {
    league = l;
    cup = Common.getCup(league);
    const ok = await loadLeague(false);
    if (ok && lastSpecies && engine.catalog.some((c) => c.id === lastSpecies)) analyze(lastSpecies);
}

async function analyze(id, fresh) {
    if (busy) return;
    busy = true;
    lastSpecies = id;
    $("report").innerHTML = ""; $("results").innerHTML = ""; $("bar").classList.add("hidden");
    Common.showProgress($("status"), "Downloading the latest PvPoke data…", 0);
    try {
        if (fresh) { engine = Common.getEngine(league, cup, true); }
        await engine.ready;
        const done = await Common.runEngine(engine, { cmd: "single", pokeA: id }, (d, t) =>
            Common.showProgress($("status"), `Analyzing matchups… ${num(d)} of ${num(t)}`, d / t));
        status("");
        if (!done.results.length) throw new Error("No matchups could be analyzed for that Pokémon.");
        cur = { species: id, league, ts: Date.now(), failures: done.failures,
                results: done.results, report: Core.buildReport(done.results, Common.getShowAll()), spreads: Core.loadSpreads(done.spreads), action: null };
        render();
    } catch (err) {
        status(`<div class="msg warn">The analysis failed. ${esc(err.message)}</div>`);
    }
    busy = false;
}

function pickerRows(entries, kind, strongLabel) {
    if (!entries.length) return '<div class="empty">None</div>';
    const rows = entries.map((e, i) => {
        const hasHigh = e.high !== null && e.high !== undefined;
        return `<div class="pick-row" data-kind="${kind}" data-i="${i}">`
            + `<label><input type="checkbox" class="pk"><span class="pick-name">${esc(e.opponent)}${e.move ? ` <span class="gm">${esc(e.move)}</span>` : ""}</span></label>`
            + Core.renderRowInfo(e)
            + `<label class="strong${hasHigh ? "" : " off"}"><input type="checkbox" class="st"${hasHigh ? "" : " disabled"}> ${strongLabel}</label>`
            + "</div>";
    });
    return `<div class="picker">${rows.join("")}</div>`;
}

function render() {
    const r = cur.report;
    const bpTitle = r.breakpoint_move ? `${r.breakpoint_move} Breakpoints` : "Breakpoints";
    $("report").innerHTML =
        '<div class="result-head">'
        + `<h2 class="result-name">${esc(r.pokemon)}</h2>`
        + `<div class="result-meta">${esc(cupTitle)} · Analyzed against ${num(r.analyzed)} Pokémon · live PvPoke data</div>`
        + '<div class="stats">'
        + `<a class="stat" href="#sec-breakpoints"><span class="stat-num">${r.breakpoints.length}</span><span class="stat-label">Breakpoints</span></a>`
        + `<a class="stat" href="#sec-bulkpoints"><span class="stat-num">${r.bulkpoints.length}</span><span class="stat-label">Bulkpoints</span></a>`
        + `<a class="stat" href="#sec-cmp"><span class="stat-num">${r.cmps.length}</span><span class="stat-label">CMP</span></a>`
        + "</div></div>"
        + '<p class="pick-intro">Select breakpoints and bulkpoints to target. Select "guarantee" to ensure you reach the breakpoint vs. an opponent with max defense or "strengthen" to ensure you reach the bulkpoint vs default IVs and not just high rank. For CMP, "strengthen" means beating the attack of even that opponent\'s highest-attack spread. Then choose <b>Check my IVs</b> or <b>Optimize IVs</b> at the bottom.</p>'
        + Core.renderHeader(bpTitle, "Attack needed for your Fast Move to deal 1 more damage.", r.breakpoints.length, "sec-breakpoints")
        + pickerRows(r.breakpoints, "bp", "Guarantee")
        + Core.renderHeader("Bulkpoints", "Defense needed for the opponent's Fast Move to deal 1 less damage.", r.bulkpoints.length, "sec-bulkpoints")
        + pickerRows(r.bulkpoints, "bk", "Strengthen")
        + Core.renderHeader("CMP", "Attack needed to flip CMP.", r.cmps.length, "sec-cmp")
        + pickerRows(r.cmps, "cmp", "Strengthen")
        + '<div class="legend"><span class="chip on">1s</span> flips in that shield scenario'
        + '<span class="chip maybe" style="margin-left:0.8rem">may flip 1s</span> might flip, depending on the matchup'
        + '<span class="legend-note">* the flip also depends on another factor, noted on that row</span></div>'
        + (cur.failures.length ? `<div class="caption">${cur.failures.length} Pokémon couldn't be analyzed and were skipped.</div>` : "");
    $("results").innerHTML = "";
    $("bar").classList.remove("hidden");
}

// linked checkboxes
document.addEventListener("change", (ev) => {
    const row = ev.target.closest(".pick-row"); if (!row) return;
    const pk = row.querySelector(".pk"), st = row.querySelector(".st");
    if (ev.target === pk && !pk.checked) st.checked = false;
    if (ev.target === st && st.checked) pk.checked = true;
    if (cur && cur.action) renderAction(false);
});

function collectPicks() {
    const arrs = { bp: cur.report.breakpoints, bk: cur.report.bulkpoints, cmp: cur.report.cmps };
    const picks = [];
    for (const kind of ["bp", "bk", "cmp"]) {
        document.querySelectorAll(`.pick-row[data-kind="${kind}"]`).forEach((row) => {
            if (!row.querySelector(".pk").checked) return;
            const e = arrs[kind][+row.dataset.i];
            picks.push([e, row.querySelector(".st").checked && e.high != null]);
        });
    }
    return picks;
}

function renderAction(scroll) {
    if (!cur || !cur.action) return;
    const box = $("results");
    const reqs = Core.buildRequirements(collectPicks());
    const spreads = cur.spreads;
    let html = "";

    if (!reqs.length) html = '<div class="msg info">Select at least one breakpoint or bulkpoint first.</div>';
    else if (!spreads.length) html = '<div class="msg warn">IV spread data isn\'t available for this Pokémon.</div>';
    else if (cur.action === "optimize") {
        html = '<div class="result-head"><h2 class="result-name">Optimized IVs</h2></div>';
        const res = Core.optimize(spreads, reqs);
        if (!res.ok) {
            html += `<div class="msg warn">No IV spread meets all of those requirements. ${esc(Core.describeInfeasible(res))} Try again with different breakpoints or bulkpoints, or drop Guarantee / Strengthen on some of them.</div>`;
        } else {
            const needs = [];
            if (res.need_atk > 0) needs.push(`${f2(res.need_atk)} Attack`);
            if (res.need_def > 0) needs.push(`${f2(res.need_def)} Defense`);
            const qualify = res.count === 1 ? "Only this spread qualifies."
                : `${num(res.count)} of ${num(spreads.length)} spreads qualify, and this is the highest-ranked one.`;
            const note = `<div class="rec-note">Your targets need at least ${needs.join(" and ")}. ${qualify}</div>`;
            html += Core.renderSpreadCard("Recommended spread", res.best, spreads.length, note)
                + Core.renderRequirementRows(res.best, reqs);
        }
    } else {
        const prev = cur.ivs || [15, 15, 15];
        html = '<div class="result-head"><h2 class="result-name">Check my IVs</h2></div>'
            + '<div class="number-row">'
            + ["Attack", "Defense", "HP"].map((n, i) =>
                `<div><label>${n} IV</label><input class="field iv" data-i="${i}" type="number" min="0" max="15" step="1" inputmode="numeric" value="${prev[i]}"></div>`).join("")
            + '</div><div id="check-out"></div>';
    }
    box.innerHTML = html;
    if (cur.action === "check" && reqs.length && spreads.length) fillCheck();
    if (scroll) box.scrollIntoView({ behavior: "smooth", block: "start" });
}

function fillCheck() {
    const reqs = Core.buildRequirements(collectPicks());
    const v = [...document.querySelectorAll(".iv")].map((i) => Math.max(0, Math.min(15, parseInt(i.value, 10) || 0)));
    cur.ivs = v;
    const out = $("check-out");
    const sp = Core.findSpread(cur.spreads, v[0], v[1], v[2]);
    if (!sp) {
        out.innerHTML = '<div class="msg warn">That spread isn\'t available for this Pokémon (it may be below the minimum IVs for how it\'s obtained, or too strong to fit under the CP cap).</div>';
        return;
    }
    const met = reqs.filter((r) => Core.meets(sp, r)).length;
    const verdict = met === reqs.length
        ? `<div class="verdict ok">Meets all ${reqs.length} of your targets</div>`
        : `<div class="verdict miss">Meets ${met} of ${reqs.length} of your targets</div>`;
    out.innerHTML = Core.renderSpreadCard("Your spread", sp, cur.spreads.length) + verdict + Core.renderRequirementRows(sp, reqs);
}
document.addEventListener("input", (ev) => { if (ev.target.classList.contains("iv")) fillCheck(); });

$("btn-check").onclick = () => { if (cur) { cur.action = "check"; renderAction(true); } };
$("btn-opt").onclick = () => { if (cur) { cur.action = "optimize"; renderAction(true); } };
$("btn-rerun").onclick = () => { if (cur) analyze(cur.species, true); };

$("cup").addEventListener("change", async () => {
    cup = $("cup").value;
    Common.setCup(league, cup);
    const ok = await loadLeague(false);
    if (ok && lastSpecies && engine.catalog.some((c) => c.id === lastSpecies)) analyze(lastSpecies);
});

// toggling "show all stats" rebuilds the lists from the same results (no re-analysis)
Common.bindShowAll(() => {
    if (!cur) return;
    const arrs = () => ({ bp: cur.report.breakpoints, bk: cur.report.bulkpoints, cmp: cur.report.cmps });
    const key = (kind, e) => kind + "|" + e.opponent + "|" + (e.move || "");
    const kept = new Map();
    const a = arrs();
    for (const kind of ["bp", "bk", "cmp"]) {
        document.querySelectorAll(`.pick-row[data-kind="${kind}"]`).forEach((row) => {
            if (row.querySelector(".pk").checked) kept.set(key(kind, a[kind][+row.dataset.i]), row.querySelector(".st").checked);
        });
    }
    cur.report = Core.buildReport(cur.results, Common.getShowAll());
    render();
    const b = arrs();
    for (const kind of ["bp", "bk", "cmp"]) {
        document.querySelectorAll(`.pick-row[data-kind="${kind}"]`).forEach((row) => {
            const k = key(kind, b[kind][+row.dataset.i]);
            if (kept.has(k)) { row.querySelector(".pk").checked = true; if (kept.get(k)) row.querySelector(".st").checked = true; }
        });
    }
    if (cur.action) renderAction(false);
});

Common.leagueToggle($("league"), league, switchLeague);
Common.combo($("search"), $("suggest"), () => (engine && engine.catalog) || [], (it) => analyze(it.id));
loadLeague(false);
})();
