/**
 * Enables light-dismiss on a native <dialog closedby="any"> with mandatory JS fallback
 * for browsers without HTMLDialogElement.prototype.closedBy support (e.g., Safari).
 */
export function attachLightDismissFallback(dialog: HTMLDialogElement): void {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const isInside =
      rect.top <= event.clientY &&
      event.clientY <= rect.top + rect.height &&
      rect.left <= event.clientX &&
      event.clientX <= rect.left + rect.width;
    if (!isInside) {
      dialog.close('cancel');
    }
  });
}

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

/**
 * Accessible native modal confirmation dialog using <dialog closedby="any">.
 */
export function showConfirmDialog(options: ConfirmOptions): Promise<boolean> {
  const dialog = document.getElementById('confirmDialog') as HTMLDialogElement | null;
  if (!dialog) {
    return Promise.resolve(window.confirm(`${options.title}\n\n${options.message}`));
  }

  const titleEl = dialog.querySelector('#confirmDialogTitle') as HTMLElement;
  const msgEl = dialog.querySelector('#confirmDialogMessage') as HTMLElement;
  const confirmBtn = dialog.querySelector('#confirmDialogAccept') as HTMLButtonElement;
  const cancelBtn = dialog.querySelector('#confirmDialogCancel') as HTMLButtonElement;

  titleEl.textContent = options.title;
  msgEl.textContent = options.message;
  confirmBtn.textContent = options.confirmLabel ?? 'Confirm';
  cancelBtn.textContent = options.cancelLabel ?? 'Cancel';
  confirmBtn.className = options.danger ? 'btn btn-danger' : 'btn btn-primary';

  return new Promise((resolve) => {
    const onClose = () => {
      dialog.removeEventListener('close', onClose);
      resolve(dialog.returnValue === 'confirm');
    };
    dialog.addEventListener('close', onClose);
    dialog.showModal();
  });
}

let toastTimer: number | null = null;

/**
 * Non-intrusive accessible toast notification backed by a live region.
 */
export function showToast(message: string, variant: 'info' | 'success' | 'error' = 'info'): void {
  const container = document.getElementById('toastHost');
  const liveRegion = document.getElementById('srAnnouncer');
  if (liveRegion) {
    liveRegion.textContent = message;
  }
  if (!container) return;

  container.textContent = '';
  const toast = document.createElement('div');
  toast.className = `toast toast-${variant}`;

  const text = document.createElement('span');
  text.textContent = message;
  toast.appendChild(text);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close';
  closeBtn.setAttribute('aria-label', 'Dismiss notification');
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', () => {
    toast.remove();
  });
  toast.appendChild(closeBtn);

  container.appendChild(toast);

  if (toastTimer !== null) {
    clearTimeout(toastTimer);
  }
  toastTimer = window.setTimeout(() => {
    if (!toast.contains(document.activeElement)) {
      toast.remove();
    }
  }, 3600);
}
