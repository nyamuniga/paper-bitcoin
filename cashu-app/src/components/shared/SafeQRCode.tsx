import React from 'react';
import QRCode from 'react-qr-code';
import { AlertCircle, QrCode as QrIcon } from 'lucide-react';
import { StyledQRCode } from './StyledQRCode';
import type { StyledQRCodeLogo } from './StyledQRCode';

export type SafeQRCodeVariant = 'default' | 'styled';

interface SafeQRCodeProps {
  value: string;
  size?: number;
  className?: string;
  fallbackText?: string;
  variant?: SafeQRCodeVariant;
  logo?: StyledQRCodeLogo;
  bgColor?: string;
}

interface SafeQRCodeState {
  hasError: boolean;
  error?: Error;
}

interface SafeQRCodeBoundaryProps {
  value: string;
  children: React.ReactNode;
  fallback?: React.ReactNode;
}

class SafeQRCodeBoundary extends React.Component<SafeQRCodeBoundaryProps, SafeQRCodeState> {
  constructor(props: SafeQRCodeBoundaryProps) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(error: Error): SafeQRCodeState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    console.warn("SafeQRCode caught rendering error:", error, errorInfo);
  }

  componentDidUpdate(previousProps: SafeQRCodeBoundaryProps, previousState: SafeQRCodeState) {
    if (previousState.hasError && previousProps.value !== this.props.value) {
      this.setState({ hasError: false, error: undefined });
    }
  }

  render() {
    if (this.state.hasError) {
      return this.props.fallback || (
        <div className="flex flex-col items-center justify-center p-4 text-center text-on-surface-variant max-w-[200px]">
          <AlertCircle className="w-8 h-8 text-amber-400 mb-2" />
          <p className="text-[12px] font-bold text-on-surface">Data too large for QR</p>
          <p className="text-[10px] text-on-surface-variant/80 mt-1">Please copy the token text below</p>
        </div>
      );
    }
    return this.props.children;
  }
}

export const SafeQRCode: React.FC<SafeQRCodeProps> = ({
  value,
  size = 180,
  className,
  fallbackText = "Use the Copy button below to share this token",
  variant = 'default',
  logo = 'lightning',
  bgColor,
}) => {
  // Keep the existing conservative limit in UTF-8 bytes, not JavaScript string length.
  const byteLength = typeof value === 'string' ? new Blob([value]).size : 0;

  if (!value || byteLength > 2000) {
    return (
      <div
        style={{ width: size, height: size }}
        className={`flex flex-col items-center justify-center p-3 text-center bg-surface-container-lowest/60 rounded-xl border border-outline-variant/30 ${className || ''}`}
      >
        <QrIcon className="w-8 h-8 text-primary/60 mb-2" />
        <p className="text-[12px] font-bold text-on-surface">Data too large for QR</p>
        <p className="text-[10px] text-on-surface-variant/80 mt-1 leading-tight">{fallbackText}</p>
      </div>
    );
  }

  return (
    <SafeQRCodeBoundary
      value={value}
      fallback={
        <div
          style={{ width: size, height: size }}
          className={`flex flex-col items-center justify-center p-3 text-center bg-surface-container-lowest/60 rounded-xl border border-outline-variant/30 ${className || ''}`}
        >
          <AlertCircle className="w-8 h-8 text-amber-400 mb-2" />
          <p className="text-[12px] font-bold text-on-surface">QR Code Unavailable</p>
          <p className="text-[10px] text-on-surface-variant/80 mt-1 leading-tight">{fallbackText}</p>
        </div>
      }
    >
      {variant === 'styled' ? (
        <StyledQRCode value={value} size={size} className={className} logo={logo} bgColor={bgColor} />
      ) : (
        <QRCode value={value} size={size} className={className} />
      )}
    </SafeQRCodeBoundary>
  );
};
