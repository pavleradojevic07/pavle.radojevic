// ── KZS game-by-game stats (Basketball page) ─────────────────────────────────
// Reads the public KZS API (the same JSON kzs.si itself loads), so a visitor's browser never
// talks to KZS. Results are cached in D1: finished games are fetched once and kept, the final
// JSON is rebuilt at most every 10 minutes.
const KZS_API = 'https://api.kzs.si/api/v1/public';
const KZS_PLAYER_ID = 108821;
const KZS_PROFILE_URL = 'https://www.kzs.si/igralec/108821?tab=tekme';
const KZS_FETCH_BUDGET = 30;              // new box scores per request; keeps us under the 50-subrequest cap
const KZS_TTL_MS = 10 * 60 * 1000;
const KZS_PARTIAL_TTL_MS = 45 * 1000;     // while some games are still being filled in, retry sooner
const KZS_CACHE_KEY = 'stats:v1';

// Which KZS competitions feed which chart. Names are matched loosely because KZS adds sponsor/region text.
const KZS_GROUPS = [
  { key: 'senior', label: '2. SKL \u2013 Redni del',
    name: n => /2\.\s*SKL/i.test(n) && !/U\s?\d\d|fantje|mladinci|kadet|cicibani/i.test(n),
    phase: p => /^redni del$/.test(p) },
  { key: 'u20', label: 'U20 \u00b7 1.B SKL (1. del + 2. del)',
    name: n => /U\s?20/i.test(n) && /1\.\s*B\s*SKL/i.test(n),
    phase: p => /^[12]\.\s*del$/.test(p) }
];

// Keys are compared lower-cased with everything but a-z/0-9 removed ("firstTeam" == "first_team").
const kzsKey = k => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');
// ── CORS + routing for the portfolio frontend ──
const CORS_HEADERS = {
    'Access-Control-Allow-Origin': 'https://pavleradojevic07.github.io',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Accept, Content-Type',
    'Vary': 'Origin'
};

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);

        // CORS preflight
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: CORS_HEADERS });
        }

        // Optional: only allow the stats route
        if (url.pathname === '/' || url.pathname === '/api/kzs-stats') {
            try {
                const data = await getKzsStats(env, {
                    debug: url.searchParams.has('debug'),
                    force: url.searchParams.has('force')
                });
                return new Response(JSON.stringify(data), {
                    headers: {
                        ...CORS_HEADERS,
                        'Content-Type': 'application/json; charset=utf-8',
                        'Cache-Control': 'public, max-age=60'
                    }
                });
            } catch (e) {
                return new Response(JSON.stringify({ error: String(e && e.message || e) }), {
                    status: 500,
                    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
                });
            }
        }

        return new Response('Not found', { status: 404, headers: CORS_HEADERS });
    }
};

function kzsFlat(o, prefix = '', out = {}, depth = 0) {
  if (o === null || typeof o !== 'object' || depth > 6) return out;
  for (const [k, v] of Object.entries(o)) {
    const key = prefix + kzsKey(k);
    if (v !== null && typeof v === 'object') kzsFlat(v, key + '.', out, depth + 1);
    else out[key] = v;
  }
  return out;
}

// Exact key first, then any nested key ending in that name.
function kzsPick(f, ...names) {
  for (const n of names) if (n in f) return f[n];
  for (const n of names) for (const k in f) if (k.endsWith('.' + n)) return f[k];
  return undefined;
}

function kzsRows(b) {
  if (Array.isArray(b)) return b;
  if (!b || typeof b !== 'object') return [];
  for (const k of ['data', 'content', 'items', 'results', 'rows', 'matches', 'competitions', 'seasons']) {
    if (Array.isArray(b[k])) return b[k];
  }
  if (b.data && typeof b.data === 'object') return kzsRows(b.data);
  for (const v of Object.values(b)) if (Array.isArray(v)) return v;
  return [];
}

const KZS_TEAM_ID_RE = /(^|\.)(teamid|team\.id)$/;
const KZS_PLAYER_ID_RE = /(^|\.)(playerid|player\.id)$/;
const kzsTeamIds = f => Object.keys(f).filter(k => KZS_TEAM_ID_RE.test(k)).map(k => Number(f[k]));

