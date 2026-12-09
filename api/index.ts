/**
 * Vercel serverless entry point.
 * Self-contained — no local-file imports, to avoid Vercel bundling quirks.
 */
import express from "express";
import Parser from "rss-parser";
import fs from "fs";
import path from "path";
import { initializeApp } from "firebase/app";
import {
  getFirestore,
  collection,
  getDocs,
  doc,
  setDoc,
  query,
  orderBy,
  limit,
  writeBatch,
} from "firebase/firestore";

// ── Types ─────────────────────────────────────────────────────────────────

interface HotlistItem {
  id: string; title: string; url: string; hot: string; desc: string;
}
interface SearchResultRaw {
  title: string; url: string; source: string; snippet: string; date: string;
}
interface SearchResultEnriched extends SearchResultRaw {
  index: number;
  authorityLevel: "high" | "medium" | "unknown";
  authorityScore: number;
  relevanceScore: number;
  summary: string;
}

// ── Authority whitelist ───────────────────────────────────────────────────

const AUTHORITY_HIGH = [
  "caixin.com","yicai.com","eeo.com.cn","xinhuanet.com","people.com.cn",
  "cctv.com","chinanews.com","inewsweek.cn","caijing.com.cn",
  "nbd.com.cn","21jingji.com","jiemian.com",
  "reuters.com","bloomberg.com","ft.com","wsj.com","nytimes.com",
  "economist.com","washingtonpost.com","bbc.com","apnews.com","npr.org",
];
const AUTHORITY_MEDIUM = [
  "36kr.com","huxiu.com","tmtpost.com","latepost.com","geekpark.net",
  "cls.cn","stcn.com","guancha.cn","thepaper.cn",
  "techcrunch.com","wired.com","theverge.com","arstechnica.com",
  "fortune.com","cnbc.com","businessinsider.com","forbes.com",
  "fastcompany.com","axios.com","vox.com",
];

function classifySource(u: string) {
  const n = u.toLowerCase();
  if (AUTHORITY_HIGH.some(d => n.includes(d))) return "high";
  if (AUTHORITY_MEDIUM.some(d => n.includes(d))) return "medium";
  return "unknown";
}
function extractDomain(url: string) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
}
function stripHtml(s: string) {
  return s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}
function rerankToScore(rerank: number): number {
  if (rerank >= 2.5) return 5;
  if (rerank >= 2.0) return 4;
  if (rerank >= 1.5) return 3;
  if (rerank >= 1.0) return 2;
  return 1;
}

// ── Hotlist config ────────────────────────────────────────────────────────

const HOTLIST_SOURCES = [
  "https://api.pearktrue.cn/api/dailyhot/?title={title}",
  "https://api.vvhan.com/api/hotlist?type={vvhan}",
  "https://dailyhot.api.reall.me/get/{reall}",
  "https://daily-hot-api-vercel-mu.vercel.app/{reall}",
  "https://tenapi.cn/v2/resou?type={reall}",
  "https://api.it610.com/hot/{reall}",
  "https://hot.api.swishly.xyz/get/{reall}",
  "https://api.isoyu.com/api/news/hot?type={reall}",
  "https://api.oick.cn/api/hotlist?type={reall}",
  "https://api.gumengya.com/api/hotlist?type={reall}",
];
const HOTLIST_TYPE_MAP: Record<string, { vvhan: string; reall: string; title: string }> = {
  toutiao: { vvhan: "toutiao", reall: "toutiao", title: "今日头条" },
  "36Kr": { vvhan: "36Kr", reall: "36kr", title: "36氪" },
  zhihuHot: { vvhan: "zhihuHot", reall: "zhihu", title: "知乎" },
  thePaper: { vvhan: "thePaper", reall: "thepaper", title: "澎湃新闻" },
  netease: { vvhan: "netease", reall: "netease", title: "网易" },
  sina: { vvhan: "sina", reall: "sina", title: "新浪新闻" },
  douyin: { vvhan: "douyin", reall: "douyin", title: "抖音" },
};

// ── Firebase helper ───────────────────────────────────────────────────────

let _db: ReturnType<typeof getFirestore> | null = null;
const _memoryLogs: any[] = [];
const MAX_MEMORY_LOGS = 500;

