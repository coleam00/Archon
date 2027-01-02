import { Paperclip } from 'lucide-react';
import {
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactElement,
} from 'react';
import {
  ACCEPTED_EXTENSIONS,
  MAX_FILES,
  MAX_FILE_BYTES,
  MAX_FILE_MB,
  isAcceptedFileType,
} from '../primitives/file';
import type { ChatDraft, PickedFile } from '../lib/chat-drafts';
import { FileChip } from './FileChip';

interface ChatComposerProps {
  /** The open chat's unsent message. The page owns it, because it learns whether a send worked. */
  draft: Pick<ChatDraft, 'text' | 'files'>;
  onDraftChange: (change: (draft: ChatDraft) => ChatDraft) => void;
  /** Sends the draft. */
  onSend: () => void;
  disabled: boolean;
  disabledReason?: string;
  /** Stops the reply in flight. While set and `disabled`, Stop takes Send's place. */
  onStop?: () => void;
}

const MAX_HEIGHT = 200;

/**
 * Auto-growing console chat composer. Enter sends, Shift+Enter inserts a
 * newline, Escape blurs. Files attach for multipart upload from the paperclip, a
 * drop on the composer or a paste into the textarea; all three go through `addFiles`.
 */
export function ChatComposer({
  draft,
  onDraftChange,
  onSend,
  disabled,
  disabledReason,
  onStop,
}: ChatComposerProps): ReactElement {
  const { text, files } = draft;
  const [fileError, setFileError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const idRef = useRef(0);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (el === null) return;
    const grow = (): void => {
      el.style.height = 'auto';
      const next = Math.min(el.scrollHeight, MAX_HEIGHT);
      el.style.height = `${String(next)}px`;
      el.style.overflowY = next >= MAX_HEIGHT ? 'auto' : 'hidden';
    };
    grow();
    const observer = new ResizeObserver(grow);
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [text, disabled, disabledReason]);

  const addFiles = (incoming: File[]): void => {
    const added: PickedFile[] = [];
    // Accumulate every rejection reason (not just the last) so a mixed pick
    // surfaces all of them.
    const skipped: string[] = [];
    for (const file of incoming) {
      if (files.length + added.length >= MAX_FILES) {
        skipped.push(`${file.name}: over the ${String(MAX_FILES)}-file limit`);
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        skipped.push(`${file.name}: larger than ${String(MAX_FILE_MB)} MB`);
        continue;
      }
      if (!isAcceptedFileType(file)) {
        skipped.push(`${file.name}: unsupported type`);
        continue;
      }
      added.push({ file, id: String(idRef.current++) });
    }
    onDraftChange(d => ({ ...d, files: [...d.files, ...added] }));
    setFileError(
      skipped.length > 0
        ? `Skipped ${String(skipped.length)} file(s) — ${skipped.join('; ')}`
        : null
    );
  };

  // A disabled composer still cancels a file drag: otherwise the browser opens the
  // dropped file in place of the console. A text drag carries no `Files` and stays native.
  const onDragOver = (e: DragEvent<HTMLDivElement>): void => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = disabled ? 'none' : 'copy';
  };

  const onDrop = (e: DragEvent<HTMLDivElement>): void => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    const dropped = Array.from(e.dataTransfer.files);
    if (!disabled && dropped.length > 0) addFiles(dropped);
  };

  // Not cancelled: the textarea ignores files and still inserts any text beside them.
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    const pasted = Array.from(e.clipboardData.files);
    if (!disabled && pasted.length > 0) addFiles(pasted);
  };

  const removeFile = (id: string): void => {
    onDraftChange(d => ({ ...d, files: d.files.filter(f => f.id !== id) }));
    setFileError(null);
  };

  const submit = (): void => {
    if (text.trim().length === 0 || disabled) return;
    onSend();
    setFileError(null);
    if (fileInputRef.current !== null) fileInputRef.current.value = '';
    if (textareaRef.current !== null) {
      textareaRef.current.focus();
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    // Don't submit while an IME composition is in progress (Japanese,
    // Chinese, Korean, etc. — the first Enter accepts a candidate).
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
      return;
    }
    if (e.key === 'Escape') {
      e.currentTarget.blur();
    }
  };

  return (
    <div
      className="shrink-0 border-t border-border bg-surface px-7.5 py-3.5"
      title={disabledReason}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <div className="mx-auto max-w-235">
        {files.length > 0 ? (
          <div className="mb-2.5 flex flex-wrap gap-1.5">
            {files.map(f => (
              <FileChip key={f.id} name={f.file.name} size={f.file.size}>
                <button
                  type="button"
                  onClick={() => {
                    removeFile(f.id);
                  }}
                  aria-label={`Remove ${f.file.name}`}
                  className="rounded p-px text-text-tertiary transition-colors hover:bg-[color:var(--surface-hover)] hover:text-text-primary"
                >
                  <span aria-hidden className="text-console-11 leading-none">
                    ✕
                  </span>
                </button>
              </FileChip>
            ))}
          </div>
        ) : null}
        {fileError !== null ? (
          <div className="mb-2 font-mono text-console-11 text-error">{fileError}</div>
        ) : null}
        <div
          className="flex items-end gap-2.5 rounded-xl border bg-[color:var(--surface-elevated)] py-2 pl-3.5 pr-2 transition-[border-color,box-shadow] focus-within:border-[color:color-mix(in_oklch,var(--brand-magenta),transparent_40%)] focus-within:shadow-[0_0_0_4px_color-mix(in_oklch,var(--brand-magenta),transparent_92%)]"
          style={{ borderColor: 'var(--border-bright)' }}
        >
          <div className="flex shrink-0 items-end gap-1.5 pb-1.75 text-text-tertiary">
            <button
              type="button"
              onClick={() => {
                fileInputRef.current?.click();
              }}
              aria-label="Attach files"
              disabled={disabled || files.length >= MAX_FILES}
              title="Attach files"
              className="flex h-5.5 w-5.5 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[color:var(--surface-hover)] hover:text-text-primary disabled:cursor-default disabled:opacity-50"
            >
              <Paperclip className="h-5 w-5" />
            </button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={ACCEPTED_EXTENSIONS}
              className="hidden"
              onChange={e => {
                if (e.target.files !== null) addFiles(Array.from(e.target.files));
              }}
            />
            <button
              type="button"
              tabIndex={-1}
              aria-label="Commands"
              disabled
              title="Commands (coming soon)"
              className="flex h-5.5 items-center justify-center rounded-md px-0.5 text-console-17 leading-none transition-colors hover:bg-[color:var(--surface-hover)] hover:text-text-primary disabled:cursor-default disabled:opacity-50"
            >
              /
            </button>
          </div>
          <textarea
            ref={textareaRef}
            value={text}
            onChange={e => {
              const typed = e.target.value;
              onDraftChange(d => ({ ...d, text: typed }));
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            rows={1}
            placeholder={disabled ? (disabledReason ?? 'Waiting…') : 'Message the agent…'}
            className="min-h-0 flex-1 resize-none bg-transparent py-1.75 text-console-15 leading-[1.5] text-text-primary placeholder:text-text-tertiary focus:outline-none disabled:opacity-50"
            style={{ maxHeight: `${MAX_HEIGHT.toString()}px` }}
          />
          {disabled && onStop !== undefined ? (
            <button
              type="button"
              onClick={onStop}
              aria-label="Stop response"
              title="Stop response"
              className="flex h-9 shrink-0 items-center gap-1.75 rounded-lg border px-3.75 text-console-13 font-bold text-text-primary transition-colors hover:bg-[color:var(--surface-hover)] active:translate-y-px"
              style={{ borderColor: 'var(--border-bright)' }}
            >
              <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-sm bg-current" />
              Stop
            </button>
          ) : (
            <button
              type="button"
              onClick={submit}
              disabled={disabled || text.trim().length === 0}
              title="Send · Enter"
              className="brand-bar flex h-9 shrink-0 items-center gap-1.75 rounded-lg px-3.75 text-console-13 font-bold text-white shadow-[0_6px_18px_-8px_color-mix(in_oklch,var(--brand-magenta),transparent_30%)] transition-[filter,transform] hover:brightness-110 active:translate-y-px disabled:opacity-45 disabled:shadow-none disabled:hover:brightness-100"
            >
              Send
              <span aria-hidden className="font-mono text-console-10 opacity-70">
                ↵
              </span>
            </button>
          )}
        </div>
        <div className="mt-2.25 flex items-center justify-between px-0.5 font-mono text-console-11 text-text-tertiary">
          <span />
          <span>
            <span
              className="mr-1 inline-flex items-center rounded border px-1.25 py-px font-mono text-console-11 text-text-secondary"
              style={{ borderColor: 'var(--border-bright)' }}
            >
              ↵
            </span>
            send{' '}
            <span
              className="ml-1 inline-flex items-center rounded border px-1.25 py-px font-mono text-console-11 text-text-secondary"
              style={{ borderColor: 'var(--border-bright)' }}
            >
              ⇧↵
            </span>{' '}
            newline
          </span>
        </div>
      </div>
    </div>
  );
}
