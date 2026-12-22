// ivDiver analyzer (Web Worker). Loads PvPoke's own battle engine, game data and
// rankings from PvPoke's public GitHub repo (or your own copy, see DATA_BASES in
// common.js) and runs the breakpoint / bulkpoint / CMP analysis in the browser.
//
// Messages in:  {cmd:"init", league, cup, bases:[...]}
//               {cmd:"single", pokeA}            -> one Pokemon vs every ranked Pokemon
//               {cmd:"meta", list:[ids]}         -> every listed Pokemon vs the whole list
// Messages out: {type:"ready", catalog, base} | {type:"progress", done, total}
//               {type:"done", ...} | {type:"error", message}

const global = self;
let LEAGUE = 1500;
let CUP = "all";   // PvPoke cup id; "all" = the open league
let usedBase = "";

// PvPoke's own code may console.log debug text; keep it quiet.
console.log = () => {};

function parsePokemonInput(input){
    const parts = input.split(".");
    return { speciesId: parts[0], customFastMove: parts.length > 1 ? parts[1] : null };
}

global.host = "https://pvpoke.com";
global.webRoot = "";
global.siteVersion = "test";

// Order matters: same load order as PvPoke's pages.
const SCRIPT_PATHS = [
    "js/battle/timeline/TimelineAction.js",
    "js/battle/timeline/TimelineEvent.js",
    "js/training/DecisionOption.js",
    "js/battle/DamageCalculator.js",
    "js/battle/actions/ActionLogic.js",
    "js/pokemon/Pokemon.js",
    "js/GameMaster.js",
    "js/battle/Battle.js"
];
const GAMEMASTER_PATH = "data/gamemaster.min.json";

async function download(url){
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const res = await fetch(url);
            if (!res.ok) throw new Error("HTTP " + res.status);
            return await res.text();
        } catch (err) {
            lastError = err;
            await new Promise(r => setTimeout(r, 500 * attempt));
        }
    }
    throw new Error("Could not download " + url + " (" + (lastError && lastError.message || lastError) + ")");
}

// GameMaster.js was written for the website: it calls jQuery ($.ajax) on first use.
// We load the data ourselves, so a minimal stand-in is enough ($.each really iterates).
function installJQueryStub(){
    if (typeof global.$ !== "undefined") return;
    const noop = new Proxy(function(){}, {
        get: (t, prop) => (prop === Symbol.toPrimitive ? () => "" : noop),
        apply: () => noop
    });
    const stub = new Proxy(function(){ return noop; }, {
        get: (t, prop) => {
            if (prop === "each") {
                return (collection, callback) => {
                    if (Array.isArray(collection)) {
                        for (let i = 0; i < collection.length; i++) {
                            if (callback.call(collection[i], i, collection[i]) === false) break;
                        }
                    } else if (collection) {
                        for (const key of Object.keys(collection)) {
                            if (callback.call(collection[key], key, collection[key]) === false) break;
                        }
                    }
                    return collection;
                };
            }
            return noop;
        }
    });
    global.$ = stub;
    global.jQuery = stub;
}

let gm;
let rankingsData;

async function fetchFrom(base){
    base = base.replace(/\/$/, "") + "/";
    const [scripts, gamemasterText, rankingsText] = await Promise.all([
        Promise.all(SCRIPT_PATHS.map(p => download(base + p))),
        download(base + GAMEMASTER_PATH),
        download(base + `data/rankings/${CUP}/overall/rankings-${LEAGUE}.json`)
    ]);
    return { scripts, gamemasterText, rankingsText };
}

async function loadPvPoke(bases){
    let files = null;
    const errors = [];
    for (const base of bases) {
        try { files = await fetchFrom(base); usedBase = base; break; }
        catch (err) { errors.push(String(err.message || err)); }
    }
    if (!files) throw new Error("Couldn't load PvPoke's data. " + errors.join(" | "));

    // importScripts runs them as ordinary global scripts, like <script> tags would
    for (const code of files.scripts) {
        const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
        try { importScripts(url); } finally { URL.revokeObjectURL(url); }
    }

    installJQueryStub();
    gm = GameMaster.getInstance();
    gm.data = JSON.parse(files.gamemasterText);
    gm.originalData = { ...gm.data };
    gm.createSearchMaps();
    rankingsData = JSON.parse(files.rankingsText);
    gm.rankings = {};
    // PvPoke looks rankings up as <cup><category><CP>, e.g. "gymbreakersoverall1500"
    gm.rankings[CUP + "overall" + LEAGUE] = rankingsData;
}

// --------------------------------------------------
// Helpers
// --------------------------------------------------

// --------------------------------------------------
// Speed: generateIVCombinations (4096 IV spreads x level search) is by far
// the most expensive call, and its result only depends on the species, its
// moves (Return lowers the IV floor), the league and the level settings.
// Memoize it per unique input so each species is only enumerated once
// instead of ~30 times per matchup. Callers get a copy of the array, so
// in-place sorts (the "cmp" profile) can't corrupt the cache.
// --------------------------------------------------

const ivComboCache = new Map();

// Every Battle must carry the league's CP cap: PvPoke uses it for the
// ranking lookup key, IV level calculation and default IVs.
function newBattle(){

    const battle = new Battle();

    battle.setCP(LEAGUE);

    // A cup changes which moveset PvPoke recommends (from that cup's rankings)
    if (CUP !== "all") battle.setCup(CUP);

    return battle;
}

