import type { NextConfig } from 'next';

const isVercelBuild = Boolean(process.env.VERCEL);

const nextConfig: NextConfig = {
  // Allow only the explicitly selected temporary test host to load dev assets.
  allowedDevOrigins: process.env.TEACHER_TRAINING_TEST_HOST
    ? [process.env.TEACHER_TRAINING_TEST_HOST]
    : undefined,
  // Keep isolated browser acceptance builds away from the user's dev server.
  distDir: process.env.TEACHER_TRAINING_TEST_DIST || '.next',
  output: process.env.VERCEL ? undefined : 'standalone',
  outputFileTracingIncludes: {
    '/*': [
      'lib/server/agent-runtime/import-pptx-worker.mjs',
      'skills/openmaic/**',
      'skills/agent-runtime/**',
      // Loaded through a runtime-only `import('undici')` (see the LLM
      // dispatcher in lib/ai/providers.ts and the Google proxy transport), so
      // the output tracer never sees it and standalone builds ship without it.
      'node_modules/undici/**',
      // sharp's native libvips libraries are loaded via dlopen and are not
      // statically analyzable, so Next.js standalone tracing omits them. Two
      // sharp versions resolve in the tree (0.34.5 transitive -> libvips
      // 1.2.4, 0.35.4 direct -> libvips 1.3.3); tracing picked the wrong one
      // and the runtime dlopen of sharp 0.35.4 failed with
      // "libvips-cpp.so.8.18.6: No such file or directory" on self-hosted
      // Docker (Alpine/musl) deployments. Force-include every sharp-libvips
      // native lib dir for standalone builds. Vercel packages its runtime
      // dependencies itself; including every native variant there bloats each
      // traced function and can push Hobby deployments past 12 bundles.
      ...(!isVercelBuild
        ? ['node_modules/.pnpm/@img+sharp-libvips-*/node_modules/@img/sharp-libvips-*/lib/**']
        : []),
    ],
  },
  typescript: {
    tsconfigPath: process.env.NODE_ENV === 'production' ? 'tsconfig.build.json' : 'tsconfig.json',
  },
  transpilePackages: ['mathml2omml', 'pptxgenjs', '@openmaic/importer'],
  webpack(config, { isServer, nextRuntime }) {
    // Bound concurrent module compilation on local machines and small build hosts.
    config.parallelism = process.env.OPENMAIC_LOW_MEMORY_BUILD === '1' ? 2 : 16;
    if (!isServer || nextRuntime !== 'nodejs') {
      config.resolve ??= {};
      config.resolve.fallback = {
        ...config.resolve.fallback,
        assert: false,
        buffer: false,
        child_process: false,
        crypto: false,
        'node:crypto': false,
        fs: false,
        'node:fs': false,
        module: false,
        net: false,
        os: false,
        path: false,
        'node:path': false,
        stream: false,
        'node:stream': false,
        tls: false,
        util: false,
        'node:util': false,
        worker_threads: false,
        zlib: false,
      };
      config.resolve.alias = {
        ...config.resolve.alias,
        'node:assert$': false,
        'node:buffer$': false,
        'node:child_process$': false,
        'node:crypto$': false,
        'node:fs$': false,
        'node:module$': false,
        'node:net$': false,
        'node:os$': false,
        'node:path$': false,
        'node:querystring$': false,
        'node:stream$': false,
        'node:tls$': false,
        'node:util$': false,
        'node:worker_threads$': false,
        'node:zlib$': false,
      };
    }
    if (nextRuntime !== 'nodejs') {
      config.resolve ??= {};
      config.resolve.alias = {
        ...config.resolve.alias,
        '@/lib/server/agent-runtime/runner': false,
        '@/lib/server/material-extraction/runner': false,
      };
    }
    return config;
  },
  // These agent packages do a runtime `import(specifier)` with a computed
  // specifier (to lazily load node:fs/os/path without breaking browser/Vite
  // builds). webpack can't statically analyze that and bundling it throws
  // "Cannot find module as expression is too dynamic" at runtime on the server
  // (the "Edit with AI" Pro-mode path), which broke the #619 keep-alive e2e.
  // Mark them server-external so Next loads them natively and the dynamic
  // import resolves as a real Node call.
  serverExternalPackages: [
    '@earendil-works/pi-ai',
    '@earendil-works/pi-agent-core',
    '@openmaic/generation',
    // Optional peers of @openmaic/storage, reached through deliberately
    // untraced dynamic imports. Externalizing keeps them out of the bundle,
    // and the static anchor in lib/persistence/asset-byte-store.ts gets them
    // traced into the standalone image -- without it, S3 mode and redirect
    // egress cannot resolve their SDK in the shipped deployment.
    '@aws-sdk/client-s3',
    '@aws-sdk/s3-request-presigner',
  ],
  experimental: {
    cpus: process.env.OPENMAIC_LOW_MEMORY_BUILD === '1' ? 1 : undefined,
    webpackMemoryOptimizations: true,
    webpackBuildWorker: true,
    proxyClientMaxBodySize: '200mb',
  },
  async headers() {
    const extraAncestors = process.env.ALLOWED_FRAME_ANCESTORS?.trim();
    const frameAncestors = extraAncestors ? `'self' ${extraAncestors}` : "'self'";

    return [
      {
        source: '/(.*)',
        headers: [
          // X-Frame-Options only supports SAMEORIGIN (no allow-list),
          // so we omit it when custom ancestors are configured.
          ...(!extraAncestors ? [{ key: 'X-Frame-Options', value: 'SAMEORIGIN' }] : []),
          {
            key: 'Content-Security-Policy',
            value: `frame-ancestors ${frameAncestors}`,
          },
        ],
      },
    ];
  },
};

export default nextConfig;
