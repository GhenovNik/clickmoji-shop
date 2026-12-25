// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { visibleProductsSql, visibleProductsWhere, type ProductScope } from './product-visibility';

// Prisma reads an undefined condition as no condition: a scope without its family would show the
// products of every family (AGE-2097, FR-8a).
describe('the scope of a family', () => {
  it.each([
    ['an empty id', { familyId: '' }],
    ['no id', { familyId: undefined }],
    ['a null', { familyId: null }],
    ['a person as well', { familyId: 'family', userId: 'anna' }],
  ])('is refused with %s', (_name, scope) => {
    expect(() => visibleProductsWhere(scope as ProductScope)).toThrow();
    expect(() => visibleProductsSql(scope as ProductScope)).toThrow();
  });

  it('is the shared catalogue and this family, and no person', () => {
    expect(visibleProductsWhere({ familyId: 'family' })).toEqual({
      OR: [{ isGlobal: true }, { familyId: 'family' }],
    });
    expect(visibleProductsSql({ familyId: 'family' }).values).toEqual(['family']);
  });

  it('is never a part of the scope of a person', () => {
    expect(visibleProductsWhere({ userId: 'anna' })).toEqual({
      OR: [{ isGlobal: true }, { createdById: 'anna' }],
    });
    expect(visibleProductsWhere({ userId: null })).toEqual({ OR: [{ isGlobal: true }] });
  });
});