function memoizeIVCombinations(pokemon, battle){

    const original = pokemon.generateIVCombinations;

    pokemon.generateIVCombinations = function(
        sortStat, sortDirection, resultCount, filters, ivFloor
    ){

        const key = JSON.stringify([
            pokemon.speciesId,
            pokemon.shadowType || null,
            pokemon.hasMove("RETURN"),
            battle.getCP(),
            pokemon.levelCap,
            pokemon.baseLevelFloor,
            sortStat,
            sortDirection,
            resultCount,
            filters || null,
            ivFloor || null
        ]);

        let cached = ivComboCache.get(key);

        if(!cached){
            cached = original.call(
                pokemon,
                sortStat,
                sortDirection,
                resultCount,
                filters,
                ivFloor
            );
            ivComboCache.set(key, cached);
        }

        return cached.slice();
    };
}

// Put a Pokemon on one specific IV spread (a generateIVCombinations entry)
function applySpreadCombo(pokemon, combo){

    pokemon.ivs.atk = combo.ivs.atk;
    pokemon.ivs.def = combo.ivs.def;
    pokemon.ivs.hp = combo.ivs.hp;

    pokemon.setLevel(combo.level, false);

    pokemon.stats.atk = pokemon.cpm * (pokemon.baseStats.atk + pokemon.ivs.atk);
    pokemon.stats.def = pokemon.cpm * (pokemon.baseStats.def + pokemon.ivs.def);
    pokemon.stats.hp = Math.max(
        Math.floor(pokemon.cpm * (pokemon.baseStats.hp + pokemon.ivs.hp)),
        10
    );

    pokemon.hp = pokemon.stats.hp;
    pokemon.startHp = pokemon.hp;
    pokemon.cp = pokemon.calculateCP();
}

function createPokemon(
    speciesId,
    profileType,
    battle,
    customFastMove = null,
    spreadCombo = null
){

    const pokemon = new Pokemon(
        speciesId.toLowerCase(),
        0,
        battle
    );

    memoizeIVCombinations(pokemon, battle);

pokemon.initialize(LEAGUE);

pokemon.selectRecommendedMoveset();

if (pokemon.hasTag("mega")) {

    const baseSpeciesId =
        pokemon.speciesId
            .replace("_mega", "")
            .replace("_mega_x", "")
            .replace("_mega_y", "");

    const basePokemon =
        new Pokemon(
            baseSpeciesId,
            0,
            battle
        );

    basePokemon.initialize(LEAGUE);

    basePokemon.selectRecommendedMoveset();

    pokemon.fastMove =
        basePokemon.fastMove;

    pokemon.chargedMoves =
        basePokemon.chargedMoves;
}

if(customFastMove){

    const move =
        pokemon.fastMovePool.find(
            m =>
                m.moveId.toLowerCase()
                ===
                customFastMove.toLowerCase()
        );

    if(move){
        pokemon.fastMove = move;
    }
}

switch(profileType){

    case "spread":
        applySpreadCombo(pokemon, spreadCombo);
        break;

    case "overall":
        pokemon.maximizeStat("overall");
        break;

    case "atk":
        pokemon.maximizeStat("atk");
        break;

    case "def":
        pokemon.maximizeStat("def");
        break;

case "cmp":

    const combinations =
        pokemon.generateIVCombinations(
            "overall",
            1,
            200
        );

    combinations.sort((a,b) => {

        // Highest attack first

        if(b.atk !== a.atk){
            return b.atk - a.atk;
        }

        // If tied attack,
        // highest overall first

        if(b.overall !== a.overall){
            return b.overall - a.overall;
        }

        // If tied attack AND overall,
        // highest HP IV first

        return (
            b.ivs.hp -
            a.ivs.hp
        );
    });

    const cmpSpread =
        combinations[0];

    pokemon.ivs.atk =
        cmpSpread.ivs.atk;

    pokemon.ivs.def =
        cmpSpread.ivs.def;

    pokemon.ivs.hp =
        cmpSpread.ivs.hp;

    pokemon.setLevel(
        cmpSpread.level,
        false
    );

    pokemon.stats.atk =
        pokemon.cpm *
        (
            pokemon.baseStats.atk +
            pokemon.ivs.atk
        );

    pokemon.stats.def =
        pokemon.cpm *
        (
            pokemon.baseStats.def +
            pokemon.ivs.def
        );

    pokemon.stats.hp =
        Math.max(
            Math.floor(
                pokemon.cpm *
                (
                    pokemon.baseStats.hp +
                    pokemon.ivs.hp
                )
            ),
            10
        );

    pokemon.hp =
        pokemon.stats.hp;

    pokemon.startHp =
        pokemon.hp;

    pokemon.cp =
        pokemon.calculateCP();

    break;
}

    return pokemon;
}

function ratingToResult(rating){

    if(rating > 500){
        return "win";
    }

    if(rating < 500){
        return "loss";
    }

    return "tie";
}

// --------------------------------------------------
// Single matchup analysis (logic identical to matchup_analyzer.js)
// --------------------------------------------------

let aProfileCache = null;

