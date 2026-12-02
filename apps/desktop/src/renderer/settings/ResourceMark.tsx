import type { ResourceType } from '../../shared/environment-resources.js';
import { GlobeIcon, PackageIcon } from '../shell/icons.js';

/** Service marks are shipped locally; protocol and custom resources use workbench glyphs. */
export function ResourceMark({ kind }: { readonly kind: ResourceType }) {
  return (
    <span aria-hidden="true" className="resource-mark" data-kind={kind}>
      {kind === 'http' ? (
        <GlobeIcon size={20} />
      ) : kind === 'custom' ? (
        <PackageIcon size={20} />
      ) : (
        <img src={'./resource-marks/' + kind + '.svg'} alt="" draggable={false} />
      )}
    </span>
  );
}
