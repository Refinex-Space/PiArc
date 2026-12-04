// Text entry keeps the modality of the focus transition that entered the control.
// The same rule applies to the main window and a portal's native document.
export function trackFocusOrigin(doc: Document): () => void {
  let pointer = false;
  const apply = () => doc.documentElement.toggleAttribute('data-pointer-focus', pointer);
  const onPointer = () => {
    pointer = true;
    apply();
  };
  const onKey = () => {
    pointer = false;
  };
  doc.addEventListener('pointerdown', onPointer, true);
  doc.addEventListener('keydown', onKey, true);
  doc.addEventListener('focusin', apply, true);
  return () => {
    doc.removeEventListener('pointerdown', onPointer, true);
    doc.removeEventListener('keydown', onKey, true);
    doc.removeEventListener('focusin', apply, true);
  };
}
