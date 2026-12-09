import { useEffect, useRef, useState, type ComponentProps, type ComponentType } from 'react';
import type { Scanner as QrScanner } from '@yudiel/react-qr-scanner';
import {
  acquireCameraStreamGuard,
  stopAllCameraStreams,
} from '../../services/cameraStreamGuard';

export type LazyQrScannerProps = ComponentProps<typeof QrScanner>;

let cachedScanner: ComponentType<LazyQrScannerProps> | null = null;
let loadPromise: Promise<ComponentType<LazyQrScannerProps>> | null = null;

function loadScanner(): Promise<ComponentType<LazyQrScannerProps>> {
  if (!loadPromise) {
    loadPromise = import('@yudiel/react-qr-scanner').then((mod) => {
      cachedScanner = mod.Scanner;
      return mod.Scanner;
    });
  }
  return loadPromise;
}

export function LazyQrScanner(props: LazyQrScannerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [ScannerComponent, setScannerComponent] =
    useState<ComponentType<LazyQrScannerProps> | null>(() => cachedScanner);

  useEffect(() => {
    const release = acquireCameraStreamGuard();
    const handlePageHide = () => {
      stopAllCameraStreams();
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      release(containerRef.current);
    };
  }, []);

  useEffect(() => {
    if (ScannerComponent) return;
    let active = true;
    loadScanner().then((loaded) => {
      if (active) setScannerComponent(() => loaded);
    });
    return () => {
      active = false;
    };
  }, [ScannerComponent]);

  return (
    <div ref={containerRef} className="w-full h-full">
      {ScannerComponent ? <ScannerComponent {...props} /> : null}
    </div>
  );
}
