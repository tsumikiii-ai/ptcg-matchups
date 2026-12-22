#!/usr/bin/env node
/**
 * 聚合缓存数据 → data/site-data.json → 生成单文件 dist/ptcg-matchups.html
 *
 * 用法：node scripts/build.mjs
 */
import path from "node:path";
import fsp from "node:fs/promises";
import { DATA_DIR, CACHE_DIR, DIST_DIR, SRC_DIR, ensureDir, readJsonSync, writeJsonAtomic, decodeHtml, isoDate, windowStart, sleep, ROOT } from "./lib/common.mjs";
import { WINDOW_MONTHS, MIN_PLAYERS, ONLINE_SETTLE_HOURS, ICON_BASE, TYPE_LABELS } from "./lib/config.mjs";

const DATA_MARKER = "/*__PTCG_DATA__*/ null";

function r1(n) {
  return Math.round(n * 10) / 10;
}
function r4(n) {
  return Math.round(n * 10000) / 10000;
}
function parseUtc(s) {
  if (!s) return NaN;
  let str = String(s).trim().replace(" ", "T");
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) str += "T00:00:00";
  if (!str.endsWith("Z") && !/[+-]\d{2}:?\d{2}$/.test(str)) str += "Z";
  return new Date(str).getTime();
}
function cleanIcons(v) {
  if (Array.isArray(v)) return v.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim());
  return String(v || "").split(" ").map((x) => x.trim()).filter(Boolean);
}

/** 图标：下载并缓存到 cache/icons/<key>.png */
async function loadIcons(keys) {
  const dir = path.join(CACHE_DIR, "icons");
  await ensureDir(dir);
  const missingFile = path.join(dir, "missing.json");
  const missing = new Set(readJsonSync(missingFile, []));
  const icons = {};
  let downloaded = 0;
  for (const key of [...keys].sort()) {
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(key)) continue;
    const file = path.join(dir, `${key}.png`);
    let buf = null;
    try {
      buf = await fsp.readFile(file);
    } catch {
      buf = null;
    }
    if (!buf && !missing.has(key)) {
      try {
        let res = null;
        for (let attempt = 0; attempt < 2 && !res; attempt++) {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 15000);
          try {
            res = await fetch(`${ICON_BASE}/${key}.png`, {
              signal: ctrl.signal,
              headers: { "user-agent": "ptcg-matchups/1.0 (personal research dashboard)" },
            });
            if (res.ok) {
              buf = Buffer.from(await res.arrayBuffer());
              await fsp.writeFile(file, buf);
              downloaded++;
              await sleep(40);
            } else if (res.status === 404 || res.status === 403) {
              missing.add(key);
            } else {
              res = null; // 5xx 等临时错误，重试
            }
          } catch {
            res = null;
          } finally {
            clearTimeout(timer);
          }
        }
      } catch {
        // 网络失败当作缺失，下次构建会重试
      }
    }
    if (buf) icons[key] = "data:image/png;base64," + buf.toString("base64");
  }
  await writeJsonAtomic(missingFile, [...missing]);
  if (downloaded) console.log(`  下载卡组图标 ${downloaded} 个`);
  return icons;
}

/**
 * 核心聚合：把 variant 级别的对局 [round, a, b, res(1/2/0)] 聚合成 variant / archetype 两层
 */
