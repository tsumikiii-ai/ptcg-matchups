#!/usr/bin/env node
/**
 * 本地查看助手：在 127.0.0.1 上提供页面与「一键更新」接口。
 * 浏览器安全限制下，直接双击 HTML（file://）的页面无法运行本地脚本；
 * 通过本助手打开的页面，右下角「更新数据」按钮可以直接触发 scripts/update.mjs。
 *
 * 用法：
 *   node scripts/serve.mjs            启动并打印地址（需手动在浏览器打开）
 *   node scripts/serve.mjs --open     启动后自动用默认浏览器打开
 *   node scripts/serve.mjs --port 4173  指定起始端口（被占用会顺延）
 *
 * 零第三方依赖，只监听本机回环地址 127.0.0.1。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { ROOT, DIST_DIR, DATA_DIR } from "./lib/common.mjs";

const argv = process.argv.slice(2);
const AUTO_OPEN = argv.includes("--open");
const portIdx = argv.indexOf("--port");
const PORT_START = portIdx >= 0 && Number(argv[portIdx + 1]) ? Number(argv[portIdx + 1]) : 4173;
const MAX_PORT_TRIES = 10;
const HTML_FILE = path.join(DIST_DIR, "ptcg-matchups.html");
const DATA_FILE = path.join(DATA_DIR, "site-data.json");
const UPDATE_SCRIPT = path.join(ROOT, "scripts", "update.mjs");
const TOKEN_PLACEHOLDER = '"__PTCG_UPDATE_TOKEN__"';
const token = crypto.randomBytes(18).toString("hex");

let port = PORT_START;
let generatedAt = null;
function readGeneratedAt() {
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    return d.generatedAt || null;
  } catch {
    return null;
  }
}
generatedAt = readGeneratedAt();

const state = {
  busy: false,
  startedAt: null,
  finishedAt: null,
  ok: null,
  exitCode: null,
  lines: [],
  generatedAt,
  runId: 0,
};

function startUpdate() {
  state.busy = true;
  state.startedAt = new Date().toISOString();
  state.finishedAt = null;
  state.ok = null;
  state.exitCode = null;
  state.lines = [];
  state.runId++;
  const runId = state.runId;

  const push = (line) => {
    const clean = String(line).replace(/\r$/, "");
    state.lines.push(clean);
    if (state.lines.length > 160) state.lines.splice(0, state.lines.length - 160);
  };

  push("开始更新数据…");
  let child;
  try {
    child = spawn(process.execPath, [UPDATE_SCRIPT], {
      cwd: ROOT,
      env: { ...process.env, FORCE_COLOR: "0" },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    push("启动更新失败：" + e.message);
    finish(-1, runId);
    return;
  }
  readline.createInterface({ input: child.stdout }).on("line", push);
  readline.createInterface({ input: child.stderr }).on("line", push);
  child.on("error", (e) => {
    push("启动更新失败：" + e.message);
    finish(-1, runId);
  });
  child.on("close", (code) => finish(code == null ? -1 : code, runId));
}

function finish(code, runId) {
  if (runId !== state.runId) return;
  state.busy = false;
  state.exitCode = code;
  state.ok = code === 0;
  state.finishedAt = new Date().toISOString();
  if (code === 0) {
    const g = readGeneratedAt();
    if (g) state.generatedAt = g;
    state.lines.push("页面已重新生成。");
  } else if (code === 2) {
    state.lines.push("已有另一个更新进程在运行，请等待它完成（如果刚关闭更新窗口，请稍后重试）。");
  }
}

function send(res, status, body, headers = {}) {
  const isText = typeof body === "string";
  const payload = isText ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": isText ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(payload);
}

function serveHtml(res) {
  let html;
  try {
    html = fs.readFileSync(HTML_FILE, "utf8");
  } catch {
    return send(
      res,
      503,
      '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>页面尚未生成</title></head><body style="font-family:Microsoft YaHei,sans-serif;padding:40px;"><h2>页面尚未生成</h2><p>请先双击项目目录里的 <code>update.cmd</code> 抓取数据，然后再重新打开本页面。</p></body></html>'
    );
  }
  // 只给通过本助手提供的页面注入一次性的更新令牌（静态 HTML 文件里保留占位符）
  html = html.split(TOKEN_PLACEHOLDER).join(JSON.stringify(token));
  send(res, 200, html);
}

function sameOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // 同源 fetch / 本地脚本（令牌仍然必需）
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
  const pathname = url.pathname;

  if (pathname === "/api/ping" && req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Private-Network": "true",
      "Access-Control-Max-Age": "600",
    });
    return res.end();
  }

  if (pathname === "/api/ping" && req.method === "GET") {
    // 允许从 file:// 打开的单文件页面检测本地助手是否在运行
    return send(
      res,
      200,
      { ok: true, app: "ptcg-matchups", port, version: 1 },
      { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Private-Network": "true" }
    );
  }

  if (pathname === "/api/status" && req.method === "GET") {
    return send(res, 200, {
      ok: true,
      busy: state.busy,
      startedAt: state.startedAt,
      finishedAt: state.finishedAt,
      okResult: state.ok,
      exitCode: state.exitCode,
      lines: state.lines,
      generatedAt: state.generatedAt,
    });
  }

  if (pathname === "/api/update" && req.method === "POST") {
    const given = String(req.headers["x-ptcg-token"] || "");
    const expected = token;
    const tokenOk =
      given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!tokenOk || !sameOriginAllowed(req)) {
      return send(res, 403, { ok: false, error: "forbidden" });
    }
    if (state.busy) {
      return send(res, 409, { ok: false, busy: true });
    }
    startUpdate();
    return send(res, 202, { ok: true, started: true });
  }

  if ((pathname === "/" || pathname === "/index.html") && (req.method === "GET" || req.method === "HEAD")) {
    return serveHtml(res);
  }

  if (pathname === "/favicon.ico") {
    res.writeHead(204);
    return res.end();
  }

  return send(res, 404, { ok: false, error: "not found" });
});

function listen(p, attemptsLeft) {
  return new Promise((resolve, reject) => {
    const onError = (e) => {
      server.off("listening", onListening);
      if (e.code === "EADDRINUSE" && attemptsLeft > 0) {
        resolve(listen(p + 1, attemptsLeft - 1));
      } else {
        reject(e);
      }
    };
    const onListening = () => {
      server.off("error", onError);
      resolve(p);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(p, "127.0.0.1");
  });
}

function openBrowser(url) {
  try {
    const child = spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
  } catch {
    // 打不开浏览器时用户可手动复制地址
  }
}

try {
  port = await listen(PORT_START, MAX_PORT_TRIES - 1);
  const pageUrl = `http://127.0.0.1:${port}/`;
  console.log("==============================================================");
  console.log("  宝可梦 PTCG 卡组胜负关系 —— 本地查看 / 一键更新助手");
  console.log(`  页面地址：${pageUrl}`);
  console.log("  页面右下角的「更新数据」按钮现在可以直接一键更新。");
  console.log("  保持此窗口打开；关闭窗口只会停止本地助手，不影响已生成的 HTML。");
  console.log("==============================================================");
  if (AUTO_OPEN) openBrowser(pageUrl);
} catch (e) {
  console.error("本地助手启动失败：", e?.message || e);
  process.exit(1);
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close();
    process.exit(0);
  });
}
