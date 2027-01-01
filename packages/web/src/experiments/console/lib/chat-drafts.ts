import { useCallback, useState } from 'react';

export interface PickedFile {
  file: File;
  id: string;
}

/** The unsent message of one chat, and why that chat's last send failed. */
export interface ChatDraft {
  text: string;
  files: PickedFile[];
  sendError: string | null;
}

/** A conversation id, or null for the new chat that has none yet. */
type ChatKey = string | null;

export const EMPTY_DRAFT: ChatDraft = { text: '', files: [], sendError: null };

interface ChatDrafts {
  draftOf: (chat: ChatKey) => ChatDraft;
  update: (chat: ChatKey, change: (draft: ChatDraft) => ChatDraft) => void;
  /** Returns a message that was not sent to its chat, above anything typed there since. */
  giveBack: (chat: ChatKey, sent: ChatDraft, sendError: string) => void;
  /** Takes a draft along when its chat gets an id without the operator choosing another chat. */
  move: (from: ChatKey, to: ChatKey) => void;
}

/**
 * One draft per chat, so that a failed message can only come back in the chat it was
 * sent from, whichever chat is open when the failure arrives.
 */
export function useChatDrafts(): ChatDrafts {
  const [drafts, setDrafts] = useState<ReadonlyMap<ChatKey, ChatDraft>>(new Map());

  const update = useCallback<ChatDrafts['update']>((chat, change) => {
    setDrafts(prev => new Map(prev).set(chat, change(prev.get(chat) ?? EMPTY_DRAFT)));
  }, []);

  const giveBack = useCallback<ChatDrafts['giveBack']>(
    (chat, sent, sendError) => {
      update(chat, newer => ({
        text: newer.text.trim() === '' ? sent.text : `${sent.text}\n\n${newer.text}`,
        files: [...sent.files, ...newer.files],
        sendError,
      }));
    },
    [update]
  );

  const move = useCallback<ChatDrafts['move']>((from, to) => {
    setDrafts(prev => {
      const draft = prev.get(from);
      if (draft === undefined) return prev;
      const next = new Map(prev).set(to, draft);
      next.delete(from);
      return next;
    });
  }, []);

  return { draftOf: chat => drafts.get(chat) ?? EMPTY_DRAFT, update, giveBack, move };
}
