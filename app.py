import html
import os
import threading
import time

import streamlit as st

import ivdiver_core as core

APP_DIR = os.path.dirname(os.path.abspath(__file__))

# Results are cached per Pokemon for this long, then re-run from fresh
# PvPoke data. (Short enough to pick up updates, long enough to be instant
# for repeat lookups.)
CACHE_TTL_SECONDS = 6 * 60 * 60
MAX_CACHED_POKEMON = 25  # keeps memory use modest on a small host

st.set_page_config(
    page_title="IV Deep Diver",
    page_icon="◆",
    layout="centered",
)

with open(os.path.join(APP_DIR, "style.css"), encoding="utf-8") as f:
    st.markdown(f"<style>{f.read()}</style>", unsafe_allow_html=True)


# -------------------------------------
# Shared state / caching
# -------------------------------------

@st.cache_resource
def get_store():
    # One analysis at a time (each runs a Node process), plus a results cache
    return {"lock": threading.Lock(), "cache": {}}


@st.cache_data(ttl=3600, show_spinner=False)
def load_options():
    return core.fetch_pokemon_options()


def fresh_entry(species_id):
    entry = get_store()["cache"].get(species_id)

    if entry and time.time() - entry["ts"] < CACHE_TTL_SECONDS:
        return entry

    return None


def get_results(species_id, force=False):
    store = get_store()

    if not force:
        entry = fresh_entry(species_id)
        if entry:
            return entry

    notice = st.empty()
    lock = store["lock"]

    if not lock.acquire(blocking=False):
        notice.info(
            "Another analysis is running. Yours will start as soon as it finishes."
        )
        lock.acquire()

    notice.empty()

    try:
        # Someone else may have just analyzed this Pokemon while we waited
        if not force:
            entry = fresh_entry(species_id)
            if entry:
                return entry

        bar = st.progress(0.0, text="Downloading the latest PvPoke data…")

        def on_progress(done, total):
            bar.progress(
                min(done / total, 1.0),
                text=f"Analyzing matchups… {done:,} of {total:,}",
            )

        results, failures, spreads = core.run_analysis(species_id, on_progress)
        bar.empty()

        entry = {
            "ts": time.time(),
            "results": results,
            "failures": failures,
            "spreads": spreads,
        }
        store["cache"][species_id] = entry

        # Drop the oldest entries if the cache grows too large
        while len(store["cache"]) > MAX_CACHED_POKEMON:
            oldest = min(store["cache"], key=lambda k: store["cache"][k]["ts"])
            del store["cache"][oldest]

        return entry

    finally:
        lock.release()


# -------------------------------------
# Picker + results panels
# -------------------------------------

def md_escape(text):
    for ch in "\\*_[]`":
        text = text.replace(ch, "\\" + ch)
    return text


def flips_text(e):
    return ", ".join(
        e["confirmed"] + [f"may flip {s}" for s in e["possible"]]
    )


def picker_rows(entries, kind, species_id, strong_label, strong_help):
    """
    One row per breakpoint/bulkpoint: a checkbox to prioritize it, and a
    second checkbox for the higher number (greyed out when there isn't one).
    Returns [(entry, strong)] for the ticked rows.
    """
    picks = []

    if not entries:
        st.markdown('<div class="empty">None</div>', unsafe_allow_html=True)
        return picks

    with st.container(border=True):
        for e in entries:
            key = f"{species_id}|{kind}|{e['opponent']}"

            bits = [e["detail"]]
            if e["move"]:
                bits.insert(0, e["move"])
            bits.append(f"flips: {flips_text(e)}")

            label = f"**{md_escape(e['opponent'])}** :gray[{md_escape(' · '.join(bits))}]"

            col_pick, col_strong = st.columns([5, 1.6])

            chosen = col_pick.checkbox(label, key=key + "|pick")

            has_high = e["high"] is not None

            strong = col_strong.checkbox(
                strong_label,
                key=key + "|strong",
                disabled=not has_high,
                help=None if has_high else strong_help,
            )

            if chosen:
                picks.append((e, strong and has_high))

    return picks


def show_optimize(spreads, reqs):
    st.markdown(
        '<div class="result-head"><h2 class="result-name">Optimized IVs</h2></div>',
        unsafe_allow_html=True,
    )

    res = core.optimize(spreads, reqs)

    if not res["ok"]:
        st.warning(
            "No IV spread meets all of those requirements. "
            + core.describe_infeasible(res)
            + " Try again with different breakpoints or bulkpoints, or drop "
            "Guarantee / Strengthen on some of them."
        )
        return

    best = res["best"]

    needs = []
    if res["need_atk"] > 0:
        needs.append(f"{res['need_atk']:.2f} Attack")
    if res["need_def"] > 0:
        needs.append(f"{res['need_def']:.2f} Defense")

    if res["count"] == 1:
        qualify = "Only this spread qualifies."
    else:
        qualify = (
            f"{res['count']:,} of {len(spreads):,} spreads qualify, and this is "
            "the highest-ranked one (stat product, ties go to higher HP)."
        )

    note = (
        '<div class="rec-note">'
        f"Your targets need at least {' and '.join(needs)}. {qualify}"
        "</div>"
    )

    st.markdown(
        core.render_spread_card("Recommended spread", best, len(spreads), note)
        + core.render_requirement_rows(best, reqs),
        unsafe_allow_html=True,
    )