function computeLevel({ variantMap, deckMap, games, level }) {
  const resolve = (vid) => (level === "variant" ? vid : deckMap[vid]?.supId || vid);
  const decks = new Map();

  for (const [vid, v] of variantMap) {
    const key = resolve(vid);
    let d = decks.get(key);
    if (level === "variant") {
      d = { id: vid, name: v.name || vid, icons: cleanIcons(v.icons), players: v.players || 0 };
      decks.set(key, d);
    } else {
      const m = deckMap[vid];
      if (!d) {
        d = {
          id: key,
          name: m?.supName || v.name || vid,
          icons: cleanIcons(m?.supIcons?.length ? m.supIcons : v.icons),
          players: 0,
        };
        decks.set(key, d);
      } else if (!d.icons.length && v.icons?.length) {
        d.icons = cleanIcons(v.icons);
      }
      d.players += v.players || 0;
    }
  }

  // 矩阵：mat[a][b] = [winsA, lossesA, ties]（从 a 视角；镜像为 [decided, decided, ties]）
  const mat = new Map();
  const cell = (a, b) => {
    let row = mat.get(a);
    if (!row) {
      row = new Map();
      mat.set(a, row);
    }
    let c = row.get(b);
    if (!c) {
      c = [0, 0, 0];
      row.set(b, c);
    }
    return c;
  };

  for (const g of games) {
    const vA = g[g.length - 3];
    const vB = g[g.length - 2];
    const res = g[g.length - 1];
    if (!vA || !vB) continue;
    const a = resolve(vA);
    const b = resolve(vB);
    if (!decks.has(a)) decks.set(a, { id: a, name: deckMap[vA]?.supName || variantMap.get(vA)?.name || vA, icons: cleanIcons(variantMap.get(vA)?.icons), players: 0 });
    if (!decks.has(b)) decks.set(b, { id: b, name: deckMap[vB]?.supName || variantMap.get(vB)?.name || vB, icons: cleanIcons(variantMap.get(vB)?.icons), players: 0 });
    if (a === b) {
      const c = cell(a, a);
      if (res === 0) c[2]++;
      else {
        c[0]++;
        c[1]++;
      }
    } else if (res === 1) {
      cell(a, b)[0]++;
      cell(b, a)[1]++;
    } else if (res === 2) {
      cell(b, a)[0]++;
      cell(a, b)[1]++;
    } else {
      cell(a, b)[2]++;
      cell(b, a)[2]++;
    }
  }

  const totalPlayers = [...decks.values()].reduce((s, d) => s + (d.players || 0), 0);
  const list = [];
  for (const d of decks.values()) {
    const row = mat.get(d.id) || new Map();
    let wins = 0;
    let losses = 0;
    let ties = 0;
    let gamesCount = 0;
    let opponents = 0;
    for (const [b, [w, l, t]] of row) {
      if (b === d.id) {
        const dec = w; // 镜像：decided 场，wins = losses = dec
        wins += dec / 2;
        losses += dec / 2;
        ties += t;
        gamesCount += dec + t;
        if (dec + t > 0) opponents++;
      } else {
        wins += w;
        losses += l;
        ties += t;
        gamesCount += w + l + t;
        if (w + l + t > 0) opponents++;
      }
    }
    list.push({
      id: d.id,
      name: d.name,
      icons: d.icons,
      players: d.players,
      share: totalPlayers > 0 ? r4(d.players / totalPlayers) : 0,
      games: gamesCount,
      wins: r1(wins),
      losses: r1(losses),
      ties,
      winRate: wins + losses > 0 ? r4(wins / (wins + losses)) : null,
      tiesRate: gamesCount > 0 ? r4(ties / gamesCount) : null,
      opponents,
    });
  }
  list.sort((a, b) => b.players - a.players || b.games - a.games || a.name.localeCompare(b.name));

  // 稀疏有向矩阵（按展示顺序输出，方便调试）
  const order = new Map(list.map((d, i) => [d.id, i]));
  const matchups = {};
  for (const d of list) {
    const row = mat.get(d.id);
    if (!row) continue;
    const entries = [...row.entries()]
      .filter(([, c]) => c[0] + c[1] + c[2] > 0)
      .sort((a, b) => (order.get(a[0]) ?? 1e9) - (order.get(b[0]) ?? 1e9));
    if (!entries.length) continue;
    const obj = {};
    for (const [k, c] of entries) obj[k] = c;
    matchups[d.id] = obj;
  }

  return { decks: list, matchups };
}

