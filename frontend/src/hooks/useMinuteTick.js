import { useSyncExternalStore } from 'react';
import { isWindowActive, subscribeWindowActivity } from '../utils/windowActivity';

// One shared clock for "working for 3m" labels. It only runs while a label is mounted and the
// window is visible, so an idle sidebar costs no timers.
const TICK_MS = 30000;
const listeners = new Set();
let now = Date.now();
let timer = null;
let stopActivity = null;

const emit = () => { now = Date.now(); listeners.forEach(listener => listener()); };
const startTimer = () => { if (!timer && isWindowActive()) timer = setInterval(emit, TICK_MS); };
const stopTimer = () => { clearInterval(timer); timer = null; };

function subscribe(listener) {
  listeners.add(listener);
  if (listeners.size === 1) {
    now = Date.now();
    startTimer();
    stopActivity = subscribeWindowActivity(active => {
      if (active) { emit(); startTimer(); } else stopTimer();
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) { stopTimer(); stopActivity?.(); stopActivity = null; }
  };
}

export const useMinuteTick = () => useSyncExternalStore(subscribe, () => now, () => now);
