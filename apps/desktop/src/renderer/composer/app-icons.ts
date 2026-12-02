// Icons of local apps seen in this window's catalog searches, by catalog id. The composer chip
// and the sent message's chip show them; the icon never enters the protocol, a draft or the
// transcript, so a chip whose app was not searched in this window keeps the plain `@name`.
const icons = new Map<string, string>();
const LIMIT = 256;
const PNG_DATA_URL = 'data:image/png;base64,';

/** Records the icon the main process returned for an app id (PNG data URLs only). */
export function rememberAppIcon(id: string, icon: string): void {
  if (!icon.startsWith(PNG_DATA_URL)) return;
  icons.delete(id);
  if (icons.size >= LIMIT) {
    const oldest = icons.keys().next();
    if (oldest.done !== true) icons.delete(oldest.value);
  }
  icons.set(id, icon);
}

/** The icon of an app id seen in a catalog search, if any. */
export function appIcon(id: string): string | undefined {
  return icons.get(id);
}
