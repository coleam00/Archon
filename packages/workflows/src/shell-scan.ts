/**
 * What bash does with each `$` of a shell body, and the quote, word and command around it.
 *
 * Not a full parser: a `case` pattern's unbalanced `)` inside `$(...)` ends the
 * substitution early. A quote that never closes opens nothing, so the rest of the body is
 * still read.
 */

export interface ShellDollar {
  /**
   * `expands`: bash reads a variable here. `literal`: inside `'...'`, `$'...'` or a quoted
   * heredoc, where bash expands nothing. `escaped`: written `\$`.
   */
  readonly context: 'expands' | 'literal' | 'escaped' | 'comment';
  readonly inHeredoc: boolean;
  /** Where the quote directly around it opened; undefined outside quotes. */
  readonly quoteStart: number | undefined;
  /** Where its word starts in the simple command around it. */
  readonly wordStart: number;
  /** The words of that command before it. */
  readonly words: readonly string[];
}

interface SimpleCommand {
  words: readonly string[];
  wordStart: number;
}

interface Frame {
  /** `text` is the body of an unquoted heredoc, where a quote is an ordinary character. */
  readonly kind: 'command' | 'double' | 'parameter' | 'arithmetic' | 'text';
  /** A single quote is an ordinary character here. */
  readonly quoted: boolean;
  /** The character that ends the frame; undefined when something else ends it. */
  readonly close: ')' | '}' | '`' | undefined;
  readonly openedAt: number;
  readonly command: SimpleCommand;
  /** Parentheses opened inside the frame and not closed yet. */
  depth: number;
}

interface Heredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly quoted: boolean;
}

const HEREDOC_OPENER = /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\?)([a-zA-Z_][a-zA-Z0-9_]*))/y;

/** Every `$` of a shell body, by offset. */
export function scanShellDollars(body: string): ReadonlyMap<number, ShellDollar> {
  const dollars = new Map<number, ShellDollar>();
  new RangeScan(body, 0, body.length, false, dollars).run();
  return dollars;
}

/** One pass over a whole body, or over the body of one unquoted heredoc in it. */
class RangeScan {
  private at: number;
  private readonly frames: [Frame, ...Frame[]];
  private heredocs: Heredoc[] = [];

  constructor(
    private readonly body: string,
    private readonly start: number,
    private readonly end: number,
    private readonly inHeredoc: boolean,
    private readonly dollars: Map<number, ShellDollar>
  ) {
    this.at = start;
    this.frames = [
      {
        kind: inHeredoc ? 'text' : 'command',
        quoted: inHeredoc,
        close: undefined,
        openedAt: start,
        command: { words: [], wordStart: start },
        depth: 0,
      },
    ];
  }

  run(): void {
    while (this.at < this.end) this.step();
  }

  private get frame(): Frame {
    return this.frames[this.frames.length - 1] ?? this.frames[0];
  }

  private step(): void {
    const { frame } = this;
    const character = this.body[this.at];
    if (character === '\\') this.skipEscaped();
    else if (character === '\n' && this.heredocs.length > 0) this.readHeredocs();
    else if (character === '"' && frame.kind !== 'text') this.toggleDoubleQuote();
    else if (this.skipSingleQuoted()) return;
    else if (character === '$') this.readDollar();
    else if (character === '`') this.toggleBacktick();
    else if (frame.kind !== 'command') this.trackClose(character);
    else if (!this.skipComment() && !this.openArithmetic() && !this.openHeredoc()) {
      this.trackWord(character);
      this.trackClose(character);
    }
  }

  private record(
    at: number,
    context: ShellDollar['context'],
    quoteStart = this.frame.kind === 'double' ? this.frame.openedAt : undefined
  ): void {
    const { words, wordStart } = this.frame.command;
    this.dollars.set(at, { context, inHeredoc: this.inHeredoc, quoteStart, wordStart, words });
  }

  /** Record every `$` in a stretch bash does not expand. */
  private recordUnexpanded(
    from: number,
    to: number,
    context: 'literal' | 'comment',
    quoteStart?: number
  ): void {
    for (let at = this.body.indexOf('$', from); at !== -1 && at < to; ) {
      this.record(at, context, quoteStart);
      at = this.body.indexOf('$', at + 1);
    }
  }

  private open(kind: Frame['kind'], length: number, close: Frame['close'], depth = 0): void {
    const openedAt = this.at;
    this.at += length;
    const { quoted, command } = this.frame;
    this.frames.push({
      kind,
      quoted: kind === 'parameter' ? quoted : kind !== 'command',
      close,
      openedAt,
      command: kind === 'command' ? { words: [], wordStart: this.at } : command,
      depth,
    });
  }

