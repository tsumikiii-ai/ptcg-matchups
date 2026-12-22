# 页面数据结构（`window.__PTCG_DATA__`）

`node scripts/build.mjs` 会把 `data/site-data.json` 注入 `src/template.html` 的占位符
`/*__PTCG_DATA__*/ null`，输出单文件 `dist/ptcg-matchups.html`。

精简样例见 `data/schema-sample.json`（真实数据在 `data/site-data.json`，因内嵌图标文件较大，建议用 node 检查而不是整文件读取）。

```jsonc
{
  "generatedAt": "2026-12-22T04:00:00.000Z",   // ISO 时间
  "window": { "from": "2026-10-22", "to": "2026-12-22", "months": 2, "minPlayers": 64 },
  "icons": {                                    // 卡组图标 key → data:image/png;base64,...
    "dragapult": "data:image/png;base64,..."
  },
  "cores": {                                    // 核心构筑（Core Cards）字典，按 "主站卡组id:变种" 索引
    "284:all": {
      "deckId": "284",
      "deckName": "Dragapult",
      "variant": null,                          // 主站变种 value；null 表示默认汇总页
      "variantLabel": null,
      "heading": "Core Cards (TEF-DLR)",
      "cards": [
        { "set": "TWM", "number": "128", "name": "Dragapult ex",
          "img": "https://limitlesstcg.nyc3.cdn.digitaloceanspaces.com/tpci/TWM/TWM_128_R_EN_SM.png",
          "share": "4 in 99.79%", "count": 4, "pct": 99.79,
          "tooltip": "99.79% of decklist include 4 of this card" }
      ]
    }
  },
  "envs": {
    "offline": {                                // 线下巡回赛
      "id": "offline",
      "label": "线下巡回赛",
      "subtitle": "Limitless 官方线下大赛 · Masters 组 · ≥64 人",
      "totalGames": 51780,                      // 该环境对局总数
      "tournaments": [
        { "id": "83", "name": "Regional Las Vegas", "type": "regional", "typeLabel": "Regional",
          "city": "Las Vegas", "date": "2026-12-05", "dateLabel": "December 4–6, 2026",
          "players": 2876, "rounds": 18, "games": 11160 }
      ],
      "archetypes": {                           // 大类（合并变种）
        "decks": [
          { "id": "dragapult-ex",               // 大类 id
            "name": "Dragapult",
            "icons": ["dragapult"],             // 图标 key（去重数组），从 data.icons 取 data URI；缺失时前端用文字兜底
            "players": 3488,                    // 参赛人数
            "share": 0.275,                     // 占比（0~1）
            "games": 25064,                     // 对局场次（镜像只算一次；详见下方说明）
            "wins": 13171, "losses": 11893, "ties": 2345,  // wins/losses 可能为 .5（镜像平分）
            "winRate": 0.5256,                  // 胜率 = wins / (wins + losses)，无有效对局时为 null
            "tiesRate": 0.0935,                 // 平局率 = ties / games
            "opponents": 91,                    // 有过对局的对手数
            "core": "284:all",                  // 关联 data.cores 的 key；无核心构筑数据时为 null
            "coreNote": null }                  // 可选：如「该变种暂无单独数据，显示大类通用核心卡」
        ]
      ],
      "variants": { "decks": [ /* 结构同上，id 为变种 id，如 "dragapult-blaziken" */ ] }
    },
    "online": { /* 结构同 offline，id 为 "online" */ }
  }
}
```

## 对阵矩阵 `matchups`（`archetypes.matchups` 与 `variants.matchups` 各一份）

稀疏有向矩阵：`matchups[A][B] = [winsA, lossesA, tiesA]`，从 **A 视角** 统计 A 对 B 的场次。
只包含有对局的格子（没有 key 视为 0-0-0）。

- 非镜像（A ≠ B）：`winsA + lossesA + tiesA = 两队之间的总场次`；且 `matchups[B][A] = [lossesA, winsA, tiesA]`
- 镜像（A === B）：数组为 `[decided, decided, ties]`（`decided` = 分出胜负的镜像场次，每场有一胜一负）。
  - 该格展示用场次 = `decided + ties`，胜率恒为 50%
- 单格胜率 = `wins / (wins + losses)`（平局不计入分母）；`wins + losses === 0` 时为 `null`

## 核心构筑 `cores`（卡组详情页的「核心构筑 / Core Cards」）

数据来自 Limitless 主站卡组页（`https://limitlesstcg.com/decks/<id>` 的 `Core Cards` 区块），缓存于
`data/cache/core-cards.json`（默认 72 小时有效期，`update.mjs` 自动刷新），卡牌名称来自
`https://limitlesstcg.com/api/cards/<SET>/<number>`（缓存于 `data/cache/cards.json`）。

- `cores[key]`：`cards[]` 为卡组页按投入率排序的核心卡；`img` 指向 Limitless CDN 的小图（页面离线时前端显示带卡名的文字占位）
- 卡组记录的 `core` 是 `cores` 的 key（如 `"284:all"`、`"284:9"`），`null` 表示无数据 / 该卡组未匹配到主站页面
- 匹配规则：我们的 `supId` / 大类名先查少量显式别名（Dipplin→Festival Lead、Seaking Festival Lead→Festival Lead 的变种、Absol Audino→Mega Absol Box 的变种），其余按规范化名称与主站卡组页 `<h1>` 精确匹配
- 变种层：变种名与主站变种下拉标签完全一致时用对应变种页；基础变种用默认页；匹配不到时回退到大类默认核心卡并在 `coreNote` 说明

## 聚合口径（与 build.mjs 一致）

- 只统计：开赛时间在 `window.from` 之后、参赛人数 ≥ 64、已结束的赛事；线下只取 Masters 组
- 线上：`play.limitlesstcg.com` 的 Standard 线上赛；瑞士轮与淘汰赛（Top Cut bracket）的对局都计入；轮空（bye）、未完成的对局不计
- 线下：双负等异常结果（`winner = -1`）不计入；占比按窗口内每场赛事的官方卡组人数汇总
- 变种 → 大类的归类来自 Limitless 官方归类；未收录的变种自身作为大类
- 页面上的最小场次阈值只影响显示/排序，不改变数据本身
