/** A small in-page window (a <dialog>), used instead of prompt and confirm. It closes on Escape, on its Close button, and when `close` is called. */
import { button, h } from './ui.ts';

export interface ModalHandle {
  close(): void;
}

/** Opens a window with a title; `build` receives the handle and returns what goes inside, above the window's own Close button. */
export function openModal(title: string, build: (modal: ModalHandle) => Array<HTMLElement | null>): ModalHandle {
  const dialog = h('dialog', { class: 'cx-dialog', 'aria-label': title });
  const modal: ModalHandle = { close: () => dialog.close() };
  dialog.addEventListener('close', () => dialog.remove());
  dialog.append(h('div', { class: 'dialog-inner' }, h('div', { class: 'dialog-head' }, h('h2', {}, title), button('Close', 'btn btn-quiet', modal.close)), ...build(modal)));
  document.body.append(dialog);
  dialog.showModal();
  return modal;
}
