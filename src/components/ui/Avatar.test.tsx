import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { avatarPath, derivedAvatar } from '@/lib/avatars';
import { Avatar } from './Avatar';

const GOOGLE = 'https://lh3.example.test/a=s96-c';
const derived = avatarPath(derivedAvatar('u1'));
const picture = (view: HTMLElement) => view.querySelector('img')!;
const src = (view: HTMLElement) => picture(view).src.replace(window.location.origin, '');

describe('Avatar', () => {
  it.each([null, undefined, '', '  '])('shows the character of the id for %j', (image) => {
    const { container } = render(<Avatar userId="u1" image={image} />);
    expect(src(container)).toBe(derived);
  });

  it('asks for the stored picture directly and without a referrer', () => {
    const { container } = render(<Avatar userId="u1" image={GOOGLE} />);
    // Not /_next/image?url=…
    expect(src(container)).toBe(GOOGLE);
    expect(picture(container).getAttribute('srcset')).toBeNull();
    expect(picture(container).getAttribute('referrerpolicy')).toBe('no-referrer');
  });

  it('shows the character when the picture does not load, and tries another picture', () => {
    const view = render(<Avatar userId="u1" image={GOOGLE} />);
    fireEvent.error(picture(view.container));
    expect(src(view.container)).toBe(derived);
    // The character itself may fail as well; that must not bring the broken picture back.
    fireEvent.error(picture(view.container));
    expect(src(view.container)).toBe(derived);
    view.rerender(<Avatar userId="u1" image="/avatars/egg.webp" />);
    expect(src(view.container)).toBe('/avatars/egg.webp');
  });

  it('survives a stored text that is not an address', () => {
    const { container } = render(<Avatar userId="u1" image="not an address" />);
    fireEvent.error(picture(container));
    expect(src(container)).toBe(derived);
  });
});
