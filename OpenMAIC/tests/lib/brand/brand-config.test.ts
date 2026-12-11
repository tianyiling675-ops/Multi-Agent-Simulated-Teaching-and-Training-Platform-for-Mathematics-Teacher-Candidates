import { describe, expect, it } from 'vitest';
import { DEFAULT_BRAND } from '@/lib/brand/brand-config';

describe('DEFAULT_BRAND (single-brand build)', () => {
  it('uses the teaching simulation system identity for full chrome', () => {
    expect(DEFAULT_BRAND.productName).toBe('基于全双工多智能体模拟的课堂试讲与教学评测系统');
    expect(DEFAULT_BRAND.shortName).toBe('基于全双工多智能体模拟的课堂试讲与教学评测系统');
    expect(DEFAULT_BRAND.markSrc).toBe('/openmaic-mark.png');
    expect(DEFAULT_BRAND.themeColor).toBe('#722ed1');
  });

  it('marks its horizontal logo as already containing the wordmark', () => {
    expect(DEFAULT_BRAND.logoHasWordmark).toBe(true);
    expect(DEFAULT_BRAND.logoSrc).toBe('/system-logo.svg');
  });
});
