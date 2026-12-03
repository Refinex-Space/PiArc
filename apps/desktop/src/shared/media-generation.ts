// UI requests carry session-local identity, never a path or a provider URL.
export const mediaToolNames = [
  'GenerateImage',
  'EditImage',
  'GenerateVideo',
  'EditVideo',
  'GenerateSpeech',
] as const;
export const isMediaTool = (name: string) => mediaToolNames.some((t) => t === name);
export interface MediaTarget {
  sessionId: string;
  turn: string;
  call: string;
}
export type MediaAdmin =
  | { op: 'settings' }
  | { op: 'configure'; dailyCredits: number; key?: string }
  | ({ op: 'detail' | 'acquire' | 'retry' | 'cancel' } & MediaTarget)
  | { op: 'release' | 'save'; url: string };
export interface MediaView {
  id: string;
  phase: string;
  kind: 'image' | 'video' | 'audio';
  model: string;
  created: number;
  ended?: number;
  ratio?: string;
  progress?: number;
  received?: number;
  total?: number;
  credits?: number;
  reservedCredits?: number;
  reason?: string;
  artifact?: { mime: string; bytes: number; width?: number; height?: number; seconds?: number };
}
export function mediaView(raw: string): MediaView | undefined {
  const data: unknown = JSON.parse(raw);
  if (
    !data ||
    typeof data !== 'object' ||
    !('id' in data) ||
    typeof data.id !== 'string' ||
    !('phase' in data) ||
    typeof data.phase !== 'string' ||
    !('kind' in data) ||
    !['image', 'video', 'audio'].some((k) => k === data.kind)
  )
    return undefined;
  return data as MediaView;
}
