import { useState, useEffect } from 'react';
const MOBILE_MAX_WIDTH = 768;

function getViewportWidth() {
  if (typeof window === 'undefined') return 0;
  const visualWidth = window.visualViewport?.width || 0;
  const docWidth = document.documentElement?.clientWidth || 0;
  return Math.max(window.innerWidth || 0, visualWidth, docWidth);
}

export function isMobileViewport() {
  if (typeof window === 'undefined') return false;
  return getViewportWidth() <= MOBILE_MAX_WIDTH;
}

export function useMobileDetect() {
  // Initialize from actual window traits to prevent layout flash
  const [isMobile, setIsMobile] = useState(() => isMobileViewport());

  useEffect(() => {
    let debounceTimer = null;

    // Debounce prevents transient pointer-type changes (e.g. touchscreen laptop
    // briefly reporting coarse pointer) and visualViewport resize events (iOS
    // keyboard open/close) from flipping the layout and remounting all terminals.
    const checkMobile = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        setIsMobile(isMobileViewport());
      }, 400);
    };

    // Re-check immediately on mount (no debounce needed — no terminals mounted yet).
    setIsMobile(isMobileViewport());

    window.addEventListener('resize', checkMobile);
    window.addEventListener('orientationchange', checkMobile);

    const viewport = window.visualViewport;
    if (viewport) {
      viewport.addEventListener('resize', checkMobile);
    }

    const pointerQuery = window.matchMedia?.('(pointer: coarse)');
    const hoverQuery = window.matchMedia?.('(hover: none)');
    pointerQuery?.addEventListener?.('change', checkMobile);
    hoverQuery?.addEventListener?.('change', checkMobile);

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      window.removeEventListener('resize', checkMobile);
      window.removeEventListener('orientationchange', checkMobile);
      if (viewport) {
        viewport.removeEventListener('resize', checkMobile);
      }
      pointerQuery?.removeEventListener?.('change', checkMobile);
      hoverQuery?.removeEventListener?.('change', checkMobile);
    };
  }, []);

  return isMobile;
}