function getDb(): ReturnType<typeof getFirestore> | null {
  if (_db) return _db;
  try {
    const configPath = path.join(process.cwd(), "firebase-applet-config.json");
    if (fs.existsSync(configPath)) {
      const cfg = JSON.parse(fs.readFileSync(configPath, "utf-8"));
      const dbId = cfg.firestoreDatabaseId || "(default)";
      delete cfg.firestoreDatabaseId;
      _db = getFirestore(initializeApp(cfg), dbId);
      console.log(`[Firebase] Init Firestore db=${dbId}`);
      return _db;
    }
  } catch (e) { console.error("[Firebase] Init failed:", e); }
  return null;
}

// ── 选题池 · Turso ────────────────────────────────────────────────────────
// 与中概股雷达同库不同表（topic_cards / topic_meta），这里只读。
// 直接走 Turso 的 HTTP pipeline，不引 @libsql/client：Vercel 函数里少一个依赖。
// 注意：api/_lib/shared-routes.ts 里有一份同样的实现（本地 dev 用），改这里要同步。

type TursoArg =
  | { type: "text"; value: string }
  | { type: "integer"; value: string };

async function tursoQuery(sql: string, args: TursoArg[] = []): Promise<Record<string, any>[]> {
  const url = process.env.TURSO_DATABASE_URL;
  const token = process.env.TURSO_AUTH_TOKEN;
  if (!url || !token) throw new Error("TURSO_NOT_CONFIGURED");

  const endpoint = url.replace(/^libsql:\/\//, "https://").replace(/\/$/, "") + "/v2/pipeline";
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ requests: [{ type: "execute", stmt: { sql, args } }] }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Turso HTTP ${res.status}: ${detail.slice(0, 200)}`);
  }
  const data: any = await res.json();
  const first = data?.results?.[0];
  if (!first || first.type !== "ok") {
    throw new Error(first?.error?.message || "Turso 查询失败");
  }
  const cols: string[] = (first.response.result.cols || []).map((c: any) => c.name);
  return (first.response.result.rows || []).map((row: any[]) => {
    const out: Record<string, any> = {};
    row.forEach((cell: any, i: number) => {
      out[cols[i]] = cell?.type === "null" ? null : cell?.value;
    });
    return out;
  });
}

// 列表不查 content：一张卡最多 4000 字，20 条会把响应撑大；正文只在 ?id= 详情里取。
// 但取正文前 600 字来算「导语」，卡片标题下那一行用它，避免和原文标题重复。
const TOPIC_LIST_COLUMNS =
  "id, title, event, angle, must_verify, keywords, source_title, source_url, source_name, platform, heat, issue_type, score, space, status, created_at, content_len, content_ok, substr(content, 1, 600) AS content_head";

/** 从正文开头裁一段导语：跳过和原文标题重复的行，取第一段够长的正文 */
function extractLead(head: string, title: string): string {
  if (!head) return "";
  const norm = (s: string) =>
    s.replace(/^(no\.?\s*\d+|\d+\s*[.、．]|[#※·]+)\s*/i, "").replace(/\s+/g, "");
  const t = norm(title);
  const overlap = (line: string) => {
    const l = norm(line);
    if (!t || !l) return false;
    if (l.includes(t) || t.includes(l)) return true;
    // 列表稿常见「NO.1 <标题>」：去掉序号后开头和标题一样，也算重复
    if (l.length >= 8 && t.length >= 8 && (l.startsWith(t.slice(0, 8)) || t.startsWith(l.slice(0, 8)))) return true;
    let hit = 0;
    for (const ch of t) if (l.includes(ch)) hit++;
    return hit / t.length >= 0.85;
  };

  const lines = head.split("\n").map((l) => l.trim()).filter(Boolean);
  const clean = lines.filter((l) => !overlap(l));
  const lead = clean.find((l) => l.length >= 30) || clean[0] || "";
  if (lead.length <= 150) return lead;
  // 截到句末，避免半句
  const cut = lead.slice(0, 150);
  const end = Math.max(cut.lastIndexOf("。"), cut.lastIndexOf("！"), cut.lastIndexOf("？"));
  return end > 60 ? cut.slice(0, end + 1) : cut + "…";
}

function topicRowToItem(r: Record<string, any>, withContent = false) {
  let mustVerify: string[] = [];
  try {
    mustVerify = JSON.parse(String(r.must_verify || "[]"));
  } catch { /* 保持空数组 */ }
  const item: Record<string, any> = {
    id: r.id,
    title: r.title,
    event: r.event || "",
    angle: r.angle || "",
    mustVerify,
    keywords: r.keywords || "",
    sourceTitle: r.source_title || "",
    sourceUrl: r.source_url || "",
    // 空串 = 没有可用的媒体正文页（百度跳转等已在写库时清空），前端据此隐藏「原文」。
    hasSource: Boolean(r.source_url),
    sourceName: r.source_name || "",
    platform: r.platform || "",
    heat: r.heat || "",
    issueType: r.issue_type || "",
    score: Number(r.score || 0),
    space: Number(r.space || 0),
    status: r.status || "new",
    createdAt: r.created_at || "",
    // 正文：列表只给长度和有无，避免响应变大；详情（?id=）才带 content
    contentLen: Number(r.content_len || 0),
    hasContent: Number(r.content_ok || 0) === 1 && (withContent ? Boolean(String(r.content || "").trim()) : true),
    // 卡片标题下那一行：优先用原文导语（天然带增量），没正文时前端再退回 event
    lead: extractLead(String(r.content_head || ""), String(r.source_title || "")),
  };
  if (withContent) item.content = r.content || "";
  return item;
}

// ── 同行评论稿 ────────────────────────────────────────────────────────────
// comment_articles 是另一张表（只存标题/链接/来源/时间，没有正文、没有状态），
// 不要和 topic_cards 混查。生产端保留 7 天，前端按 created_at 倒序展示。

const COMMENT_LIST_COLUMNS = "id, title, url, source, channel, author, published_at, created_at";

function commentRowToItem(r: Record<string, any>) {
  return {
    id: r.id,
    title: r.title || "",
    url: r.url || "",
    source: r.source || "",
    channel: r.channel || "",
    author: r.author || "",
    publishedAt: r.published_at || "",
    // 部分源（极目、澎湃舆论场）的 published_at 其实是入库时间，统一用 created_at 排序/显示
    createdAt: r.created_at || "",
  };
}

// ── Express app ───────────────────────────────────────────────────────────

const app = express();
app.use(express.json());

// Health
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    env: {
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY ? "set" : "MISSING",
      ADMIN_PIN: process.env.ADMIN_PIN ? "set" : "MISSING",
    },
    node: process.version,
    ts: new Date().toISOString(),
  });
});

// RSS
const rssParser = new Parser({ headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" } });
app.get("/api/rss", async (req, res) => {
  const { url } = req.query;
  if (!url || typeof url !== "string") return res.status(400).json({ error: "URL is required" });
  try {
    const feed = await rssParser.parseURL(url);
    res.json({ data: feed });
  } catch (e: any) {
    res.status(500).json({ error: "Failed to fetch RSS: " + e.message });
  }
});

// Scrape
app.get("/api/scrape", async (req, res) => {
  let { url } = req.query;
  if (!url || typeof url !== "string") return res.status(400).json({ error: "URL is required" });
  try {
    if (url.includes("news.google.com/rss/articles/")) {
      try {
        const parts = url.split("/articles/");
        if (parts.length > 1) {
          const decoded = Buffer.from(parts[1].split("?")[0], "base64").toString("utf-8");
          const m = decoded.match(/https?:\/\/[^\s\0\x01-\x1F]+/);
          if (m) url = m[0];
        }
      } catch { /* best-effort */ }
    }
    if (url.includes("mp.weixin.qq.com")) {
      try {
        const wxRes = await fetch(url, {
          headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1 MicroMessenger/8.0.42(0x18002a2a) NetType/WIFI Language/zh_CN", "Accept": "text/html,application/xhtml+xml", "Accept-Language": "zh-CN,zh;q=0.9" },
          signal: AbortSignal.timeout(15000),
        });
        if (wxRes.ok) {
          const html = await wxRes.text();
          if (html.includes("js_content") || html.includes("rich_media_content")) {
            return res.send(html.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi,"").replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi,"").replace(/<[^>]+>/g," ").replace(/\s+/g," ").trim().substring(0,8000));
          }
        }
      } catch { /* fallthrough to Jina */ }
    }
    // Try Jina Reader first (reduced timeout)
    let jinaFailed = false;
    try {
      const resp = await fetch(`https://r.jina.ai/${encodeURIComponent(url)}`, {
        headers: { "User-Agent": "Mozilla/5.0", "Accept": "text/plain", "X-With-Links-Summary": "true" },
        signal: AbortSignal.timeout(10000),
      });
      if (resp.ok) {
        const text = await resp.text();
        if (text.includes("环境异常") || text.includes("验证后继续访问")) return res.status(403).send("SCRAPE_BLOCKED_BY_WAF");
        return res.send(text);
      }
      console.warn(`[Scrape] Jina returned ${resp.status}, falling back to direct fetch`);
      jinaFailed = true;
    } catch (jinaErr: any) {
      console.warn(`[Scrape] Jina failed: ${jinaErr.message}, falling back to direct fetch`);
      jinaFailed = true;
    }
    // Fallback: direct fetch with browser UA + strip HTML
    if (jinaFailed) {
      try {
        const directRes = await fetch(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
          },
          signal: AbortSignal.timeout(12000),
        });
        if (directRes.ok) {
          const html = await directRes.text();
          const plainText = html
            .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
            .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, "")
            .replace(/<[^>]+>/g, "\n")
            .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'")
            .replace(/\n{3,}/g, "\n\n").replace(/[ \t]+/g, " ").trim();
          if (plainText.length > 100) {
            console.log(`[Scrape] Direct fallback success, ${plainText.length} chars`);
            return res.send(plainText.substring(0, 8000));
          }
        }
        console.warn(`[Scrape] Direct fallback returned ${directRes.status} or too-short content`);
      } catch (directErr: any) {
        console.warn(`[Scrape] Direct fallback also failed: ${directErr.message}`);
      }
      throw new Error("Both Jina and direct fetch failed for this URL");
    }
    throw new Error(`Scraper returned unexpected state`);
  } catch (e: any) {
    res.status(500).json({ error: "Failed to scrape: " + e.message });
  }
});

