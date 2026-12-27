import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ProductImage } from './ProductImage';

// What next/image gets decides who asks for the picture: the optimizer of the site, or the browser.
const given = vi.hoisted(() => [] as Array<{ src: string; unoptimized?: boolean }>);
vi.mock('next/image', () => ({
  default: ({
    src,
    alt,
    unoptimized,
    onError,
  }: {
    src: string;
    alt: string;
    unoptimized?: boolean;
    onError: () => void;
  }) => {
    given.push({ src, unoptimized });
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={src} alt={alt} onError={onError} />;
  },
}));

const PERSONAL = `/api/personal-emoji/${'a'.repeat(43)}`;

describe('ProductImage and a personal picture (AGE-2098, FR-15)', () => {
  it('AC-10 leaves it to the browser, which has the session, and the others to the optimizer', () => {
    given.length = 0;
    render(<ProductImage src={PERSONAL} alt="Mine" size={48} />);
    render(<ProductImage src="https://utfs.io/f/apple.webp" alt="Apple" size={48} />);
    expect(given).toEqual([
      { src: PERSONAL, unoptimized: true },
      { src: 'https://3kv5vvupx6.ufs.sh/f/apple.webp', unoptimized: false },
    ]);
  });

  it('AC-10 shows the placeholder when it does not load', () => {
    render(<ProductImage src={PERSONAL} alt="Mine" size={48} placeholderLabel="No picture" />);
    fireEvent.error(screen.getByAltText('Mine'));
    expect(screen.queryByAltText('Mine')).toBeNull();
    expect(screen.getByLabelText('No picture')).toBeInTheDocument();
  });
});
