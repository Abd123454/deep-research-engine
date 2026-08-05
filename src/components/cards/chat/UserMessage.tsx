"use client";

// UserMessage.tsx — a single rendered user message in the chat.
//
// P-CHAT: extracted from ChatCard to add the "Edit + Resend" affordance
// that ChatGPT and Claude both have. When the user hovers their message,
// a pencil icon appears. Clicking swaps the bubble for a <textarea>;
// Cmd+Enter or the Send button re-sends the edited message (truncating
// any messages after it — same as ChatGPT's "Edit & Submit").
//
// Pure presentational — the parent owns the messages array and decides
// what "resend" means (regenerate the assistant response).

import * as React from "react";
import { Pencil, ArrowUp, X } from "lucide-react";

export interface UserMessageProps {
  content: string;
  /** Array index of this message. */
  index: number;
  /** Whether this is the most recent message (controls edit affordance). */
  isLatest: boolean;
  /** Whether a stream is active (disables edit). */
  streaming: boolean;
  /** Called when the user submits an edited message. The parent should
   *  truncate messages after `index` and re-send. */
  onEditAndResend?: (index: number, newText: string) => void;
}

export const UserMessage = React.memo(function UserMessage({
  content,
  index,
  isLatest,
  streaming,
  onEditAndResend,
}: UserMessageProps) {
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState(content);
  const textareaRef = React.useRef<HTMLTextAreaElement>(null);

  // Auto-resize the textarea to fit content.
  React.useEffect(() => {
    if (editing && textareaRef.current) {
      const ta = textareaRef.current;
      ta.style.height = "auto";
      ta.style.height = `${Math.min(ta.scrollHeight, 300)}px`;
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
  }, [editing]);

  // Reset draft when content changes externally.
  React.useEffect(() => {
    setDraft(content);
  }, [content]);

  const startEdit = () => {
    if (streaming) return;
    setDraft(content);
    setEditing(true);
  };

  const cancelEdit = () => {
    setDraft(content);
    setEditing(false);
  };

  const submitEdit = () => {
    const trimmed = draft.trim();
    if (!trimmed || trimmed === content) {
      setEditing(false);
      return;
    }
    onEditAndResend?.(index, trimmed);
    setEditing(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submitEdit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancelEdit();
    }
  };

  if (editing) {
    return (
      <div className="group/msg flex justify-end mb-6">
        <div className="max-w-[80%] w-full">
          <div className="rounded-2xl border-2 border-[#8b4513] dark:border-[#b5673a] bg-[#faf8f3] dark:bg-[#1c1a17] p-3">
            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              className="w-full resize-none bg-transparent font-body text-[16px] leading-[1.6] text-[#2a2620] dark:text-[#e8e3d8] outline-none placeholder:text-[#6b6358]"
              rows={1}
              placeholder="Edit your message…"
            />
            <div className="flex items-center justify-end gap-2 mt-2">
              <button
                onClick={cancelEdit}
                className="flex items-center gap-1 rounded-md px-2 py-1 font-ui text-[11px] text-[#6b6358] dark:text-[#9a9080] hover:bg-[#2a2620]/5 dark:hover:bg-[#e8e3d8]/5 transition-colors active:scale-[0.97]"
                aria-label="Cancel edit"
              >
                <X className="h-3 w-3" aria-hidden="true" />
                Cancel
                <kbd className="font-mono text-[9px] opacity-60">Esc</kbd>
              </button>
              <button
                onClick={submitEdit}
                className="flex items-center gap-1 rounded-md bg-[#8b4513] dark:bg-[#b5673a] px-3 py-1 font-ui text-[11px] font-medium text-[#faf8f3] dark:text-[#1c1a17] hover:bg-[#6b3410] dark:hover:bg-[#9a5a2e] transition-colors active:scale-[0.97]"
                aria-label="Send edited message"
              >
                <ArrowUp className="h-3 w-3" aria-hidden="true" />
                Send
                <kbd className="font-mono text-[9px] opacity-60">⌘↵</kbd>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="group/msg flex justify-end mb-6">
      <div className="max-w-[80%] relative">
        {/* Edit button — appears on hover. Only on the latest user message
            to avoid confusion (editing older messages forks the conversation). */}
        {isLatest && !streaming && onEditAndResend && (
          <button
            onClick={startEdit}
            className="absolute -left-9 top-0 flex size-7 items-center justify-center rounded-md text-[#6b6358] dark:text-[#9a9080] opacity-0 group-hover/msg:opacity-100 transition-opacity hover:bg-[#2a2620]/5 dark:hover:bg-[#e8e3d8]/5 active:scale-[0.97]"
            aria-label="Edit message"
            title="Edit message"
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
        <div className="rounded-2xl bg-[#8b4513] dark:bg-[#b5673a] px-4 py-2.5 text-[#faf8f3] dark:text-[#1c1a17]">
          <p className="font-body text-[16px] leading-[1.6] whitespace-pre-wrap break-words">
            {content}
          </p>
        </div>
      </div>
    </div>
  );
});