async function kzsGet(path, params = {}) {
  const u = new URL(KZS_API + path);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  const res = await fetch(u.toString(), {
    headers: { 'Accept': 'application/json', 'User-Agent': 'pavleradojevic07.github.io personal portfolio stats' },
    cf: { cacheTtl: 300, cacheEverything: true },
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw new Error(`KZS ${path} answered ${res.status}`);
  return res.json();
}

// Walk a box-score response and return one entry per player row, tagged with the team it sits under.
function kzsCollectPlayers(node, ctx, out, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return;
  if (Array.isArray(node)) { for (const n of node) kzsCollectPlayers(n, ctx, out, depth + 1); return; }
  const own = {};
  for (const [k, v] of Object.entries(node)) own[kzsKey(k)] = v;
  const next = { ...ctx };
  const tid = own.teamid !== undefined ? own.teamid : (own.team && own.team.id);
  if (tid !== undefined && tid !== null && typeof tid !== 'object') next.teamId = tid;
  const tname = own.teamname !== undefined ? own.teamname : (own.team && own.team.name);
  if (typeof tname === 'string') next.teamName = tname;
  if (typeof own.teamside === 'string') next.side = own.teamside;
  const pid = own.playerid !== undefined ? own.playerid : (own.player && typeof own.player === 'object' ? own.player.id : undefined);
  if (pid !== undefined && pid !== null && typeof pid !== 'object') {
    out.push({ ctx: next, f: kzsFlat(node), pid: Number(pid) });
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (!v || typeof v !== 'object') continue;
    const nk = kzsKey(k);
    const c2 = { ...next };
    if (nk === 'firstteam' || nk === 'hometeam') c2.side = 'home';
    else if (nk === 'secondteam' || nk === 'awayteam') c2.side = 'away';
    kzsCollectPlayers(v, c2, out, depth + 1);
  }
}

// Returns a game object, {dnp:true} if he did not play, or null if the box score is not available yet.
function kzsExtractGame(matchId, dateIso, body) {
  const rows = [];
  kzsCollectPlayers(body, {}, rows);
  if (!rows.length) return null;
  const me = rows.find(r => r.pid === KZS_PLAYER_ID);
  if (!me || kzsPick(me.f, 'played') === false) return { dnp: true };
  const num = (f, ...names) => { const n = Number(kzsPick(f, ...names)); return Number.isFinite(n) ? n : 0; };
  const teamKey = r => String(r.ctx.teamId !== undefined ? r.ctx.teamId : (r.ctx.side || ''));
  const myKey = teamKey(me);
  const keys = new Set(rows.map(teamKey));
  let pf = 0, pa = 0, opp = '';
  for (const r of rows) {
    const p = num(r.f, 'points');
    if (teamKey(r) === myKey) pf += p;
    else { pa += p; if (!opp && r.ctx.teamName) opp = r.ctx.teamName; }
  }
  const twoSides = keys.size > 1;
  const side = String(me.ctx.side || '').toLowerCase();
  return {
    id: matchId, date: dateIso, opp: opp || 'Opponent',
    home: side ? /home|first/.test(side) : null,
    pf: twoSides ? pf : null, pa: twoSides ? pa : null, win: twoSides ? pf > pa : null,
    pts: num(me.f, 'points'),
    reb: num(me.f, 'totalrebounds', 'rebounds'),
    ast: num(me.f, 'assists'),
    min: Math.round(num(me.f, 'minutes', 'mins'))
  };
}

async function kzsCacheGet(db) {
  const r = await db.prepare('SELECT value, updated_at FROM kzs_cache WHERE key = ?').bind(KZS_CACHE_KEY).first();
  if (!r) return null;
  try { return { value: JSON.parse(r.value), updatedAt: Number(r.updated_at) }; } catch (e) { return null; }
}

async function kzsCacheSet(db, value) {
  await db.prepare('INSERT OR REPLACE INTO kzs_cache (key, value, updated_at) VALUES (?, ?, ?)')
    .bind(KZS_CACHE_KEY, JSON.stringify(value), Date.now()).run();
}

async function kzsBuild(env, dbg) {
  const log = (...a) => { if (dbg) dbg.push(a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  const db = env.DB;

  // 1. Current season
  const seasons = kzsRows(await kzsGet('/seasons/', { limit: 1000 })).map(r => {
    const f = kzsFlat(r);
    return { id: kzsPick(f, 'id'), name: String(kzsPick(f, 'name') || ''), active: kzsPick(f, 'isactive', 'active') === true };
  }).filter(s => s.id !== undefined && s.id !== null);
  seasons.sort((a, b) => (parseInt(b.name, 10) || 0) - (parseInt(a.name, 10) || 0));
  const season = seasons.find(s => s.active) || seasons[0];
  if (!season) throw new Error('KZS returned no seasons');
  log('season', season);

  // 2. Competitions of that season
  let comps = kzsRows(await kzsGet('/competitions/', { limit: 10000, season: season.id }));
  const inSeason = r => { const n = kzsPick(kzsFlat(r), 'seasonname', 'season.name'); return !n || String(n) === season.name; };
  if (!comps.filter(inSeason).length) comps = kzsRows(await kzsGet('/competitions/', { limit: 10000 }));
  comps = comps.filter(inSeason).map(r => { const f = kzsFlat(r); return { id: kzsPick(f, 'id'), name: String(kzsPick(f, 'name') || '') }; });
  log('competitions in season', comps.length, 'sample', comps.slice(0, 5));

  // 3. Per group: which competition(s) is he in, and for which team?
  const memoRows = (await db.prepare('SELECT match_id, data FROM kzs_games WHERE player_id = ?').bind(KZS_PLAYER_ID).all()).results || [];
  const memo = new Map(memoRows.map(r => [Number(r.match_id), JSON.parse(r.data)]));
  let budget = KZS_FETCH_BUDGET;
  let partial = false;
  const groups = {};

  for (const g of KZS_GROUPS) {
    const out = { label: g.label, found: false, competitions: [], games: [] };
    groups[g.key] = out;
    const candidates = comps.filter(c => g.name(c.name));
    log(g.key, 'candidate competitions', candidates);
    const jobs = [];
    for (const c of candidates) {
      let board;
      try {
        board = kzsRows(await kzsGet(`/competitions/${c.id}/playerStats`, { limit: 1000, statsCategory: 'PTS', orderType: 'AVERAGE', sortBy: 'avg', sort: 'DESC' }));
      } catch (e) { log(g.key, c.id, 'leaderboard failed', String(e.message || e)); continue; }
      const row = board.map(kzsFlat).find(f => Object.keys(f).some(k => KZS_PLAYER_ID_RE.test(k) && Number(f[k]) === KZS_PLAYER_ID));
      if (!row) { log(g.key, c.id, 'player not on leaderboard (rows:', board.length + ')'); continue; }
      const teamId = kzsTeamIds(row)[0];
      log(g.key, c.id, 'found on team', teamId);
      out.found = true;
      out.competitions.push(c.name);
      jobs.push({ c, teamId });
    }

    // 4. Finished games of his team in those competitions
    const wanted = [];
    for (const { c, teamId } of jobs) {
      const list = kzsRows(await kzsGet('/matches/', { limit: 1000, competitionId: c.id }));
      if (dbg && list[0]) log(g.key, 'first match keys', Object.keys(kzsFlat(list[0])).slice(0, 60));
      for (const m of list) {
        const f = kzsFlat(m);
        const status = String(kzsPick(f, 'status') || 'FINISHED');
        if (!/finished|final|ended/i.test(status)) continue;
        if (teamId !== undefined && !kzsTeamIds(f).includes(Number(teamId))) continue;
        const phase = String(kzsPick(f, 'competitionphasename') || '').trim().toLowerCase();
        if (phase && !g.phase(phase)) continue;
        const id = Number(kzsPick(f, 'id', 'matchid'));
        if (!Number.isFinite(id)) continue;
        wanted.push({ id, date: String(kzsPick(f, 'datetime') || '') });
      }
    }
    log(g.key, 'finished games for his team', wanted.length);

    // 5. Box score for each (memoised in D1)
    const todo = [];
    for (const w of wanted) {
      if (memo.has(w.id)) continue;
      if (budget > 0) { todo.push(w); budget--; } else partial = true;
    }
    for (let i = 0; i < todo.length; i += 5) {
      await Promise.all(todo.slice(i, i + 5).map(async w => {
        try {
          const body = await kzsGet(`/matches/${w.id}/stats`);
          const game = kzsExtractGame(w.id, w.date, body);
          if (game === null) { log(g.key, w.id, 'no box score yet'); return; }
          if (dbg && !memo.size && i === 0) log('sample box-score keys', Object.keys(kzsFlat(Array.isArray(body) ? body[0] : body)).slice(0, 60));
          memo.set(w.id, game);
          await db.prepare('INSERT OR REPLACE INTO kzs_games (match_id, player_id, data, fetched_at) VALUES (?, ?, ?, ?)')
            .bind(w.id, KZS_PLAYER_ID, JSON.stringify(game), new Date().toISOString()).run();
        } catch (e) { log(g.key, w.id, 'box score failed', String(e.message || e)); partial = true; }
      }));
    }

    out.games = wanted.map(w => memo.get(w.id)).filter(x => x && !x.dnp).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  }

  return {
    player: 'Pavle Radojevi\u0107',
    season: season.name,
    updatedAt: new Date().toISOString(),
    partial,
    source: { name: 'KZS', url: KZS_PROFILE_URL },
    groups
  };
}

async function getKzsStats(env, { debug = false, force = false } = {}) {
  const db = env.DB;
  const dbg = debug ? [] : null;
  const cached = await kzsCacheGet(db);
  if (!debug && !force && cached) {
    const age = Date.now() - cached.updatedAt;
    if (age < (cached.value.partial ? KZS_PARTIAL_TTL_MS : KZS_TTL_MS)) return cached.value;
  }
  if (force) await db.prepare('DELETE FROM kzs_games WHERE player_id = ?').bind(KZS_PLAYER_ID).run();
  try {
    const value = await kzsBuild(env, dbg);
    if (!debug) await kzsCacheSet(db, value);
    return debug ? { ...value, debug: dbg } : value;
  } catch (e) {
    console.error('KZS stats failed:', e && e.stack ? e.stack : e);
    if (debug) return { error: String((e && e.message) || e), debug: dbg };
    if (cached) return { ...cached.value, stale: true };
    throw new HttpError(502, 'Game stats are temporarily unavailable');
  }
}