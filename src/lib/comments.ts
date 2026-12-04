/**
 * 同行评论稿：comment_articles 表的数据契约与取数。
 *
 * 和选题池是两回事：这里只有标题/链接/来源/时间，没有正文、没有状态，
 * 点开是「看看人家怎么写」，不是「我也写一篇」。
 */

export interface CommentArticle {
  id: string;
  title: string;
  url: string;
  source: string;
  channel: string;
  author: string;
  publishedAt: string;
  /** 入库时间。部分源的 publishedAt 其实是入库时间，排序和显示统一用它 */
  createdAt: string;
}

export interface CommentSource {
  name: string;
  count: number;
}

export interface CommentPage {
  ok: boolean;
  error?: string;
  generatedAt?: string;
  total: number;
  sources: CommentSource[];
  items: CommentArticle[];
}

export const COMMENTS_PAGE_SIZE = 100;

export async function fetchComments(
  opts: { limit?: number; offset?: number; source?: string; hours?: number } = {},
): Promise<CommentPage> {
  const params = new URLSearchParams();
  params.set('limit', String(opts.limit ?? COMMENTS_PAGE_SIZE));
  params.set('hours', String(opts.hours ?? 240));
  if (opts.offset) params.set('offset', String(opts.offset));
  if (opts.source) params.set('source', opts.source);

  const res = await fetch(`/api/comments?${params.toString()}`, { cache: 'no-store' });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.ok) {
    throw new Error(json?.error || `评论稿接口返回 ${res.status}`);
  }
  return json as CommentPage;
}

/** 「第一财经·评论 · 胡光旗」，栏目和作者有值才拼 */
export function commentByline(c: CommentArticle): string {
  const parts = [c.source];
  if (c.channel) parts.push(c.channel);
  const by = parts.filter(Boolean).join('·');
  return c.author ? `${by} · ${c.author}` : by;
}
