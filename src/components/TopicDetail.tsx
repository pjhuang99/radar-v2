import { useEffect, useState } from 'react';
import { ArrowLeft, ExternalLink, PenLine } from 'lucide-react';
import {
  countChars,
  fetchArticleText,
  fetchTopicDetail,
  formatTopicTime,
  type TopicCard,
} from '../lib/topics';

interface TopicDetailProps {
  card: TopicCard;
  onWrite: (card: TopicCard) => void;
  onClose: () => void;
}

// 正文缓存：来回点同一张卡不重复请求
const contentCache = new Map<string, string>();

/**
 * 选题详情：读新闻正文，再决定写不写。
 * 正文优先用库里的（生产端落库后秒开），没有就现抓一次原文。
 */
export default function TopicDetail({ card, onWrite, onClose }: TopicDetailProps) {
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [scraped, setScraped] = useState(false);

  useEffect(() => {
    let cancelled = false;

    const run = async () => {
      const cached = contentCache.get(card.id);
      if (cached) {
        setContent(cached);
        setLoading(false);
        return;
      }

      setLoading(true);
      setError('');
      setScraped(false);
      let text = '';
      // 库里已经有 content 列时，以生产端的判定为准：没正文就是抓不到，不再现抓一遍
      let supported = true;

      try {
        const item = await fetchTopicDetail(card.id);
        supported = item.contentSupported !== false;
        if (item.hasContent && item.content) text = item.content;
      } catch {
        supported = false;
      }

      if (!text && !supported && card.sourceUrl) {
        try {
          text = await fetchArticleText(card.sourceUrl);
          if (!cancelled) setScraped(true);
        } catch (e: any) {
          if (!cancelled) setError(e?.message || '正文抓取失败');
        }
      }

      if (cancelled) return;
      if (text) contentCache.set(card.id, text);
      setContent(text);
      if (!text && supported) {
        setError('源站没有给出正文（视频稿、列表页或反爬），可以打开原文。');
      }
      setLoading(false);
    };

    run();
    return () => { cancelled = true; };
  }, [card.id, card.sourceUrl]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const chars = content ? countChars(content) : card.contentLen;
  const paragraphs = content.split('\n').map((p) => p.trim()).filter(Boolean);

  return (
    <article className="detail">
      <div className="detail-bar">
        <button className="detail-back" onClick={onClose}>
          <ArrowLeft size={13} /> 返回写稿
        </button>
        <div className="detail-actions">
          {card.sourceUrl && (
            <a
              className="detail-src"
              href={card.sourceUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              原文 <ExternalLink size={11} />
            </a>
          )}
          <button className="detail-write" onClick={() => onWrite(card)}>
            <PenLine size={12} /> {card.hasSource ? '写这篇' : '去检索'}
          </button>
        </div>
      </div>

      <header className="detail-head">
        {/* 阅读态用媒体原标题；没有原标题时退回评论标题 */}
        <h1 className="detail-title" title={`评论标题：${card.title}`}>
          {card.sourceTitle || card.title}
        </h1>
        <div className="detail-meta">
          <span>{card.issueType || '未分类'}</span>
          <span className="sep">/</span>
          <span>{card.sourceName || '未知来源'}</span>
          <span className="sep">/</span>
          <time dateTime={card.createdAt}>{formatTopicTime(card.createdAt)}</time>
          {!card.hasSource && <span className="warn">需补信源</span>}
          {chars > 0 && (
            <>
              <span className="sep">/</span>
              <span>全文约 {chars} 字</span>
            </>
          )}
        </div>
      </header>

      <div className="detail-body">
        {loading && (
          <div className="detail-loading" aria-hidden="true">
            <span className="detail-skeleton" />
            <span className="detail-skeleton" />
            <span className="detail-skeleton" />
            <span className="detail-skeleton is-short" />
          </div>
        )}

        {!loading && paragraphs.length > 0 && paragraphs.map((p, i) => <p key={i}>{p}</p>)}

        {!loading && paragraphs.length === 0 && (
          <div className="detail-empty">
            <p>{card.hasSource ? '这篇正文没能抓到。' : '这张卡没有原文链接，只有事件摘要。'}</p>
            <p className="detail-empty-hint">
              {error || '可能是源站拦截抓取、文章已删除，或该来源只给了标题。'}
            </p>
            {card.sourceUrl && (
              <a className="detail-empty-link" href={card.sourceUrl} target="_blank" rel="noopener noreferrer">
                打开原文 ↗
              </a>
            )}
          </div>
        )}
      </div>

      {scraped && !loading && paragraphs.length > 0 && (
        <div className="detail-note">正文为打开时实时抓取，库里的正文落库后会自动改为秒开。</div>
      )}

      {card.angle && (
        <section className="detail-section">
          <div className="detail-label">角度</div>
          <p>{card.angle}</p>
        </section>
      )}

      {card.mustVerify?.length > 0 && (
        <section className="detail-section">
          <div className="detail-label">写前必核</div>
          <ul className="detail-verify">
            {card.mustVerify.map((v, i) => <li key={i}>{v}</li>)}
          </ul>
        </section>
      )}
    </article>
  );
}
