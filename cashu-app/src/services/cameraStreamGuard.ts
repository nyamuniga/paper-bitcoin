/**
 * Deterministic MediaStream lifecycle guard for QR camera scanners.
 *
 * `@yudiel/react-qr-scanner` can leak live `MediaStream` tracks when:
 *  1. React StrictMode double-mounts a scanner and the first mount's async
 *     `onCameraChange()` invokes `startCamera()` after unmount, or
 *  2. `videoEl.play()` rejects with `AbortError` during fast unmount before
 *     the library records `currentStream.current`.
 *
 * Wrapping `navigator.mediaDevices.getUserMedia` while any scanner is mounted
 * guarantees every acquired track is stopped as soon as the last scanner
 * unmounts — including streams whose `getUserMedia()` resolves *after* unmount.
 */

export interface MediaTrackLike {
  stop: () => void;
  readyState?: string;
  addEventListener?: (type: string, listener: () => void) => void;
}

export interface MediaStreamLike {
  getTracks: () => MediaTrackLike[];
  removeTrack?: (track: MediaTrackLike) => void;
}

export interface MediaDevicesLike {
  getUserMedia: (constraints?: MediaStreamConstraints) => Promise<MediaStreamLike>;
}

export function stopMediaStream(stream: MediaStreamLike | null | undefined): void {
  if (!stream || typeof stream.getTracks !== 'function') return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore already-stopped tracks
    }
    try {
      stream.removeTrack?.(track);
    } catch {
      // ignore if track was already detached
    }
  }
}

function isMediaStreamLike(value: unknown): value is MediaStreamLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'getTracks' in value &&
    typeof (value as { getTracks?: unknown }).getTracks === 'function'
  );
}

export function stopVideoElementsInContainer(container: ParentNode | null | undefined): void {
  if (!container || typeof container.querySelectorAll !== 'function') return;
  const videos = container.querySelectorAll('video');
  videos.forEach((video) => {
    const srcObject = video.srcObject;
    if (isMediaStreamLike(srcObject)) {
      stopMediaStream(srcObject);
    }
    try {
      video.pause();
    } catch {
      // ignore pause errors on detached elements
    }
    video.srcObject = null;
    video.removeAttribute('src');
    try {
      video.load();
    } catch {
      // ignore load errors in non-DOM test environments
    }
  });
}

export interface CameraStreamGuardController {
  acquire: () => (container?: ParentNode | null) => void;
  stopAll: () => void;
  getActiveScannerCount: () => number;
  getTrackedStreamCount: () => number;
}

export function createCameraStreamGuard(
  getMediaDevices: () => MediaDevicesLike | undefined,
): CameraStreamGuardController {
  let activeScannerCount = 0;
  const trackedStreams = new Set<MediaStreamLike>();
  let wrappedDevices: MediaDevicesLike | null = null;

  const stopAll = () => {
    for (const stream of Array.from(trackedStreams)) {
      stopMediaStream(stream);
      trackedStreams.delete(stream);
    }
  };

  const ensureWrapped = () => {
    const mediaDevices = getMediaDevices();
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') return;
    if (wrappedDevices === mediaDevices) return;

    const boundOriginal = mediaDevices.getUserMedia.bind(mediaDevices);
    wrappedDevices = mediaDevices;

    mediaDevices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
      const stream = await boundOriginal(constraints);
      if (activeScannerCount <= 0) {
        stopMediaStream(stream);
        return stream;
      }

      trackedStreams.add(stream);
      for (const track of stream.getTracks()) {
        track.addEventListener?.('ended', () => {
          const hasLiveTrack = stream
            .getTracks()
            .some((t) => t.readyState !== 'ended');
          if (!hasLiveTrack) {
            trackedStreams.delete(stream);
          }
        });
      }
      return stream;
    };
  };

  const acquire = () => {
    ensureWrapped();
    activeScannerCount += 1;
    let released = false;

    return (container?: ParentNode | null) => {
      if (released) return;
      released = true;
      stopVideoElementsInContainer(container);
      activeScannerCount = Math.max(0, activeScannerCount - 1);
      if (activeScannerCount === 0) {
        stopAll();
      }
    };
  };

  return {
    acquire,
    stopAll,
    getActiveScannerCount: () => activeScannerCount,
    getTrackedStreamCount: () => trackedStreams.size,
  };
}

const defaultGuard = createCameraStreamGuard(() =>
  typeof navigator !== 'undefined'
    ? (navigator.mediaDevices as unknown as MediaDevicesLike | undefined)
    : undefined,
);

export function acquireCameraStreamGuard(): (container?: ParentNode | null) => void {
  return defaultGuard.acquire();
}

export function stopAllCameraStreams(): void {
  defaultGuard.stopAll();
}
