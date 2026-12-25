import { defineConfig } from '@rsbuild/core';
import { pluginReact } from '@rsbuild/plugin-react';

export default defineConfig({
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
  output: {
    inlineScripts: true,
    inlineStyles: true,
    dataUriLimit: Number.MAX_SAFE_INTEGER,
    filenameHash: false,
    legalComments: 'none',
  },
  server: {
    port: 19465,
  },
});