function analyzeMatchup(pokeAInfo, pokeBInfo){

    const pokeAId = pokeAInfo.speciesId;
    const pokeBId = pokeBInfo.speciesId;

const breakpointResults = [];

const bulkpointResults = [];

function simulateBattle(
    pokeASpecies,
    pokeAProfile,
    pokeBSpecies,
    pokeBProfile,
    shields,
    pokeASpread = null
){


    const battle = newBattle();

    const pokeA =
        createPokemon(
            pokeASpecies,
            pokeAProfile,
            battle,
            pokeAInfo.customFastMove,
            pokeASpread
        );


    const pokeB =
        createPokemon(
            pokeBSpecies,
            pokeBProfile,
            battle,
            pokeBInfo.customFastMove
        );

battle.setNewPokemon(pokeA, 0, false);
battle.setNewPokemon(pokeB, 1, false);

pokeA.setShields(shields);
pokeB.setShields(shields);

    battle.simulate();

    const ratings =
        battle.getBattleRatings();

    return {

        pokeARating:
            ratings[0],

        pokeBRating:
            ratings[1]
    };
}

const profileBattle = newBattle();

if(!aProfileCache){
    aProfileCache = {
        def:     createPokemon(pokeAId,"default",profileBattle,pokeAInfo.customFastMove),
        overall: createPokemon(pokeAId,"overall",profileBattle,pokeAInfo.customFastMove),
        atk:     createPokemon(pokeAId,"atk",profileBattle,pokeAInfo.customFastMove),
        cmp:     createPokemon(pokeAId,"cmp",profileBattle,pokeAInfo.customFastMove),
        maxDef:  createPokemon(pokeAId,"def",profileBattle,pokeAInfo.customFastMove)
    };
    // lowest attack any valid spread has (used to tell whether a CMP point exists)
    aProfileCache.minAtk = Math.min(
        ...aProfileCache.def.generateIVCombinations("overall", 1, 4096).map(c => c.atk)
    );
}

const pokeADefault = aProfileCache.def;
const pokeAOverall = aProfileCache.overall;
const pokeAMaxAtk = aProfileCache.atk;
const pokeACmp = aProfileCache.cmp;
const pokeAMaxDef = aProfileCache.maxDef;

const pokeBCmp =
    createPokemon(pokeBId,"cmp",profileBattle,pokeBInfo.customFastMove);

const pokeBDefault =
    createPokemon(pokeBId,"default",profileBattle,pokeBInfo.customFastMove);

const pokeBOverall =
    createPokemon(pokeBId,"overall",profileBattle,pokeBInfo.customFastMove);

const pokeBMaxDef =
    createPokemon(pokeBId,"def",profileBattle,pokeBInfo.customFastMove);

// --------------------------------------------------
// Breakpoint Matches
// --------------------------------------------------

const fastMove =
    pokeADefault.fastMove;

// Match 1
//
// maxOverall vs maxDef

const BP1_Damage =
    DamageCalculator.damage(
        pokeAOverall,
        pokeBMaxDef,
        fastMove
    );

// Match 2
//
// maxOverall vs maxOverall

const BP2_Damage =
    DamageCalculator.damage(
        pokeAOverall,
        pokeBOverall,
        fastMove
    );

// Match 3
//
// default vs maxOverall

const BP3_Damage =
    DamageCalculator.damage(
        pokeADefault,
        pokeBOverall,
        fastMove
    );

// Match 4
//
// cmpSpread vs maxOverall

const BP4_Damage =
    DamageCalculator.damage(
        pokeACmp,
        pokeBOverall,
        fastMove
    );

// Match 5
//
// maxAtk vs maxOverall

const BP5_Damage =
    DamageCalculator.damage(
        pokeAMaxAtk,
        pokeBOverall,
        fastMove
    );

// --------------------------------------------------
// Bulkpoint Matches
// --------------------------------------------------

// Match 1
//
// default vs cmpSpread

const BK1_Damage =
    DamageCalculator.damage(
        pokeBCmp,
        pokeADefault,
        pokeBCmp.fastMove
    );

// Match 2
//
// maxOverall vs cmpSpread

const BK2_Damage =
    DamageCalculator.damage(
        pokeBCmp,
        pokeAOverall,
        pokeBCmp.fastMove
    );

// Match 3
//
// maxDef vs cmpSpread

const BK3_Damage =
    DamageCalculator.damage(
        pokeBCmp,
        pokeAMaxDef,
        pokeBCmp.fastMove
    );

// Match 4
//
// maxDef vs default

const BK4_Damage =
    DamageCalculator.damage(
        pokeBDefault,
        pokeAMaxDef,
        pokeBDefault.fastMove
    );

// Match 5
//
// maxDef vs maxOverall

const BK5_Damage =
    DamageCalculator.damage(
        pokeBOverall,
        pokeAMaxDef,
        pokeBOverall.fastMove
    );

// A CMP point exists when A can out-attack B's lowest-attack spread (strictly more)
// but can't beat every one of B's spreads' attack with its weakest spread.
function cmpPointExists(){
    return pokeBOverall.stats.atk < pokeAMaxAtk.stats.atk
        && pokeBCmp.stats.atk >= aProfileCache.minAtk;
}

function computeFullCmp(ranBreakpointCmpChecks){
const cmpScenarios = { "0s": null, "1s": null, "2s": null };


if(
    !ranBreakpointCmpChecks &&
    pokeAOverall.stats.atk <= pokeBCmp.stats.atk &&
    pokeBCmp.stats.atk < pokeAMaxAtk.stats.atk
){

    if(!aProfileCache.sortedSpreads){

        aProfileCache.sortedSpreads =
            pokeADefault.generateIVCombinations("overall", 1, 4096)
                .map(c => ({
                    c,
                    product: Math.round(c.atk * c.def * c.hp * 1e4) / 1e4
                }))
                .sort((x, y) =>
                    (y.product - x.product) ||
                    (y.c.hp - x.c.hp) ||
                    (y.c.ivs.hp - x.c.ivs.hp)
                )
                .map(x => x.c);
    }

    const sorted = aProfileCache.sortedSpreads;

    // highest stat product spreads that out-attack B's default / cmpSpread
    const cmpCheckDefault =
        sorted.find(c => c.atk > pokeBDefault.stats.atk) || null;

    const cmpCheckCmp =
        sorted.find(c => c.atk > pokeBCmp.stats.atk) || null;

    const winsAt = (aProfile, combo, bProfile, shields) =>
        ratingToResult(
            simulateBattle(
                pokeAId, aProfile, pokeBId, bProfile, shields, combo
            ).pokeARating
        ) === "win";

    const cmpDetail = {};

    for(const shields of [0,1,2]){

        const key = `${shields}s`;

        const control = winsAt("overall", null, "cmp", shields);

        if(control){
            continue;               // already won: nothing to do with CMP
        }

        const cmpWins = [
            cmpCheckDefault
                ? winsAt("spread", cmpCheckDefault, "default", shields)
                : null,
            cmpCheckCmp
                ? winsAt("spread", cmpCheckCmp, "cmp", shields)
                : null,
            winsAt("atk", null, "cmp", shields)
        ].filter(r => r !== null);

        cmpDetail[key] = cmpWins;

        if(cmpWins.length && cmpWins.every(Boolean)){
            cmpScenarios[key] = "FULL";
        } else if(cmpWins.some(Boolean)){
            cmpScenarios[key] = "MAY";
        }
    }

    if(false){
        console.error(
            `[FULLCMP] ${pokeADefault.speciesName} vs ${pokeBDefault.speciesName}`,
            JSON.stringify(cmpScenarios), JSON.stringify(cmpDetail)
        );
    }
}

return cmpScenarios;
}

// --------------------------------------------------
// Breakpoint Exists?
// --------------------------------------------------

const breakpointExists =
    BP5_Damage > BP1_Damage;

const bulkpointExists =
    BK5_Damage < BK1_Damage;

// --------------------------------------------------
// No Breakpoint OR Bulkpoint
// --------------------------------------------------

if(
    !breakpointExists &&
    !bulkpointExists
){

    return (
            {
                pokeA:
                    pokeADefault.speciesName,

                pokeB:
                    pokeBDefault.speciesName,

            breakpoint: {
                exists: false,
                overallTier: 4,
                shieldTiers: {
                    "0s": 4,
                    "1s": 4,
                    "2s": 4
                },
                cmpSuspect: { "0s": false, "1s": false, "2s": false },
                guaranteedBP: 0,
                defaultBP: 0
            },

            cmp: {
                atkLow: pokeBOverall.stats.atk,
                atkHigh: pokeBCmp.stats.atk,
                exists: cmpPointExists(),
                scenarios: computeFullCmp(false)
            },

            bulkpoint: {
                exists: false,
                overallTier: 4,
                shieldTiers: {
                    "0s": 4,
                    "1s": 4,
                    "2s": 4
                },
                likelyBK: 0,
                highrankBK: 0
            }
            }
    );
}

// --------------------------------------------------
// Breakpoint / Bulkpoint Stat Targets
// --------------------------------------------------

let guaranteedBP = 0;
let defaultBP = 0;

let likelyBK = 0;
let highrankBK = 0;

// -------------------------
// Breakpoints
// -------------------------

if (breakpointExists) {

    // Attack needed to break through
    // maxDef defender

    guaranteedBP =
        DamageCalculator.breakpoint(
            pokeAOverall,
            pokeBMaxDef,
            BP1_Damage + 1,
            pokeBMaxDef.getEffectiveStat(1),
            pokeBDefault.typeEffectiveness[fastMove.type],
            fastMove
        );

    // If impossible even with maxAtk,
    // report 0

    if (
        guaranteedBP >
        pokeAMaxAtk.stats.atk
    ) {
        guaranteedBP = 0;
    }

    // Attack needed to break through
    // default defender

    defaultBP =
        DamageCalculator.breakpoint(
            pokeAOverall,
            pokeBDefault,
            BP1_Damage + 1,
            pokeBDefault.getEffectiveStat(1),
            pokeBDefault.typeEffectiveness[fastMove.type],
            fastMove
        );
}


// -------------------------
// Bulkpoints
// -------------------------

if (bulkpointExists) {

    likelyBK =
        DamageCalculator.bulkpoint(
            pokeBCmp,
            pokeADefault,
            BK1_Damage - 1,
            pokeBCmp.getEffectiveStat(0),
            pokeADefault.typeEffectiveness[pokeBDefault.fastMove.type],
            pokeBCmp.fastMove
        );

    if (
        likelyBK >
        pokeAMaxDef.stats.def
    ) {
        likelyBK = 0;
    }

    highrankBK =
        DamageCalculator.bulkpoint(
            pokeBOverall,
            pokeADefault,
            BK1_Damage - 1,
            pokeBOverall.getEffectiveStat(0),
            pokeADefault.typeEffectiveness[pokeBDefault.fastMove.type],
            pokeBOverall.fastMove
        );
}

const breakpointMatches = [

    {
        name: "BP1",
        profile: "maxOverall_vs_maxDef",
        damage: BP1_Damage,
        pokeAProfile: "overall",
        pokeBProfile: "def"
    },

    {
        name: "BP2",
        profile: "maxOverall_vs_maxOverall",
        damage: BP2_Damage,
        pokeAProfile: "overall",
        pokeBProfile: "overall"
    },

    {
        name: "BP3",
        profile: "default_vs_maxOverall",
        damage: BP3_Damage,
        pokeAProfile: "default",
        pokeBProfile: "overall"
    },

    {
        name: "BP4",
        profile: "cmpSpread_vs_maxOverall",
        damage: BP4_Damage,
        pokeAProfile: "cmp",
        pokeBProfile: "overall"
    },

    {
        name: "BP5",
        profile: "maxAtk_vs_maxOverall",
        damage: BP5_Damage,
        pokeAProfile: "atk",
        pokeBProfile: "overall"
    }
];

const bulkpointMatches = [

    {
        name: "BK1",
        profile: "default_vs_cmpSpread",
        damage: BK1_Damage,
        pokeAProfile: "default",
        pokeBProfile: "cmp"
    },

    {
        name: "BK2",
        profile: "maxOverall_vs_cmpSpread",
        damage: BK2_Damage,
        pokeAProfile: "overall",
        pokeBProfile: "cmp"
    },

    {
        name: "BK3",
        profile: "maxDef_vs_cmpSpread",
        damage: BK3_Damage,
        pokeAProfile: "def",
        pokeBProfile: "cmp"
    },

    {
        name: "BK4",
        profile: "maxDef_vs_default",
        damage: BK4_Damage,
        pokeAProfile: "def",
        pokeBProfile: "default"
    },

    {
        name: "BK5",
        profile: "maxDef_vs_maxOverall",
        damage: BK5_Damage,
        pokeAProfile: "def",
        pokeBProfile: "overall"
    }
];


for(const match of bulkpointMatches){

    const shieldResults = [];

    for(const shields of [0,1,2]){

        const battleResult =
            simulateBattle(
                pokeAId,
                match.pokeAProfile,
                pokeBId,
                match.pokeBProfile,
                shields
            );

        shieldResults.push({

            shields,

            rating:
                battleResult.pokeARating,

            result:
                ratingToResult(
                    battleResult.pokeARating
                )
        });
    }

    bulkpointResults.push({

        match:
            match.name,

        profile:
            match.profile,

        damage:
            match.damage,

        shieldResults
    });
}



for(const match of breakpointMatches){

    const shieldResults = [];

    for(const shields of [0,1,2]){

        const battleResult =
            simulateBattle(
                pokeAId,
                match.pokeAProfile,
                pokeBId,
                match.pokeBProfile,
                shields
            );

        shieldResults.push({

            shields,

            rating:
                battleResult.pokeARating,

            result:
                ratingToResult(
                    battleResult.pokeARating
                )
        });
    }

    // Attack stats of both Pokemon in this match (PvPoke decides charged
    // move priority from these raw attack stats). Used to spot flips that
    // are really caused by CMP rather than by the breakpoint.
    const aProfiles = {
        overall: pokeAOverall, default: pokeADefault, cmp: pokeACmp,
        atk: pokeAMaxAtk, def: pokeAMaxDef
    };
    const bProfiles = {
        overall: pokeBOverall, default: pokeBDefault, cmp: pokeBCmp,
        def: pokeBMaxDef
    };

    breakpointResults.push({

        match:
            match.name,

        profile:
            match.profile,

        damage:
            match.damage,

        aAtk:
            aProfiles[match.pokeAProfile].stats.atk,

        bAtk:
            bProfiles[match.pokeBProfile].stats.atk,

        shieldResults
    });
}


// --------------------------------------------------
// Breakpoint Tier Calculation
// --------------------------------------------------

const baseDamage =
    BP1_Damage;

const baseMatches =
    breakpointResults.filter(
        m => m.damage === baseDamage
    );

const higherDamageMatches =
    breakpointResults.filter(
        m => m.damage > baseDamage
    );

const breakpointShieldTiers = {

    "0s": 4,
    "1s": 4,
    "2s": 4
};

for(const shields of [0,1,2]){

    const baseShieldResults =
        baseMatches.map(
            match =>
                match.shieldResults.find(
                    r =>
                        r.shields === shields
                )
        );

    const higherShieldResults =
        higherDamageMatches.map(
            match =>
                match.shieldResults.find(
                    r =>
                        r.shields === shields
                )
        );

    const everyImprovedWins =
        higherShieldResults.every(
            r =>
                r.result === "win"
        );

    const everyBaseNotWinning =
        baseShieldResults.every(
            r =>
                r.result !== "win"
        );

    const atLeastOneBaseNotWinning =
        baseShieldResults.some(
            r =>
                r.result !== "win"
        );

    const atLeastOneImprovedWins =
        higherShieldResults.some(
            r =>
                r.result === "win"
        );

    const shieldKey =
    `${shields}s`;

// -------------------------
// Tier 1
// -------------------------

if(
    everyImprovedWins &&
    everyBaseNotWinning
){
    breakpointShieldTiers[
        shieldKey
    ] = 1;

    continue;
}

// -------------------------
// Tier 2
// -------------------------

if(
    everyImprovedWins &&
    atLeastOneBaseNotWinning
){
    breakpointShieldTiers[
        shieldKey
    ] = 2;

    continue;
}

// -------------------------
// Tier 3
// -------------------------

if(
    atLeastOneImprovedWins &&
    atLeastOneBaseNotWinning
){
    breakpointShieldTiers[
        shieldKey
    ] = 3;

    continue;
}

}

// --------------------------------------------------
// CMP suspects
//
// A flipped shield scenario is "CMP-suspect" when a winning (higher
// damage) match is one where A's attack passes B's, while a non-winning
// base match is one where it doesn't. In that case the flip might come
// from charged move priority instead of the breakpoint.
// --------------------------------------------------

const cmpSuspect = { "0s": false, "1s": false, "2s": false };

for(const shields of [0,1,2]){

    const key = `${shields}s`;

    if(breakpointShieldTiers[key] >= 4){
        continue;
    }

    const isWin = m =>
        m.shieldResults.find(r => r.shields === shields).result === "win";

    const improvedWithCmp =
        higherDamageMatches.some(m => isWin(m) && m.aAtk > m.bAtk);

    const baseWithoutCmp =
        baseMatches.some(m => !isWin(m) && !(m.aAtk > m.bAtk));

    cmpSuspect[key] = improvedWithCmp && baseWithoutCmp;
}

// --------------------------------------------------
// CMP vs breakpoint checks
//
// For every suspect matchup, two checks (vs default B, vs max-defense B)
// each use three of A's spreads:
//   control   Rank 1 (best stat product)
//   BreakCheck  best stat product that reaches the breakpoint
//   CMPCheck    best stat product whose attack beats B's attack
// A spread's flags (breakpoint? CMP?) tell what its win can be credited to.
// --------------------------------------------------

const cmpVerdict = { "0s": null, "1s": null, "2s": null };
const cmpDiag = [];

function verdictFromEvidence(ev){

    // ev.TF = has breakpoint, no CMP; ev.FT = CMP, no breakpoint;
    // ev.TT = both. true/false = won/lost; null = no such spread.

    if(ev.TF === true){ return "BP"; }          // breakpoint alone is enough
    if(ev.FT === true){ return "CMPONLY"; }     // CMP alone is enough

    if(ev.TT === true){

        if(ev.FT === false){ return "BOTH"; }   // CMP alone fails
        if(ev.TF === false){ return "CMP"; }    // breakpoint alone fails
    }

    return null;
}

function combineVerdicts(v1, v2){

    const vs = [v1, v2].filter(Boolean);

    if(vs.length === 0){ return "UNKNOWN"; }

    if(vs.length === 1 || v1 === v2){
        return vs[0] === "CMP" ? "CMPONLY" : vs[0];
    }

    // "CMP" (required, breakpoint can't be separated) fits CMPONLY or BOTH
    if(vs.includes("CMP")){
        const other = vs.find(v => v !== "CMP");
        return other === "BP" ? "CONFLICT" : other;
    }

    return "CONFLICT";
}

if(
    breakpointExists &&
    Object.values(cmpSuspect).some(Boolean)
){

    if(!aProfileCache.sortedSpreads){

        // Best stat product first (ties: higher HP), like the app ranks them
        aProfileCache.sortedSpreads =
            pokeADefault.generateIVCombinations("overall", 1, 4096)
                .map(c => ({
                    c,
                    product: Math.round(c.atk * c.def * c.hp * 1e4) / 1e4
                }))
                .sort((x, y) =>
                    (y.product - x.product) ||
                    (y.c.hp - x.c.hp) ||
                    (y.c.ivs.hp - x.c.ivs.hp)
                )
                .map(x => x.c);
    }

    const sortedSpreads = aProfileCache.sortedSpreads;

    const checkSetups = [
        {
            name: "vsDefault",
            bProfile: "default",
            bMon: pokeBDefault,
            bpNeeded: defaultBP
        },
        {
            name: "vsMaxDef",
            bProfile: "def",
            bMon: pokeBMaxDef,
            bpNeeded: guaranteedBP > 0 ? guaranteedBP : null
        }
    ];

    const perCheck = checkSetups.map(chk => {

        const bAtk = chk.bMon.stats.atk;

        const hasBp = c => chk.bpNeeded !== null && c.atk >= chk.bpNeeded - 1e-9;
        const hasCmp = c => c.atk > bAtk;

        const breakSpread =
            chk.bpNeeded === null
                ? null
                : sortedSpreads.find(c => hasBp(c)) || null;

        const cmpSpread = sortedSpreads.find(c => hasCmp(c)) || null;

        const won = (aProfile, combo, shields) =>
            ratingToResult(
                simulateBattle(
                    pokeAId, aProfile, pokeBId, chk.bProfile, shields, combo
                ).pokeARating
            ) === "win";

        const wins = {};

        for(const shields of [0,1,2]){

            const entry = {
                control: won("overall", null, shields),
                break: breakSpread ? won("spread", breakSpread, shields) : null,
                cmp: cmpSpread ? won("spread", cmpSpread, shields) : null
            };

            wins[`${shields}s`] = entry;
        }

        // Sort the (up to two) spreads into flag classes
        const classOf = c => (hasBp(c) ? "T" : "F") + (hasCmp(c) ? "T" : "F");

        const same = breakSpread && cmpSpread && breakSpread === cmpSpread;

        cmpDiag.push({
            check: chk.name,
            bAtk,
            bpNeeded: chk.bpNeeded,
            breakAtk: breakSpread ? breakSpread.atk : null,
            cmpAtk: cmpSpread ? cmpSpread.atk : null,
            breakClass: breakSpread ? classOf(breakSpread) : null,
            cmpClass: cmpSpread ? classOf(cmpSpread) : null,
            wins
        });

        return { breakSpread, cmpSpread, same, wins, classOf };
    });

    for(const shields of [0,1,2]){

        const key = `${shields}s`;

        if(!cmpSuspect[key]){
            continue;
        }

        const verdicts = perCheck.map(pc => {

            const w = pc.wins[key];

            if(w.control){
                return null;                    // already wins: no flip to explain
            }

            const ev = { TF: null, FT: null, TT: null };

            if(pc.breakSpread){ ev[pc.classOf(pc.breakSpread)] = w.break; }

            if(pc.cmpSpread && !pc.same){ ev[pc.classOf(pc.cmpSpread)] = w.cmp; }

            return verdictFromEvidence(ev);
        });

        cmpVerdict[key] = combineVerdicts(verdicts[0], verdicts[1]);
    }
}

// --------------------------------------------------
// Full CMP analysis
//
// For matchups the breakpoint step did NOT already check for CMP, look for
// CMP-dependent flips directly. It applies when B's cmpSpread attack sits
// between A's Rank 1 attack and A's max attack: A's Rank 1 spread loses CMP
// to it, but some of A's spreads win it.
//
//   control  Rank 1 vs B cmpSpread                (A loses CMP)
//   b        CMPCheckDefault vs B default         (A wins CMP)
//   c        CMPCheckCMP vs B cmpSpread           (A wins CMP)
//   d        max attack vs B cmpSpread            (A wins CMP)
//
// Per shield scenario: won by the control -> not CMP-related (ignored);
// lost by the control but won in every CMP-winning matchup -> "FULL"
// (CMP-dependent); won in at least one of them -> "MAY" (may flip).
// --------------------------------------------------

const cmpScenarios = computeFullCmp(
    breakpointExists && Object.values(cmpSuspect).some(Boolean)
);

if(false){
    console.error(
        `[CMP] ${pokeADefault.speciesName} vs ${pokeBDefault.speciesName}`,
        JSON.stringify(breakpointShieldTiers), JSON.stringify(cmpSuspect)
    );
    console.error("[CMP] verdicts", JSON.stringify(cmpVerdict));
    for(const d of cmpDiag){ console.error("[CMP] ", JSON.stringify(d)); }
    for(const m of breakpointResults){
        console.error(
            `[CMP]   ${m.match} ${m.profile} dmg=${m.damage}`,
            `aAtk=${m.aAtk.toFixed(2)} bAtk=${m.bAtk.toFixed(2)}`,
            m.shieldResults.map(r => r.shields + "s:" + r.result).join(" ")
        );
    }
}

const breakpointTier =
    (
        !breakpointExists ||
        higherDamageMatches.length === 0 ||
        BP2_Damage > BP1_Damage
    )
        ? 4
        : Math.min(
            breakpointShieldTiers["0s"],
            breakpointShieldTiers["1s"],
            breakpointShieldTiers["2s"]
        );


// --------------------------------------------------
// Bulkpoint Tier Calculation
// --------------------------------------------------

const bulkBaseDamage = BK1_Damage;

const baseBulkMatches =
    bulkpointResults.filter(
        m => m.damage === bulkBaseDamage
    );

const loweredDamageMatches =
    bulkpointResults.filter(
        m => m.damage < bulkBaseDamage
    );


const bulkpointShieldTiers = {

    "0s": 4,
    "1s": 4,
    "2s": 4
};

for(const shields of [0,1,2]){

    const baseShieldResults =
        baseBulkMatches.map(
            match =>
                match.shieldResults.find(
                    r =>
                        r.shields === shields
                )
        );

    const higherShieldResults =
        loweredDamageMatches.map(
            match =>
                match.shieldResults.find(
                    r =>
                        r.shields === shields
                )
        );

    const everyImprovedWins =
        higherShieldResults.every(
            r =>
                r.result === "win"
        );

    const everyBaseNotWinning =
        baseShieldResults.every(
            r =>
                r.result !== "win"
        );

    const atLeastOneBaseNotWinning =
        baseShieldResults.some(
            r =>
                r.result !== "win"
        );

    const atLeastOneImprovedWins =
        higherShieldResults.some(
            r =>
                r.result === "win"
        );

    const shieldKey =
    `${shields}s`;

// -------------------------
// Tier 1
// -------------------------

if(
    everyImprovedWins &&
    everyBaseNotWinning
){
    bulkpointShieldTiers[
        shieldKey
    ] = 1;

    continue;
}

// -------------------------
// Tier 2
// -------------------------

if(
    everyImprovedWins &&
    atLeastOneBaseNotWinning
){
    bulkpointShieldTiers[
        shieldKey
    ] = 2;

    continue;
}

// -------------------------
// Tier 3
// -------------------------

if(
    atLeastOneImprovedWins &&
    atLeastOneBaseNotWinning
){
    bulkpointShieldTiers[
        shieldKey
    ] = 3;

    continue;
}

}


const bulkpointTier =
    (
        !bulkpointExists ||
        loweredDamageMatches.length === 0
    )
        ? 4
        : Math.min(
            bulkpointShieldTiers["0s"],
            bulkpointShieldTiers["1s"],
            bulkpointShieldTiers["2s"]
        );

// --------------------------------------------------
// Output
// --------------------------------------------------

const output = {

    pokeA:
        pokeADefault.speciesName,

    pokeB:
        pokeBDefault.speciesName,

    breakpoint: {

        exists:
            breakpointExists,

        overallTier:
            breakpointTier,

        shieldTiers:
            breakpointShieldTiers,

        cmpSuspect:
            cmpSuspect,

        // "BP" breakpoint only / "CMPONLY" / "BOTH" (needs both) /
        // "CONFLICT" (checks disagree) / "UNKNOWN" / null (not a suspect)
        cmpVerdict:
            cmpVerdict,

        fastMove:
            pokeADefault.fastMove.name,

        guaranteedBP:
            guaranteedBP,

        defaultBP:
            defaultBP
    },

    // Attack range for the CMP section: from B's Rank 1 attack to B's
    // cmpSpread attack (highest attack among its top-200 spreads).
    // Beating the number needs strictly MORE attack (ties give no priority).
    cmp: {
        atkLow: pokeBOverall.stats.atk,
        atkHigh: pokeBCmp.stats.atk,
        // true when some IV spreads win CMP vs this opponent and others don't
        exists: cmpPointExists(),
        // from the full CMP analysis: "FULL" / "MAY" / null per shield scenario
        scenarios: cmpScenarios
    },

    bulkpoint: {

        exists:
            bulkpointExists,

        overallTier:
            bulkpointTier,

        shieldTiers:
            bulkpointShieldTiers,

        fastMove:
            pokeBDefault.fastMove.name,

        likelyBK:
            likelyBK,

        highrankBK:
            highrankBK
    }
};

return output;
}