def show_check(spreads, reqs, species_id):
    st.markdown(
        '<div class="result-head"><h2 class="result-name">Check my IVs</h2></div>',
        unsafe_allow_html=True,
    )

    c1, c2, c3 = st.columns(3)
    atk_iv = c1.number_input("Attack IV", 0, 15, 15, 1, key=f"{species_id}|iv_atk")
    def_iv = c2.number_input("Defense IV", 0, 15, 15, 1, key=f"{species_id}|iv_def")
    hp_iv = c3.number_input("HP IV", 0, 15, 15, 1, key=f"{species_id}|iv_hp")

    spread = core.find_spread(spreads, int(atk_iv), int(def_iv), int(hp_iv))

    if spread is None:
        st.warning(
            "That spread isn't available for this Pokémon (it may be below the "
            "minimum IVs for how it's obtained, or too strong to fit under 1500 CP)."
        )
        return

    met = sum(1 for r in reqs if core.meets(spread, r))
    total = len(reqs)

    verdict = (
        f'<div class="verdict ok">Meets all {total} of your targets</div>'
        if met == total
        else f'<div class="verdict miss">Meets {met} of {total} of your targets</div>'
    )

    st.markdown(
        core.render_spread_card("Your spread", spread, len(spreads))
        + verdict
        + core.render_requirement_rows(spread, reqs),
        unsafe_allow_html=True,
    )


# -------------------------------------
# Header
# -------------------------------------

st.markdown(
    '<h1 class="app-title">IV Deep Diver</h1>'
    '<p class="app-sub">Pick a Pokémon to see every breakpoint and bulkpoint '
    "that matters against the full Great League meta, using live PvPoke "
    "rankings and its battle simulator.</p>",
    unsafe_allow_html=True,
)

try:
    options = load_options()
except core.AnalysisError as err:
    st.error(str(err))
    st.stop()

names = dict(options)

species_id = st.selectbox(
    "Pokémon",
    options=[sid for sid, _ in options],
    format_func=lambda sid: names[sid],
    index=None,
    placeholder="Start typing a Pokémon name…",
    label_visibility="collapsed",
)


# -------------------------------------
# Results
# -------------------------------------

if species_id:
    force = st.session_state.pop("force_refresh", False)

    try:
        entry = get_results(species_id, force=force)
    except core.AnalysisError as err:
        st.error(str(err))
        st.stop()

    report = core.build_report(entry["results"])

    age_min = int((time.time() - entry["ts"]) / 60)
    age = "just now" if age_min < 1 else f"{age_min} min ago"

    st.markdown(
        '<div class="result-head">'
        f'<h2 class="result-name">{html.escape(report["pokemon"])}</h2>'
        f'<div class="result-meta">Analyzed against {report["analyzed"]:,} '
        f"Pokémon · live PvPoke data, {age}</div>"
        '<div class="stats">'
        f'<div class="stat"><div class="stat-num">{len(report["breakpoints"])}</div>'
        '<div class="stat-label">Breakpoints</div></div>'
        f'<div class="stat"><div class="stat-num">{len(report["bulkpoints"])}</div>'
        '<div class="stat-label">Bulkpoints</div></div>'
        "</div></div>",
        unsafe_allow_html=True,
    )

    bp_title = (
        f'{report["breakpoint_move"]} Breakpoints'
        if report["breakpoint_move"]
        else "Breakpoints"
    )

    st.markdown(
        '<p class="pick-intro">Tick the breakpoints and bulkpoints you want to '
        "hit. Add <b>Guarantee</b> or <b>Strengthen</b> to aim for the higher "
        "number instead of the lower one. Then choose <b>Check my IVs</b> or "
        "<b>Optimize IVs</b> at the bottom.</p>",
        unsafe_allow_html=True,
    )

    # One form: ticking boxes doesn't re-run the page until a button is pressed
    with st.form("picker"):
        st.markdown(
            core.render_header(
                bp_title,
                "Attack needed for your Fast Move to deal 1 more damage.",
                len(report["breakpoints"]),
            ),
            unsafe_allow_html=True,
        )
        bp_picks = picker_rows(
            report["breakpoints"], "bp", species_id, "Guarantee",
            "Can't be guaranteed: the higher number needs more Attack than this Pokémon can reach.",
        )

        st.markdown(
            core.render_header(
                "Bulkpoints",
                "Defense needed for the opponent's Fast Move to deal 1 less damage.",
                len(report["bulkpoints"]),
            ),
            unsafe_allow_html=True,
        )
        bk_picks = picker_rows(
            report["bulkpoints"], "bk", species_id, "Strengthen",
            "Can't be strengthened: the higher number needs more Defense than this Pokémon can reach.",
        )

        st.markdown(
            '<div class="legend">'
            '<span class="chip on">1s</span> flips in that shield scenario'
            '<span class="chip maybe" style="margin-left:0.8rem">may flip 1s</span> '
            "might flip, depending on the matchup</div>",
            unsafe_allow_html=True,
        )

        col_check, col_opt = st.columns(2)
        check_clicked = col_check.form_submit_button("Check my IVs")
        opt_clicked = col_opt.form_submit_button("Optimize IVs", type="primary")

    if check_clicked:
        st.session_state["iv_action"] = {"species": species_id, "mode": "check"}
    elif opt_clicked:
        st.session_state["iv_action"] = {"species": species_id, "mode": "optimize"}

    action = st.session_state.get("iv_action")

    if action and action["species"] == species_id:
        reqs = core.build_requirements(bp_picks + bk_picks)
        spreads = core.load_spreads(entry["spreads"])

        if not reqs:
            st.info("Tick at least one breakpoint or bulkpoint first.")
        elif not spreads:
            st.error("IV spread data isn't available for this Pokémon.")
        elif action["mode"] == "optimize":
            show_optimize(spreads, reqs)
        else:
            show_check(spreads, reqs, species_id)

    if entry["failures"]:
        st.caption(
            f'{len(entry["failures"])} Pokémon couldn\'t be analyzed and were skipped.'
        )

    if st.button("Re-run with the latest data"):
        st.session_state["force_refresh"] = True
        st.rerun()
