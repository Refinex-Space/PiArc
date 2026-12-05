// The vision model's request and what the session's model reads in place of an image (model
// harness, ADR-0147). PiArc's own wording; after changing it run
// `node scripts/dev/check-prompt-originality.mjs`.

/** System prompt of the vision model's request. */
export const VISION_SYSTEM = [
  'You turn one image into text for a coding assistant that cannot see images.',
  'Write down what in the image could matter for software work: text, code, commands and error',
  'messages copied exactly; the layout and state of user interfaces; the parts of diagrams and',
  'how they connect; the values of charts and tables; anything that looks broken or unusual.',
  'Stay with what is visible. Say so when something is unreadable or you are unsure, and do',
  'not guess at what lies outside the image.',
  'Answer with the description alone, without a preamble.',
].join(' ');

/** The question about one image; `source` says where the image came from. */
export function visionPrompt(source: string): string {
  return `Describe this image. It was ${source}.`;
}

/** Where an image came from, for the vision model. */
export const IMAGE_SOURCE = {
  user: 'attached to a message by the user',
  tool: (tool: string) => `returned by the ${tool} tool`,
} as const;

/** What the session's model reads in place of an image the vision model described. */
export function describedImage(model: string, description: string): string {
  return `[Image, described by the vision model ${model}; the image itself is not shown to you]\n${description}`;
}

/** What the session's model reads in place of an image nobody described. */
export function undescribedImage(reason: string): string {
  return `[An image is not shown to you: ${reason}.]`;
}

/** Reasons for `undescribedImage`. */
export const UNDESCRIBED = {
  failed: (error: string) => `the vision model could not describe it (${error})`,
  limit: 'too many new images for one request; it is described with a later request',
} as const;
