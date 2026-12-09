import React, { useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

const ROUTE_RANKS: Record<string, number> = {
  '/': 0,
  '/convert': 0.5,
  '/top-up': 0.5,
  '/cash-out': 0.5,
  '/send-bitcoin': 0.5,
  '/receive-bitcoin': 0.5,
  '/issue': 1,
  '/scan': 2,
  '/mints': 3,
  '/discover': 3.5,
  '/history': 4,
  '/settings': 5,
};

type TransitionDirection = 'none' | 'forward' | 'backward' | 'lift';

interface PageTransitionProps {
  children: React.ReactNode;
}

export const PageTransition: React.FC<PageTransitionProps> = ({ children }) => {
  const location = useLocation();
  const navigationType = useNavigationType();
  const prevPathRef = useRef<string | null>(null);
  const directionRef = useRef<TransitionDirection>('none');

  // Compute direction synchronously only when pathname actually changes so the
  // newly keyed wrapper mounts with its final animation class on Frame 1 (no
  // unstyled flash and no post-effect class swap that restarts the animation).
  if (prevPathRef.current !== location.pathname) {
    if (prevPathRef.current === null) {
      directionRef.current = 'none';
    } else {
      const prevRank = ROUTE_RANKS[prevPathRef.current];
      const currentRank = ROUTE_RANKS[location.pathname];

      if (navigationType === 'POP') {
        directionRef.current = 'backward';
      } else if (prevRank !== undefined && currentRank !== undefined) {
        if (currentRank > prevRank) {
          directionRef.current = 'forward';
        } else if (currentRank < prevRank) {
          directionRef.current = 'backward';
        } else {
          directionRef.current = 'lift';
        }
      } else {
        directionRef.current = 'lift';
      }
    }
    prevPathRef.current = location.pathname;
  }

  const animationClass =
    directionRef.current === 'forward'
      ? 'animate-page-forward'
      : directionRef.current === 'backward'
      ? 'animate-page-backward'
      : directionRef.current === 'lift'
      ? 'animate-page-lift'
      : '';

  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [location.pathname]);

  return (
    <div
      key={location.pathname}
      className={`w-full min-h-0 flex-1 flex flex-col ${animationClass}`}
    >
      {children}
    </div>
  );
};
