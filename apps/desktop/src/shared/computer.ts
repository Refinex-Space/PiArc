// Desktop administration commands. Model actions are never accepted on this surface.
export type ComputerAdmin =
  | { readonly op: 'status' | 'enable' | 'disable' | 'connect' | 'stop' | 'pause' | 'resume' }
  | { readonly op: 'cursor'; readonly enabled: boolean }
  | { readonly op: 'detail'; readonly sessionId: string }
  | { readonly op: 'search'; readonly query: string; readonly workspace: string };

export interface ComputerApp {
  readonly id: string;
  readonly name: string;
  readonly running: boolean;
  readonly icon?: string;
}

export function parseComputerAdmin(value: unknown): ComputerAdmin {
  if (typeof value !== 'object' || value === null || !('op' in value))
    throw new TypeError('invalid computer command');
  switch (value.op) {
    case 'status':
    case 'enable':
    case 'disable':
    case 'connect':
    case 'stop':
    case 'pause':
    case 'resume':
      if (Object.keys(value).length === 1) return { op: value.op };
      break;
    case 'detail':
      if (
        Object.keys(value).length === 2 &&
        'sessionId' in value &&
        typeof value.sessionId === 'string' &&
        /^[a-zA-Z0-9_-]{1,128}$/u.test(value.sessionId)
      )
        return { op: 'detail', sessionId: value.sessionId };
      break;
    case 'cursor':
      if (
        Object.keys(value).length === 2 &&
        'enabled' in value &&
        typeof value.enabled === 'boolean'
      )
        return { op: 'cursor', enabled: value.enabled };
      break;
    case 'search':
      if (
        Object.keys(value).length === 3 &&
        'workspace' in value &&
        typeof value.workspace === 'string' &&
        value.workspace.length > 0 &&
        value.workspace.length <= 4096 &&
        'query' in value &&
        typeof value.query === 'string' &&
        value.query.length <= 128
      )
        return { op: 'search', query: value.query, workspace: value.workspace };
  }
  throw new TypeError('invalid computer command');
}
