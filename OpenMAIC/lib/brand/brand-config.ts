/**
 * Brand configuration.
 *
 * The reference (live deployment) resolves the brand per vendor from the
 * desktop shell's User-Agent token. This workspace has no vendor shell: the
 * product ships with its own single brand, so the config is static and the
 * desktop flag is always off. The shape is kept so surfaces that read the
 * brand (home hero, workspace rail, site header) keep one source of truth.
 */

export interface BrandConfig {
  /** Full product name (page titles, logo alt text). */
  productName: string;
  /** Short name for space-constrained spots. */
  shortName: string;
  /** Horizontal logo asset under `public/`. */
  logoSrc: string;
  /** Whether `logoSrc` already carries the product wordmark. */
  logoHasWordmark: boolean;
  /** Square brand mark under `public/` (favicon, workspace header). */
  markSrc: string;
  /** Browser theme color (`<meta name="theme-color">` / PWA). */
  themeColor: string;
}

export const PRODUCT_NAME_LINES = ['基于全双工多智能体模拟的', '课堂试讲与教学评测系统'] as const;
export const PRODUCT_NAME = PRODUCT_NAME_LINES.join('');

/** The default brand: the product itself, with no vendor overrides. */
export const DEFAULT_BRAND: BrandConfig = {
  productName: PRODUCT_NAME,
  shortName: PRODUCT_NAME,
  logoSrc: '/system-logo.svg',
  logoHasWordmark: true,
  markSrc: '/openmaic-mark.png',
  themeColor: '#722ed1',
};
