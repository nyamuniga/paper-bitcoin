import React, { useId } from 'react';
import { ChevronRight, X } from 'lucide-react';
import { BottomSheet } from '../shared/BottomSheet';

export interface ActionOption {
  icon: React.ReactNode;
  label: string;
  description?: string;
  onClick: () => void;
  colorClass?: string;
}

interface ActionMenuModalProps {
  title: string;
  subtitle?: string;
  options: ActionOption[];
  onClose: () => void;
}

export const ActionMenuModal: React.FC<ActionMenuModalProps> = ({ title, subtitle, options, onClose }) => {
  const titleId = useId();

  return (
    <BottomSheet
      aria-labelledby={titleId}
      onClose={onClose}
      backdropClassName="p-0 sm:p-4 bg-background/80 backdrop-blur-sm"
      className="bg-surface-container-high/95 backdrop-blur-xl rounded-t-[28px] sm:rounded-2xl w-full max-w-[480px] max-h-none border-t border-x sm:border border-[#142d20] shadow-[0_16px_48px_-8px_rgba(0,0,0,0.6)] overflow-hidden flex flex-col relative pb-8 sm:pb-4"
    >
      {({ dragHandleProps, closeButtonProps, close }) => <>
        <div className="absolute inset-0 texture-overlay opacity-20 pointer-events-none"></div>
        
        {/* Drag Handle */}
        <div 
          {...dragHandleProps}
          className="w-full flex justify-center pt-3 pb-1 relative z-10 cursor-grab active:cursor-grabbing sm:hidden"
        >
          <div className="w-12 h-1.5 bg-white/25 rounded-full transition-colors"></div>
        </div>
        
        {/* Header */}
        <div 
          {...dragHandleProps}
          className="flex justify-between items-start gap-4 px-6 py-4 relative z-10 border-b border-[rgba(247,244,235,0.04)] cursor-grab active:cursor-grabbing"
        >
          <div className="min-w-0">
            <h2 id={titleId} className="font-display-hero text-headline-sm font-semibold text-on-surface">{title}</h2>
            {subtitle && (
              <p className="text-xs text-on-surface-variant mt-1">{subtitle}</p>
            )}
          </div>
          <button 
            {...closeButtonProps}
            aria-label={`Close ${title} menu`}
            className="w-8 h-8 flex items-center justify-center rounded-full bg-surface-container text-on-surface-variant hover:text-on-surface hover:bg-surface-bright transition-colors border border-outline-variant/30 shrink-0"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        {/* Options */}
        <div className="p-4 flex flex-col gap-2.5 relative z-10">
          {options.map((opt, i) => (
            <button
              type="button"
              key={i}
              onClick={() => { opt.onClick(); close(); }}
              className="flex items-center gap-4 p-3.5 bg-surface-container/50 hover:bg-surface-container rounded-2xl border border-outline-variant hover:border-primary/40 text-left w-full group transition-all duration-200 active:scale-[0.98]"
            >
              <div className="w-12 h-12 rounded-full flex items-center justify-center bg-[#0e2e20] text-primary border border-primary/30 group-hover:scale-105 group-hover:border-primary/60 transition-all duration-200 flex-shrink-0 shadow-sm">
                {opt.icon}
              </div>
              <div className="flex flex-col min-w-0 flex-1">
                <span className="font-display-hero text-[15px] text-on-surface font-semibold tracking-tight">{opt.label}</span>
                {opt.description && (
                  <span className="text-xs text-on-surface-variant leading-snug mt-0.5">{opt.description}</span>
                )}
              </div>
              <ChevronRight size={18} aria-hidden="true" className="text-on-surface-variant/60 group-hover:text-primary group-hover:translate-x-0.5 transition-all shrink-0" />
            </button>
          ))}
        </div>
      </>}
    </BottomSheet>
  );
};

