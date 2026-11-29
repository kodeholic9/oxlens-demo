// author: kodeholic (powered by Claude)
// 사이트 짓기 — 여러 페이지(MPA) · 프레임워크 없음. 산출물은 build/ 이고 앱 서버(server/server.mjs)가 그것을 낸다.
// SDK 는 경로 의존(file:../oxlens-sdk-web)으로 들인 공개 배포본 dist 만 쓴다 — 짓기에서 묶여 들어가므로 배치 쪽에는 SDK 저장소가 없어도 된다.
import { realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, searchForWorkspaceRoot } from 'vite'

const HERE = dirname(fileURLToPath(import.meta.url))
const SITE = resolve(HERE, 'site')
const SDK = realpathSync(resolve(HERE, 'node_modules/@oxlens/sdk'))
const APP_SERVER = process.env.OXLENS_DEMO_APP ?? 'http://127.0.0.1:5590'

const PAGES = ['index', 'demo/index', 'demo/echo/index', 'demo/video-echo/index', 'demo/meet/index', 'demo/ptt/index', 'demo/kkt/index', 'play/index']

export default defineConfig({
  root: SITE,
  appType: 'mpa',
  build: {
    outDir: resolve(HERE, 'build'),
    emptyOutDir: true,
    rollupOptions: { input: Object.fromEntries(PAGES.map((p) => [p, resolve(SITE, `${p}.html`)])) },
  },
  server: {
    proxy: { '/token': APP_SERVER, '/bot': APP_SERVER },
    fs: { allow: [searchForWorkspaceRoot(HERE), SDK] },
  },
})
