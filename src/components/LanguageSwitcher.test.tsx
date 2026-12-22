import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithIntl } from '@/test/intl';
import LanguageSwitcher from './LanguageSwitcher';

const navigation = vi.hoisted(() => ({ pathname: '/', refresh: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => navigation.pathname,
  useRouter: () => ({ refresh: navigation.refresh, push: vi.fn() }),
}));
vi.mock('@/i18n/actions', () => ({ setLocale: vi.fn() }));

describe('LanguageSwitcher and the admin boundary (AGE-2094)', () => {
  beforeEach(() => {
    navigation.pathname = '/';
    navigation.refresh.mockClear();
  });

  it('is hidden in administration and refreshes once per boundary crossing', () => {
    const view = renderWithIntl(<LanguageSwitcher />, { locale: 'en' });
    expect(screen.getByRole('group')).toBeVisible();
    expect(navigation.refresh).not.toHaveBeenCalled();

    navigation.pathname = '/admin/products';
    view.rerender(<LanguageSwitcher />);
    expect(screen.queryByRole('group')).toBeNull();
    expect(navigation.refresh).toHaveBeenCalledTimes(1);

    navigation.pathname = '/admin/users';
    view.rerender(<LanguageSwitcher />);
    expect(navigation.refresh).toHaveBeenCalledTimes(1);

    navigation.pathname = '/lists';
    view.rerender(<LanguageSwitcher />);
    expect(screen.getByRole('group')).toBeVisible();
    expect(navigation.refresh).toHaveBeenCalledTimes(2);
  });

  it('stays visible on a sibling path such as /admin-other', () => {
    navigation.pathname = '/admin-other';
    renderWithIntl(<LanguageSwitcher />, { locale: 'en' });
    expect(screen.getByRole('group')).toBeVisible();
  });
});
