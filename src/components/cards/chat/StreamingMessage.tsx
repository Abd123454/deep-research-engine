"use client";

// StreamingMessage.tsx — the in-flight assistant message being streamed.
//
// Extracted from ChatCard.tsx (FC-3, UI God-object split). Renders two
// states:
//   1. streamingResponse non-empty → live markdown render with a fade-in
//      motion span + a blinking cursor + an optional "Artifact detected"
//      button when detectArtifactStream has fired.
//   2. streamingResponse empty → typing indicator (3 pulsing dots in a
//      bubble) shown before the first token arrives. This is the
//      ChatGPT/Claude pattern — feels more "alive" than skeleton bars.
//
// Pure presentational — no state of its own.

import * as React from "react";
import dynamic from "next/dynamic";
import { motion } from "framer-motion";
import { PanelRight } from "lucide-react";
import type { Artifact } from "@/lib/artifact-detector";

// P-PERF: ReactMarkdown is heavy (~80KB). Load it lazily.
const ReactMarkdown = dynamic(() => import("react-markdown"), {
  ssr: false,
  loading: () => <span className="opacity-50 text-sm">…</span>,
});

export interface StreamingMessageProps {
  /** Partial assistant text accumulated so far (may be empty before first token). */
  streamingResponse: string;
  /** Provider attribution subtitle (shown as soon as the meta event arrives). */
  providerSubtitle: string | null;
  /** Markdown component map (from useChatMarkdown). */
  markdownComponents: Record<string, React.ComponentType<any>>;
  /** Partial artifact detected in the stream (opening marker found). */
  streamArtifact: Artifact | null;
  /** Callback to open the artifact side panel with the partial content. */
  onArtifact?: (artifact: Artifact, isPartial: boolean) => void;
}

export const StreamingMessage = React.memo(function StreamingMessage({
  streamingResponse,
  providerSubtitle,
  markdownComponents,
  streamArtifact,
  onArtifact,
}: StreamingMessageProps) {
  // State 2: no tokens yet — show typing dots (the ChatGPT/Claude pattern).
  // Three pulsing dots in an assistant bubble, with staggered animation
  // delays so they "wave" rather than pulse in unison.
  if (!streamingResponse) {
    return (
      <div className="mb-6">
        {providerSubtitle && (
          <div className="flex items-center gap-2 mb-1.5">
            <span className="font-ui text-xs font-medium text-[#6b6358] dark:text-[#9a9080]">Quaesitor</span>
            <span
              className="font-ui text-[11px] text-[#8b6f47] dark:text-[#b8946a] truncate max-w-full"
              title={providerSubtitle}
            >
              · {providerSubtitle}
            </span>
          </div>
        )}
        {/* P-UX: Typing indicator — 3 dots with staggered pulse.
            The dots animate opacity 0.3 → 1 → 0.3 with a 0.15s delay
            between each, creating a "thinking" wave. */}
        <div className="flex items-center gap-1 px-1 py-2">
          {[0, 1, 2].map((i) => (
            <motion.span
              key={i}
              className="size-2 rounded-full bg-[#6b6358] dark:bg-[#9a9080]"
              animate={{ opacity: [0.3, 1, 0.3], scale: [0.85, 1, 0.85] }}
              transition={{
                duration: 1.2,
                repeat: Infinity,
                delay: i * 0.15,
                ease: "easeInOut",
              }}
            />
          ))}
        </div>
      </div>
    );
  }

  // State 1: tokens are arriving — live markdown render.
  return (
    <div className="mb-6">
      <div className="flex items-center gap-2 mb-1.5 flex-wrap">
        <span className="font-ui text-xs font-medium text-[#6b6358] dark:text-[#9a9080]">Quaesitor</span>
        {providerSubtitle && (
          <span
            className="font-ui text-[11px] text-[#8b6f47] dark:text-[#b8946a] truncate max-w-full"
            title={providerSubtitle}
          >
            · {providerSubtitle}
          </span>
        )}
      </div>
      <div className="prose prose-quaesitor font-body break-words text-[#2a2620] dark:text-[#e8e3d8] max-w-none">
        <motion.span
          initial={{ opacity: 0.6 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.08, ease: "easeOut" }}
        >
          <ReactMarkdown components={markdownComponents}>{streamingResponse}</ReactMarkdown>
        </motion.span>
        <span className="inline-block h-4 w-1.5 bg-[#8b4513] animate-pulse ml-0.5" />
      </div>
      {streamArtifact && (
        <div className="mt-2">
          <button
            type="button"
            onClick={() => onArtifact?.(streamArtifact, true)}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#8b4513]/30 dark:border-[#b5673a]/30 bg-[#8b4513]/5 dark:bg-[#b5673a]/10 px-2 py-1 font-ui text-[11px] font-medium text-[#8b4513] dark:text-[#b5673a] hover:border-[#8b4513]/50 dark:hover:border-[#b5673a]/50 hover:bg-[#8b4513]/10 dark:hover:bg-[#b5673a]/15 transition-colors active:scale-[0.97]"
            aria-label={`Open ${streamArtifact.type} artifact in side panel`}
            title={`Open ${streamArtifact.type} artifact in side panel (partial — full content will arrive when streaming completes)`}
          >
            <PanelRight className="h-3.5 w-3.5" aria-hidden="true" />
            Artifact detected
            <span className="text-[#6b6358] dark:text-[#9a9080] font-normal">→</span>
          </button>
        </div>
      )}
    </div>
  );
});
