#!/usr/bin/env node
/**
 * 一键更新：抓取线下巡回赛 + 线上赛数据（带本地缓存、增量更新）→ 重新生成 HTML
 *
 * 用法：
 *   node scripts/update.mjs                 更新两个环境并生成 HTML
 *   node scripts/update.mjs --offline-only  只更新线下赛
 *   node scripts/update.mjs --online-only   只更新线上赛
 *   node scripts/update.mjs --no-build      只抓数据不生成 HTML
 *   node scripts/update.mjs --max-new-online N   本次最多新抓 N 场线上赛（调试用）
 */
import fs from "node:fs";
import path from "node:path";
import { CACHE_DIR, ensureDir, readJsonSync, writeJsonAtomic, fetchJson, fetchText, decodeHtml, safeDecodeURI, RateLimiter, isoDate, windowStart } from "./lib/common.mjs";
import {
  WINDOW_MONTHS,
  MIN_PLAYERS,
  DIVISION,
  LABS_BASE,
  PLAY_BASE,
  PLAY_WEB,
  ONLINE_SETTLE_HOURS,
  PLAY_LIMIT,
  HTML_LIMIT,
  LABS_LIMIT,
  CORE_BASE,
  CORE_CACHE_HOURS,
  CORE_LIMIT,
} from "./lib/config.mjs";

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const OFFLINE_ONLY = flags.has("--offline-only");
const ONLINE_ONLY = flags.has("--online-only");
const NO_BUILD = flags.has("--no-build");
const maxNewIdx = argv.indexOf("--max-new-online");
const MAX_NEW_ONLINE = maxNewIdx >= 0 ? Number(argv[maxNewIdx + 1]) || Infinity : Infinity;

const now = new Date();
const cutoff = windowStart(now, WINDOW_MONTHS);
const cutoffMs = cutoff.getTime();
const onlineSettleMs = now.getTime() - ONLINE_SETTLE_HOURS * 3600_000;

const labs = new RateLimiter({ ...LABS_LIMIT, name: "labs" });
const play = new RateLimiter({ ...PLAY_LIMIT, name: "play" });
const web = new RateLimiter({ ...HTML_LIMIT, name: "play-web" });
const core = new RateLimiter({ ...CORE_LIMIT, name: "core-cards" });

function parseUtc(s) {
  if (!s) return NaN;
  let str = String(s).trim().replace(" ", "T");
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) str += "T00:00:00";
  if (!str.endsWith("Z") && !/[+-]\d{2}:?\d{2}$/.test(str)) str += "Z";
  return new Date(str).getTime();
}

function fmtDur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  return m ? `${m} 分 ${s % 60} 秒` : `${s} 秒`;
}

/* ------------------------------------------------------------------ */
/* 卡组归类映射（变种 → 大类），来自 Limitless Labs 全部线下赛事       */
/* ------------------------------------------------------------------ */
async function updateDeckMap(labsTournaments) {
  const file = path.join(CACHE_DIR, "deckmap.json");
  const cached = readJsonSync(file);
  const age = cached?.updatedAt ? Date.now() - new Date(cached.updatedAt).getTime() : Infinity;
  if (cached?.decks && age < 7 * 86400_000) return cached.decks;

  const ids = labsTournaments.map((t) => t.id).join(",");
  const res = await fetchJson(`${LABS_BASE}/aggregate/decks?tournaments=${ids}&division=${DIVISION}`, { limiter: labs, label: "卡组归类映射" });
  if (!res?.ok || !Array.isArray(res.message)) throw new Error("卡组归类映射返回格式异常");
  const decks = {};
  for (const d of res.message) {
    decks[d.identifier] = {
      id: d.identifier,
      name: d.name,
      icons: Array.isArray(d.icons) ? d.icons : String(d.icons || "").split(" ").filter(Boolean),
      supId: d.sup_identifier || d.identifier,
      supName: d.sup_name || d.name,
      supIcons: Array.isArray(d.sup_icons) ? d.sup_icons : String(d.sup_icons || "").split(" ").filter(Boolean),
    };
  }
  await writeJsonAtomic(file, { updatedAt: new Date().toISOString(), decks });
  return decks;
}

/* ------------------------------------------------------------------ */
/* 线下巡回赛（Limitless Labs）                                         */
/* ------------------------------------------------------------------ */
/** 线下赛缓存版本：v2 起跳过双负（winner=-1）等异常结果，并记录每场赛事的卡组人数 */
const OFFLINE_CACHE_VERSION = 2;

