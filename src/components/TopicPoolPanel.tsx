import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  angleGist,
  fetchTopics,
  formatTopicTime,
  heartbeatView,
  issueColor,
  type TopicCard,
  type TopicHeartbeat,
} from '../lib/topics';

interface TopicPoolPanelProps {
  /** 点卡片：右栏看正文 */
  onOpen: (card: TopicCard) => void;
  /** 卡片上 hover 的「写这篇」：跳过详情直接进写稿 */
  onWrite: (card: TopicCard) => void;
}

/**
 * 左栏选题池。只读：按 created_at 倒序，近 3 天窗口，游标分页。
 * 卡片只放 类型/来源/时间 + 标题 + 一句事实，角度留给详情页。
 */
export default function TopicPoolPanel({ onOpen, onWrite }: TopicPoolPanelProps) {
  const [items, setItems] = useState<TopicCard[]>([]);
  const [total, setTotal] = useState(0);
  const [heartbeat, setHeartbeat] = useState<TopicHeartbeat | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [moreError, setMoreError] = useState('');
  const [hasMore, setHasMore] = useState(false);
  const reqRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const busyRef = useRef(false);
  const loadMoreRef = useRef<() => void>(() => {});

  const load = useCallback(async () => {
    const req = ++reqRef.current;
    setLoading(true);
    setError('');
    setMoreError('');
    scrollRef.current?.scrollTo({ top: 0 });
    try {
      const page = await fetchTopics();
      if (req !== reqRef.current) return;
      setItems(page.items);
      setTotal(page.total);
      setHasMore(page.hasMore);
      setHeartbeat(page.heartbeat);
    } catch (e: any) {
      if (req !== reqRef.current) return;
      setError(e?.message || '加载失败');
    } finally {
      if (req === reqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const loadMore = async () => {
    if (busyRef.current || loadingMore || loading || !hasMore) return;
    const cursor = items[items.length - 1]?.createdAt;
    if (!cursor) return;
    busyRef.current = true;
    setLoadingMore(true);
    setMoreError('');
    try {
      const page = await fetchTopics({ before: cursor });
      setItems((prev) => {
        const seen = new Set(prev.map((x) => x.id));
        return [...prev, ...page.items.filter((x) => !seen.has(x.id))];
      });
      setHasMore(page.hasMore && page.items.length > 0);
      if (page.heartbeat) setHeartbeat(page.heartbeat);
    } catch (e: any) {
      setMoreError(e?.message || '加载更多失败');
    } finally {
      busyRef.current = false;
      setLoadingMore(false);
    }
  };

  // 滚到底自动加载：观察列表末尾的哨兵，进入视野（含 320px 提前量）就拉下一页。
  // 依赖 items.length 是为了「内容还没撑满一屏」时也能继续补，直到填满或没有更多。
  loadMoreRef.current = () => { void loadMore(); };
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || loading || !hasMore) return;
    const io = new IntersectionObserver(
      (entries) => { if (entries.some((e) => e.isIntersecting)) loadMoreRef.current(); },
      { rootMargin: '320px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [loading, hasMore, loadingMore, items.length]);

  const hb = heartbeatView(heartbeat);
  const showEmpty = !loading && !error && items.length === 0;

  return (
    <section className="topic-pool" aria-label="选题池">
      <div className="pool-head">
        <span className="pool-range">近 3 天</span>
        <span className={`pool-hb is-${hb.level}`}>
          <span className="pool-hb-dot" />
          <span>{hb.text}</span>
        </span>
        <div className="pool-head-right">
          <button className="pool-refresh" onClick={load} disabled={loading} title="重新拉取">
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      <div className="pool-scroll" ref={scrollRef}>
        {loading && (
          <div className="pool-skeleton" aria-hidden="true">
            <div className="pool-skeleton-row" />
            <div className="pool-skeleton-row" />
            <div className="pool-skeleton-row" />
          </div>
        )}

        {!loading && error && items.length === 0 && (
          <div className="pool-empty">
            <p>选题池读取失败</p>
            <p className="pool-empty-hint">{error}</p>
            <p className="pool-empty-hint">检查 Vercel 的 TURSO_DATABASE_URL / TURSO_AUTH_TOKEN 是否配置。</p>
            <button className="pool-retry" onClick={load}>重试</button>
          </div>
        )}

        {showEmpty && (
          <div className="pool-empty">
            <p>近 3 天还没有选题</p>
            <p className="pool-empty-hint">引擎工作日 06–22 时每 2 小时跑一轮，周末每 4 小时。稍后再看。</p>
          </div>
        )}

        <ol className="pool-list">
          {items.map((card) => (
            <li
              className="pool-item"
              key={card.id}
              role="button"
              tabIndex={0}
              onClick={() => onOpen(card)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onOpen(card);
                }
              }}
            >
              <div className="pool-meta">
                <span
                  className="pool-tag"
                  style={{ '--issue': issueColor(card.issueType) } as CSSProperties}
                >
                  {card.issueType || '未分类'}
                </span>
                <span className="pool-sep">/</span>
                <span>{card.sourceName || '未知来源'}</span>
                <span className="pool-sep">/</span>
                <time dateTime={card.createdAt}>{formatTopicTime(card.createdAt)}</time>
                {!card.hasSource && <span className="pool-warn">需补信源</span>}
                <button
                  className="pool-write"
                  onClick={(e) => { e.stopPropagation(); onWrite(card); }}
                  title={card.hasSource ? '直接带入写稿区' : '没有原文，去选题检索补信源'}
                >
                  {card.hasSource ? '写这篇' : '去检索'}
                </button>
              </div>

              <h3 className="pool-item-title" title={card.title}>
                {card.sourceTitle || card.title}
              </h3>

              {(() => {
                // 标题下优先显示「角度」的落点（最后一句）；角度缺失时才退回原文导语 / 事件概述
                const brief = angleGist(card.angle) || (card.lead || '').trim() || card.event;
                return brief ? <p className="pool-fact">{brief}</p> : null;
              })()}
            </li>
          ))}
        </ol>

        <div ref={sentinelRef} className="pool-sentinel" aria-hidden="true" />

        {items.length > 0 && (
          <div className="pool-foot">
            {loadingMore
              ? '加载中…'
              : hasMore
                ? `已显示 ${items.length} / 共 ${total} 张`
                : `已全部加载 · 共 ${items.length} 张`}
          </div>
        )}

        {moreError && (
          <div className="pool-more-error">
            {moreError}
            <button onClick={loadMore}>重试</button>
          </div>
        )}
      </div>
    </section>
  );
}
