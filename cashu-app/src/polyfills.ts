import { Buffer } from 'buffer';

const globalObj = globalThis as typeof globalThis & {
  global?: typeof globalThis;
  Buffer?: typeof Buffer;
  process?: { env: Record<string, string> };
};
globalObj.global = globalThis;
globalObj.Buffer = Buffer;
if (!globalObj.process) {
  globalObj.process = { env: {} };
}

if (typeof window !== 'undefined') {
  const globalWindow = window as Window & {
    global?: Window;
    Buffer?: typeof Buffer;
    process?: { env: Record<string, string> };
  };
  globalWindow.global = window;
  globalWindow.Buffer = Buffer;
  globalWindow.process = globalObj.process;
}