// AI Proxy — unified DeepSeek (key/model/endpoint all from server env)
app.post("/api/proxy", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();

  const apiKey = process.env.DEEPSEEK_API_KEY || "";
  const model = process.env.DEEPSEEK_MODEL || "deepseek-flash";
  const baseUrl = process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1";
  // V4.1+ enables thinking by default. Left on, it burns the whole max_tokens
  // budget on reasoning_content and can return an EMPTY content (blank draft),
  // and the server silently ignores temperature. Off unless explicitly enabled.
  const thinking = process.env.DEEPSEEK_THINKING === "enabled" ? "enabled" : "disabled";
  const { payload } = req.body;

  try {
    if (!apiKey) return res.status(500).json({ error: { message: "Server DEEPSEEK_API_KEY is not configured" } });

    const apiUrl = baseUrl.includes("chat/completions")
      ? baseUrl
      : baseUrl.replace(/\/$/, "") + "/chat/completions";

    const resp = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
      body: JSON.stringify({ ...payload, model, thinking: { type: thinking } }),
    });
    const data = await resp.json();
    return resp.ok ? res.json(data) : res.status(resp.status).json(data);
  } catch (e: any) {
    res.status(500).json({ error: { message: e.message } });
  }
});

// Hotlist
app.get("/api/hotlist", async (req, res) => {
  const { type } = req.query;
  if (!type) return res.status(400).json({ error: "Type is required" });
  if (type === "tencent") {
    try {
      const r = await fetch("https://i.news.qq.com/web_backend/v2/getTagInfo?tagId=aEWqxLtdgmQ%3D", { headers: { Referer: "https://news.qq.com/" }, signal: AbortSignal.timeout(10000) });
      if (r.ok) {
        const d = await r.json();
        return res.json({ data: d.data.tabs[0].articleList.map((it: any, i: number): HotlistItem => ({ id: it.id || String(i+1), title: it.title, url: it.link_info?.url || "", hot: "", desc: it.desc || "" })) });
      }
    } catch (e: any) { console.error("[Hotlist] Tencent:", e.message); }
    return res.status(502).json({ error: "Tencent source failed" });
  }
  const m = HOTLIST_TYPE_MAP[type as string] || { vvhan: type as string, reall: type as string, title: type as string };
  for (const tpl of HOTLIST_SOURCES) {
    const url = tpl.replace("{title}", encodeURIComponent(m.title)).replace(/\{vvhan\}/g, m.vvhan).replace(/\{reall\}/g, m.reall);
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(12000), headers: { "User-Agent": "Mozilla/5.0", "Accept": "application/json" } });
      if (r.ok) {
        const d = await r.json();
        const items = d.data || d.list || d.items || d.results || [];
        if (Array.isArray(items) && items.length > 0) return res.json({ data: items });
      }
    } catch { /* try next */ }
  }
  res.status(502).json({ error: "All hotlist sources failed" });
});

