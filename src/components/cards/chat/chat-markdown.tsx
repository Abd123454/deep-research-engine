"use client";

// chat-markdown.tsx — shared ReactMarkdown component configuration for
// chat-bearing cards (ChatCard, and available for reuse by ResearchCard
// / DocumentCard if they later adopt the same rendering style).
//
// Extracted from ChatCard.tsx as part of the UI God-object split
// (FC-3, reach-10 audit). This file is PURE PRESENTATIONAL: it holds
// the Quaesitor markdown component map + the citation-rendering helper.
// No state, no effects, no fetches — just a function that takes
// `sources` and returns a `{ components, renderWithCitations }` pair
// that callers pass to <ReactMarkdown components={...}>.
//
// P-UX: code blocks now have a copy button (CodeBlock component) and
// images render inline with rounded corners + loading state.

import * as React from "react";
import { Copy, Check } from "lucide-react";
import { parseCitations, type CitationSource } from "@/components/CitationHoverCard";

export interface ChatMarkdownHelpers {
  /** Walk markdown children, replacing [N] patterns with CitationHoverCard. */
  renderWithCitations: (children: React.ReactNode) => React.ReactNode;
  /** Component map for <ReactMarkdown components={...}>. */
  components: Record<string, React.ComponentType<any>>;
}

// P-UX: CodeBlock — fenced code with a copy button in the top-right.
// Stateful (copied flag resets after 2s). Matches ChatGPT/Claude pattern.
const CodeBlock = ({ children }: { children?: React.ReactNode }) => {
  const [copied, setCopied] = React.useState(false);
  const codeText = typeof children === "string"
    ? children
    : Array.isArray(children)
      ? children.map((c) => (typeof c === "string" ? c : "")).join("")
      : "";

  const handleCopy = () => {
    navigator.clipboard.writeText(codeText).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  return (
    <div className="relative group/code my-4">
      <button
        onClick={handleCopy}
        className="absolute top-2 right-2 flex items-center gap-1 rounded-md border border-[#d9d4c7] dark:border-[#3d3830] bg-[#faf8f3] dark:bg-[#1c1a17] px-2 py-1 font-ui text-[10px] font-medium text-[#6b6358] dark:text-[#9a9080] opacity-0 group-hover/code:opacity-100 transition-opacity hover:bg-[#f4f1ea] dark:hover:bg-[#2a2620] active:scale-[0.97]"
        aria-label="Copy code"
        title="Copy code"
      >
        {copied ? (
          <>
            <Check className="h-3 w-3 text-[#8b4513]" aria-hidden="true" />
            <span>Copied</span>
          </>
        ) : (
          <>
            <Copy className="h-3 w-3" aria-hidden="true" />
            <span>Copy</span>
          </>
        )}
      </button>
      <pre className="font-mono text-[14px] bg-[#f4f1ea] dark:bg-[#1c1a17] p-4 rounded-lg overflow-x-auto border border-[#d9d4c7] dark:border-[#3d3830]">
        <code>{children}</code>
      </pre>
    </div>
  );
};

// P-UX: InlineImage — renders images with loading state + rounded corners.
// Used for AI-generated images inline in chat.
const InlineImage = ({ src, alt }: { src?: string; alt?: string }) => {
  const [loaded, setLoaded] = React.useState(false);
  const [errored, setErrored] = React.useState(false);

  if (!src) return null;

  return (
    <div className="my-4">
      {!loaded && !errored && (
        <div className="h-48 w-full max-w-md rounded-lg bg-[#f4f1ea] dark:bg-[#1c1a17] animate-pulse flex items-center justify-center">
          <span className="font-ui text-xs text-[#6b6358] dark:text-[#9a9080]">Loading image…</span>
        </div>
      )}
      {errored && (
        <div className="h-48 w-full max-w-md rounded-lg bg-[#f4f1ea] dark:bg-[#1c1a17] flex items-center justify-center border border-[#a33a3a]/30">
          <span className="font-ui text-xs text-[#a33a3a]">Failed to load image</span>
        </div>
      )}
      <img
        src={src}
        alt={alt || ""}
        onLoad={() => setLoaded(true)}
        onError={() => setErrored(true)}
        className={`rounded-lg border border-[#d9d4c7] dark:border-[#3d3830] max-w-md w-full h-auto ${loaded ? "block" : "hidden"}`}
      />
      {alt && loaded && (
        <p className="mt-1 font-ui text-[11px] text-[#6b6358] dark:text-[#9a9080] italic">{alt}</p>
      )}
    </div>
  );
};

/**
 * Build the Quaesitor markdown component map for a given set of sources.
 */
export function useChatMarkdown(sources?: CitationSource[] | null): ChatMarkdownHelpers {
  const renderWithCitations = React.useCallback(
    (children: React.ReactNode): React.ReactNode => {
      if (!sources || sources.length === 0) return children;
      if (typeof children === "string") {
        return parseCitations(children, sources);
      }
      if (Array.isArray(children)) {
        return children.map((child, i) => {
          if (typeof child === "string") {
            return (
              <React.Fragment key={i}>
                {parseCitations(child, sources)}
              </React.Fragment>
            );
          }
          return child;
        });
      }
      return children;
    },
    [sources]
  );

  const components = React.useMemo<Record<string, React.ComponentType<any>>>(
    () => ({
      p: ({ children }: any) => <p className="mb-4">{renderWithCitations(children)}</p>,
      // P-UX: code blocks now use the CodeBlock component with copy button.
      code: ({ inline, children }: any) =>
        inline
          ? <code className="font-mono text-[14px] bg-[#d9d4c7] dark:bg-[#322e28] px-1 py-0.5 rounded">{children}</code>
          : <CodeBlock>{children}</CodeBlock>,
      // P-UX: images render inline with loading state.
      img: ({ src, alt }: any) => <InlineImage src={src} alt={alt} />,
      a: ({ href, children }: any) => <a href={href} className="text-[#8b4513] underline underline-offset-2 hover:text-[#6b3410]">{children}</a>,
      h1: ({ children }: any) => <h1 className="font-body text-2xl font-semibold mt-6 mb-3 text-[#2a2620] dark:text-[#e8e3d8]">{renderWithCitations(children)}</h1>,
      h2: ({ children }: any) => <h2 className="font-body text-xl font-semibold mt-6 mb-3 text-[#2a2620] dark:text-[#e8e3d8]">{renderWithCitations(children)}</h2>,
      h3: ({ children }: any) => <h3 className="font-body text-lg font-semibold mt-4 mb-2 text-[#2a2620] dark:text-[#e8e3d8]">{renderWithCitations(children)}</h3>,
      ul: ({ children }: any) => <ul className="list-disc pl-6 my-4 space-y-1">{children}</ul>,
      ol: ({ children }: any) => <ol className="list-decimal pl-6 my-4 space-y-1">{children}</ol>,
      li: ({ children }: any) => <li className="font-body text-[16px] leading-[1.7]">{renderWithCitations(children)}</li>,
      blockquote: ({ children }: any) => <blockquote className="border-l-2 border-[#d9d4c7] dark:border-[#3d3830] pl-4 italic my-4 text-[#6b6358] dark:text-[#9a9080]">{children}</blockquote>,
      strong: ({ children }: any) => <strong className="font-semibold text-[#2a2620] dark:text-[#e8e3d8]">{children}</strong>,
    }),
    [renderWithCitations]
  );

  return { renderWithCitations, components };
}
