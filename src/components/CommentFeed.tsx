import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { commentByline, fetchComments, type CommentArticle, type CommentSource } from '../lib/comments';
import { formatTopicTime } from '../lib/topics';

/**
 * 左栏第三个 tab：同行评论稿。
 *
 * 只做「看」：整行标题是新窗口打开原文，没有「写这篇」，没有详情页。
 * 评论稿是同行写完的成品，这个交互必须和选题池区分开。
 */
export default function CommentFeed() {
  const [items, setItems] = useState<CommentArticle[]>([]);
  const [sources, setSources] = useState<CommentSource[]>([]);
  const [total, setTotal] = useState(0);
  const [source, setSource] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const reqRef = useRef(0);

  const load = useCallback(async (src: string) => {
    const req = ++reqRef.current;
    setLoading(true);
    setError('');
    try {
      const page = await fetchComments({ source: src || undefined });
      if (req !== reqRef.current) return;
      setItems(page.items);
      setTotal(page.total);
      setSources(page.sources);
    } catch (e: any) {
      if (req !== reqRef.current) return;
      setError(e?.message || '加载失败');
    } finally {
      if (req === reqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => { load(source); }, [source, load]);

  const loadMore = async () => {
    if (loadingMore || items.length >= total) return;
    setLoadingMore(true);
    try {
      const page = await fetchComments({ source: source || undefined, offset: items.length });
      setItems((prev) => {
        const seen = new Set(prev.map((x) => x.id));
        return [...prev, ...page.items.filter((x) => !seen.has(x.id))];
      });
      setTotal(page.total);
    } catch (e: any) {
      setError(e?.message || '加载更多失败');
    } finally {
      setLoadingMore(false);
    }
  };

  const empty = !loading && !error && items.length === 0;

  return (
    <section className="comments-pane" aria-label="同行评论稿">
      <div className="cm-top">
        <span className="cm-total">{total} 条</span>
        <button className="cm-refresh" onClick={() => load(source)} disabled={loading} title="重新拉取">
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      <div className="cm-sources">
        <button className={source === '' ? 'on' : ''} onClick={() => setSource('')}>全部</button>
        {sources.map((s) => (
          <button
            key={s.name}
            className={source === s.name ? 'on' : ''}
            onClick={() => setSource(s.name)}
          >
            {s.name} <em>{s.count}</em>
          </button>
        ))}
      </div>

      {loading && (
        <div className="cm-skeleton" aria-hidden="true">
          <div className="cm-skeleton-row" />
          <div className="cm-skeleton-row" />
          <div className="cm-skeleton-row" />
        </div>
      )}

      {!loading && error && items.length === 0 && (
        <div className="cm-empty">
          <p>评论稿读取失败</p>
          <p className="cm-empty-hint">{error}</p>
          <button className="cm-retry" onClick={() => load(source)}>重试</button>
        </div>
      )}

      {empty && (
        <div className="cm-empty">
          <p>还没有同行评论稿</p>
          <p className="cm-empty-hint">生产端每 2 小时采一轮，稍后再看。</p>
        </div>
      )}

      <ul className="cm-list">
        {items.map((c) => (
          <li key={c.id}>
            <a className="cm-item" href={c.url} target="_blank" rel="noopener noreferrer">
              <span className="cm-title">{c.title}</span>
              <span className="cm-meta">
                <span className="cm-by">{commentByline(c)}</span>
                <time dateTime={c.createdAt}>{formatTopicTime(c.createdAt)}</time>
              </span>
            </a>
          </li>
        ))}
      </ul>

      {items.length > 0 && items.length < total && (
        <button className="cm-more" onClick={loadMore} disabled={loadingMore}>
          {loadingMore ? '加载中…' : '加载更多'}
          <span>已显示 {items.length} / 共 {total} 条</span>
        </button>
      )}
    </section>
  );
}
