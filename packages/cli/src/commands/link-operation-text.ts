/**
 * How `link record` and `link withdraw` read as CLI text: the link's id and what it says. The
 * commands themselves are the operator table's (`./operator-operations`).
 */
import type { linkOperationEntries } from '@archon/core/operations/link-operations';
import type { ItemLink } from '@archon/workflows/schemas/item-link';
import type { OperationText } from './operator-operations';

type LinkEntries = typeof linkOperationEntries;

const fact = (link: ItemLink): string => `${link.from.key} ${link.kind} ${link.to.key}`;

export const LINK_OPERATION_TEXT: {
  [Name in keyof LinkEntries]: OperationText<LinkEntries[Name]>;
} = {
  linkRecord: {
    text: async ({ link, created }) =>
      created
        ? `Link ${link.id} recorded: ${fact(link)}.`
        : `Link ${link.id} already recorded: ${fact(link)}.`,
  },
  linkWithdraw: { text: async ({ link }) => `Link ${link.id} ended: ${fact(link)}.` },
};
