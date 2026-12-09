// Runs a program in a pseudo-terminal and feeds its output into a headless
// xterm, so tests can assert on what a user would see on screen.
//
// Both libraries are dev dependencies only: @lydell/node-pty (a node-pty fork
// that ships prebuilt binaries, so `npm ci --ignore-scripts` is enough) and
// @xterm/headless. loadPtyDeps() returns null when either is missing (a
// checkout without `npm ci`), and the e2e suite skips itself.

/**
 * @typedef {{ spawn: Function }} PtyModule
 * @typedef {{ Terminal: new (opts: object) => any }} XtermModule
 */

/** @returns {Promise<{ pty: PtyModule, xterm: XtermModule } | null>} */
export async function loadPtyDeps() {
  try {
    const pty = await import('@lydell/node-pty');
    const xterm = await import('@xterm/headless');
    return { pty: pty.default || pty, xterm: xterm.default || xterm };
  } catch {
    return null;
  }
}

const DEFAULT_TIMEOUT_MS = 10_000;

export class PtyScreen {
  /**
   * @param {{ pty: PtyModule, xterm: XtermModule }} deps
   * @param {{ file: string, args?: string[], env?: Record<string, string | undefined>, cwd?: string, cols?: number, rows?: number }} opts
   */
  constructor(deps, { file, args = [], env = process.env, cwd = process.cwd(), cols = 80, rows = 24 }) {
    this.term = new deps.xterm.Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
    /** DECTCEM (`CSI ? 25 h/l`) as the program last set it. xterm keeps this private, so track it here. */
    this.cursorHidden = false;
    /** @param {'h' | 'l'} final */
    const watchCursor = (final) =>
      this.term.parser.registerCsiHandler({ prefix: '?', final }, (/** @type {(number | number[])[]} */ params) => {
        if (params.includes(25)) this.cursorHidden = final === 'l';
        return false; // let xterm handle the sequence as well
      });
    watchCursor('h');
    watchCursor('l');

    this.output = '';
    /** @type {{ exitCode: number, signal?: number } | null} */
    this.exit = null;
    /** @type {Set<() => void>} */
    this.listeners = new Set();
    /** Writes to the headless terminal are async; this resolves once all of them are parsed. */
    this.pending = Promise.resolve();

    this.proc = deps.pty.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd, env });
    this.proc.onData((/** @type {string} */ data) => {
      this.output += data;
      this.pending = new Promise((resolve) => this.term.write(data, resolve)).then(() => this.notify());
    });
    this.proc.onExit((/** @type {{ exitCode: number, signal?: number }} */ e) => {
      this.exit = e;
      // Output that arrived just before exit may still be in flight.
      this.pending.then(() => this.notify());
    });
  }

  notify() {
    for (const fn of [...this.listeners]) fn();
  }

  get cols() {
    return this.term.cols;
  }

  get rows() {
    return this.term.rows;
  }

  /** 'normal' or 'alternate' (set by `CSI ? 1049 h`). */
  get bufferType() {
    return this.term.buffer.active.type;
  }

  /** The visible screen, one string per row, trailing blanks trimmed. */
  lines() {
    const buf = this.term.buffer.active;
    const out = [];
    for (let y = 0; y < this.term.rows; y += 1) {
      // Clip to the width: after a shrink xterm keeps stale cells past it.
      out.push(buf.getLine(buf.viewportY + y)?.translateToString(true, 0, this.term.cols) ?? '');
    }
    return out;
  }

  text() {
    return this.lines().join('\n');
  }

  /**
   * Rows that only exist because the line before them was wider than the
   * terminal and wrapped.
   */
  wrappedRows() {
    const buf = this.term.buffer.active;
    const rows = [];
    for (let y = 0; y < this.term.rows; y += 1) {
      if (buf.getLine(buf.viewportY + y)?.isWrapped) rows.push(y);
    }
    return rows;
  }

  /**
   * Resolves once `check()` returns a truthy value, re-checking after every
   * chunk of output the terminal parses. Rejects with the current screen after
   * `timeoutMs`, or if the program exits first (unless `allowExit`).
   * @template T
   * @param {() => T} check
   * @param {{ timeoutMs?: number, what?: string, allowExit?: boolean }} [opts]
   * @returns {Promise<T>}
   */
  waitFor(check, { timeoutMs = DEFAULT_TIMEOUT_MS, what = 'condition', allowExit = false } = {}) {
    return new Promise((resolve, reject) => {
      const done = (/** @type {Error | null} */ err, /** @type {any} */ value) => {
        clearTimeout(timer);
        this.listeners.delete(probe);
        if (err) reject(err);
        else resolve(value);
      };
      const probe = () => {
        let value;
        try {
          value = check();
        } catch (err) {
          done(err, undefined);
          return;
        }
        if (value) done(null, value);
        else if (this.exit && !allowExit) {
          done(new Error(`program exited (${JSON.stringify(this.exit)}) before ${what}\n${this.describe()}`), undefined);
        }
      };
      const timer = setTimeout(() => done(new Error(`timed out after ${timeoutMs} ms waiting for ${what}\n${this.describe()}`), undefined), timeoutMs);
      this.listeners.add(probe);
      this.pending.then(probe);
    });
  }

  /**
   * @param {string | RegExp} pattern
   * @param {{ timeoutMs?: number }} [opts]
   */
  waitForText(pattern, opts = {}) {
    const test = typeof pattern === 'string' ? (/** @type {string} */ s) => s.includes(pattern) : (/** @type {string} */ s) => pattern.test(s);
    return this.waitFor(() => test(this.text()), { ...opts, what: `screen text ${pattern}` });
  }

  /** @param {{ timeoutMs?: number }} [opts] */
  async waitForExit(opts = {}) {
    await this.waitFor(() => this.exit, { ...opts, what: 'exit', allowExit: true });
    await this.pending;
    return /** @type {{ exitCode: number, signal?: number }} */ (this.exit);
  }

  /** @param {string} data Raw bytes, e.g. '2', '\x1b[B' (down) or '\x03' (Ctrl-C). */
  write(data) {
    this.proc.write(data);
  }

  /**
   * Resizes the pseudo-terminal (the program gets SIGWINCH) and the emulator.
   * @param {number} cols
   * @param {number} rows
   */
  resize(cols, rows) {
    this.term.resize(cols, rows);
    this.proc.resize(cols, rows);
  }

  /** @param {string} [signal] */
  kill(signal = 'SIGTERM') {
    this.proc.kill(signal);
  }

  describe() {
    const border = '─'.repeat(this.cols);
    return `screen ${this.cols}x${this.rows} (${this.bufferType} buffer, cursor ${this.cursorHidden ? 'hidden' : 'shown'}):\n${border}\n${this.text()}\n${border}`;
  }

  /**
   * Stops the program if it is still running: SIGTERM first, so it restores the
   * terminal and Node writes its coverage data, then SIGKILL if it hangs.
   */
  async dispose() {
    if (!this.exit) {
      try {
        this.proc.kill('SIGTERM');
        await this.waitForExit({ timeoutMs: 3_000 });
      } catch {
        try {
          this.proc.kill('SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
    this.term.dispose();
  }
}
