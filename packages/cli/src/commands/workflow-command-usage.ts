/**
 * Usage text for the `archon workflow` subcommands whose routes refuse malformed argv.
 * Only the routes read these, through the route barrel; they live apart from their
 * commands so a refused invocation, and the barrel itself, load no command module.
 */
import { itemLinkKindSchema } from '@archon/workflows/schemas/item-link';

export const WORKFLOW_NOTICE_USAGE =
  'Usage: archon workflow notice <text> [--label k=v]... [--json]';

export const WORKFLOW_RULE_USAGE =
  'Usage: archon workflow rule --item <key> [--as <name>] [--json] -- <text>\n' +
  '       archon workflow rule --withdraw <ruling-id> [--as <name>] [--json]';

export const WORKFLOW_END_USAGE =
  'Usage: archon workflow end --item <key> [--as <name>] [--json] -- <reason>';

export const WORKFLOW_ITEMS_USAGE =
  'Usage: archon workflow items [--since <duration|ISO>] [--until <ISO>] [--limit <n>] [--json]\n' +
  '       archon workflow items --after <cursor> [--limit <n>] [--json]';

export const WORKFLOW_RESULT_USAGE =
  'Usage: archon workflow result <run-id> --project-of <run-id> [--json]';

export const WORKFLOW_MERGED_USAGE =
  'Usage: archon workflow merged --item <key>|--item-of <run-id> --change <ref> --at <ISO> [--commit <sha>] [--json]';

export const WORKFLOW_LANDING_USAGE =
  'Usage: archon workflow landing --item <key>|--item-of <run-id> --branch <name> [--from <start-point>] [--json]';

export const WORKFLOW_CHANGE_USAGE =
  'Usage: archon workflow change --item <key>|--item-of <run-id> --change <ref> [--json]';

export const WORKFLOW_TITLE_USAGE =
  'Usage: archon workflow title --item <key>|--item-of <run-id> --text <title> [--json]';

export const WORKFLOW_PRIORITY_USAGE =
  'Usage: archon workflow priority --item <key>|--item-of <run-id> [--clear] [--json]';

const KINDS = itemLinkKindSchema.options.join('|');
export const WORKFLOW_LINK_USAGE =
  `Usage: archon workflow link --item <key> --kind <${KINDS}> --to <key> [--as <name>] [--json]\n` +
  `       archon workflow link --item-of <run-id> --kind <${KINDS}> --to <key>|--from <key> [--as <name>] [--json]\n` +
  '       archon workflow link --end <link-id> [--as <name>] [--json]';

export const WORKFLOW_ANSWER_REF_USAGE =
  'Usage: archon workflow answer --ref <ref> [--choose <id>... | --recommended] [--text <text>] [--as <name>] [--json]\n' +
  '       archon workflow answer --withdraw <ref> [--as <name>] [--json]';
