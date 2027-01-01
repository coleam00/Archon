import { useEffect, useState, type ReactElement } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import rehypeHighlight from 'rehype-highlight';
import * as skill from '../skills';
import { errorDetail } from '../lib/http';
import type { ArtifactContent } from '../primitives/artifact';
import { withBasePath } from '@/lib/base-path';

interface ViewerProps {
  runId: string;
  path: string;
}

const REMARK_PLUGINS = [remarkGfm, remarkBreaks];
const REHYPE_PLUGINS = [rehypeHighlight];

/**
 * One file of a run, under its path and a link to the raw file; it fills a flex column.
 * Markdown uses react-markdown + GFM + highlighting; other text renders as
 * monospace plain text, and a file that is not text is only offered raw.
 */
export function ArtifactViewer({ runId, path }: ViewerProps): ReactElement {
  const [content, setContent] = useState<ArtifactContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setLoading(true);
    setError(null);
    setContent(null);
    void skill
      .fetchArtifact(runId, path)
      .then(fetched => {
        setContent(fetched);
      })
      .catch((e: unknown) => {
        setError(errorDetail(e));
      })
      .finally(() => {
        setLoading(false);
      });
  }, [runId, path]);

  return (
    <>
      <header className="flex shrink-0 items-center justify-between border-b border-border bg-surface px-6 py-2">
        <span className="truncate font-mono text-console-12 text-text-primary">{path}</span>
        <a
          href={withBasePath(
            `/api/artifacts/${encodeURIComponent(runId)}/${path
              .split('/')
              .map(encodeURIComponent)
              .join('/')}`
          )}
          target="_blank"
          rel="noreferrer"
          className="shrink-0 font-mono text-console-10 text-text-tertiary transition-colors hover:text-text-primary"
        >
          open raw ↗
        </a>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        {loading ? (
          <p className="font-mono text-console-12 text-text-tertiary">Loading…</p>
        ) : error !== null ? (
          <p className="font-mono text-console-12 text-error">{error}</p>
        ) : content === null ? null : (
          <ArtifactBody path={path} content={content} />
        )}
      </div>
    </>
  );
}

function ArtifactBody({ path, content }: { path: string; content: ArtifactContent }): ReactElement {
  if (content.kind === 'binary') {
    return (
      <p className="text-console-12 text-text-tertiary">
        This file is not text. Open raw to download it.
      </p>
    );
  }
  if (path.endsWith('.md') || path.endsWith('.mdx')) {
    return (
      <div className="chat-markdown max-w-205 text-console-13 leading-relaxed text-text-primary">
        <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS}>
          {content.text}
        </ReactMarkdown>
      </div>
    );
  }
  return (
    <pre className="max-w-275 whitespace-pre-wrap break-words font-mono text-console-12 leading-relaxed text-text-primary">
      {content.text}
    </pre>
  );
}