// --------------------------------------------------

// --------------------------------------------------
// Messages
// --------------------------------------------------

function post(m){ self.postMessage(m); }

function runSingle(pokeAId){
    const pokeAInfo = parsePokemonInput(pokeAId.toLowerCase());
    const metaList = rankingsData.map(entry => entry.speciesId);
    const results = [], failures = [];
    aProfileCache = null;

    for (let i = 0; i < metaList.length; i++) {
        try {
            results.push(analyzeMatchup(pokeAInfo, parsePokemonInput(metaList[i].toLowerCase())));
        } catch (err) {
            failures.push({ pokeB: metaList[i], error: String(err && err.message || err) });
        }
        if ((i + 1) % 25 === 0 || i === metaList.length - 1) {
            post({ type: "progress", done: i + 1, total: metaList.length });
        }
    }

    // Every valid IV spread at the league CP cap: [atkIV, defIV, hpIV, level, cp, atk, def, hp]
    let spreads = [];
    try {
        const spreadPoke = createPokemon(pokeAInfo.speciesId, "default", newBattle(), pokeAInfo.customFastMove);
        spreads = spreadPoke.generateIVCombinations("overall", 1, 4096)
            .map(c => [c.ivs.atk, c.ivs.def, c.ivs.hp, c.level, c.cp, c.atk, c.def, c.hp]);
    } catch (err) {}

    post({ type: "done", results, failures, spreads });
}

