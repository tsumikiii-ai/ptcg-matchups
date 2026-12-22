/** 全局配置：数据范围、数据源地址 */

/** 只统计最近几个月（按运行更新时的日期滚动计算） */
export const WINDOW_MONTHS = 2;

/** 只统计参赛人数 ≥ 该值的赛事 */
export const MIN_PLAYERS = 64;

/** 线下赛只取 Masters 组 */
export const DIVISION = "MA";

export const LABS_BASE = "https://mew.limitlesstcg.com/labs/data/tcg";
export const PLAY_BASE = "https://play.limitlesstcg.com/api";
/** 线上赛网页（排名 / 对阵页面，只读抓取） */
export const PLAY_WEB = "https://play.limitlesstcg.com";
/** Limitless 主站（卡组核心构筑 Core Cards 页面 + 卡牌信息 API） */
export const CORE_BASE = "https://limitlesstcg.com";
/** 核心构筑缓存有效期（小时）：期间重复更新不重新抓取 */
export const CORE_CACHE_HOURS = 72;
export const ICON_BASE = "https://r2.limitlesstcg.net/pokemon/gen9";

/** 线上赛：开赛时间必须早于 now - 该小时数，避免抓到还没打完的赛事 */
export const ONLINE_SETTLE_HOURS = 12;

export const TYPE_LABELS = {
  regional: "Regional",
  international: "International",
  special: "Special Event",
  worlds: "Worlds",
  national: "National",
};

/** 线上 API 限速：官方为 50 次 / 5 分钟，这里留余量 */
export const PLAY_LIMIT = { max: 42, windowMs: 300_000, minIntervalMs: 650 };
/** Labs 没有硬性限速，保持礼貌间隔 */
export const LABS_LIMIT = { max: 600, windowMs: 60_000, minIntervalMs: 120 };
/** 线上赛 HTML 页面（排名 / 对阵）：不占用官方 API 配额，但保持礼貌间隔 */
export const HTML_LIMIT = { max: 480, windowMs: 60_000, minIntervalMs: 180 };
/** Limitless 主站（核心构筑页面 + 卡牌信息）：保持礼貌间隔，页面缓存 72 小时 */
export const CORE_LIMIT = { max: 240, windowMs: 60_000, minIntervalMs: 200 };
