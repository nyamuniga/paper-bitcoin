import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createCameraStreamGuard,
  stopVideoElementsInContainer,
} from '../src/services/cameraStreamGuard.ts';

function createFakeStream() {
  let stopped = 0;
  let removed = 0;
  const listeners = new Map();
  const track = {
    readyState: 'live',
    stop() {
      stopped += 1;
      this.readyState = 'ended';
      for (const fn of listeners.get('ended') ?? []) fn();
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };
  const stream = {
    getTracks: () => [track],
    removeTrack() {
      removed += 1;
    },
  };
  return {
    stream,
    getStoppedCount: () => stopped,
    getRemovedCount: () => removed,
  };
}

test('cameraStreamGuard stops all acquired tracks when last scanner unmounts', async () => {
  const s1 = createFakeStream();
  const mediaDevices = {
    getUserMedia: async () => s1.stream,
  };
  const guard = createCameraStreamGuard(() => mediaDevices);

  const release = guard.acquire();
  assert.equal(guard.getActiveScannerCount(), 1);
  await mediaDevices.getUserMedia({ video: true });
  assert.equal(guard.getTrackedStreamCount(), 1);
  assert.equal(s1.getStoppedCount(), 0);

  release();
  assert.equal(guard.getActiveScannerCount(), 0);
  assert.equal(guard.getTrackedStreamCount(), 0);
  assert.equal(s1.getStoppedCount(), 1);
  assert.equal(s1.getRemovedCount(), 1);
});

test('cameraStreamGuard stops late-resolving getUserMedia streams after unmount', async () => {
  const s1 = createFakeStream();
  let resolveMedia;
  const mediaDevices = {
    getUserMedia: () =>
      new Promise((resolve) => {
        resolveMedia = () => resolve(s1.stream);
      }),
  };
  const guard = createCameraStreamGuard(() => mediaDevices);

  const release = guard.acquire();
  const pending = mediaDevices.getUserMedia({ video: true });
  // Scanner unmounts before getUserMedia resolves
  release();
  assert.equal(guard.getActiveScannerCount(), 0);

  resolveMedia();
  await pending;

  assert.equal(s1.getStoppedCount(), 1);
  assert.equal(guard.getTrackedStreamCount(), 0);
});

test('cameraStreamGuard stops both StrictMode mount-1 leaked stream and mount-2 stream on close', async () => {
  const s1 = createFakeStream();
  const s2 = createFakeStream();
  let call = 0;
  const mediaDevices = {
    getUserMedia: async () => (++call === 1 ? s1.stream : s2.stream),
  };
  const guard = createCameraStreamGuard(() => mediaDevices);

  // StrictMode mount 1 -> unmount 1 -> mount 2
  const release1 = guard.acquire();
  release1();
  const release2 = guard.acquire();

  // Both mount 1's leaked startCamera and mount 2's startCamera acquire streams
  await mediaDevices.getUserMedia({ video: true });
  await mediaDevices.getUserMedia({ video: true });
  assert.equal(guard.getTrackedStreamCount(), 2);

  release2();
  assert.equal(s1.getStoppedCount(), 1);
  assert.equal(s2.getStoppedCount(), 1);
  assert.equal(guard.getTrackedStreamCount(), 0);
});

test('stopVideoElementsInContainer stops and detaches video srcObject streams', () => {
  const s1 = createFakeStream();
  let paused = false;
  let loaded = false;
  let removedAttr = null;
  const fakeVideo = {
    srcObject: s1.stream,
    pause() {
      paused = true;
    },
    removeAttribute(name) {
      removedAttr = name;
    },
    load() {
      loaded = true;
    },
  };
  const fakeContainer = {
    querySelectorAll: (sel) => (sel === 'video' ? [fakeVideo] : []),
  };

  stopVideoElementsInContainer(fakeContainer);

  assert.equal(s1.getStoppedCount(), 1);
  assert.equal(fakeVideo.srcObject, null);
  assert.equal(paused, true);
  assert.equal(removedAttr, 'src');
  assert.equal(loaded, true);
});
