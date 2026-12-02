// Tuning constants of the transcript (architecture section 8.4), in one place. The values were
// calibrated in T09 (docs/spikes/S01-transcript-composer.md) and confirmed with Core's real event
// stream in T19 (apps/desktop/src/renderer/transcript/CLAUDE.md); change them there and here
// together.

/** Scroll following: when the viewport sticks to the bottom and when it lets go. */
export const SCROLL_FOLLOW = {
  /** An upward user scroll that leaves the viewport more than this far from the bottom stops following (px). */
  releasePx: 2,
  /** A downward user scroll that ends within this distance of the bottom resumes following (px). */
  resumePx: 40,
  /** The "back to bottom" button shows beyond this distance from the bottom (px). */
  buttonPx: 200,
  /**
   * Scroll events within this time after wheel, touch, key or scrollbar input are the user's;
   * content growth does not pull the viewport down during it either (ms).
   */
  userInputWindowMs: 150,
  /**
   * However late they run, scroll events within this many animation frames after the input are
   * the user's too: a busy renderer runs the frames that deliver a key's or wheel's scroll after
   * the window (a compositor-driven smooth scroll reaches the page a frame or two later still).
   */
  inputFrames: 4,
  /** Earlier history is loaded once the viewport's top is this close to the list's top (px). */
  loadEarlierPx: 400,
} as const;

export type ScrollFollowThresholds = typeof SCROLL_FOLLOW;

/** Streaming rhythm: how received text is revealed frame by frame. */
export const STREAMING = {
  /** Short deltas catch up in roughly three 60 Hz frames. */
  shortWindowMs: 50,
  /** Larger bursts extend their reveal window up to this deadline. */
  burstWindowMs: 320,
  charsPerSecond: 600,
  minCharsPerSecond: 120,
  /** A pause in paints must not spend the entire burst budget on one frame. */
  maxFrameMs: 40,
  /** Clear the prose edge when no further Markdown arrives. */
  settleMs: 100,
} as const;

/** Virtual list. */
export const VIRTUAL_LIST = {
  /** The 768 px reading column with 64 px of clear space on each side. */
  outlineMinWidthPx: 896,
  /** Rows rendered beyond each edge of the viewport, in viewport heights. */
  overscanViewports: 1,
  /** Assumed line height of message text before a row is measured (px). */
  estimatedLineHeightPx: 22,
  /** Assumed average character width of message text before a row is measured (px). */
  estimatedCharWidthPx: 7.5,
  /** Space above the first row and below the last (px). */
  paddingStartPx: 40,
  paddingEndPx: 24,
} as const;

/** History windows (Core's `transcript_window`). */
export const HISTORY = {
  /** Items loaded when a session is opened, and per earlier page (Core's maximum is 1,000). */
  pageItems: 1000,
} as const;

/** How long a row found by search stays marked (T35). */
export const LOCATED_MS = 2000;

/**
 * The conversation's live region (architecture section 8.7, T43): what the agent is doing is
 * announced at most once per interval while a turn runs, never token by token; the turn's result
 * once when it ends.
 */
export const LIVE_ANNOUNCE = {
  /** Shortest time between two progress announcements (ms). */
  intervalMs: 5000,
  /** The longest excerpt of the reply the result announcement reads (chars). */
  excerptChars: 160,
} as const;
