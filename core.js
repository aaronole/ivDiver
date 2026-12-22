// ivDiver core logic: turns analyzer results into breakpoint / bulkpoint / CMP entries,
// ranks IV spreads, checks and optimizes them, and reads pasted meta lists.
(function (root) {
"use strict";

const EPS = 1e-9;
const SHIELDS = ["0s", "1s", "2s"];
const MAX_META_SIZE = 60;

const CMP_NOTES = {
    BOTH: ["also requires CMP", "also requires breakpoint"],
    CONFLICT: ["may be CMP-dependent", "may instead be breakpoint-dependent"],
};

const f2 = (x) => x.toFixed(2);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (n) => Number(n).toLocaleString("en-US");

function fmtPair(a, b) {
    if (f2(a) === f2(b) && Math.abs(a - b) > 1e-12) return [a.toFixed(4), b.toFixed(4)];
    return [f2(a), f2(b)];
}

// ---------- report ----------

function buildFlips(tiers) {
    const confirmed = [], possible = [];
    for (const s of SHIELDS) {
        const t = tiers[s] === undefined ? 4 : tiers[s];
        if (t === 1 || t === 2) confirmed.push(s);
        else if (t === 3) possible.push(s);
    }
    return [confirmed, possible];
}

function splitFlips(bp) {
    const verdicts = bp.cmpVerdict || {};
    const bpSide = { confirmed: [], possible: [], marks: {} };
    const cmpSide = { confirmed: [], possible: [], marks: {} };

    for (const s of SHIELDS) {
        const tier = bp.shieldTiers[s] === undefined ? 4 : bp.shieldTiers[s];
        if (![1, 2, 3].includes(tier)) continue;
        let state = (tier === 1 || tier === 2) ? "confirmed" : "possible";
        const verdict = verdicts[s];

        if (verdict === "CMPONLY") { cmpSide[state].push(s); continue; }

        if (CMP_NOTES[verdict]) {
            const [bpNote, cmpNote] = CMP_NOTES[verdict];
            if (verdict === "CONFLICT") state = "possible";
            bpSide[state].push(s);  bpSide.marks[s] = bpNote;
            cmpSide[state].push(s); cmpSide.marks[s] = cmpNote;
            continue;
        }
        bpSide[state].push(s);
    }
    return [bpSide, cmpSide];
}

function makeCmpEntry(data, side) {
    const low = data.cmp.atkLow;
    let high = data.cmp.atkHigh;
    let detail;
    if (high > low + EPS) {
        const [a, b] = fmtPair(low, high);
        detail = `around ${a}-${b} atk`;
    } else {
        high = null;
        detail = `around ${f2(low)} atk`;
    }
    return {
        opponent: data.pokeB, move: null, detail,
        confirmed: side.confirmed, possible: side.possible, marks: side.marks,
        stat: "atk", strict: true, low, high,
    };
}

function buildReport(results, showAll) {
    const breakpoints = [], bulkpoints = [], cmps = [];
    let breakpointMove = null;

    for (const data of results) {
        const bp = data.breakpoint, bk = data.bulkpoint;

        let cmpAdded = false;
        if (bp.exists && (bp.overallTier < 4 || showAll)) {
            const [bpSide, cmpSide] = bp.overallTier < 4
                ? splitFlips(bp)
                : [{ confirmed: [], possible: [], marks: {} }, { confirmed: [], possible: [], marks: {} }];

            if (bpSide.confirmed.length || bpSide.possible.length || showAll) {
                if (breakpointMove === null) breakpointMove = bp.fastMove;
                const detail = bp.guaranteedBP > 0
                    ? `around ${f2(bp.defaultBP)} atk, guaranteed at ${f2(bp.guaranteedBP)} atk`
                    : `around ${f2(bp.defaultBP)} atk, cannot be guaranteed`;
                breakpoints.push({
                    opponent: data.pokeB, move: null, detail,
                    confirmed: bpSide.confirmed, possible: bpSide.possible, marks: bpSide.marks,
                    stat: "atk", low: bp.defaultBP,
                    high: bp.guaranteedBP > 0 ? bp.guaranteedBP : null,
                });
            }
            if (cmpSide.confirmed.length || cmpSide.possible.length) {
                cmps.push(makeCmpEntry(data, cmpSide));
                cmpAdded = true;
            }
        }

        const scen = (data.cmp && data.cmp.scenarios) || {};
        const full = SHIELDS.filter((s) => scen[s] === "FULL");
        const may = SHIELDS.filter((s) => scen[s] === "MAY");
        if (full.length || may.length) {
            cmps.push(makeCmpEntry(data, { confirmed: full, possible: may, marks: {} }));
            cmpAdded = true;
        }
        if (showAll && !cmpAdded && data.cmp && data.cmp.exists) {
            cmps.push(makeCmpEntry(data, { confirmed: [], possible: [], marks: {} }));
        }

        if (bk.exists && (bk.overallTier < 4 || showAll)) {
            const [confirmed, possible] = buildFlips(bk.shieldTiers);
            const detail = bk.likelyBK > 0
                ? `around ${f2(bk.highrankBK)}-${f2(bk.likelyBK)} def`
                : `around ${f2(bk.highrankBK)} def, only reachable vs. high rank`;
            bulkpoints.push({
                opponent: data.pokeB, move: bk.fastMove, detail,
                confirmed, possible, marks: {},
                stat: "def", low: bk.highrankBK,
                high: bk.likelyBK > 0 ? bk.likelyBK : null,
            });
        }
    }

    return {
        pokemon: results.length ? results[0].pokeA : "",
        breakpoint_move: breakpointMove,
        breakpoints, bulkpoints, cmps,
        analyzed: results.length,
    };
}

// ---------- spreads / requirements ----------

function loadSpreads(rows) {
    const spreads = rows.map((r) => {
        const sp = { atk_iv: r[0], def_iv: r[1], hp_iv: r[2], level: r[3], cp: r[4],
                     atk: r[5], def: r[6], hp: r[7], rank: 0 };
        sp.product = sp.atk * sp.def * sp.hp;
        return sp;
    });
    const key = (s) => Math.round(s.product * 1e4) / 1e4;
    spreads.sort((a, b) => (key(b) - key(a)) || (b.hp - a.hp) || (b.hp_iv - a.hp_iv));
    spreads.forEach((s, i) => { s.rank = i + 1; });
    return spreads;
}

const statOf = (sp, name) => (name === "atk" ? sp.atk : sp.def);

function buildRequirements(picks) {
    return picks.map(([e, strong]) => {
        const useHigh = !!strong && e.high !== null && e.high !== undefined;
        return {
            stat: e.stat, needed: useHigh ? e.high : e.low, strong: useHigh,
            opponent: e.opponent, move: e.move, strict: !!e.strict,
        };
    });
}

function meets(sp, req) {
    const actual = statOf(sp, req.stat);
    return req.strict ? actual > req.needed + EPS : actual >= req.needed - EPS;
}

function findSpread(spreads, a, d, h) {
    return spreads.find((s) => s.atk_iv === a && s.def_iv === d && s.hp_iv === h) || null;
}

function optimize(spreads, reqs) {
    const needAtk = Math.max(0, ...reqs.filter((r) => r.stat === "atk").map((r) => r.needed));
    const needDef = Math.max(0, ...reqs.filter((r) => r.stat === "def").map((r) => r.needed));
    const atkStrict = reqs.some((r) => r.strict && r.stat === "atk" && r.needed >= needAtk - EPS);
    const atkOk = (sp) => (atkStrict ? sp.atk > needAtk + EPS : sp.atk >= needAtk - EPS);

    const qualifying = spreads.filter((sp) => atkOk(sp) && sp.def >= needDef - EPS);
    if (qualifying.length) {
        return { ok: true, best: qualifying[0], count: qualifying.length,
                 need_atk: needAtk, need_def: needDef, atk_strict: atkStrict };
    }
    const maxAtk = Math.max(...spreads.map((s) => s.atk));
    const maxDef = Math.max(...spreads.map((s) => s.def));
    return {
        ok: false, need_atk: needAtk, need_def: needDef, atk_strict: atkStrict,
        max_atk: maxAtk, max_def: maxDef,
        atk_alone: atkStrict ? maxAtk > needAtk + EPS : needAtk <= maxAtk + EPS,
        def_alone: needDef <= maxDef + EPS,
    };
}

function describeInfeasible(res) {
    const parts = [];
    if (!res.atk_alone) {
        parts.push(`Your attack targets need ${res.atk_strict ? "more than " : ""}${f2(res.need_atk)} Attack, but this Pokémon tops out at ${f2(res.max_atk)}.`);
    }
    if (!res.def_alone) {
        parts.push(`Your defense targets need ${f2(res.need_def)} Defense, but this Pokémon tops out at ${f2(res.max_def)}.`);
    }
    if (res.atk_alone && res.def_alone) {
        parts.push(`Either target is reachable on its own (${f2(res.need_atk)} Attack or ${f2(res.need_def)} Defense), but no IV spread reaches both at once.`);
    }
    return parts.join(" ");
}

// ---------- html pieces ----------

function markNote(e) {
    const marks = e.marks || {};
    const keys = Object.keys(marks);
    if (!keys.length) return "";
    const notes = [...new Set(keys.map((k) => marks[k]))];
    if (notes.length === 1) return `* ${notes[0]}`;
    return "* " + keys.map((s) => `${s}: ${marks[s]}`).join("; ");
}

function renderChips(e) {
    const marks = e.marks || {};
    const star = (s) => (s in marks ? "*" : "");
    if (!e.confirmed.length && !e.possible.length) return '<span class="chip none">no flips</span>';
    return e.confirmed.map((s) => `<span class="chip on">${esc(s)}${star(s)}</span>`).join("")
        + e.possible.map((s) => `<span class="chip maybe">may flip ${esc(s)}${star(s)}</span>`).join("");
}

function renderRowInfo(e) {
    const note = markNote(e);
    return '<div class="row-info">'
        + `<div class="detail">${esc(e.detail)}</div>`
        + `<div class="chips inline">${renderChips(e)}</div>`
        + (note ? `<div class="mark-note">${esc(note)}</div>` : "")
        + "</div>";
}

function renderHeader(title, subtitle, count, anchor) {
    return `<div class="section-head"${anchor ? ` id="${anchor}"` : ""}>`
        + `<h2>${esc(title)}</h2><span class="count">${count}</span></div>`
        + `<div class="section-sub">${esc(subtitle)}</div>`;
}

function requirementLabel(req) {
    if (req.strong) return req.stat === "atk" ? "guaranteed" : "strengthened";
    return "minimum";
}

function renderRequirementRows(sp, reqs) {
    const rows = reqs.map((req) => {
        const actual = statOf(sp, req.stat);
        const ok = meets(sp, req);
        const [needS, actualS] = fmtPair(req.needed, actual);
        const move = req.move ? `<span class="move">${esc(req.move)}</span>` : "";
        const chip = ok ? `<span class="chip on">Meets · ${actualS}</span>`
                        : `<span class="chip miss">Short · ${actualS}</span>`;
        return '<div class="entry"><div class="entry-main">'
            + `<div class="opp">${esc(req.opponent)}${move}</div>`
            + `<div class="detail">Needs ${req.strict ? "more than " : ""}${needS} ${req.stat} (${requirementLabel(req)})</div>`
            + `</div><div class="chips">${chip}</div></div>`;
    });
    return '<div class="entries">' + rows.join("") + "</div>";
}

function renderSpreadCard(label, sp, total, note) {
    return '<div class="rec">'
        + `<div class="rec-label">${esc(label)}</div>`
        + `<div class="rec-ivs">${sp.atk_iv} / ${sp.def_iv} / ${sp.hp_iv}</div>`
        + '<div class="rec-sub">Attack / Defense / HP IVs</div>'
        + '<div class="rec-facts">'
        + `<div><b>Level ${sp.level}</b><span>CP ${sp.cp}</span></div>`
        + `<div><b>${f2(sp.atk)}</b><span>Attack</span></div>`
        + `<div><b>${f2(sp.def)}</b><span>Defense</span></div>`
        + `<div><b>${sp.hp}</b><span>HP</span></div>`
        + `<div><b>#${num(sp.rank)}</b><span>Rank/${num(total)}</span></div>`
        + "</div>" + (note || "") + "</div>";
}

// ---------- reading a pasted meta ----------

const norm = (t) => String(t).toLowerCase().replace(/[^a-z0-9]/g, "");

function buildLookup(catalog) {
    const lookup = new Map();
    const setdefault = (k, v) => { if (!lookup.has(k)) lookup.set(k, v); };
    for (const { id, name } of catalog) {
        setdefault(norm(id), id);
        setdefault(norm(name), id);
        const m = /^(.*?)\s*\((.+)\)\s*$/.exec(name);
        if (m) setdefault(norm(`${m[2]} ${m[1]}`), id);
    }
    return lookup;
}

function parseMetaText(text, lookup) {
    const found = [], unmatched = [];
    for (let piece of String(text || "").split(/[\n\r,;|\t•·]+/)) {
        piece = piece.replace(/^\s*(?:[-*–—]+|\d+[.)])\s+/, "").trim();
        if (!piece) continue;
        const id = lookup.get(norm(piece));
        if (id) { if (!found.includes(id)) found.push(id); }
        else unmatched.push(piece);
    }
    return [found, unmatched];
}

const api = { EPS, MAX_META_SIZE, esc, num, f2, fmtPair, buildReport, splitFlips, makeCmpEntry,
    loadSpreads, buildRequirements, meets, findSpread, optimize, describeInfeasible,
    markNote, renderChips, renderRowInfo, renderHeader, renderRequirementRows,
    renderSpreadCard, buildLookup, parseMetaText };

if (typeof module !== "undefined" && module.exports) module.exports = api;
else root.Core = api;
})(typeof self !== "undefined" ? self : this);