// Finance Live
app.get("/api/finance-live", async (_req, res) => {
  try {
    const r = await fetch("https://api-prod.wallstreetcn.com/apiv1/content/lives?channel=global-live&cursor=&limit=20", { headers: { "User-Agent": "Mozilla/5.0", "Accept": "application/json" } });
    if (!r.ok) throw new Error("WSCN failed");
    const d = await r.json();
    res.json({ data: (d.data?.items || []).map((it: any) => ({ title: (it.content_text?.substring(0, 100) || "") + (it.content_text?.length > 100 ? "..." : ""), fullContent: it.content_text, url: it.uri || "https://wallstreetcn.com/live/global", _sourceName: "华尔街见闻-快讯", createdAt: it.display_time * 1000 })) });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Topic Pool (Turso)
// GET /api/topics?hours=72&limit=20&before=<ISO>  —— 近 3 天、按时间倒序、游标分页
// 前端不写库，所以这里只有 GET；要加「标记已用」时补一个 PATCH 即可。
app.get("/api/topics", async (req, res) => {
  try {
    // 详情：?id=<卡片 id>，带正文；列表不返回正文
    const detailId = String(req.query.id || "");
    if (detailId) {
      const rows = await tursoQuery("SELECT * FROM topic_cards WHERE id = ? LIMIT 1", [
        { type: "text", value: detailId },
      ]);
      if (!rows[0]) return res.status(404).json({ ok: false, error: "选题不存在" });
      const item = topicRowToItem(rows[0], true);
      // 生产端落库后 content 列一定存在；老库没有这一列时前端才需要现抓兜底
      item.contentSupported = Object.prototype.hasOwnProperty.call(rows[0], "content");
      res.setHeader("Cache-Control", "no-store");
      return res.json({ ok: true, item });
    }

    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "20"), 10) || 20, 1), 50);
    const hours = Math.min(Math.max(parseFloat(String(req.query.hours ?? "72")) || 72, 1), 24 * 30);
    const before = String(req.query.before || "");
    const since = new Date(Date.now() - hours * 3600_000).toISOString();

    let sql = `SELECT ${TOPIC_LIST_COLUMNS} FROM topic_cards WHERE status = 'new' AND created_at >= ?`;
    const args: TursoArg[] = [{ type: "text", value: since }];
    if (before) {
      sql += " AND created_at < ?";
      args.push({ type: "text", value: before });
    }
    sql += " ORDER BY created_at DESC LIMIT ?";
    args.push({ type: "integer", value: String(limit) });

    const rows = await tursoQuery(sql, args);

    // 总数只在第一页算，用于「已显示 20 / 共 38」
    let total = rows.length;
    if (!before) {
      try {
        const cnt = await tursoQuery(
          "SELECT count(*) AS n FROM topic_cards WHERE status = 'new' AND created_at >= ?",
          [{ type: "text", value: since }],
        );
        total = Number(cnt[0]?.n || 0);
      } catch { /* 计数失败不影响列表 */ }
    }

    let heartbeat: Record<string, unknown> | null = null;
    try {
      const hb = await tursoQuery("SELECT value FROM topic_meta WHERE key = 'heartbeat'");
      if (hb[0]?.value) heartbeat = JSON.parse(String(hb[0].value));
    } catch { /* 心跳表可能还不存在 */ }

    // 选题池要能点刷新看到新卡，不吃 CDN 缓存
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      generatedAt: new Date().toISOString(),
      heartbeat,
      total,
      hasMore: rows.length === limit,
      items: rows.map((r) => topicRowToItem(r)),
    });
  } catch (e: any) {
    const msg = String(e?.message || e);
    if (msg === "TURSO_NOT_CONFIGURED") {
      return res.status(500).json({ ok: false, error: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN 未配置" });
    }
    // 表还没建过是正常状态（引擎还没跑过），不要当成 500
    if (/no such table/i.test(msg)) {
      return res.json({ ok: true, generatedAt: new Date().toISOString(), heartbeat: null, total: 0, hasMore: false, items: [] });
    }
    return res.status(500).json({ ok: false, error: msg });
  }
});

