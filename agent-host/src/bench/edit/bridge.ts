// The edit engine for the benchmark: `piarc-edit`'s `edit-bridge` example, one JSON request
// per line on its stdin, one answer per line on its stdout, answered in order. If the process
// ends, waiting and later requests fail instead of hanging.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

export type BridgeAnswer = Record<string, unknown>;

interface Waiting {
  readonly resolve: (answer: BridgeAnswer) => void;
  readonly reject: (error: Error) => void;
}

export class EngineBridge {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #waiting: Waiting[] = [];
  #ended: Error | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(binary: string) {
    this.#child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.#child.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk));
    createInterface({ input: this.#child.stdout }).on('line', (line) => {
      const parsed: unknown = JSON.parse(line);
      const answer =
        typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
          ? (parsed as BridgeAnswer)
          : { error: 'not an object' };
      this.#waiting.shift()?.resolve(answer);
    });
    this.#child.on('exit', (code, signal) => {
      this.#ended = new Error(`edit bridge exited (${String(code ?? signal)})`);
      for (const waiting of this.#waiting.splice(0)) waiting.reject(this.#ended);
    });
  }

  /** Sends one request; requests are answered one at a time. */
  request(body: Record<string, unknown>): Promise<BridgeAnswer> {
    const run = this.#queue.then(
      () =>
        new Promise<BridgeAnswer>((resolve, reject) => {
          if (this.#ended !== undefined) {
            reject(this.#ended);
            return;
          }
          this.#waiting.push({ resolve, reject });
          const line = JSON.stringify(body);
          if (process.env.PIARC_EDIT_BENCH_TRACE === '1') process.stderr.write(`> ${line}\n`);
          this.#child.stdin.write(`${line}\n`);
        }),
    );
    this.#queue = run.catch(() => undefined);
    return run;
  }

  close(): void {
    this.#child.stdin.end();
  }
}