async function updateOffline(labsTournaments, deckMap) {
  console.log("\n=== 线下巡回赛（Limitless Labs）===");
  const dir = path.join(CACHE_DIR, "offline");
  await ensureDir(dir);

  const detailsFile = path.join(dir, "details.json");
  const detailsCache = readJsonSync(detailsFile, {});

  const candidates = labsTournaments
    .filter((t) => parseUtc(t.utc_start) >= cutoffMs)
    .sort((a, b) => parseUtc(b.utc_start) - parseUtc(a.utc_start));

  const included = [];
  for (const t of candidates) {
    let detail = detailsCache[t.id];
    // 未开赛 / 进行中的赛事详情会变化，不能永久缓存
    if (!detail || !detail.started || !detail.completed) {
      const res = await fetchJson(`${LABS_BASE}/tournament?id=${t.id}&division=${DIVISION}`, { limiter: labs, label: `线下赛事 ${t.id} 详情` });
      const fresh = res?.ok ? res.message : null;
      if (fresh) {
        detail = fresh;
        detailsCache[t.id] = fresh;
        await writeJsonAtomic(detailsFile, detailsCache);
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    if (!detail) continue;
    if ((detail.players || 0) >= MIN_PLAYERS && detail.started && detail.completed) {
      included.push({ t, detail });
    }
  }
  console.log(`最近 ${WINDOW_MONTHS} 个月候选赛事 ${candidates.length} 场，其中 ≥${MIN_PLAYERS} 人且已结束的 ${included.length} 场`);

  let fetched = 0;
  for (const { t, detail } of included) {
    const file = path.join(dir, `t-${t.id}.json`);
    const cached = readJsonSync(file);
    if (cached && cached.version >= OFFLINE_CACHE_VERSION) continue;
    const rounds = Number(detail.round) || 0;
    const games = [];
    const deckNames = {};
    const started = Date.now();
    let skippedAbnormal = 0;
    for (let r = 1; r <= rounds; r++) {
      const res = await fetchJson(`${LABS_BASE}/pairings?tournamentId=${t.id}&division=${DIVISION}&round=${r}`, { limiter: labs, label: `线下赛事 ${t.id} 第 ${r} 轮` });
      const rows = res?.message || [];
      for (const g of rows) {
        if (!g.player2 || !g.completed) continue; // 轮空 / 未完成
        const a = g.p1_deck;
        const b = g.p2_deck;
        if (!a || !b) continue;
        if (g.p1_deck_name && !deckNames[a]) deckNames[a] = { name: g.p1_deck_name, icons: String(g.p1_icons || "").split(" ").filter(Boolean) };
        if (g.p2_deck_name && !deckNames[b]) deckNames[b] = { name: g.p2_deck_name, icons: String(g.p2_icons || "").split(" ").filter(Boolean) };
        // winner：胜者数字 id；0 = 平局；-1（或其它）= 双负等异常结果，不计入（与 Labs 官方口径一致）
        let result;
        if (g.winner === g.player1) result = 1;
        else if (g.winner === g.player2) result = 2;
        else if (g.winner === 0 || g.winner === "0") result = 0;
        else {
          skippedAbnormal++;
          continue;
        }
        games.push([r, a, b, result]);
      }
    }
    // 单场赛事的卡组人数（供 build 按窗口内赛事精确汇总占比分母）
    let deckPlayers = null;
    try {
      const agg = await fetchJson(`${LABS_BASE}/aggregate/decks?tournaments=${t.id}&division=${DIVISION}`, { limiter: labs, label: `线下赛事 ${t.id} 卡组人数` });
      if (agg?.ok && Array.isArray(agg.message)) {
        deckPlayers = {};
        for (const d of agg.message) {
          if (!d?.identifier) continue;
          deckPlayers[d.identifier] = d.players || 0;
          if (!deckNames[d.identifier] && d.name) {
            deckNames[d.identifier] = { name: d.name, icons: String(d.icons || "").split(" ").filter(Boolean) };
          }
        }
      }
    } catch (e) {
      console.warn(`  ! 线下赛事 ${t.id} 卡组人数抓取失败（下次更新重试）：${e.message}`);
      continue; // 不写入缓存，下次重抓
    }
    const meta = {
      id: String(t.id),
      name: `${detail.type === "international" ? "International" : detail.type === "special" ? "Special Event" : detail.type === "worlds" ? "Worlds" : "Regional"} ${detail.city || t.city || ""}`.trim(),
      city: detail.city || t.city || "",
      type: detail.type || t.type,
      date: String(t.utc_start).slice(0, 10),
      dateLabel: detail.date || t.date,
      utcStart: t.utc_start,
      players: detail.players,
      rounds,
    };
    await writeJsonAtomic(file, { version: OFFLINE_CACHE_VERSION, meta, deckNames, deckPlayers, games, skippedAbnormal, fetchedAt: new Date().toISOString() });
    fetched++;
    console.log(`  ✓ ${meta.name}（${meta.players} 人，${rounds} 轮，${games.length} 场对局${skippedAbnormal ? `，跳过异常结果 ${skippedAbnormal} 场` : ""}）用时 ${fmtDur(Date.now() - started)}`);
  }
  if (!fetched) console.log("  线下赛数据已是最新，无需抓取");

  // 窗口内各变种的参赛人数（用于环境占比的兜底与名称/归类补全）
  const ids = included.map((x) => x.t.id);
  if (ids.length) {
    const res = await fetchJson(`${LABS_BASE}/aggregate/decks?tournaments=${ids.join(",")}&division=${DIVISION}`, { limiter: labs, label: "线下赛卡组人数" });
    const decks = (res?.message || []).map((d) => ({
      id: d.identifier,
      name: d.name,
      icons: Array.isArray(d.icons) ? d.icons : String(d.icons || "").split(" ").filter(Boolean),
      supId: d.sup_identifier || d.identifier,
      supName: d.sup_name || d.name,
      supIcons: Array.isArray(d.sup_icons) ? d.sup_icons : String(d.sup_icons || "").split(" ").filter(Boolean),
      players: d.players || 0,
    }));
    await writeJsonAtomic(path.join(dir, "window-decks.json"), { updatedAt: new Date().toISOString(), tournaments: ids.map(String), decks });
    // 补充映射表里可能缺失的变种，并写回磁盘（build 也会读取）
    let mapChanged = false;
    for (const d of decks) {
      if (!deckMap[d.id]) {
        deckMap[d.id] = { id: d.id, name: d.name, icons: d.icons, supId: d.supId, supName: d.supName, supIcons: d.supIcons };
        mapChanged = true;
      }
    }
    if (mapChanged) {
      await writeJsonAtomic(path.join(CACHE_DIR, "deckmap.json"), { updatedAt: new Date().toISOString(), decks: deckMap });
    }
  }
  return included.map((x) => String(x.t.id));
}

/* ------------------------------------------------------------------ */
/* 线上赛（Limitless Play 官方 API）                                    */
/* ------------------------------------------------------------------ */
async function discoverOnline(dir) {
  const file = path.join(dir, "index.json");
  const index = readJsonSync(file, { updatedAt: null, tournaments: {} });
  const map = index.tournaments || {};
  let added = 0;
  for (let page = 1; page <= 40; page++) {
    const res = await fetchJson(`${PLAY_BASE}/tournaments?game=PTCG&format=STANDARD&limit=250&page=${page}`, { limiter: play, label: `线上赛列表第 ${page} 页` });
    if (!Array.isArray(res) || !res.length) break;
    let oldest = Infinity;
    for (const it of res) {
      if (!it || !it.id) continue;
      const ts = new Date(it.date).getTime();
      if (Number.isNaN(ts)) continue;
      oldest = Math.min(oldest, ts);
      const prev = map[it.id];
      if (!prev) added++;
      // 已有条目也刷新人数 / 日期 / 名称（开赛前人数会变化）
      map[it.id] = {
        ...(prev || {}),
        id: it.id,
        name: it.name || prev?.name || "",
        date: it.date || prev?.date,
        players: it.players ?? prev?.players ?? 0,
        organizerId: it.organizerId ?? prev?.organizerId ?? null,
      };
    }
    if (oldest < cutoffMs) break;
    if (res.length < 250) break;
  }
  await writeJsonAtomic(file, { updatedAt: new Date().toISOString(), tournaments: map });
  return map;
}

/** 线上赛缓存格式版本：v1/v2 的解析有缺陷（v1 只解析了部分排名行，v2 漏了淘汰赛后几轮），v3 会重抓网页部分并复用已有 meta */
const ONLINE_CACHE_VERSION = 3;
const SKIP_PERMANENT = "非线上 Standard 带卡表赛事";

/** 读取单个线上赛缓存；返回 null 表示需要（重新）抓取 */
function loadReusableOnline(file) {
  const cached = readJsonSync(file);
  if (!cached) return null;
  if (cached.version >= ONLINE_CACHE_VERSION) {
    if (!cached.skipped) return cached; // 有效缓存
    if (cached.permanent || cached.reason === SKIP_PERMANENT) return cached; // 永久跳过（非线上 / 无卡表）
    // 可重试的跳过（例如排名页暂时没有选手数据）：隔 24 小时再试一次
    const age = cached.fetchedAt ? Date.now() - new Date(cached.fetchedAt).getTime() : Infinity;
    return age < 24 * 3600_000 ? cached : null;
  }
  if (cached.skipped && (cached.permanent || cached.reason === SKIP_PERMANENT)) return cached; // 旧版永久跳过
  return null; // 旧版缓存 或 可重试的跳过
}

/** 线上赛的官方 API 配额很小（50 次 / 5 分钟），所以详情走 API，排名/对阵走网页（只读、限速） */
async function updateOnline() {
  console.log("\n=== 线上赛（Limitless Play）===");
  const dir = path.join(CACHE_DIR, "online");
  await ensureDir(dir);

  const map = await discoverOnline(dir);
  const all = Object.values(map);
  const candidates = all
    .filter((t) => {
      const ts = new Date(t.date).getTime();
      return ts >= cutoffMs && ts <= onlineSettleMs && (t.players || 0) >= MIN_PLAYERS;
    })
    .sort((a, b) => new Date(b.date) - new Date(a.date));

  const pending = candidates.filter((t) => !loadReusableOnline(path.join(dir, `t-${t.id}.json`)));
  const legacyRetry = pending.filter((t) => readJsonSync(path.join(dir, `t-${t.id}.json`))?.meta).length;
  console.log(
    `已发现线上赛 ${all.length} 场（Standard），最近 ${WINDOW_MONTHS} 个月 ≥${MIN_PLAYERS} 人的候选 ${candidates.length} 场，已完成 ${candidates.length - pending.length} 场` +
      (pending.length ? `，待处理 ${pending.length} 场${legacyRetry ? `（其中 ${legacyRetry} 场为旧缓存，只重抓网页、不占 API 配额）` : ""}` : "")
  );

  let fetched = 0;
  for (let i = 0; i < pending.length; i++) {
    if (fetched >= MAX_NEW_ONLINE) {
      console.log(`  已达到本次上限 ${MAX_NEW_ONLINE} 场，剩余 ${pending.length - i} 场留待下次更新`);
      break;
    }
    const t = pending[i];
    const file = path.join(dir, `t-${t.id}.json`);
    const cached = readJsonSync(file);
    const started = Date.now();
    let meta;
    if (cached?.meta) {
      // 旧版缓存 / 可重试的跳过：详情已经验证过，直接复用
      meta = {
        id: t.id,
        name: cached.meta.name || t.name,
        date: cached.meta.date || t.date,
        players: cached.meta.players ?? t.players,
        organizer: cached.meta.organizer || "",
        platform: cached.meta.platform || "",
      };
    } else {
      const det = await fetchJson(`${PLAY_BASE}/tournaments/${t.id}/details`, { limiter: play, label: `线上赛 ${t.id} 详情` });
      meta = {
        id: t.id,
        name: det?.name || t.name,
        date: t.date,
        players: det?.players ?? t.players,
        organizer: det?.organizer?.name || "",
        platform: det?.platform || "",
      };
      if (!det || det.game !== "PTCG" || det.format !== "STANDARD" || !det.isOnline || !det.decklists) {
        await writeJsonAtomic(file, { version: ONLINE_CACHE_VERSION, meta, skipped: true, permanent: true, reason: SKIP_PERMANENT });
        console.log(`  - 跳过 ${meta.name}（非线上 / 非 Standard / 无卡表）`);
        continue;
      }
    }

    // 1) 排名页（含每位选手的卡组归类）。注意：只有部分行带 data-placing，必须按 <tr> 全量解析
    const standingsHtml = await fetchText(`${PLAY_WEB}/tournament/${t.id}/standings`, { limiter: web, label: `线上赛 ${t.id} 排名页` });
    const { players, decks } = parseStandingsHtml(standingsHtml);
    const playerCount = Object.keys(players).length;
    if (!playerCount) {
      await writeJsonAtomic(file, { version: ONLINE_CACHE_VERSION, meta, skipped: true, reason: "排名页没有可解析的选手数据", fetchedAt: new Date().toISOString() });
      console.log(`  - 跳过 ${meta.name}（排名页没有可解析的选手数据）`);
      continue;
    }

    // 2) 对阵页：默认页可能是最后一轮瑞士轮表格，也可能是淘汰赛 bracket；轮次链接给出全部轮次
    const basePairUrl = `${PLAY_WEB}/tournament/${t.id}/pairings`;
    const baseHtml = await fetchText(basePairUrl, { limiter: web, label: `线上赛 ${t.id} 对阵页` });
    const baseParsed = parsePairingsHtml(baseHtml, 0);
    const swissGames = new Map(); // round -> games
    if (baseParsed.round > 0) swissGames.set(baseParsed.round, baseParsed.games);
    let bracket = parseBracketHtml(baseHtml);
    const linkRounds = [...new Set([...baseHtml.matchAll(/\?round=(\d+)/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
    const maxLinkRound = Math.min(40, Math.max(0, ...linkRounds));

    if (maxLinkRound > 0) {
      // 已知需要抓的轮次（排除默认页已解析的轮次）；并发发起，实际间隔由限速器保证
      const roundNums = [];
      for (let r = 1; r <= maxLinkRound; r++) {
        if (swissGames.has(r)) continue;
        // 如果默认页已经是 bracket 且链接数 = 已知瑞士轮数 + 1，则最后一轮可能是 Top Cut 别名，仍需探测一次
        roundNums.push(r);
      }
      const pages = await Promise.all(
        roundNums.map(async (r) => {
          const html = await fetchText(`${basePairUrl}?round=${r}`, { limiter: web, label: `线上赛 ${t.id} 第 ${r} 轮对阵页` });
          return { r, parsed: parsePairingsHtml(html, r), bracket: parseBracketHtml(html) };
        })
      );
      for (const { r, parsed, bracket: b } of pages) {
        if (parsed.round > 0) {
          // 页面上的 data-round 才是可信轮次
          swissGames.set(parsed.round, parsed.games);
        } else if (b.length) {
          if (!bracket.length) bracket = b; // 默认页没有 bracket 时兜底
        }
      }
    }
    const swissRounds = [...swissGames.keys()].filter((r) => r > 0).sort((a, b) => a - b);
    const swissMax = swissRounds.length ? swissRounds[swissRounds.length - 1] : 0;

    // 3) 合并原始对局（瑞士轮 + 淘汰赛）
    const rawGames = [];
    for (const r of swissRounds) for (const g of swissGames.get(r)) rawGames.push(g);
    const bracketStart = swissMax;
    let extraRound = 0;
    for (const gms of bracket) {
      if (!gms.length) continue;
      extraRound++;
      for (const g of gms) rawGames.push([bracketStart + extraRound, g[1], g[2], g[3]]);
    }
    const maxRound = swissMax + extraRound;

    // 4) 合并成卡组对局
    const games = [];
    let skippedNoDeck = 0;
    for (const [round, p1, p2, res] of rawGames) {
      const a = players[p1]?.deckId;
      const b = players[p2]?.deckId;
      if (!a || !b) {
        skippedNoDeck++;
        continue;
      }
      games.push([round, a, b, res]);
    }
    if (!games.length) {
      await writeJsonAtomic(file, { version: ONLINE_CACHE_VERSION, meta, skipped: true, reason: "没有可用的对阵数据", fetchedAt: new Date().toISOString() });
      console.log(`  - 跳过 ${meta.name}（没有可用对阵数据）`);
      continue;
    }
    await writeJsonAtomic(file, {
      version: ONLINE_CACHE_VERSION,
      meta: { ...meta, players: meta.players || playerCount, rounds: maxRound },
      decks,
      games,
      skippedNoDeck,
      fetchedAt: new Date().toISOString(),
    });
    fetched++;
    console.log(`  ✓ [${candidates.length - pending.length + fetched}/${candidates.length}] ${meta.name}（${meta.players || playerCount} 人，${maxRound} 轮，${games.length} 场对局，淘汰赛 ${extraRound} 轮）用时 ${fmtDur(Date.now() - started)}`);
  }
  if (!pending.length) console.log("  线上赛数据已是最新，无需抓取");
  return candidates.length;
}

/**
 * 解析 Play 排名网页：选手 → 卡组。
 * 重要：Play 的排名页只有部分行带 data-placing（通常是前 N 名），其余行是 <tr data-name="...">，
 * 所以必须按所有 <tr> 解析，再筛选包含选手链接的行。
 */
function parseStandingsHtml(html) {
  const players = {};
  const decks = {};
  const rows = String(html).matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g);
  for (const m of rows) {
    const row = m[1];
    const pm = row.match(/\/player\/([^"\/]+)"/);
    if (!pm) continue;
    const username = decodeHtml(safeDecodeURI(pm[1]));
    let deckId = null;
    const dm = row.match(/<a href="[^"]*\/metagame\/([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (dm) {
      deckId = decodeHtml(safeDecodeURI(dm[1]));
      const inner = dm[2];
      const tm = inner.match(/data-tooltip="([^"]*)"/);
      const name = tm ? decodeHtml(tm[1]) : deckId;
      const icons = [...new Set([...inner.matchAll(/\/gen9\/([a-zA-Z0-9-]+)\.png/g)].map((m) => m[1]))];
      if (!decks[deckId]) decks[deckId] = { id: deckId, name, icons, players: 0 };
      decks[deckId].players++;
      if (!decks[deckId].icons.length && icons.length) decks[deckId].icons = icons;
      if ((!decks[deckId].name || decks[deckId].name === deckId) && name) decks[deckId].name = name;
    }
    players[username] = { deckId };
  }
  return { players, decks };
}

/** 解析 Play 对阵网页的某一轮瑞士轮表格（页面默认展示最后一轮，或淘汰赛 bracket） */
function parsePairingsHtml(html, roundHint) {
  const games = [];
  const tm = String(html).match(/<table[^>]*data-round="(\d+)"[^>]*>([\s\S]*?)<\/table>/);
  if (!tm) return { round: 0, games };
  const round = Number(tm[1]) || Number(roundHint) || 0;
  const chunks = tm[2].split(/<tr[^>]*data-match=/).slice(1);
  for (const chunk of chunks) {
    const row = "<tr data-match=" + chunk.split("</tr>")[0] + "</tr>";
    const comp = row.match(/data-completed="([^"]*)"/);
    if (comp && comp[1] !== "1") continue;
    const win = row.match(/data-winner="([^"]*)"/);
    const ids = [...row.matchAll(/<td class="player[^"]*" data-id="([^"]*)"/g)].map((m) => decodeHtml(m[1]));
    if (ids.length < 2) continue; // 轮空 / bye
    const winner = win ? decodeHtml(win[1]) : "";
    const res = winner === ids[0] ? 1 : winner === ids[1] ? 2 : 0;
    games.push([round, ids[0], ids[1], res]);
  }
  return { round, games };
}

/**
 * 解析淘汰赛（Top Cut）bracket：按 DOM 顺序的每个 bracket 轮次返回该轮已完成的卡组对局。
 * 每场：<div class="bracket-match"> 内有两个 <div class="live-bracket-player[ winner]" data-id="...">。
 * 未完成 / 空位 / 无胜者的对局跳过。
 */
function parseBracketHtml(html) {
  const s = String(html);
  if (!s.includes("bracket-match")) return [];
  const starts = [...s.matchAll(/<div class="round"[^>]*>/g)].map((m) => m.index);
  const rounds = [];
  for (let i = 0; i < starts.length; i++) {
    const block = s.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : s.length);
    const chunks = block.split(/<div class="bracket-match"/).slice(1);
    const games = [];
    for (const chunk of chunks) {
      const players = [...chunk.matchAll(/<div class="live-bracket-player([^"]*)"[^>]*?\bdata-id="([^"]*)"/g)].map((m) => ({
        winner: /\bwinner\b/.test(m[1]),
        id: decodeHtml(m[2]),
      }));
      if (players.length < 2) continue;
      if (!players[0].id || !players[1].id) continue;
      const w0 = players[0].winner;
      const w1 = players[1].winner;
      let res;
      if (w0 && !w1) res = 1;
      else if (w1 && !w0) res = 2;
      else if (!w0 && !w1) continue; // 未完成（或数据异常），不计入
      else continue; // 双方都标 winner 异常
      games.push([0, players[0].id, players[1].id, res]);
    }
    rounds.push(games);
  }
  return rounds;
}

/* ------------------------------------------------------------------ */
/* 核心构筑（Limitless 主站卡组页的 Core Cards 区块）                    */
/* ------------------------------------------------------------------ */
/** 解析卡组页里的 Core Cards 卡片列表 */
function parseCoreCardsHtml(html) {
  const cards = [];
  for (const chunk of String(html).split('<div class="core-card">').slice(1)) {
    const seg = chunk.slice(0, 1500);
    const imgTag = (seg.match(/<img[^>]*>/) || [""])[0];
    const src = (imgTag.match(/src="([^"]+)"/) || [])[1] || "";
    const alt = decodeHtml((imgTag.match(/alt="([^"]*)"/) || [])[1] || "");
    const set = (imgTag.match(/data-set="([^"]*)"/) || [])[1] || "";
    const number = (imgTag.match(/data-number="([^"]*)"/) || [])[1] || "";
    const shareRaw = (seg.match(/<span class="share"[^>]*>([\s\S]*?)<\/span>/) || [])[1] || "";
    const share = decodeHtml(shareRaw.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    const tooltip = decodeHtml((seg.match(/data-tooltip="([^"]*)"/) || [])[1] || "");
    const m = share.match(/^(\d+)\s+in\s+([\d.]+)%$/);
    if (!src && !share) continue;
    cards.push({
      set,
      number,
      alt,
      name: alt,
      img: src,
      share,
      count: m ? Number(m[1]) : null,
      pct: m ? Number(m[2]) : null,
      tooltip,
    });
  }
  return cards;
}

/** 解析卡组页：名称、Core Cards 标题、核心卡、可选变种列表 */
function parseCoreDeckHtml(html) {
  const s = String(html);
  const cards = parseCoreCardsHtml(s);
  const heading = decodeHtml((s.match(/<h2>\s*Core Cards([\s\S]*?)<\/h2>/) || [])[1] || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const h1 = decodeHtml((s.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1] || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const sel = (s.match(/<select id="variant-select"[\s\S]*?<\/select>/) || [""])[0];
  const variantsList = [...sel.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)]
    .map((m) => ({ value: m[1], label: decodeHtml(m[2]).replace(/\s+/g, " ").trim() }))
    .filter((v) => v.value !== "null" && v.value !== "0" && v.value !== "" && v.label);
  return { name: h1, heading: heading ? `Core Cards${heading.startsWith("(") ? " " : " "}${heading}` : "Core Cards", cards, variantsList };
}

/** 获取主站卡组列表（/decks 分页） */
async function fetchCoreDeckList() {
  const list = [];
  const seen = new Set();
  let lastPage = 1;
  for (let page = 1; page <= 15; page++) {
    const html = await fetchText(`${CORE_BASE}/decks?page=${page}`, { limiter: core, label: `核心构筑卡组列表第 ${page} 页` });
    const pageLinks = [...html.matchAll(/decks\?page=(\d+)/g)].map((m) => Number(m[1]));
    if (pageLinks.length) lastPage = Math.max(lastPage, ...pageLinks);
    const items = [...html.matchAll(/<a[^>]*href="\/decks\/(\d+)"[^>]*>([\s\S]*?)<\/a>/g)]
      .map((m) => ({ id: m[1], text: decodeHtml(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() }))
      .filter((x) => x.text);
    for (const it of items) {
      if (!seen.has(it.id)) {
        seen.add(it.id);
        list.push(it);
      }
    }
    if (page >= lastPage) break;
  }
  return list;
}

/**
 * 抓取 / 更新核心构筑缓存（data/cache/core-cards.json）与卡牌名称缓存（data/cache/cards.json）。
 * 失败时沿用旧缓存，不阻断主流程。
 */
async function updateCoreCards() {
  const file = path.join(CACHE_DIR, "core-cards.json");
  const cached = readJsonSync(file);
  const age = cached?.updatedAt ? Date.now() - new Date(cached.updatedAt).getTime() : Infinity;
  if (cached?.decks && age < CORE_CACHE_HOURS * 3600_000) return cached;
  console.log("\n=== 核心构筑（Limitless 卡组页）===");
  const startedAll = Date.now();
  try {
    const list = await fetchCoreDeckList();
    console.log(`  发现主站卡组页 ${list.length} 个，开始抓取核心构筑…`);
    const decks = {};
    let pageReqs = 0;
    let cardsTotal = 0;
    for (let di = 0; di < list.length; di++) {
      const item = list[di];
      let parsed;
      try {
        const html = await fetchText(`${CORE_BASE}/decks/${item.id}`, { limiter: core, label: `核心构筑 ${item.text || item.id}` });
        parsed = parseCoreDeckHtml(html);
        pageReqs++;
      } catch (e) {
        console.warn(`  ! 核心构筑 ${item.text || item.id} 页面抓取失败：${e.message}`);
        continue;
      }
      const variants = { all: { value: null, label: "All", cards: parsed.cards } };
      cardsTotal += parsed.cards.length;
      // 只有默认页有核心卡数据时，才继续抓变种页（变种页更细）
      if (parsed.cards.length) {
        for (const v of parsed.variantsList) {
          try {
            const vhtml = await fetchText(`${CORE_BASE}/decks/${item.id}?variant=${encodeURIComponent(v.value)}`, { limiter: core, label: `核心构筑 ${parsed.name || item.text} - ${v.label}` });
            const vp = parseCoreDeckHtml(vhtml);
            variants[v.value] = { value: v.value, label: v.label, cards: vp.cards };
            cardsTotal += vp.cards.length;
            pageReqs++;
          } catch (e) {
            console.warn(`  ! 核心构筑 ${parsed.name || item.text} - ${v.label} 抓取失败：${e.message}`);
            variants[v.value] = { value: v.value, label: v.label, cards: [] };
          }
        }
      }
      decks[item.id] = {
        id: item.id,
        name: parsed.name || item.text,
        heading: parsed.heading,
        variantsList: parsed.variantsList,
        variants,
      };
      if ((di + 1) % 8 === 0 || di === list.length - 1) {
        console.log(`  … 已抓取 ${di + 1}/${list.length} 个卡组页（${Math.round((Date.now() - startedAll) / 1000)} 秒）`);
      }
    }
    if (!Object.keys(decks).length) throw new Error("未解析到任何卡组页");

    // 卡牌名称 / 更多信息（只查缓存里还没有的）
    const cardsFile = path.join(CACHE_DIR, "cards.json");
    const cardCache = readJsonSync(cardsFile, {}) || {};
    const needed = new Map();
    for (const d of Object.values(decks)) {
      for (const v of Object.values(d.variants)) {
        for (const c of v.cards) {
          if (c.set && c.number && !needed.has(`${c.set}~${c.number}`)) needed.set(`${c.set}~${c.number}`, c);
        }
      }
    }
    let fetchedCardNames = 0;
    let checkedCardNames = 0;
    for (const [key, c] of needed) {
      checkedCardNames++;
      if (!cardCache[key]?.name) {
        try {
          const meta = await fetchJson(`${CORE_BASE}/api/cards/${encodeURIComponent(c.set)}/${encodeURIComponent(c.number)}`, { limiter: core, label: `卡牌 ${key} 名称` });
          if (meta?.name) {
            cardCache[key] = { name: meta.name, card_type: meta.card_type || "", set: c.set, number: c.number };
            fetchedCardNames++;
          }
        } catch (e) {
          console.warn(`  ! 卡牌 ${key} 名称获取失败：${e.message}`);
        }
      }
      if (checkedCardNames % 50 === 0) console.log(`  … 卡牌名称 ${checkedCardNames}/${needed.size}（新查 ${fetchedCardNames} 个）`);
    }
    for (const d of Object.values(decks)) {
      for (const v of Object.values(d.variants)) {
        for (const c of v.cards) {
          const meta = cardCache[`${c.set}~${c.number}`];
          if (meta?.name) c.name = meta.name;
        }
      }
    }
    if (fetchedCardNames) await writeJsonAtomic(cardsFile, cardCache);
    const payload = { updatedAt: new Date().toISOString(), source: CORE_BASE, decks };
    await writeJsonAtomic(file, payload);
    const variantPages = Object.values(decks).reduce((s, d) => s + Object.keys(d.variants).length, 0);
    console.log(`  ✓ 核心构筑：${Object.keys(decks).length} 个卡组、${variantPages} 个页面、${cardsTotal} 张卡图（抓取 ${pageReqs} 页，新查卡名 ${fetchedCardNames} 个）用时 ${fmtDur(Date.now() - startedAll)}`);
    return payload;
  } catch (e) {
    console.warn(`  ! 核心构筑更新失败，沿用旧缓存：${e.message}`);
    return cached || { updatedAt: null, source: CORE_BASE, decks: {} };
  }
}

/* ------------------------------------------------------------------ */
/** 防止同时运行两个更新进程（会叠加超出官方限速并互相覆盖缓存） */
function acquireUpdateLock(retried = false) {
  const lockFile = path.join(CACHE_DIR, "update.lock");
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { flag: "wx" });
    return lockFile;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    const info = readJsonSync(lockFile);
    let alive = false;
    if (info?.pid) {
      try {
        process.kill(info.pid, 0);
        alive = true;
      } catch (err) {
        alive = err?.code === "EPERM";
      }
    }
    const age = info?.startedAt ? Date.now() - new Date(info.startedAt).getTime() : Infinity;
    // 超过 6 小时的锁视为上次异常退出遗留（避免 PID 复用导致永远认为还活着）
    if (alive && age < 6 * 3600_000) {
      console.error(`另一个更新进程（PID ${info.pid}）正在运行，请等待其完成后再运行。`);
      return null;
    }
    if (retried) {
      console.error(`无法清理旧的更新锁文件 ${lockFile}，请手动删除后重试。`);
      return null;
    }
    // 上次异常退出遗留的锁，清理后重试一次
    try {
      fs.unlinkSync(lockFile);
    } catch {}
    return acquireUpdateLock(true);
  }
}

async function main() {
  const t0 = Date.now();
  await ensureDir(CACHE_DIR);
  const lockFile = acquireUpdateLock();
  if (!lockFile) {
    process.exitCode = 2;
    return;
  }
  try {
    await runUpdate(t0);
  } finally {
    try {
      fs.unlinkSync(lockFile);
    } catch {}
  }
}

async function runUpdate(t0) {
  console.log("宝可梦 PTCG 卡组胜负关系 —— 数据更新");
  console.log(`时间窗口：${isoDate(cutoff)} ～ ${isoDate(now)}（最近 ${WINDOW_MONTHS} 个月）｜参赛人数 ≥ ${MIN_PLAYERS} 的新赛事`);
  if (MAX_NEW_ONLINE !== Infinity) console.log(`本次最多新抓线上赛：${MAX_NEW_ONLINE} 场`);

  const needOffline = !ONLINE_ONLY;
  const needOnline = !OFFLINE_ONLY;

  let labsTournaments = [];
  if (needOffline) {
    const res = await fetchJson(`${LABS_BASE}/aggregate/tournaments`, { limiter: labs, label: "线下赛事列表" });
    if (!res?.ok || !Array.isArray(res.message)) throw new Error("线下赛事列表返回格式异常");
    labsTournaments = res.message;
    await writeJsonAtomic(path.join(CACHE_DIR, "offline", "tournaments.json"), { updatedAt: new Date().toISOString(), tournaments: labsTournaments });
  } else {
    labsTournaments = readJsonSync(path.join(CACHE_DIR, "offline", "tournaments.json"), { tournaments: [] }).tournaments;
  }

  let deckMap = null;
  if (needOffline) {
    deckMap = await updateDeckMap(labsTournaments);
    await updateOffline(labsTournaments, deckMap);
  } else {
    // 只更新线上：仍需要最新归类映射（7 天内缓存直接复用）
    deckMap = await updateDeckMap(labsTournaments);
  }
  if (needOnline) await updateOnline();

  // 核心构筑（页面内展示用，独立缓存，失败不阻断）
  await updateCoreCards();

  if (!NO_BUILD) {
    console.log("\n=== 生成 HTML ===");
    const { buildSite } = await import("./build.mjs");
    await buildSite({ quiet: false });
  }
  console.log(`\n全部完成，用时 ${fmtDur(Date.now() - t0)}`);
}

main().catch((e) => {
  console.error("\n更新失败：", e?.stack || e);
  process.exitCode = 1;
});
