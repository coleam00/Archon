import path from 'path';
import { execSync } from 'child_process';
import { readFileSync } from 'fs';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type UserConfig } from 'vite';

export function resolveApiPort(
  loadedEnv: Record<string, string>,
  runtimeEnv: Record<string, string | undefined> = process.env
): string {
  return loadedEnv.PORT ?? runtimeEnv.VITE_API_PORT ?? '3090';
}

export default defineConfig(({ mode }): UserConfig => {
  // Load env from repo root so PORT from .env remains available outside the root dev launcher.
  const env = loadEnv(mode, path.resolve(__dirname, '../..'), '');
  const apiPort = resolveApiPort(env);

  // Read version from root package.json
  const rootPkgPath = path.resolve(__dirname, '../../package.json');
  const rootPkg = JSON.parse(readFileSync(rootPkgPath, 'utf-8')) as { version: string };
  const appVersion = rootPkg.version;

  // Get short git commit hash (fallback to 'unknown' if git unavailable)
  let gitCommit = 'unknown';
  try {
    gitCommit = execSync('git rev-parse --short HEAD', {
      cwd: path.resolve(__dirname, '../..'),
      windowsHide: true,
    })
      .toString()
      .trim();
  } catch {
    // git not available in this build environment
  }

  return {
    experimental: {
      renderBuiltUrl: (_filename, { hostType }) =>
        hostType === 'html' ? undefined : { relative: true },
    },
    plugins: [react(), tailwindcss()],
    define: {
      // Inject API port so browser code can access it via import.meta.env.VITE_API_PORT
      'import.meta.env.VITE_API_PORT': JSON.stringify(apiPort),
      'import.meta.env.VITE_APP_VERSION': JSON.stringify(appVersion),
      'import.meta.env.VITE_GIT_COMMIT': JSON.stringify(gitCommit),
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
      dedupe: [
        'mdast-util-find-and-replace',
        'mdast-util-gfm-autolink-literal',
        'mdast-util-gfm',
        'remark-gfm',
      ],
    },
    server: {
      port: 5173,
      proxy: {
        '/api': {
          target: `http://localhost:${apiPort}`,
          changeOrigin: true,
        },
      },
    },
    build: {
      outDir: 'dist',
      sourcemap: true,
    },
  };
});
