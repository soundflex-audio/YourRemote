import { defineConfig } from '@rsbuild/core';
import { pluginReact } from '@rsbuild/plugin-react';

const LV1_BACKEND_TARGET = process.env.YR_LV1_BACKEND ?? 'https://127.0.0.1:19460';

export default defineConfig(({ command }) => {
  const isBuild = command === 'build';

  return {
    plugins: [pluginReact()],
    source: {
      entry: {
        index: './src/main.tsx',
      },
    },
    html: {
      title: 'YourRemote',
      inject: 'body',
    },
    output: isBuild
      ? {
          inlineScripts: true,
          inlineStyles: true,
          dataUriLimit: Number.MAX_SAFE_INTEGER,
          filenameHash: false,
          legalComments: 'none',
        }
      : {},
    server: {
      port: 19465,
      // Localhost dev proxy to the live LV1 backend (https://127.0.0.1:19460).
      // WebTransport connects directly to https://localhost:<meta.port>/wt via serverCertificateHashes
      // because http://localhost is a W3C Secure Context.
      proxy: {
        '/api': {
          target: LV1_BACKEND_TARGET,
          secure: false,
          changeOrigin: true,
        },
        '/lv1-assets': {
          target: LV1_BACKEND_TARGET,
          secure: false,
          changeOrigin: true,
        },
        '/ws': {
          target: LV1_BACKEND_TARGET,
          secure: false,
          ws: true,
          changeOrigin: true,
        },
      },
    },
  };
});
