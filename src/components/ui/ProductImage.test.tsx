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

it('uses the app host even for an unoptimized preview cached before the migration', () => {
  given.length = 0;
  render(<ProductImage src="https://utfs.io/f/pear.webp" alt="Pear" size={56} unoptimized />);
  expect(given).toEqual([{ src: 'https://3kv5vvupx6.ufs.sh/f/pear.webp', unoptimized: true }]);
});

it('shows the placeholder without sending a signed legacy URL to next/image', () => {
  given.length = 0;
  render(
    <ProductImage
      src="https://utfs.io/f/apple.webp?signature=old"
      alt="Apple"
      size={48}
      placeholderLabel="No picture"
    />
  );
  expect(given).toEqual([]);
  expect(screen.getByLabelText('No picture')).toBeInTheDocument();
});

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
