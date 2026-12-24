// The observer runs in the page, so this file keeps the browser-like environment.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RELOADED_STEPS } from './plan.mjs';
import {
  describeObservation,
  judgeObservation,
  OBSERVER,
  readObservations,
  watchBottomNavigation,
} from './visitor-navigation.mjs';

const VISITOR = '<nav><a href="/categories">Каталог</a><a href="/login">Войти</a></nav>';
const SHOPPER = '<nav><a href="/lists">Списки</a><a href="/account">Аккаунт</a></nav>';
/** The header has the same link outside a navigation; it is not the bottom navigation. */
const HEADER = '<header><a href="/login">Войти</a></header>';

describe('the observer in the page', () => {
  const page = window as unknown as Record<string, { samples: object[] } | undefined>;
  let now: number;
  let frames: FrameRequestCallback[];
  let type: string;
  /** One frame of the screen at this time, with this content of the page. */
  const frame = (at: number, html: string) => {
    document.body.innerHTML = html;
    now = at;
    for (const callback of frames.splice(0)) callback(at);
  };

  beforeEach(() => {
    now = 0;
    frames = [];
    type = 'reload';
    vi.stubGlobal('performance', { now: () => now, getEntriesByType: () => [{ type }] });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      frames.push(callback)
    );
    // jsdom has no layout: whatever is not hidden counts as shown.
    Element.prototype.checkVisibility = function () {
      return !this.closest('[hidden]');
    };
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete page[OBSERVER];
    delete (Element.prototype as Partial<Element>).checkVisibility;
    document.body.innerHTML = '';
  });

  it('writes down each change of the bottom navigation by its links', () => {
    watchBottomNavigation(OBSERVER);
    frame(10, '');
    frame(20, HEADER);
    frame(30, HEADER + VISITOR);
    frame(40, HEADER + VISITOR);
    frame(50, `<div hidden>${VISITOR}</div>`);
    frame(60, SHOPPER);
    expect(page[OBSERVER]!.samples).toEqual([
      { at: 10, shows: 'none' },
      { at: 30, shows: 'visitor' },
      { at: 50, shows: 'none' },
      { at: 60, shows: 'shopper' },
    ]);
  });

  it('notes the visitor also when the shopper’s navigation is there at the same time', () => {
    watchBottomNavigation(OBSERVER);
    frame(10, SHOPPER);
    frame(20, SHOPPER + VISITOR);
    frame(30, SHOPPER);
    expect(page[OBSERVER]!.samples).toEqual([
      { at: 10, shows: 'shopper' },
      { at: 20, shows: 'visitor' },
      { at: 30, shows: 'shopper' },
    ]);
  });

  it('notes a navigation without links as nobody’s', () => {
    watchBottomNavigation(OBSERVER);
    frame(10, '<nav><div></div></nav>');
    expect(page[OBSERVER]!.samples).toEqual([{ at: 10, shows: 'none' }]);
  });

  it('watches only a reloaded page', () => {
    type = 'navigate';
    watchBottomNavigation(OBSERVER);
    expect(page[OBSERVER]).toBeUndefined();
    expect(frames).toHaveLength(0);
  });
});

describe('the judgement of one reload', () => {
  type Change = [at: number, shows: string];
  const samples = (...changes: Change[]) => changes.map(([at, shows]) => ({ at, shows }));
  const judge = (...changes: Change[]) =>
    judgeObservation({ samples: samples(...changes), firstPaint: 100, now: 1000 });

  it('counts the visitor in the first paint, from that paint on', () => {
    expect(judge([90, 'visitor'], [200, 'shopper'])).toEqual({
      status: 'seen',
      milliseconds: 100,
      inFirstPaint: true,
    });
  });

  it('counts a visitor that appears later, and adds separate appearances', () => {
    expect(judge([90, 'none'], [150, 'visitor'], [180, 'shopper'])).toEqual({
      status: 'seen',
      milliseconds: 30,
      inFirstPaint: false,
    });
    expect(judge([90, 'visitor'], [120, 'none'], [150, 'visitor'], [180, 'shopper'])).toMatchObject(
      { milliseconds: 50 }
    );
  });

  it('counts a visitor that appears after the shopper, also when it stays to the end', () => {
    expect(judge([90, 'shopper'], [200, 'visitor'], [250, 'shopper'])).toEqual({
      status: 'seen',
      milliseconds: 50,
      inFirstPaint: false,
    });
    expect(judge([90, 'none'], [150, 'shopper'], [900, 'visitor'])).toEqual({
      status: 'seen',
      milliseconds: 100,
      inFirstPaint: false,
    });
  });

  it('says "not seen" when it was never there, or only before anything was painted', () => {
    expect(judge([90, 'none'], [150, 'shopper'])).toEqual({ status: 'not seen' });
    expect(judge([90, 'shopper'])).toEqual({ status: 'not seen' });
    expect(judge([50, 'visitor'], [90, 'shopper'])).toEqual({ status: 'not seen' });
  });

  it.each([
    [null, /was not reloaded/],
    [{ samples: [], firstPaint: 100, now: 1000 }, /no frame/],
    [{ samples: 'x', firstPaint: 100, now: 1000 }, /no frame/],
    [{ samples: samples([90, 'shopper']), firstPaint: null, now: 1000 }, /no first paint/],
    [{ samples: samples([190, 'shopper']), firstPaint: 100, now: 1000 }, /before the first paint/],
    [{ samples: samples([90, 'none']), firstPaint: 100, now: 1000 }, /shopper's navigation/],
  ])('never calls an incomplete observation "not seen": %j', (notes, reason) => {
    expect(judgeObservation(notes)).toEqual({
      status: 'incomplete',
      reason: expect.stringMatching(reason),
    });
  });

  it('keeps what an incomplete observation has seen', () => {
    expect(judge([90, 'visitor'])).toEqual({
      status: 'incomplete',
      reason: expect.stringMatching(/shopper's navigation/),
      milliseconds: 900,
      inFirstPaint: true,
    });
  });
});

describe('the observations of a run', () => {
  it('has one for every planned reload, also when the pass did not come so far', () => {
    const [first, second] = RELOADED_STEPS;
    const seen = { status: 'seen', milliseconds: 102, inFirstPaint: true };
    const observations = readObservations([
      { type: 'visitor-navigation', at: 5, step: first, ...seen },
    ]);
    expect(observations).toEqual([
      { step: first, ...seen },
      { step: second, status: 'incomplete', reason: 'the pass did not reach this reload' },
    ]);
    expect(observations.map(describeObservation)).toEqual([
      `step ${first}: seen for 102 ms, already in the first paint`,
      `step ${second}: observation incomplete: the pass did not reach this reload`,
    ]);
    expect(describeObservation({ step: 'shop', status: 'not seen' })).toBe('step shop: not seen');
    expect(
      describeObservation({ step: 'shop', status: 'incomplete', reason: 'x', milliseconds: 7 })
    ).toBe('step shop: observation incomplete: x; seen for at least 7 ms');
  });
});
