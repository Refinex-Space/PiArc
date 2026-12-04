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
export interface MediaModels {
  image: string;
  editImage: boolean;
  video: string;
  speech?: string;
  firstFrame: boolean;
}
export interface MediaRouting {
  selection: string;
  connections: {
    provider: string;
    connectionId: string;
    auth: 'openaiApiKey' | 'gatewayApiKey' | 'tokenSharing' | 'legacyCodex';
    status:
      | 'supported'
      | 'unknown'
      | 'unsupported'
      | 'unauthorized'
      | 'requiresConfiguration'
      | 'temporarilyUnavailable';
    baseUrl?: string;
    endpoint?: string | null;
    models?: MediaModels | null;
    lastOutcomes?: Record<string, string>;
  }[];
}
export type MediaAdmin =
  | { op: 'settings' }
  | { op: 'routing'; selection: string; provider?: string; endpoint?: string; models?: MediaModels }
  | { op: 'configure'; dailyCredits: number; key?: string }
  | ({ op: 'detail' | 'acquire' | 'retry' | 'cancel' } & MediaTarget)
  | { op: 'release' | 'save'; url: string };
export interface MediaView {
  id: string;
  phase: string;
  kind: 'image' | 'video' | 'audio';
  model: string;
  provider?: string;
  billing?: string;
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
