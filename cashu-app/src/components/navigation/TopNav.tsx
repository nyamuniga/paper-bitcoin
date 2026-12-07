import React, { useState, useRef, useLayoutEffect, useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Home, Clock, Settings as SettingsIcon, Landmark } from 'lucide-react';
import { useWalletStore } from '../../store/wallet';

interface NavTabItem {
  path: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
  title: string;
  badge?: boolean;
  match: (pathname: string) => boolean;
}

const BOTTOM_TABS: NavTabItem[] = [
  { path: '/', icon: Home, title: 'Wallet', match: (p) => p === '/' },
  { path: '/history', icon: Clock, title: 'History', badge: true, match: (p) => p === '/history' },
  { path: '/mints', icon: Landmark, title: 'Trusted Mints', match: (p) => p === '/mints' },
  { path: '/settings', icon: SettingsIcon, title: 'Settings', match: (p) => p === '/settings' },
];

export const BOTTOM_NAV_PATHS = new Set(BOTTOM_TABS.map((tab) => tab.path));

export const TopNav = () => {
  const location = useLocation();
  const hasUnreadTxs = useWalletStore((s) => s.hasUnreadTxs);
  const markHistorySeen = useWalletStore((s) => s.markHistorySeen);

  useEffect(() => {
    if (location.pathname === '/history') {
      markHistorySeen();
    }
  }, [location.pathname, markHistorySeen]);

  const bottomNavRef = useRef<HTMLElement | null>(null);
  const bottomTabRefs = useRef<Record<string, HTMLAnchorElement | null>>({});
  const [pillStyle, setPillStyle] = useState({
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    opacity: 0,
  });

  const [isInitialMount, setIsInitialMount] = useState(true);

  const updatePill = () => {
    const activeTab = BOTTOM_TABS.find((t) => t.match(location.pathname));
    if (activeTab && bottomTabRefs.current[activeTab.path] && bottomNavRef.current) {
      const el = bottomTabRefs.current[activeTab.path]!;
      setPillStyle({
        left: el.offsetLeft,
        top: el.offsetTop,
        width: el.offsetWidth,
        height: el.offsetHeight,
        opacity: 1,
      });
    } else {
      setPillStyle((prev) => ({ ...prev, opacity: 0 }));
    }
  };

  useLayoutEffect(() => {
    updatePill();
    const timer = setTimeout(() => {
      setIsInitialMount(false);
    }, 50);
    return () => clearTimeout(timer);
  }, [location.pathname]);

  useEffect(() => {
    const handleResize = () => {
      updatePill();
    };
    const observer = new ResizeObserver(handleResize);
    [bottomNavRef.current, ...Object.values(bottomTabRefs.current)].forEach((element) => {
      if (element) observer.observe(element);
    });
    window.addEventListener('resize', handleResize);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', handleResize);
    };
  }, [location.pathname]);

  const showBottomNav = BOTTOM_NAV_PATHS.has(location.pathname);

  return (
    <>
      <header
        style={{ paddingTop: 'env(safe-area-inset-top)' }}
        className="bg-[#06110c]/95 backdrop-blur-md top-0 left-0 w-full z-50 sticky"
      >
        <div className="flex justify-between items-center w-full px-4 sm:px-6 md:px-8 max-w-[1200px] mx-auto h-16 relative">
          <Link
            to="/"
            className="group hover:opacity-90 active:scale-95 transition-all duration-200 flex items-center gap-3"
            title="BitNotes Home"
          >
            <div className="relative w-11 h-11 flex items-center justify-center flex-shrink-0">
              <div className="absolute inset-0 rounded-full bg-[#f2a93b]/15 blur-md pointer-events-none group-hover:bg-[#f2a93b]/30 transition-all"></div>
              <img
                alt="BitNotes"
                className="w-full h-full object-contain relative z-10 drop-shadow-[0_4px_12px_rgba(0,0,0,0.5)]"
                src="/logo.png"
              />
            </div>
            <span className="font-display-hero text-lg font-bold text-[#f7f4eb] tracking-tight hidden sm:inline">
              BitNotes
            </span>
          </Link>

          {/* Top-Right QR Scan Action */}
          <Link
            to="/scan"
            aria-current={location.pathname === '/scan' ? 'page' : undefined}
            aria-label="Scan QR"
            title="Scan QR"
            className={`flex w-11 h-11 rounded-full items-center justify-center transition-all duration-200 active:scale-95 ${
              location.pathname === '/scan' ? 'text-primary' : 'text-[#8b9e94] hover:text-primary'
            }`}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
              className="w-7 h-7"
              aria-hidden="true"
            >
              {/* Four crisp corner viewfinder brackets */}
              <path
                d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              {/* Three QR finder squares */}
              <rect x="6.5" y="6.5" width="4.25" height="4.25" rx="0.9" stroke="currentColor" strokeWidth="1.65" />
              <rect x="13.25" y="6.5" width="4.25" height="4.25" rx="0.9" stroke="currentColor" strokeWidth="1.65" />
              <rect x="6.5" y="13.25" width="4.25" height="4.25" rx="0.9" stroke="currentColor" strokeWidth="1.65" />
              {/* Bottom-right QR data modules */}
              <rect x="13" y="13" width="2" height="2" rx="0.5" fill="currentColor" />
              <rect x="16" y="13" width="2" height="2" rx="0.5" fill="currentColor" />
              <rect x="13" y="16" width="2" height="2" rx="0.5" fill="currentColor" />
              <rect x="16" y="16" width="2" height="2" rx="0.5" fill="currentColor" />
            </svg>
          </Link>
        </div>
      </header>

      {/* Floating Bottom Navigation with Animated Sliding Indicator Pill */}
      {showBottomNav && (
        <div
          style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}
          className="fixed inset-x-0 bottom-0 z-40 flex justify-center px-4 pointer-events-none"
        >
          <nav
            ref={bottomNavRef}
            aria-label="Primary navigation"
            className="pointer-events-auto w-full max-w-[448px] flex items-center gap-1 bg-[#0c1b14]/95 backdrop-blur-xl border border-[#1e3c2e] rounded-full p-1.5 shadow-[0_18px_40px_-6px_rgba(0,0,0,0.85),0_8px_16px_-4px_rgba(0,0,0,0.6),0_0_0_1px_rgba(255,255,255,0.04)] relative overflow-hidden"
          >
            {/* Sliding Indicator Pill */}
            <div
              className={`absolute top-0 left-0 rounded-full pointer-events-none bg-[#183626] border border-[#2b563e] shadow-sm ${
                isInitialMount
                  ? ''
                  : 'transition-all duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none'
              }`}
              style={{
                transform: `translate3d(${pillStyle.left}px, ${pillStyle.top}px, 0)`,
                width: `${pillStyle.width}px`,
                height: `${pillStyle.height}px`,
                opacity: pillStyle.opacity,
              }}
            >
              <div className="absolute inset-x-3 top-0 h-[1px] bg-gradient-to-r from-transparent via-[#f2a93b]/40 to-transparent rounded-full pointer-events-none" />
            </div>

            {BOTTOM_TABS.map((tab) => {
              const Icon = tab.icon;
              const isActive = tab.match(location.pathname);
              return (
                <Link
                  key={tab.path}
                  to={tab.path}
                  ref={(el) => {
                    bottomTabRefs.current[tab.path] = el;
                  }}
                  aria-current={isActive ? 'page' : undefined}
                  className={`relative z-10 flex-1 h-11 inline-flex items-center justify-center transition-colors duration-200 active:scale-95 rounded-full ${
                    isActive
                      ? 'text-primary'
                      : 'text-[#8b9e94] hover:text-primary hover:bg-[#12261d]/50'
                  }`}
                  title={tab.title}
                  aria-label={tab.title}
                >
                  <span className="relative inline-flex items-center justify-center">
                    <Icon className="w-[21px] h-[21px]" strokeWidth={1.75} />
                    {tab.badge && hasUnreadTxs && (
                      <span className="absolute -top-0.5 -right-1 w-2 h-2 bg-primary rounded-full shadow-[0_0_8px_rgba(242,169,59,0.9)]" />
                    )}
                  </span>
                </Link>
              );
            })}
          </nav>
        </div>
      )}
    </>
  );
};
