import { render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import PwaRegister from './PwaRegister';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each(['loading', 'complete'] as const)('registers once when mounted at %s', (state) => {
  vi.stubEnv('NODE_ENV', 'production');
  const register = vi.fn().mockResolvedValue({});
  vi.stubGlobal('navigator', { serviceWorker: { register } });
  vi.spyOn(document, 'readyState', 'get').mockReturnValue(state);
  const first = render(<PwaRegister />);
  expect(register).toHaveBeenCalledTimes(state === 'complete' ? 1 : 0);
  window.dispatchEvent(new Event('load'));
  first.unmount();
  render(<PwaRegister />);
  window.dispatchEvent(new Event('load'));
  expect(register).toHaveBeenCalledExactlyOnceWith('/sw.js');
});
