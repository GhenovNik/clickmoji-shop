import type { Page } from '@playwright/test';
import {
  judgeObservation,
  OBSERVER,
  takeNotes,
  watchBottomNavigation,
} from '../../scripts/lib/shopper-journey/visitor-navigation.mjs';

const ANSWER_LIMIT_MS = 5000;

/**
 * Puts the observer into every document that the page loads from now on. It only reads the page;
 * this is the one script of the pass that is not the application's own.
 */
export const installObserver = (page: Page) => page.addInitScript(watchBottomNavigation, OBSERVER);

/** What the observer saw since the last reload. A failure is an answer too: the pass goes on. */
export async function observeReload(page: Page) {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('time limit')), ANSWER_LIMIT_MS);
  });
  try {
    return judgeObservation(await Promise.race([page.evaluate(takeNotes, OBSERVER), limit]));
  } catch (error) {
    return { status: 'incomplete', reason: `the page did not answer: ${String(error)}` };
  } finally {
    clearTimeout(timer);
  }
}
