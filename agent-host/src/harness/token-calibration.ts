// Measured token calibration (model harness, ADR-0147). PiArc and Pi estimate tokens as
// characters / 4 (`tokens.ts`); a model's own tokenizer can count far more for the same text
// (Chinese prose, dense code) or fewer. Instead of shipping a tokenizer per model family, every
// response tells how many input tokens its request really had. A sample compares two consecutive
// requests of one model in one session: what the report grew by over what the estimate grew by.
// The difference cancels what both requests share (the system prompt, the tool schemas, and
// whatever the provider adds around them), so the ratio measures the new content, which is what
// PiArc still has to estimate:
//
// - the part of the context no response has reported yet, in the usage shown before the next
//   response (`ContextUsageTracker.estimate`) and in what a compaction restores;
// - the compaction check before a request, which Pi makes with the last report plus an estimate
//   of what came after it: `SessionCompaction` adds the expected shortfall of that tail to the
//   reserve, so a large tool result in a model that counts more than estimated compacts before
//   the request instead of overflowing the window.
//
// Only growth of at least `MIN_SAMPLE_TOKENS` estimated tokens is a sample. The ratio is a running
// mean over the latest samples, clamped to `RATIO_BOUNDS`, kept in memory per Agent Host (a new
// process measures again).

/** Estimated growth between two requests that makes a sample. */
export const MIN_SAMPLE_TOKENS = 1_000;
/** Samples needed before the ratio is used. */
export const MIN_SAMPLES = 2;
/** The ratio never goes outside these bounds. */
export const RATIO_BOUNDS = { min: 0.5, max: 3 } as const;
/** Weight of the newest sample in the running mean. */
const WEIGHT = 0.3;

export interface TokenRatio {
  /** Reported tokens per estimated token. */
  readonly ratio: number;
  readonly samples: number;
}

/** The measured ratios of one Agent Host's models, by `<provider>/<model id>`. */
export class TokenCalibration {
  readonly #ratios = new Map<string, TokenRatio>();

  /** One sample of `model`: content estimated at `estimated` tokens was reported as `reported`. */
  observe(model: string, estimated: number, reported: number): void {
    if (estimated < MIN_SAMPLE_TOKENS || reported <= 0) return;
    const sample = Math.min(RATIO_BOUNDS.max, Math.max(RATIO_BOUNDS.min, reported / estimated));
    const before = this.#ratios.get(model);
    this.#ratios.set(model, {
      ratio: before === undefined ? sample : before.ratio + WEIGHT * (sample - before.ratio),
      samples: (before?.samples ?? 0) + 1,
    });
  }

  /** What was measured for `model`, used or not yet. */
  measured(model: string): TokenRatio | undefined {
    return this.#ratios.get(model);
  }

  /** The ratio to apply for `model`: 1 until enough samples. */
  ratio(model: string): number {
    const measured = this.#ratios.get(model);
    return measured === undefined || measured.samples < MIN_SAMPLES ? 1 : measured.ratio;
  }
}

/** Extra reserve for an estimated tail of `tailTokens` when the model counts `ratio` times the
 * estimate: what the estimate falls short by, never negative. */
export function tailShortfall(tailTokens: number, ratio: number): number {
  return ratio <= 1 ? 0 : Math.ceil(tailTokens * (ratio - 1));
}