function runMeta(list){
    const metaList = list.map(x => String(x).toLowerCase());
    const total = metaList.length * metaList.length;
    let done = 0;
    const pokemon = [];

    for (const aInput of metaList) {
        aProfileCache = null;
        const pokeAInfo = parsePokemonInput(aInput);
        const results = [], failures = [];

        for (const bInput of metaList) {   // mirror matches included
            try {
                results.push(analyzeMatchup(pokeAInfo, parsePokemonInput(bInput)));
            } catch (err) {
                failures.push({ pokeB: bInput, error: String(err && err.message || err) });
            }
            done++;
            if (done % 25 === 0 || done === total) post({ type: "progress", done, total });
        }
        pokemon.push({ speciesId: aInput, results, failures });
    }
    post({ type: "done", pokemon });
}

self.onmessage = async (ev) => {
    const m = ev.data;
    try {
        if (m.cmd === "init") {
            LEAGUE = m.league;
            CUP = m.cup || "all";
            await loadPvPoke(m.bases);
            post({
                type: "ready",
                base: usedBase,
                catalog: rankingsData.map(e => ({ id: e.speciesId, name: e.speciesName }))
            });
        } else if (m.cmd === "single") {
            runSingle(m.pokeA);
        } else if (m.cmd === "meta") {
            runMeta(m.list);
        }
    } catch (err) {
        post({ type: "error", message: String(err && err.message || err) });
    }
};
