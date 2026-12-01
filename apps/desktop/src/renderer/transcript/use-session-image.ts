import { useEffect, useState } from 'react';

export function useSessionImage(sessionId: string | undefined, key: string | undefined) {
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    let granted = '';
    setUrl(undefined);
    setFailed(false);
    if (!sessionId || !key) return;
    window.piarc.sessionImage(sessionId, key).then(
      (next) => {
        if (live) {
          granted = next;
          setUrl(next);
        } else {
          void window.piarc.sessionImage(sessionId, key, next).catch(() => {
            // Already released with the page's other previews.
          });
        }
      },
      () => {
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
      if (granted !== '') {
        void window.piarc.sessionImage(sessionId, key, granted).catch(() => {
          // Already released with the page's other previews.
        });
      }
    };
  }, [sessionId, key]);
  return { url, failed, setFailed };
}
