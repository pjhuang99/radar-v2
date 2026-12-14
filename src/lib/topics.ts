/**
 * 选题池：数据契约、取数与展示用的纯函数。
 *
 * 数据来自本机 topic-engine → Turso 的 topic_cards 表，经由 /api/topics 暴露。
 * 前端只读，不做任何写操作（不标 used / rejected）。
 */

export interface TopicCard {
  id: string;
  /** DeepSeek 写的评论标题（不是新闻原标题） */
  title: string;
  /** 事件概述。列表里当标题用 */
  event: string;
  /** 建议切入角度 */
  angle: string;
  mustVerify: string[];
  keywords: string;
  sourceTitle: string;
  /** 媒体正文页；空串表示没有可用链接 */
  sourceUrl: string;
  hasSource: boolean;
  sourceName: string;
  platform: string;
  heat: string;
  issueType: string;
  score: number;
  space: number;
  status: string;
  createdAt: string;
  /** 正文长度（去空白字符数），列表里用来提示「全文约 N 字」 */
  contentLen: number;
  hasContent: boolean;
  /** 只有详情接口（?id=）才返回 */
  content?: string;
  /** 生产端是否已经落库正文列（老库没有时要现抓兜底） */
  contentSupported?: boolean;
  /** 列表用：从原文正文裁出的导语（已跳过与标题重复的行），没有正文时为空 */
  lead?: string;
}

export interface TopicHeartbeat {
  ok?: boolean;
  weekend?: boolean;
  collected?: number;
  fresh?: number;
  passed?: number;
  noLink?: number;
  cardsPushed?: number;
  pruned?: number;
  dailyUsed?: number;
  dailyCap?: number;
  counts?: Record<string, number>;
  errors?: Record<string, string>;
  quotaReached?: boolean;
  at?: string;
}

export interface TopicPage {
  ok: boolean;
  error?: string;
  generatedAt?: string;
  heartbeat: TopicHeartbeat | null;
  /** 时间窗口内的总张数（仅第一页返回准确值） */
  total: number;
  hasMore: boolean;
  items: TopicCard[];
}

/** 列表窗口：近 3 天。再往前的卡留在库里，但不上列表。 */
export const TOPICS_WINDOW_HOURS = 72;
export const TOPICS_PAGE_SIZE = 20;

export async function fetchTopics(opts: { before?: string; hours?: number; limit?: number } = {}): Promise<TopicPage> {
  const params = new URLSearchParams();
  params.set('hours', String(opts.hours ?? TOPICS_WINDOW_HOURS));
  params.set('limit', String(opts.limit ?? TOPICS_PAGE_SIZE));
  if (opts.before) params.set('before', opts.before);

  const res = await fetch(`/api/topics?${params.toString()}`, { cache: 'no-store' });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.ok) {
    throw new Error(json?.error || `选题池接口返回 ${res.status}`);
  }
  return json as TopicPage;
}

/** 单张卡详情：带正文。列表接口不返回正文，避免响应变大。 */
export async function fetchTopicDetail(id: string): Promise<TopicCard> {
  const res = await fetch(`/api/topics?id=${encodeURIComponent(id)}`, { cache: 'no-store' });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.ok || !json.item) {
    throw new Error(json?.error || `详情接口返回 ${res.status}`);
  }
  return json.item as TopicCard;
}

/**
 * 兜底：库里还没有正文时（生产端还没落库），点开时现抓原文。
 * 抓取器会在正文前带 Title / URL Source 之类的头部，这里顺手清掉。
 */
export async function fetchArticleText(url: string): Promise<string> {
  const res = await fetch(`/api/scrape?url=${encodeURIComponent(url)}`);
  if (!res.ok) throw new Error(`正文抓取失败（HTTP ${res.status}）`);
  const text = await res.text();
  if (!text || text.startsWith('{"error"') || text.includes('SCRAPE_BLOCKED')) {
    throw new Error('这个站点拒绝抓取');
  }
  return cleanArticleText(text);
}

