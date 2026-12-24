import { RELOADED_STEPS } from './plan.mjs';

// Does a signed-in shopper see the visitor's bottom navigation after a reload? An observation for
// the report, not a check: `MobileNav` shows no links until the session is known, so it must not be
// seen, whether before the shopper's own navigation, after it or together with it. It reads the page and touches no request.

/** Where the observer keeps its notes in the page. */
export const OBSERVER = '__shopperJourneyBottomNavigation';

/**
 * Runs in the page before its own scripts, so it uses nothing from this file. Every frame it notes
 * which bottom navigation is there; only changes are kept. Visitor and shopper differ by where
 * their links lead, which no language, style or picture changes.
 */
export function watchBottomNavigation(key) {
  if (performance.getEntriesByType('navigation')[0]?.type !== 'reload') return;
  const samples = [];
  window[key] = { samples };
  const shows = () => {
    let shopper = false;
    for (const navigation of document.querySelectorAll('nav')) {
      if (!navigation.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
        continue;
      if (navigation.querySelector('a[href="/login"]')) return 'visitor';
      if (navigation.querySelector('a[href="/account"]')) shopper = true;
    }
    return shopper ? 'shopper' : 'none';
  };
  const look = () => {
    const now = shows();
    if (samples.at(-1)?.shows !== now) samples.push({ at: performance.now(), shows: now });
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
}

/** Runs in the page: hands over the notes; null when the observer did not run in this document. */
export function takeNotes(key) {
  const notes = window[key];
  if (!notes) return null;
  const paint = performance.getEntriesByName('first-paint')[0];
  return {
    samples: notes.samples,
    // When the frame was prepared, if the browser says so; it is reported a little later.
    firstPaint: paint?.paintTime ?? paint?.startTime ?? null,
    now: performance.now(),
  };
}

/**
 * What was on the screen, from the notes. Nothing is on the screen before the first paint, and that
 * paint shows the last frame prepared before it. An observation that cannot answer the question is
 * "incomplete" with its reason, never "not seen".
 */
export function judgeObservation(notes) {
  const incomplete = (reason, seen = {}) => ({ status: 'incomplete', reason, ...seen });
  if (!notes) return incomplete('the observer did not run: the page was not reloaded under it');
  const { samples, firstPaint, now } = notes;
  if (!Array.isArray(samples) || !samples.length) return incomplete('it noted no frame');
  if (typeof firstPaint !== 'number') return incomplete('the browser reported no first paint');
  const painted = samples.findLastIndex(({ at }) => at <= firstPaint);
  if (painted < 0) return incomplete('it noted no frame before the first paint');

  const shown = samples.slice(painted);
  const milliseconds = shown.reduce((sum, { at, shows }, index) => {
    if (shows !== 'visitor') return sum;
    return sum + (shown[index + 1]?.at ?? now) - Math.max(at, firstPaint);
  }, 0);
  const seen = shown.some(({ shows }) => shows === 'visitor')
    ? { milliseconds: Math.round(milliseconds), inFirstPaint: shown[0].shows === 'visitor' }
    : null;
  // The visitor's navigation next to the shopper's is an answer, whatever came after it.
  if (seen && shown.some(({ shows }) => shows === 'shopper')) return { status: 'seen', ...seen };
  if (shown.at(-1).shows !== 'shopper')
    return incomplete("the shopper's navigation was not there at the end", seen ?? {});
  return { status: 'not seen' };
}

/** One observation for every reload of the plan, also for one that the pass did not reach. */
export function readObservations(events) {
  return RELOADED_STEPS.map((step) => {
    const event = events.find(
      (entry) => entry.type === 'visitor-navigation' && entry.step === step
    );
    if (!event) return { step, status: 'incomplete', reason: 'the pass did not reach this reload' };
    const { type: _type, at: _at, ...observation } = event;
    return observation;
  });
}

/**
 * @param {{ step: string, status: string, reason?: string, milliseconds?: number, inFirstPaint?: boolean }} observation
 */
export function describeObservation({ step, status, reason, milliseconds, inFirstPaint }) {
  if (status === 'not seen') return `step ${step}: not seen`;
  if (status === 'seen')
    return `step ${step}: seen for ${milliseconds} ms${inFirstPaint ? ', already in the first paint' : ''}`;
  const seen = milliseconds === undefined ? '' : `; seen for at least ${milliseconds} ms`;
  return `step ${step}: observation incomplete: ${reason}${seen}`;
}
