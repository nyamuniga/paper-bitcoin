import { invoke } from '@tauri-apps/api/core';
import { writeClipboardText } from './clipboard';

export interface SharePayload {
  title?: string;
  text?: string;
  url?: string;
}

export type ShareOutcome = 'shared' | 'copied' | 'cancelled';

function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  );
}

/**
 * Shares plain text or a link across Android (native Intent.ACTION_SEND sheet via Tauri),
 * browsers/iOS supporting Web Share API, and desktop/fallback clipboard copy.
 */
export async function shareContent(payload: SharePayload): Promise<ShareOutcome> {
  const nativeText = payload.url
    ? payload.text
      ? `${payload.text}\n${payload.url}`
      : payload.url
    : (payload.text ?? '');

  if (!nativeText.trim()) {
    throw new Error('Nothing to share');
  }

  // 1. Native Android Share Sheet via Tauri mobile plugin
  if (isTauriRuntime()) {
    try {
      const handled = await invoke<boolean>('share_text', {
        text: nativeText,
        title: payload.title ?? null,
      });
      if (handled) {
        return 'shared';
      }
    } catch {
      // Fall through to Web Share / clipboard fallback.
    }
  }

  // 2. Web Share API (Safari / iOS / modern mobile browsers)
  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({
        title: payload.title,
        text: payload.text,
        url: payload.url,
      });
      return 'shared';
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return 'cancelled';
      }
    }
  }

  // 3. Clipboard fallback (desktop / unsupported WebViews)
  const fallbackCopy = payload.url ?? payload.text ?? nativeText;
  const copied = await writeClipboardText(fallbackCopy);
  if (!copied) {
    throw new Error('Unable to copy to clipboard');
  }
  return 'copied';
}
