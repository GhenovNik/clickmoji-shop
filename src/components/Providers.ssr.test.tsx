import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import Providers from './Providers';

describe('Providers server rendering', () => {
  it('renders the real provider composition', () => {
    expect(
      renderToString(
        <Providers>
          <span>content</span>
        </Providers>
      )
    ).toContain('content');
  });
});
