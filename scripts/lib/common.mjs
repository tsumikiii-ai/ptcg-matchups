import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DATA_DIR = path.join(ROOT, "data");
export const CACHE_DIR = path.join(DATA_DIR, "cache");
export const DIST_DIR = path.join(ROOT, "dist");
export const SRC_DIR = path.join(ROOT, "src");

export const USER_AGENT = "ptcg-matchups/1.0 (personal research dashboard; polite crawler)";

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

export function readJsonSync(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export async function writeJsonAtomic(file, value, pretty = false) {
  await ensureDir(path.dirname(file));
  const tmp = file + ".tmp-" + process.pid;
  await fsp.writeFile(tmp, pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value), "utf8");
  await fsp.rename(tmp, file);
}

export function pad2(n) {
  return String(n).padStart(2, "0");
}

/** ISO timestamp -> YYYY-MM-DD (UTC) */
export function isoDate(d) {
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return "";
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** Sliding window start: `months` calendar months before `now` (UTC). */
export function windowStart(now, months) {
  const d = new Date(now.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d;
}

/**
 * Simple sliding-window rate limiter.
 * max requests per windowMs, plus optional minimum spacing between requests.
 */
export class RateLimiter {
  constructor({ max, windowMs, minIntervalMs = 0, name = "limiter" }) {
    this.max = max;
    this.windowMs = windowMs;
    this.minIntervalMs = minIntervalMs;
    this.name = name;
    this.stamps = [];
  }

  async acquire() {
    for (;;) {
      const now = Date.now();
      while (this.stamps.length && now - this.stamps[0] >= this.windowMs) this.stamps.shift();
      let wait = 0;
      const last = this.stamps[this.stamps.length - 1] || 0;
      if (this.minIntervalMs && now - last < this.minIntervalMs) {
        wait = this.minIntervalMs - (now - last);
      }
      if (this.stamps.length >= this.max) {
        wait = Math.max(wait, this.stamps[0] + this.windowMs - now + 50);
      }
      if (wait > 0) {
        await sleep(wait);
        continue;
      }
      this.stamps.push(Date.now());
      return;
    }
  }
}

/**
 * Fetch text with timeout, retries and rate limiting.
 */
export async function fetchText(url, { retries = 4, timeoutMs = 60000, limiter = null, label = "", accept = "text/html,application/xhtml+xml,*/*" } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let timer = null;
    try {
      if (limiter) await limiter.acquire();
      const ctrl = new AbortController();
      timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          "user-agent": USER_AGENT,
          accept,
        },
      });
      clearTimeout(timer);
      timer = null;

      if (res.status === 429 || res.status === 503) {
        const ra = Number(res.headers.get("retry-after")) || 20;
        console.warn(`  ! ${label || url} 返回 HTTP ${res.status}（限速），等待 ${ra}s`);
        await sleep(Math.min(ra + 1, 120) * 1000);
        lastErr = new Error(`HTTP ${res.status}`);
        continue;
      }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ${label || url}`);
        if (res.status >= 500 || res.status === 408) {
          lastErr = err;
          if (attempt < retries) {
            await sleep(800 * 2 ** attempt + Math.floor(Math.random() * 300));
            continue;
          }
        }
        throw err;
      }
      return await res.text();
    } catch (e) {
      if (timer) clearTimeout(timer);
      lastErr = e;
      if (attempt >= retries) break;
      const wait = 1000 * 2 ** attempt + Math.floor(Math.random() * 300);
      console.warn(`  ! 请求失败（${e.message}），${(wait / 1000).toFixed(1)}s 后重试 [${attempt + 1}/${retries}]`);
      await sleep(wait);
    }
  }
  throw lastErr || new Error(`请求失败：${url}`);
}

/**
 * Fetch JSON with timeout, retries and rate limiting.
 */
export async function fetchJson(url, { retries = 4, timeoutMs = 60000, limiter = null, label = "" } = {}) {
  const text = await fetchText(url, { retries, timeoutMs, limiter, label, accept: "application/json, text/plain, */*" });
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`响应不是 JSON（${label || url}）：${text.slice(0, 120)}`);
  }
}

/** 解码 HTML 实体（够用即可） */
export function decodeHtml(s) {
  return String(s ?? "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&#x27;|&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      try {
        return String.fromCodePoint(parseInt(h, 16));
      } catch {
        return _;
      }
    })
    .replace(/&#(\d+);/g, (_, n) => {
      try {
        return String.fromCodePoint(Number(n));
      } catch {
        return _;
      }
    })
    .replace(/&amp;/g, "&");
}

/** 解码 URL 编码的路径片段（失败时原样返回） */
export function safeDecodeURI(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
