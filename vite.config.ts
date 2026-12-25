import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

// 'render' mode is served by Express at the site root; every other mode targets GitHub Pages.
export default defineConfig(({ command, mode, isPreview }) => {
  process.env.NODE_ENV ||= command === 'build' ? 'production' : 'development'

  return {
    base: mode === 'render' ? '/' : '/LedgerOps/',
    plugins: [react()],
    resolve: {
      ...(command === 'build' ? {
        alias: [{
          find: './LocalClientManagement',
          replacement: fileURLToPath(new URL('./src/LocalClientManagement.disabled.tsx', import.meta.url)),
        }],
      } : {}),
    },
    // Keep Render and E2E API calls same-origin regardless of any .env files.
    define: {
      ...(mode === 'render' || mode === 'e2e' ? { 'import.meta.env.VITE_API_BASE_URL': '""' } : {}),
      __LEDGEROPS_ACCOUNTING_DEV__: JSON.stringify(command === 'serve' && !isPreview && process.env.NODE_ENV === 'development' && (mode === 'development' || mode === 'e2e') && process.env.LEDGEROPS_DEV_ACCOUNTING_WORKSPACE === 'true'),
    },
    server: {
      ...(mode === 'e2e' ? { hmr: false } : {}),
      ...(mode === 'e2e' ? {} : { proxy: {
        '/api': 'http://127.0.0.1:3001',
      } }),
    },
  }
})