  private skipEscaped(): void {
    if (this.body[this.at + 1] === '$') this.record(this.at + 1, 'escaped');
    this.at += 2;
  }

  private toggleDoubleQuote(): void {
    if (this.frame.kind !== 'double') {
      this.open('double', 1, undefined);
      return;
    }
    this.frames.pop();
    this.at += 1;
  }

  private toggleBacktick(): void {
    if (this.frame.close !== '`') {
      this.open('command', 1, '`');
      return;
    }
    this.frames.pop();
    this.at += 1;
  }

  private skipSingleQuoted(): boolean {
    if (this.frame.quoted) return false;
    const ansi = this.body.startsWith("$'", this.at);
    if (!ansi && this.body[this.at] !== "'") return false;
    const from = this.at + (ansi ? 2 : 1);
    let to = from;
    while (to < this.end && this.body[to] !== "'") to += ansi && this.body[to] === '\\' ? 2 : 1;
    if (to >= this.end) return false;
    this.recordUnexpanded(from, to, 'literal', this.at);
    this.at = to + 1;
    return true;
  }

  private readDollar(): void {
    this.record(this.at, 'expands');
    if (this.body.startsWith('$((', this.at)) this.open('arithmetic', 3, ')', 1);
    else if (this.body.startsWith('$(', this.at)) this.open('command', 2, ')');
    else if (this.body.startsWith('${', this.at)) this.open('parameter', 2, '}');
    else this.at += 1;
  }

  /** `#` starts a comment, and `((` arithmetic, only where a word can start. */
  private atWordBoundary(): boolean {
    return this.at === this.start || /[\s;&|()`]/.test(this.body[this.at - 1]);
  }

  private skipComment(): boolean {
    if (this.body[this.at] !== '#' || !this.atWordBoundary()) return false;
    const newline = this.body.indexOf('\n', this.at);
    const to = newline === -1 ? this.end : newline;
    this.recordUnexpanded(this.at, to, 'comment');
    this.at = to;
    return true;
  }

  private openArithmetic(): boolean {
    if (!this.body.startsWith('((', this.at) || !this.atWordBoundary()) return false;
    this.open('arithmetic', 2, ')', 1);
    return true;
  }

  private openHeredoc(): boolean {
    if (this.body.startsWith('<<<', this.at)) {
      this.at += 3;
      return true;
    }
    HEREDOC_OPENER.lastIndex = this.at;
    const opener = HEREDOC_OPENER.exec(this.body);
    if (opener === null) return false;
    const [text, dash, single, double, backslash, bare] = opener as (string | undefined)[];
    this.heredocs.push({
      delimiter: single ?? double ?? bare ?? '',
      stripTabs: dash === '-',
      quoted: bare === undefined || backslash === '\\',
    });
    this.at += text?.length ?? 0;
    return true;
  }

  /** Read the bodies of the heredocs the line that ends here opened, in order. */
  private readHeredocs(): void {
    this.at += 1;
    for (const heredoc of this.heredocs) this.readHeredoc(heredoc);
    this.heredocs = [];
    if (this.frame.kind === 'command') this.endCommand();
  }

  private readHeredoc(heredoc: Heredoc): void {
    const from = this.at;
    let to = from;
    while (to < this.end) {
      const newline = this.body.indexOf('\n', to);
      const lineEnd = newline === -1 || newline > this.end ? this.end : newline;
      const line = this.body.slice(to, lineEnd);
      this.at = lineEnd + 1;
      if ((heredoc.stripTabs ? line.replace(/^\t+/, '') : line) === heredoc.delimiter) break;
      to = this.at;
    }
    const inner = new RangeScan(this.body, from, Math.min(to, this.end), true, this.dollars);
    if (heredoc.quoted) inner.recordUnexpanded(from, inner.end, 'literal');
    else inner.run();
  }

  private trackWord(character: string): void {
    const { command } = this.frame;
    if (/[;&|()\n]/.test(character)) {
      command.words = [];
      command.wordStart = this.at + 1;
    } else if (/\s/.test(character)) {
      if (command.wordStart < this.at)
        command.words = [...command.words, this.body.slice(command.wordStart, this.at)];
      command.wordStart = this.at + 1;
    }
  }

  private endCommand(): void {
    const { command } = this.frame;
    command.words = [];
    command.wordStart = this.at;
  }

  private trackClose(character: string): void {
    const { frame } = this;
    this.at += 1;
    if (character === '(' && frame.close === ')') frame.depth += 1;
    else if (character === frame.close) {
      if (frame.depth > 0) frame.depth -= 1;
      else this.frames.pop();
    }
  }
}