// Peer Comment Feed (Turso, comment_articles)
// GET /api/comments?limit=100&offset=0&source=澎湃新闻&hours=240
// sources 始终返回全量统计，方便前端直接做筛选器
app.get("/api/comments", async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "100"), 10) || 100, 1), 200);
    const offset = Math.max(parseInt(String(req.query.offset ?? "0"), 10) || 0, 0);
    const hours = Math.min(Math.max(parseFloat(String(req.query.hours ?? "240")) || 240, 1), 24 * 30);
    const source = String(req.query.source || "");
    const since = new Date(Date.now() - hours * 3600_000).toISOString();

    let where = "created_at >= ?";
    const whereArgs: TursoArg[] = [{ type: "text", value: since }];
    if (source) {
      where += " AND source = ?";
      whereArgs.push({ type: "text", value: source });
    }

    const [rows, cnt, srcRows] = await Promise.all([
      tursoQuery(
        `SELECT ${COMMENT_LIST_COLUMNS} FROM comment_articles WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
        [...whereArgs, { type: "integer", value: String(limit) }, { type: "integer", value: String(offset) }],
      ),
      tursoQuery(`SELECT count(*) AS n FROM comment_articles WHERE ${where}`, whereArgs),
      // 来源统计不受 source 过滤影响，选了某个源筛选项也不会只剩一项
      tursoQuery(
        "SELECT source, count(*) AS n FROM comment_articles WHERE created_at >= ? GROUP BY source ORDER BY n DESC",
        [{ type: "text", value: since }],
      ),
    ]);

    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      generatedAt: new Date().toISOString(),
      total: Number(cnt[0]?.n || 0),
      sources: srcRows.map((r) => ({ name: String(r.source || "未知"), count: Number(r.n || 0) })),
      items: rows.map(commentRowToItem),
    });
  } catch (e: any) {
    const msg = String(e?.message || e);
    if (msg === "TURSO_NOT_CONFIGURED") {
      return res.status(500).json({ ok: false, error: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN 未配置" });
    }
    // 表还没建过是正常状态（生产端首次运行前）
    if (/no such table/i.test(msg)) {
      return res.json({ ok: true, generatedAt: new Date().toISOString(), total: 0, sources: [], items: [] });
    }
    return res.status(500).json({ ok: false, error: msg });
  }
});

// Topic Search
const SEARCH_TIMEOUT = 7000;
app.post("/api/search-topic", async (req, res) => {
  try {
    const { topic, freshness = "month", engine = "deepseek" } = req.body;
    if (!topic || typeof topic !== "string" || !topic.trim()) return res.status(400).json({ error: "Topic is required" });
    const DEEPSEEK_KEY = process.env.DEEPSEEK_API_KEY || "";
    const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL || "deepseek-flash";
    const DEEPSEEK_BASE_URL = process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1";
    console.log(`[SearchTopic] "${topic}" engine=${engine} deepseekKey=${DEEPSEEK_KEY ? "set" : "missing"}`);

    // ── DeepSeek Search: 原生权威分 + 摘要，直接映射，无需 LLM 二次打分 ──
    if (engine === "deepseek") {
      if (!DEEPSEEK_KEY) return res.status(500).json({ error: "DEEPSEEK_API_KEY not configured" });
      const daysAgo: Record<string, number> = { day: 1, week: 7, month: 30 };
      const after = new Date(Date.now() - (daysAgo[freshness] ?? 30) * 86400000).toISOString().slice(0, 10);
      const query = `${topic} lang:zh after:${after}`;

      let results: SearchResultEnriched[] = [];
      try {
        const r = await fetch(`${DEEPSEEK_BASE_URL.replace(/\/$/, "")}/tools/search`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${DEEPSEEK_KEY}` }, body: JSON.stringify({ query, count: 10, need_content: false }), signal: AbortSignal.timeout(SEARCH_TIMEOUT) });
        if (!r.ok) return res.status(502).json({ error: `DeepSeek search returned ${r.status}` });
        const d = await r.json();
        results = (d?.results || []).map((it: any): SearchResultEnriched => {
          const authority = typeof it.authority === "number" ? it.authority : -1;
          const rerank = typeof it.rerank_score === "number" ? it.rerank_score : 0;
          return {
            title: it.title || "", url: it.url || "", source: it.site_name || extractDomain(it.url || ""), snippet: it.summary || it.snippet || "", date: it.date || "", index: 0,
            authorityLevel: authority >= 3 ? "high" : authority === 2 ? "medium" : "unknown",
            authorityScore: authority >= 3 ? authority + 1 : 3,
            relevanceScore: rerankToScore(rerank),
            summary: it.summary || it.snippet || "",
          };
        });
        console.log(`[SearchTopic] DeepSeek returned ${results.length} results`);
      } catch (e: any) {
        console.warn("[SearchTopic] DeepSeek search:", e.message);
        return res.status(502).json({ error: `DeepSeek search failed: ${e.message}` });
      }

      if (results.length === 0) return res.json({ results: [], warning: "当前选题暂无搜索结果。建议调整关键词或扩大搜索范围。" });
      results.sort((a, b) => b.authorityScore + b.relevanceScore - (a.authorityScore + a.relevanceScore));
      const final = results.filter(r => r.authorityScore + r.relevanceScore >= 4).slice(0, 10);
      return res.json({ results: final, query: topic, engine, totalFound: results.length, returned: final.length });
    }

    // ── Sina 兜底：无原生权威分/摘要，保留 LLM 二次打分 ──
    let rawResults: SearchResultRaw[] = [];
    try {
      const r = await fetch(`https://interface.sina.cn/homepage/search.d.json?t=&q=${encodeURIComponent(topic)}&pf=0&ps=0&page=1&sort=time&num=12&ie=utf-8`, { headers: { "User-Agent": "Mozilla/5.0", "Referer": "https://search.sina.com.cn/" }, signal: AbortSignal.timeout(SEARCH_TIMEOUT) });
      if (r.ok) {
        const d = await r.json();
        rawResults = (d?.result?.list || []).map((r: any): SearchResultRaw => ({ title: (r.origin_title || r.title || "").replace(/<[^>]+>/g, ""), url: r.url || "", source: r.media || extractDomain(r.url || ""), snippet: stripHtml(r.intro || ""), date: r.datetime || "" }));
      }
    } catch (e: any) { console.warn("[SearchTopic] Sina:", e.message); }

    if (rawResults.length === 0) return res.json({ results: [], warning: "当前选题暂无搜索结果。建议调整关键词或扩大搜索范围。" });

    const enriched: SearchResultEnriched[] = rawResults.map((r, i) => ({ ...r, index: i + 1, authorityLevel: classifySource(r.url || r.source), authorityScore: 3, relevanceScore: 3, summary: r.snippet || "" }));

    if (DEEPSEEK_KEY) {
      try {
        const itemsForEval = rawResults.map((r, i) => `[${i + 1}] 标题: ${r.title}\n    来源: ${r.source}\n    URL: ${r.url}\n    片段: ${r.snippet?.substring(0, 200) || "无"}`).join("\n\n");
        const dsUrl = DEEPSEEK_BASE_URL.includes("chat/completions") ? DEEPSEEK_BASE_URL : DEEPSEEK_BASE_URL.replace(/\/$/, "") + "/chat/completions";
        const r = await fetch(dsUrl, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${DEEPSEEK_KEY}` }, body: JSON.stringify({ model: DEEPSEEK_MODEL, messages: [{ role: "user", content: `你是资深新闻编辑。评估以下${rawResults.length}篇搜索结果。\n\n${itemsForEval}\n\n对每篇输出 authorityScore(1-5), relevanceScore(1-5), summary(150-200字中文)。严格JSON: {"items":[{"index":1,"authorityScore":5,"relevanceScore":4,"summary":"..."}]}` }], max_tokens: 4000, temperature: 0.1, response_format: { type: "json_object" }, thinking: { type: process.env.DEEPSEEK_THINKING === "enabled" ? "enabled" : "disabled" } }), signal: AbortSignal.timeout(SEARCH_TIMEOUT) });
        if (r.ok) {
          const d = await r.json();
          const c = d.choices?.[0]?.message?.content || "";
          const f = c.indexOf("{"), l = c.lastIndexOf("}");
          if (f !== -1 && l !== -1) {
            const p = JSON.parse(c.substring(f, l + 1));
            const m = new Map<number, any>((p.items || []).map((s: any) => [s.index, s]));
            for (const e of enriched) { const s = m.get(e.index); if (s) { e.authorityScore = s.authorityScore || e.authorityScore; e.relevanceScore = s.relevanceScore || e.relevanceScore; e.summary = s.summary || e.summary; } }
          }
        }
      } catch (e: any) { console.warn("[SearchTopic] DeepSeek scoring:", e.message); }
    }

    enriched.sort((a, b) => b.authorityScore + b.relevanceScore - (a.authorityScore + a.relevanceScore));
    const final = enriched.filter(r => r.authorityScore + r.relevanceScore >= 4).slice(0, 10);
    res.json({ results: final, query: topic, engine, totalFound: rawResults.length, returned: final.length });
  } catch (err: any) {
    console.error("[SearchTopic] Crash:", err.message);
    res.status(500).json({ error: err.message || "Search failed" });
  }
});

// ── Sina Search proxy (used by auto-retrieval) ──────────────────────────
app.get("/api/sina-search", async (req, res) => {
  const { q } = req.query;
  if (!q || typeof q !== "string") return res.status(400).json({ error: "q is required" });
  try {
    const url = `https://interface.sina.cn/homepage/search.d.json?t=&q=${encodeURIComponent(q)}&pf=0&ps=0&page=1&sort=time&num=8&ie=utf-8`;
    const r = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Referer": "https://search.sina.com.cn/" },
      signal: AbortSignal.timeout(7000),
    });
    if (!r.ok) return res.status(502).json({ error: `Sina returned ${r.status}` });
    res.json(await r.json());
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ── DeepSeek Search Proxy (used by auto-retrieval) ─────────────────────
app.post("/api/deepseek-search", async (req, res) => {
  const { query } = req.body;
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) return res.status(500).json({ error: "DEEPSEEK_API_KEY not configured" });
  const base = process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1";
  try {
    const r = await fetch(`${base.replace(/\/$/, "")}/tools/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ query: `${query} lang:zh`, count: 8, need_content: false }),
      signal: AbortSignal.timeout(7000),
    });
    if (!r.ok) return res.status(502).json({ error: `DeepSeek search returned ${r.status}` });
    res.json(await r.json());
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Admin: Get logs
app.get("/api/admin/logs", async (_req, res) => {
  const logs: any[] = []; const seen = new Set<string>();
  for (const e of _memoryLogs) { if (!seen.has(e.id)) { logs.push(e); seen.add(e.id); } }
  const db = getDb();
  if (db) {
    try {
      const snap = await getDocs(query(collection(db, "audit_logs"), orderBy("epoch", "desc"), limit(200)));
      snap.forEach(d => { const data = d.data(); if (!seen.has(data.id)) { logs.push(data); seen.add(data.id); } });
    } catch (e: any) { console.error("[Admin] Firestore read failed:", e.message); }
  }
  logs.sort((a, b) => (b.epoch || 0) - (a.epoch || 0));
  res.json({ data: logs.slice(0, MAX_MEMORY_LOGS) });
});

// Admin: Write log
app.post("/api/admin/audit", async (req, res) => {
  const nl = req.body;
  if (!nl?.action) return res.status(400).json({ error: "Invalid log entry" });
  const entry = {
    id: nl.id || Math.random().toString(36).substring(2, 11),
    timestamp: nl.timestamp || new Date().toISOString(), epoch: nl.epoch || Date.now(),
    action: nl.action, title: nl.title || "", draftMeta: nl.draftMeta || "",
    referencesCount: typeof nl.referencesCount === "number" ? nl.referencesCount : 0,
    wordCount: typeof nl.wordCount === "number" ? nl.wordCount : 0,
    operator: nl.operator || "unknown", articleBody: nl.articleBody || "",
  };
  _memoryLogs.unshift(entry); if (_memoryLogs.length > MAX_MEMORY_LOGS) _memoryLogs.length = MAX_MEMORY_LOGS;
  const db = getDb();
  if (db) { try { await setDoc(doc(db, "audit_logs", entry.id), entry); } catch (e: any) { console.error("[Admin] Write failed:", e.message); } }
  res.json({ success: true, log: entry });
});

// Admin: Clear
app.post("/api/admin/clear", async (_req, res) => {
  _memoryLogs.length = 0;
  const db = getDb();
  if (!db) return res.json({ success: true, warning: "Firestore not initialized (memory cleared)" });
  try {
    const snap = await getDocs(query(collection(db, "audit_logs"), limit(500)));
    const batch = writeBatch(db); snap.forEach(d => batch.delete(d.ref)); await batch.commit();
    res.json({ success: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

export default app;