function buildEnv({ variantMap, deckMap, games, tournaments, meta, coreCtx }) {
  const archetypes = computeLevel({ variantMap, deckMap, games, level: "archetype" });
  const variants = computeLevel({ variantMap, deckMap, games, level: "variant" });
  attachCores(archetypes, "archetype", deckMap, coreCtx);
  attachCores(variants, "variant", deckMap, coreCtx);
  return {
    ...meta,
    tournaments,
    archetypes,
    variants,
  };
}

/* ------------------------------------------------------------------ */
/* 核心构筑（Core Cards）：把我们的卡组映射到 Limitless 主站卡组页       */
/* ------------------------------------------------------------------ */
/** 名称规范化：小写、去撇号、仅保留字母数字（用于与主站 h1 / 变种标签精确匹配） */
function normCoreName(s) {
  return decodeHtml(String(s || ""))
    .toLowerCase()
    .replace(/[’'`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** 名称对不上的个别大类：显式指定主站卡组 id 及可选变种 value（"all" 表示默认汇总页） */
const CORE_ALIASES = {
  "festival-lead": { deckId: "336", variant: "all" }, // 我们的 Dipplin（Festival Lead 大类）→ 主站 Festival Lead
  "seaking-pre": { deckId: "336", variant: "1" }, // Seaking Festival Lead → 主站 Festival Lead 的变种
  "mega-absol-mega-audino": { deckId: "344", variant: "3" }, // Absol Audino → 主站 Mega Absol Box 的变种
  "ogerpon-meganium": { deckId: "352", variant: "all" }, // 我们的 Ogerpon Meganium 大类以 Hydrapple 构筑为主 → 主站 352 Hydrapple
};

/** 变种层与主站卡组页的对应微调（我们的变种 id → 主站页面） */
const VARIANT_CORE_OVERRIDES = {
  "ogerpon-meganium-hydrapple": { deckId: "352", variant: "all" }, // 主站把 Hydrapple 构筑单列为 352 Hydrapple
  "ogerpon-meganium-arboliva": { deckId: "351", variant: "all" }, // 351 Ogerpon Meganium 是 Arboliva ex 构筑
  "ogerpon-meganium": { deckId: "351", variant: "all" },
};

function createCoreContext(coreCache) {
  const decks = new Map();
  const byName = new Map();
  for (const d of Object.values(coreCache?.decks || {})) {
    decks.set(String(d.id), d);
    const key = normCoreName(d.name);
    if (key && !byName.has(key)) byName.set(key, d);
  }
  const cores = {};

  function resolve(deckId, deckName, level, deckMap) {
    const m = deckMap?.[deckId];
    const supId = m?.supId || deckId;
    const supName = m?.supName || deckName;
    const vOverride = level === "variant" ? VARIANT_CORE_OVERRIDES[deckId] || null : null;
    let entry = vOverride || CORE_ALIASES[supId] || null;
    let mainDeck = entry ? decks.get(String(entry.deckId)) : null;
    if (!mainDeck && !vOverride) {
      const exact = byName.get(normCoreName(supName));
      if (exact) {
        mainDeck = exact;
        entry = { deckId: exact.id, variant: "all" };
      }
    }
    if (!mainDeck) return { core: null };

    let variantKey = entry.variant || "all";
    let scope = "archetype";
    if (level === "variant") {
      if (vOverride) {
        scope = "variant";
      } else {
        const vNorm = normCoreName(deckName);
        const base = vNorm === normCoreName(supName) || deckId === supId;
        if (variantKey === "all") {
          const match = (mainDeck.variantsList || []).find((v) => normCoreName(v.label) === vNorm);
          if (match && !base) {
            variantKey = String(match.value);
            scope = "variant";
          } else if (base) {
            variantKey = "all";
            scope = "archetype";
          } else {
            variantKey = "all";
            scope = "fallback";
          }
        } else {
          scope = base ? "variant" : "fallback";
          if (!base) variantKey = "all";
        }
      }
    }
    const wantedKey = variantKey;

    let variant = mainDeck.variants?.[variantKey];
    let usedKey = variantKey;
    if (!variant || !Array.isArray(variant.cards) || !variant.cards.length) {
      const all = mainDeck.variants?.all;
      if (all && Array.isArray(all.cards) && all.cards.length) {
        variant = all;
        usedKey = "all";
      } else {
        return { core: null };
      }
    }
    const coreKey = `${mainDeck.id}:${usedKey}`;
    if (!cores[coreKey]) {
      cores[coreKey] = {
        deckId: String(mainDeck.id),
        deckName: mainDeck.name || "",
        variant: usedKey === "all" ? null : usedKey,
        variantLabel: usedKey === "all" ? null : variant.label || null,
        heading: mainDeck.heading || "Core Cards",
        cards: variant.cards.map((c) => ({
          set: c.set || "",
          number: c.number || "",
          name: c.name || c.alt || `${c.set || ""} #${c.number || ""}`.trim(),
          img: /^https:\/\//.test(c.img || "") ? c.img : "",
          share: c.share || "",
          count: c.count ?? null,
          pct: c.pct ?? null,
          tooltip: c.tooltip || "",
        })),
      };
    }
    const note = level === "variant" && (scope === "fallback" || usedKey !== wantedKey) ? "该变种暂无单独的核心构筑数据，显示所属大类的通用核心卡" : null;
    return { core: coreKey, coreNote: note };
  }

  return { resolve, cores };
}

function attachCores(levelData, level, deckMap, coreCtx) {
  if (!coreCtx || !levelData?.decks) return;
  for (const d of levelData.decks) {
    const r = coreCtx.resolve(d.id, d.name, level, deckMap);
    d.core = r.core || null;
    if (r.coreNote) d.coreNote = r.coreNote;
  }
}

/* ------------------------------------------------------------------ */
async function buildOffline(now, cutoffMs, deckMap, coreCtx) {
  const dir = path.join(CACHE_DIR, "offline");
  const list = readJsonSync(path.join(dir, "tournaments.json"), { tournaments: [] }).tournaments || [];
  const details = readJsonSync(path.join(dir, "details.json"), {}) || {};
  const windowDecks = readJsonSync(path.join(dir, "window-decks.json"), { decks: [] });

  const included = list
    .filter((t) => parseUtc(t.utc_start) >= cutoffMs)
    .filter((t) => {
      const d = details[t.id];
      return d && (d.players || 0) >= MIN_PLAYERS && d.started && d.completed;
    })
    .sort((a, b) => parseUtc(b.utc_start) - parseUtc(a.utc_start));

  const windowDeckById = new Map((windowDecks.decks || []).map((d) => [d.id, d]));
  const variantMap = new Map();
  const ensureVariant = (vid, extra = {}) => {
    const wd = windowDeckById.get(vid);
    const m = deckMap[vid];
    const pickIcons = (...arrs) => {
      for (const a of arrs) {
        const c = cleanIcons(a);
        if (c.length) return c;
      }
      return [];
    };
    const name = extra.name || wd?.name || m?.name || vid;
    const icons = pickIcons(extra.icons, wd?.icons, m?.icons);
    let v = variantMap.get(vid);
    if (!v) {
      v = { id: vid, name, icons, players: 0 };
      variantMap.set(vid, v);
    } else {
      if ((!v.name || v.name === vid) && name) v.name = name;
      if (!v.icons.length && icons.length) v.icons = icons;
    }
    return v;
  };
  // 先把窗口聚合里的变种都登记（保证名字/图标齐全）
  for (const d of windowDecks.decks || []) ensureVariant(d.id, { name: d.name, icons: d.icons });

  const games = [];
  const tournaments = [];
  let withPerEventPlayers = 0;
  let missingPerEvent = 0;
  for (const t of included) {
    const file = readJsonSync(path.join(dir, `t-${t.id}.json`));
    if (!file || !Array.isArray(file.games)) {
      console.warn(`  ! 线下赛事 ${t.id} 尚未抓取，跳过`);
      missingPerEvent++;
      continue;
    }
    for (const [vid, dn] of Object.entries(file.deckNames || {})) {
      ensureVariant(vid, dn);
    }
    if (file.deckPlayers && typeof file.deckPlayers === "object") {
      withPerEventPlayers++;
      for (const [vid, n] of Object.entries(file.deckPlayers)) {
        ensureVariant(vid, file.deckNames?.[vid] || {}).players += Number(n) || 0;
      }
    } else {
      missingPerEvent++;
    }
    for (const g of file.games) {
      games.push(g);
      for (const vid of [g[1], g[2]]) ensureVariant(vid, file.deckNames?.[vid] || {});
    }
    const m = file.meta;
    tournaments.push({
      id: m.id,
      name: m.name,
      type: m.type,
      typeLabel: TYPE_LABELS[m.type] || m.type,
      city: m.city,
      date: m.date,
      dateLabel: m.dateLabel || m.date,
      players: m.players,
      rounds: m.rounds,
      games: file.games.length,
    });
  }
  if (!withPerEventPlayers || missingPerEvent > 0) {
    // 兜底：有赛事缺少逐场卡组人数（例如旧缓存直接跑 build），整体回退到 window-decks.json
    if (missingPerEvent > 0) console.warn(`  ! ${missingPerEvent} 场线下赛事缺少逐场卡组人数，占比分母回退到 window-decks.json（建议运行 update.cmd 刷新）`);
    for (const d of windowDecks.decks || []) ensureVariant(d.id).players = d.players || 0;
  }

  const env = buildEnv({
    variantMap,
    deckMap,
    games,
    tournaments,
    coreCtx,
    meta: {
      id: "offline",
      label: "线下巡回赛",
      subtitle: `Limitless 官方线下大赛 · Masters 组 · ≥${MIN_PLAYERS} 人`,
      totalGames: games.length,
    },
  });
  return env;
}

async function buildOnline(now, cutoffMs, deckMap, coreCtx) {
  const dir = path.join(CACHE_DIR, "online");
  const index = readJsonSync(path.join(dir, "index.json"), { tournaments: {} }).tournaments || {};
  const settleMs = now.getTime() - ONLINE_SETTLE_HOURS * 3600_000;

  const candidates = Object.values(index)
    .filter((t) => {
      const ts = new Date(t.date).getTime();
      return ts >= cutoffMs && ts <= settleMs && (t.players || 0) >= MIN_PLAYERS;
    })
    .sort((a, b) => new Date(b.date) - new Date(a.date));

  const variantMap = new Map();
  const games = [];
  const tournaments = [];
  for (const t of candidates) {
    const file = readJsonSync(path.join(dir, `t-${t.id}.json`));
    if (!file || file.skipped || !Array.isArray(file.games)) continue;
    for (const [vid, d] of Object.entries(file.decks || {})) {
      if (!variantMap.has(vid)) variantMap.set(vid, { id: vid, name: d.name || vid, icons: cleanIcons(d.icons), players: 0 });
      const v = variantMap.get(vid);
      v.players += d.players || 0;
      if (!v.icons.length && d.icons?.length) v.icons = cleanIcons(d.icons);
      if ((!v.name || v.name === vid) && d.name) v.name = d.name;
    }
    for (const g of file.games) {
      games.push(g);
      for (const vid of [g[1], g[2]]) {
        if (!variantMap.has(vid)) {
          const dn = file.decks?.[vid];
          variantMap.set(vid, { id: vid, name: dn?.name || deckMap[vid]?.name || vid, icons: cleanIcons(dn?.icons || deckMap[vid]?.icons), players: 0 });
        }
      }
    }
    tournaments.push({
      id: file.meta.id,
      name: file.meta.name,
      date: isoDate(file.meta.date),
      players: file.meta.players,
      organizer: file.meta.organizer || "",
      rounds: file.meta.rounds || 0,
      games: file.games.length,
    });
  }

  return buildEnv({
    variantMap,
    deckMap,
    games,
    tournaments,
    coreCtx,
    meta: {
      id: "online",
      label: "线上赛",
      subtitle: `Limitless Play 线上 Standard 赛事 · ≥${MIN_PLAYERS} 人`,
      totalGames: games.length,
    },
  });
}

/* ------------------------------------------------------------------ */
export async function buildSite({ quiet = false } = {}) {
  const log = quiet ? () => {} : (...a) => console.log(...a);
  const now = new Date();
  const cutoff = windowStart(now, WINDOW_MONTHS);
  const cutoffMs = cutoff.getTime();
  const deckMap = readJsonSync(path.join(CACHE_DIR, "deckmap.json"), { decks: {} }).decks || {};
  const coreCache = readJsonSync(path.join(CACHE_DIR, "core-cards.json"), { decks: {} });
  const coreCtx = createCoreContext(coreCache);

  const offline = await buildOffline(now, cutoffMs, deckMap, coreCtx);
  const online = await buildOnline(now, cutoffMs, deckMap, coreCtx);

  const iconKeys = new Set();
  for (const env of [offline, online]) {
    for (const level of [env.archetypes, env.variants]) {
      for (const d of level.decks) for (const k of d.icons) iconKeys.add(k);
    }
  }
  const icons = await loadIcons(iconKeys);

  const siteData = {
    generatedAt: now.toISOString(),
    window: {
      from: isoDate(cutoff),
      to: isoDate(now),
      months: WINDOW_MONTHS,
      minPlayers: MIN_PLAYERS,
    },
    icons,
    cores: coreCtx.cores,
    envs: { offline, online },
  };

  await ensureDir(DATA_DIR);
  await writeJsonAtomic(path.join(DATA_DIR, "site-data.json"), siteData);
  log(`  线下：${offline.tournaments.length} 场赛事，${offline.totalGames} 场对局，大类 ${offline.archetypes.decks.length} 个 / 变种 ${offline.variants.decks.length} 个`);
  log(`  线上：${online.tournaments.length} 场赛事，${online.totalGames} 场对局，大类 ${online.archetypes.decks.length} 个 / 变种 ${online.variants.decks.length} 个`);
  log(`  图标：${Object.keys(icons).length}/${iconKeys.size} 个已内嵌`);
  log(`  核心构筑：${Object.keys(coreCtx.cores).length} 套已关联`);

  const tplPath = path.join(SRC_DIR, "template.html");
  let tpl;
  try {
    tpl = await fsp.readFile(tplPath, "utf8");
  } catch {
    console.warn("  ! 未找到 src/template.html，只输出 data/site-data.json");
    return siteData;
  }
  if (!tpl.includes(DATA_MARKER)) throw new Error(`src/template.html 缺少数据占位符：${DATA_MARKER}`);
  const json = JSON.stringify(siteData)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const html = tpl.replace(DATA_MARKER, () => json);
  await ensureDir(DIST_DIR);
  const outFile = path.join(DIST_DIR, "ptcg-matchups.html");
  const tmpFile = outFile + ".tmp-" + process.pid;
  await fsp.writeFile(tmpFile, html, "utf8");
  await fsp.rename(tmpFile, outFile);
  log(`  ✓ 已生成 ${path.relative(ROOT, outFile)}（${(Buffer.byteLength(html) / 1024 / 1024).toFixed(2)} MB）`);
  return siteData;
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("build.mjs")) {
  buildSite().catch((e) => {
    console.error("生成失败：", e?.stack || e);
    process.exitCode = 1;
  });
}
