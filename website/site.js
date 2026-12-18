document.addEventListener("DOMContentLoaded", () => {
  // ── Scroll-driven expanding navbar background ──
  const animatedHeader = document.querySelector("header");
  const animatedCapsule = animatedHeader?.querySelector(".nav-capsule");
  
  if (animatedHeader && animatedCapsule) {
      animatedHeader.querySelector(".nav-expanding-bg")?.remove();
  
      const expandingBg = document.createElement("div");
      expandingBg.className = "nav-expanding-bg";
      expandingBg.setAttribute("aria-hidden", "true");
      animatedHeader.prepend(expandingBg);
  
      const expansionDistance = 180;
      const motionPreference = window.matchMedia(
          "(prefers-reduced-motion: reduce)"
      );
  
      let geometry = null;
      let animationFrame = null;
  
      function measureNavbar() {
          const headerBounds = animatedHeader.getBoundingClientRect();
          const capsuleBounds = animatedCapsule.getBoundingClientRect();
  
          geometry = {
              x: capsuleBounds.left - headerBounds.left,
              y: capsuleBounds.top - headerBounds.top,
              width: capsuleBounds.width,
              height: capsuleBounds.height,
              fullWidth: headerBounds.width,
              fullHeight: headerBounds.height,
              visible:
                  animatedCapsule.getClientRects().length > 0 &&
                  capsuleBounds.width > 0
          };
      }
  
      function drawNavbar() {
          animationFrame = null;
  
          if (!geometry) measureNavbar();
  
          const scrollPosition = Math.max(0, window.scrollY);
          let progress = Math.min(
              scrollPosition / expansionDistance,
              1
          );
  
          if (motionPreference.matches) {
              progress = scrollPosition > 0 ? 1 : 0;
          }
  
          const g = geometry;
          const interpolate = (from, to) =>
              from + (to - from) * progress;
  
          // Mobile: show a full background after scrolling.
          if (!g.visible) {
              Object.assign(expandingBg.style, {
                  left: "0px",
                  top: "0px",
                  width: `${g.fullWidth}px`,
                  height: `${g.fullHeight}px`,
                  borderRadius: "0px",
                  opacity: String(progress)
              });
          } else {
              Object.assign(expandingBg.style, {
                  left: `${interpolate(g.x, 0)}px`,
                  top: `${interpolate(g.y, 0)}px`,
                  width: `${interpolate(g.width, g.fullWidth)}px`,
                  height: `${interpolate(g.height, g.fullHeight)}px`,
                  borderRadius: `${interpolate(g.height / 2, 0)}px`,
                  opacity: "1"
              });
          }
  
          expandingBg.style.boxShadow = `
              0 ${2 + progress * 6}px
              ${12 + progress * 12}px
              rgba(12, 29, 20, ${0.04 + progress * 0.04})
          `;
      }
  
      function queueNavbarDraw() {
          if (animationFrame === null) {
              animationFrame = requestAnimationFrame(drawNavbar);
          }
      }
  
      function refreshNavbar() {
          measureNavbar();
          queueNavbarDraw();
      }
  
      window.addEventListener("scroll", queueNavbarDraw, {
          passive: true
      });
  
      window.addEventListener("resize", refreshNavbar);
      window.addEventListener("pageshow", refreshNavbar);
      motionPreference.addEventListener("change", queueNavbarDraw);
  
      const navbarResizeObserver = new ResizeObserver(refreshNavbar);
      navbarResizeObserver.observe(animatedHeader);
      navbarResizeObserver.observe(animatedCapsule);
  
      if (document.fonts) {
          document.fonts.ready.then(refreshNavbar);
      }
  
      measureNavbar();
      drawNavbar();
  }
    if (window.ENV) {
        const apkLink = window.ENV.APK_LINK;
        const macLink = window.ENV.MAC_LINK;
        const zapstoreLink = window.ENV.ZAPSTORE_LINK;

        if (apkLink) {
            const downloadLinks = document.querySelectorAll('#download-link, #cta-download-link, #modal-apk-link');
            downloadLinks.forEach(el => el.href = apkLink);
        }
        if (macLink) {
            const macDownloadLinks = document.querySelectorAll('#mac-download-link, #cta-mac-download-link, #modal-mac-link');
            macDownloadLinks.forEach(el => el.href = macLink);
        }
        if (zapstoreLink) {
            const zapstoreLinks = document.querySelectorAll('#modal-zapstore-link');
            zapstoreLinks.forEach(el => el.href = zapstoreLink);
        }

        if (apkLink) {
            const versionMatch = apkLink.match(/(v\d+\.\d+\.\d+)/);
            if (versionMatch && versionMatch[1]) {
                const version = versionMatch[1];
                const versionEl = document.getElementById('version-text');
                if (versionEl) versionEl.innerText = version;
                const mobileVersionEl = document.getElementById('mobile-version-text');
                if (mobileVersionEl) mobileVersionEl.innerText = version;
                const modalVersionEl = document.getElementById('modal-version-text');
                if (modalVersionEl) modalVersionEl.innerText = version;

                const allDownloadLinks = document.querySelectorAll(
                    '#download-link, #cta-download-link, #mac-download-link, #cta-mac-download-link, #modal-apk-link, #modal-mac-link, #modal-zapstore-link'
                );
                allDownloadLinks.forEach(el => {
                    el.dataset.umamiEventVersion = version;
                });
            }
        }
    }

    // ── Download Options Modal ──
    const downloadModal = document.getElementById('download-modal');
    let lastModalTrigger = null;

    function openDownloadModal(trigger) {
        if (!downloadModal) return;
        lastModalTrigger = trigger || document.activeElement;
        closeMobileMenu();
        downloadModal.hidden = false;
        requestAnimationFrame(() => {
            downloadModal.classList.add('is-open');
        });
        document.body.style.overflow = 'hidden';
        const firstOption = downloadModal.querySelector('.download-option-card');
        if (firstOption) firstOption.focus();
    }

    function closeDownloadModal() {
        if (!downloadModal || downloadModal.hidden) return;
        downloadModal.classList.remove('is-open');
        document.body.style.overflow = '';
        setTimeout(() => {
            if (!downloadModal.classList.contains('is-open')) {
                downloadModal.hidden = true;
            }
        }, 180);
        if (lastModalTrigger && typeof lastModalTrigger.focus === 'function') {
            lastModalTrigger.focus();
        }
    }

    document.querySelectorAll('[data-open-download-modal]').forEach(trigger => {
        trigger.addEventListener('click', (e) => {
            e.preventDefault();
            openDownloadModal(trigger);
        });
    });

    document.querySelectorAll('[data-close-download-modal]').forEach(el => {
        el.addEventListener('click', closeDownloadModal);
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && downloadModal && !downloadModal.hidden) {
            closeDownloadModal();
        }
    });

    // ── Navigation Interactivity & Active State Toggling ──
    const navItems = document.querySelectorAll('.nav-capsule .nav-item');
    const internalNavLinks = Array.from(navItems).filter(item => {
        const href = item.getAttribute('href');
        return href && (href.startsWith('#') || href === '#');
    });

    let isProgrammaticScroll = false;
    let scrollTimer = null;

    function setActiveNav(targetHref) {
        internalNavLinks.forEach(item => {
            const href = item.getAttribute('href');
            const isMatch = href === targetHref ||
                (targetHref === '#home' && (href === '#' || href === '#home')) ||
                (targetHref === '#' && (href === '#' || href === '#home'));

            if (isMatch) {
                item.classList.add('active');
            } else {
                item.classList.remove('active');
            }
        });

        // Also sync mobile menu links
        document.querySelectorAll('.mobile-nav-item').forEach(mItem => {
            const href = mItem.getAttribute('href');
            const isMatch = href === targetHref ||
                (targetHref === '#home' && (href === '#' || href === '#home')) ||
                (targetHref === '#' && (href === '#' || href === '#home'));
            if (isMatch) {
                mItem.classList.add('active');
            } else if (!mItem.getAttribute('target')) {
                mItem.classList.remove('active');
            }
        });
    }

    internalNavLinks.forEach(link => {
        link.addEventListener('click', (e) => {
            const href = link.getAttribute('href');
            e.preventDefault();

            // Immediately change active color on click
            setActiveNav(href);

            isProgrammaticScroll = true;
            clearTimeout(scrollTimer);

            if (href === '#' || href === '#home') {
                window.scrollTo({ top: 0, behavior: 'smooth' });
                if (history.pushState) history.pushState(null, null, ' ');
            } else {
                const targetSection = document.querySelector(href);
                if (targetSection) {
                    targetSection.scrollIntoView({ behavior: 'smooth' });
                    if (history.pushState) history.pushState(null, null, href);
                }
            }

            scrollTimer = setTimeout(() => {
                isProgrammaticScroll = false;
            }, 800);
        });
    });

    // ── Mobile Menu Drawer Handlers ──
    const mobileMenuToggle = document.getElementById('mobile-menu-toggle');
    const mobileMenuClose = document.getElementById('mobile-menu-close');
    const mobileMenuOverlay = document.getElementById('mobile-menu-overlay');
    const mobileMenuDrawer = document.getElementById('mobile-menu-drawer');
    const mobileNavLinks = document.querySelectorAll('.mobile-nav-item, .mobile-cta-btn');

    function openMobileMenu() {
        if (mobileMenuDrawer && mobileMenuOverlay) {
            mobileMenuDrawer.classList.add('active');
            mobileMenuDrawer.setAttribute('aria-hidden', 'false');
            mobileMenuOverlay.classList.add('active');
            document.body.style.overflow = 'hidden';
        }
    }

    function closeMobileMenu() {
        if (mobileMenuDrawer && mobileMenuOverlay) {
            mobileMenuDrawer.classList.remove('active');
            mobileMenuDrawer.setAttribute('aria-hidden', 'true');
            mobileMenuOverlay.classList.remove('active');
            document.body.style.overflow = '';
        }
    }

    if (mobileMenuToggle) {
        mobileMenuToggle.addEventListener('click', openMobileMenu);
    }

    if (mobileMenuClose) {
        mobileMenuClose.addEventListener('click', closeMobileMenu);
    }

    if (mobileMenuOverlay) {
        mobileMenuOverlay.addEventListener('click', closeMobileMenu);
    }

    mobileNavLinks.forEach(link => {
        link.addEventListener('click', (e) => {
            const href = link.getAttribute('href');
            if (href && (href.startsWith('#') || href === '#')) {
                e.preventDefault();
                closeMobileMenu();

                setActiveNav(href);

                setTimeout(() => {
                    if (href === '#' || href === '#home') {
                        window.scrollTo({ top: 0, behavior: 'smooth' });
                    } else {
                        const target = document.querySelector(href);
                        if (target) target.scrollIntoView({ behavior: 'smooth' });
                    }
                }, 220);
            }
        });
    });

    // Sync mobile version text
    if (window.ENV && window.ENV.APK_LINK) {
        const mobileVersionEl = document.getElementById('mobile-version-text');
        const vm = window.ENV.APK_LINK.match(/(v\d+\.\d+\.\d+)/);
        if (mobileVersionEl && vm && vm[1]) {
            mobileVersionEl.innerText = vm[1];
        }
    }

    // Brand Logo click -> smooth scroll to top & activate Home
    const brandLogo = document.querySelector('.brand');
    if (brandLogo) {
        brandLogo.addEventListener('click', (e) => {
            e.preventDefault();
            setActiveNav('#home');
            window.scrollTo({ top: 0, behavior: 'smooth' });
            if (history.pushState) history.pushState(null, null, ' ');
        });
    }

    // Hero scroll prompt ("SCROLL ↓") -> activate About and smooth scroll
    const scrollPrompt = document.querySelector('.hero-scroll-prompt');
    if (scrollPrompt) {
        scrollPrompt.addEventListener('click', (e) => {
            e.preventDefault();
            setActiveNav('#about');
            const aboutSec = document.getElementById('about');
            if (aboutSec) aboutSec.scrollIntoView({ behavior: 'smooth' });
        });
    }

    // Scroll Spy to keep active nav button in sync during manual scroll
    const sections = [
        { id: 'home', href: '#home' },
        { id: 'about', href: '#about' },
        { id: 'features', href: '#features' },
      { id: 'how-it-works', href: '#how-it-works' },
        { id: 'protocols', href: '#protocols' }
    ];

    window.addEventListener('scroll', () => {
        if (isProgrammaticScroll) return;

        const threshold = 160;
        let activeSectionHref = '#home';

        if ((window.innerHeight + window.scrollY) >= (document.documentElement.scrollHeight - 80)) {
            activeSectionHref = sections[sections.length - 1].href;
        } else {
            for (const sec of sections) {
                const el = document.getElementById(sec.id);
                if (el) {
                    const rect = el.getBoundingClientRect();
                    if (rect.top <= threshold) {
                        activeSectionHref = sec.href;
                    }
                }
            }
        }

        setActiveNav(activeSectionHref);
    }, { passive: true });

    // ── How It Works: Multi-Mint & Redemption Interactive Animation ──
    const howSection = document.getElementById('how-it-works');
    if (howSection) {
        const PHASE_DURATION_MS = 4200;
        const STAGE_CAPTIONS = {
            issuing: [
                'Step 1 of 3 · Single Lightning payment',
                'Step 2 of 3 · Hub-and-Spoke split across 3 mints',
                'Step 3 of 3 · Dual-QR note sealed for offline use'
            ],
            redeeming: [
                'Step 1 of 3 · Offline DLEQ authenticity check',
                'Step 2 of 3 · Peel seal & check all 3 mints',
                'Step 3 of 3 · Parallel payout & change returned'
            ]
        };

        const modeTabs = Array.from(howSection.querySelectorAll('[data-how-tab]'));
        const panels = new Map(
            Array.from(howSection.querySelectorAll('[data-how-panel]')).map(panel => [
                panel.dataset.howPanel,
                panel
            ])
        );
        const switchCtas = Array.from(howSection.querySelectorAll('[data-how-switch]'));
        const reduceMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

        let activeMode = 'issuing';
        let activePhase = 1;
        let userPaused = reduceMotionQuery.matches;
        let isInViewport = true;
        let phaseTimer = null;

        function shouldRun() {
            return !userPaused && isInViewport && !document.hidden && !reduceMotionQuery.matches;
        }

        function syncPlayControls() {
            const running = shouldRun();
            panels.forEach(panel => {
                panel.classList.toggle('is-paused', !running);
                const btn = panel.querySelector('[data-how-toggle]');
                if (!btn) return;
                const label = btn.querySelector('.how-play-label');
                const pausedState = userPaused || reduceMotionQuery.matches;
                btn.setAttribute('aria-pressed', String(pausedState));
                btn.setAttribute('aria-label', pausedState ? 'Play animation' : 'Pause animation');
                if (label) {
                    label.textContent = pausedState ? 'Play' : 'Pause';
                }
            });
        }

        function clearPhaseTimer() {
            if (phaseTimer !== null) {
                clearTimeout(phaseTimer);
                phaseTimer = null;
            }
        }

        function restartStepBar(panel, phase) {
            const activeStep = panel.querySelector(`[data-how-step="${phase}"]`);
            const bar = activeStep?.querySelector('.how-step-progress span');
            if (!bar) return;
            bar.style.animation = 'none';
            void bar.offsetWidth;
            bar.style.animation = '';
        }

        function setPhase(mode, phase, { resetTimer = true } = {}) {
            const panel = panels.get(mode);
            if (!panel) return;
            activePhase = phase;
            panel.dataset.phase = String(phase);

            const caption = panel.querySelector('[data-stage-caption]');
            const modeCaptions = STAGE_CAPTIONS[mode];
            if (caption && modeCaptions && modeCaptions[phase - 1]) {
                caption.textContent = modeCaptions[phase - 1];
            }

            const steps = panel.querySelectorAll('[data-how-step]');
            steps.forEach(stepBtn => {
                const isCurrent = Number(stepBtn.dataset.howStep) === phase;
                stepBtn.classList.toggle('is-active', isCurrent);
                if (isCurrent) {
                    stepBtn.setAttribute('aria-current', 'step');
                } else {
                    stepBtn.removeAttribute('aria-current');
                }
            });

            restartStepBar(panel, phase);
            if (resetTimer) {
                scheduleNextPhase();
            }
        }

        function scheduleNextPhase() {
            clearPhaseTimer();
            syncPlayControls();
            if (!shouldRun()) return;
            phaseTimer = setTimeout(() => {
                const nextPhase = activePhase >= 3 ? 1 : activePhase + 1;
                setPhase(activeMode, nextPhase, { resetTimer: true });
            }, PHASE_DURATION_MS);
        }

        function setMode(nextMode, { focusTab = false } = {}) {
            if (!panels.has(nextMode)) return;
            activeMode = nextMode;

            modeTabs.forEach(tab => {
                const isSelected = tab.dataset.howTab === nextMode;
                tab.classList.toggle('is-active', isSelected);
                tab.setAttribute('aria-selected', String(isSelected));
                tab.tabIndex = isSelected ? 0 : -1;
                if (isSelected && focusTab) {
                    tab.focus();
                }
            });

            panels.forEach((panel, key) => {
                const isSelected = key === nextMode;
                panel.classList.toggle('is-active', isSelected);
                panel.hidden = !isSelected;
            });

            setPhase(nextMode, 1, { resetTimer: true });
        }

        modeTabs.forEach((tab, index) => {
            tab.addEventListener('click', () => {
                setMode(tab.dataset.howTab);
            });

            tab.addEventListener('keydown', (e) => {
                if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') {
                    return;
                }
                e.preventDefault();
                let targetIndex = index;
                if (e.key === 'ArrowRight') targetIndex = (index + 1) % modeTabs.length;
                if (e.key === 'ArrowLeft') targetIndex = (index - 1 + modeTabs.length) % modeTabs.length;
                if (e.key === 'Home') targetIndex = 0;
                if (e.key === 'End') targetIndex = modeTabs.length - 1;
                setMode(modeTabs[targetIndex].dataset.howTab, { focusTab: true });
            });
        });

        panels.forEach((panel, mode) => {
            panel.querySelectorAll('[data-how-step]').forEach(stepBtn => {
                stepBtn.addEventListener('click', () => {
                    const stepNum = Number(stepBtn.dataset.howStep);
                    if (stepNum >= 1 && stepNum <= 3) {
                        setPhase(mode, stepNum, { resetTimer: true });
                    }
                });
            });

            const toggleBtn = panel.querySelector('[data-how-toggle]');
            if (toggleBtn) {
                toggleBtn.addEventListener('click', () => {
                    if (reduceMotionQuery.matches) {
                        const nextPhase = activePhase >= 3 ? 1 : activePhase + 1;
                        setPhase(activeMode, nextPhase, { resetTimer: false });
                        return;
                    }
                    userPaused = !userPaused;
                    if (!userPaused) {
                        restartStepBar(panel, activePhase);
                    }
                    scheduleNextPhase();
                });
            }
        });

        switchCtas.forEach(cta => {
            cta.addEventListener('click', () => {
                setMode(cta.dataset.howSwitch);
            });
        });

        if ('IntersectionObserver' in window) {
            const visibilityObserver = new IntersectionObserver(
                (entries) => {
                    const entry = entries[0];
                    const nowVisible = Boolean(entry && entry.isIntersecting);
                    if (nowVisible === isInViewport) return;
                    isInViewport = nowVisible;
                    if (isInViewport) {
                        const panel = panels.get(activeMode);
                        if (panel && !userPaused && !reduceMotionQuery.matches) {
                            restartStepBar(panel, activePhase);
                        }
                        scheduleNextPhase();
                    } else {
                        clearPhaseTimer();
                        syncPlayControls();
                    }
                },
                { threshold: 0.15 }
            );
            visibilityObserver.observe(howSection);
        }

        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                clearPhaseTimer();
                syncPlayControls();
            } else {
                scheduleNextPhase();
            }
        });

        reduceMotionQuery.addEventListener('change', (e) => {
            userPaused = e.matches;
            scheduleNextPhase();
        });

        setMode('issuing');
    }
});
