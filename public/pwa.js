// JS SPEC // CONVERT - "install as an app", after the hub's public/pwa.js. Registers the service
// worker (sw.js) and shows a one-time "Add to Home Screen" tip on iPhone/iPad Safari, which has no
// install prompt. The tip remembers "Got it" in localStorage. Nothing runs at import time:
// app.js calls initPwa(), so the helpers below can be tested in Node.

const DISMISSED = 'convert.iosTip.dismissed';

// localStorage can be missing or throw (private mode, blocked site data); then nothing is
// remembered and the tip simply shows again next time.
function remembered(key, win = globalThis) {
  try {
    return win.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}
function remember(key, win = globalThis) {
  try {
    win.localStorage.setItem(key, '1');
  } catch {
    // nothing to do
  }
}

/**
 * True for Safari on iPhone, iPod or iPad. iPadOS Safari reports itself as a Mac, so it's spotted
 * by its touch screen. Chrome, Firefox and Edge on iOS name themselves (CriOS, FxiOS, EdgiOS).
 */
export function isIosSafari({ userAgent = '', platform = '', maxTouchPoints = 0 } = {}) {
  const ios = /\b(iPhone|iPod|iPad)\b/.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1);
  return ios && /\bSafari\//.test(userAgent) && !/\b(CriOS|FxiOS|EdgiOS|OPiOS|GSA)\//.test(userAgent);
}

/** True when the page is already running as the installed app. */
export function isStandalone(win = globalThis) {
  return win.matchMedia?.('(display-mode: standalone)').matches === true || win.navigator?.standalone === true;
}

function registerServiceWorker() {
  // Service workers need a secure context: http://127.0.0.1 counts, and so does the tailnet's https.
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  const register = () => navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('The offline copy is unavailable:', err));
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}

/** Shows the iPhone/iPad tip if it's wanted. Takes the page's globals so tests can pass fakes. */
export function setUpIosTip({ doc = document, nav = navigator, win = globalThis } = {}) {
  const tip = doc.getElementById('ios-tip');
  if (remembered(DISMISSED, win) || isStandalone(win) || !isIosSafari(nav)) return false;
  const close = () => {
    // Don't strand keyboard focus on a button that's about to disappear.
    if (tip.contains(doc.activeElement)) doc.getElementById('main').focus({ preventScroll: true });
    tip.hidden = true;
    doc.body.classList.remove('has-tip');
    remember(DISMISSED, win);
  };
  doc.getElementById('ios-tip-close').addEventListener('click', close);
  tip.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  tip.hidden = false;
  doc.body.classList.add('has-tip');
  return true;
}

export function initPwa() {
  if (isStandalone()) document.body.classList.add('standalone');
  registerServiceWorker();
  setUpIosTip();
}