export function cleanArticleText(text: string): string {
  const stripped = text
    .replace(/^Title:.*$/gm, '')
    .replace(/^URL Source:.*$/gm, '')
    .replace(/^Published Time:.*$/gm, '')
    .replace(/^Markdown Content:\s*/gm, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[\]\([^)]*\)/g, '')
    .replace(/\[([^\]]{1,40})\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/^\*\s+/gm, '')
    .replace(/\r/g, '');

  // 抓取器会把导航、栏目、分享按钮都带进来：只留像正文的长行
  const kept: string[] = [];
  for (const line of stripped.split('\n').map((l) => l.trim()).filter(Boolean)) {
    if (line.length < 24) continue;
    if (/^(您当前位置|当前位置)/.test(line)) continue;
    if (line.includes('>>')) continue;
    if ((line.match(/\|/g) || []).length >= 2) continue;
    if (/\.pdf$/i.test(line)) continue;
    if (/版权所有|ICP备|公安网安|违法和不良信息|新闻信息服务许可证|网站备案|举报电话/.test(line)) continue;
    if (line === kept[kept.length - 1]) continue;
    kept.push(line);
  }
  return kept.join('\n\n');
}

/** 中文按字算，去空白 */
export function countChars(text: string): number {
  return text.replace(/\s/g, '').length;
}

/**
 * 卡片标题下那一行：用 LLM 的「角度」。
 * 角度通常是一整段，最后一句才是落点；但有时「更值得追问的是……」在中间，
 * 所以优先取含「追问」的句子，其次是带问法的句子（为何/谁/如何…），最后才退回最后一句。
 */
export function angleGist(angle: string, maxLen = 90): string {
  const text = (angle || '').trim();
  if (!text) return '';
  if (text.length <= 80) return text;

  const sentences = text.match(/[^。！？；]+[。！？；]?/g)?.map((s) => s.trim()).filter(Boolean) ?? [];
  if (!sentences.length) return text;

  const reversed = [...sentences].reverse();
  const isAsk = /追问|问题在于|真问题|核心问题|问题是|为何|谁|如何|该不该|能不能/;
  const picked =
    reversed.find((s) => s.includes('追问')) ??
    reversed.find((s) => isAsk.test(s)) ??
    sentences[sentences.length - 1];

  let out = picked;
  if (out.length > maxLen) {
    const cut = out.slice(0, maxLen);
    const comma = Math.max(cut.lastIndexOf('，'), cut.lastIndexOf('、'), cut.lastIndexOf('：'));
    out = (comma > 40 ? cut.slice(0, comma) : cut) + '…';
  }
  return out;
}

const pad = (n: number) => String(n).padStart(2, '0');
const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/**
 * 卡片时间：今天给相对时间，昨天给「昨天 HH:MM」，更早给日期。
 * createdAt 是 UTC ISO，这里全部按浏览器本地时区展示。
 */
export function formatTopicTime(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (!iso || isNaN(d.getTime())) return '';

  const diffMin = Math.floor((now.getTime() - d.getTime()) / 60000);
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;

  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return `${Math.floor(diffMin / 60)} 小时前`;

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return `昨天 ${hm(d)}`;

  if (d.getFullYear() === now.getFullYear()) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm(d)}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 心跳判活：生产端工作日 06–22 每 2 小时、周末 08–20 每 4 小时跑一轮。
 * 不用写死的 3 小时阈值——那样早上 6 点前必然误报。
 */
export function heartbeatView(hb: TopicHeartbeat | null, now: Date = new Date()) {
  if (!hb?.at) return { level: 'none' as const, text: '引擎尚未运行', quota: '' };

  const at = new Date(hb.at);
  if (isNaN(at.getTime())) return { level: 'none' as const, text: '引擎尚未运行', quota: '' };

  const weekend = hb.weekend ?? (now.getDay() === 0 || now.getDay() === 6);
  const firstRunHour = weekend ? 8 : 6;
  const hour = now.getHours();
  // 夜里 23:00–次日首轮之间本来就不跑，不判异常
  const quiet = hour < firstRunHour || hour >= 23;
  const cadenceMin = weekend ? 240 : 120;
  const minutes = (now.getTime() - at.getTime()) / 60000;
  const level = !quiet && minutes > cadenceMin + 60 ? ('warn' as const) : ('ok' as const);

  const quota = typeof hb.dailyUsed === 'number' && typeof hb.dailyCap === 'number'
    ? `今日 ${hb.dailyUsed}/${hb.dailyCap}`
    : '';

  return {
    level,
    text: `引擎 ${hm(at)} 运行${level === 'warn' ? ' · 已超预期' : ''}`,
    quota,
  };
}

/** 议题类型的识别色，复用设计稿里的克制配色（只做行首小点） */
export const ISSUE_COLORS: Record<string, string> = {
  消费维权: '#d97706',
  公共安全: '#b91c1c',
  养老托育: '#7c3aed',
  地方治理: '#0e7490',
  教育: '#1d4ed8',
};

export function issueColor(issueType: string): string {
  return ISSUE_COLORS[issueType] || '#8a7f6e';
}
