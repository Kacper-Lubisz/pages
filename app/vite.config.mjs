import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve, relative, basename, extname } from 'node:path'
import { readFileSync, writeFileSync, existsSync, statSync, createReadStream, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import postcss from 'postcss'
import tailwindcss from '@tailwindcss/vite'
import { tunnelApi, tunnelledShortLinkBase } from './tunnel-api.mjs'

// Interactive plans (decision boards, reviews) persist state to a JSON file next to the plan
// and can show local image/video attachments. Two dev-server endpoints back that:
//   GET/POST /api/state/<slug>        reads/writes notes/pages/<slug>.state.json
//   GET      /api/asset/<slug>/<file> serves notes/pages/<slug>-assets/<file>
// Both are slug-scoped and path-traversal-safe (slug sanitised, file reduced to basename).
const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.m4v': 'video/x-m4v',
}
const cleanSlug = s => String(s || '').replace(/[^a-zA-Z0-9_-]/g, '')

// .app → plans → notes → store root. In the CENTRAL store this is ~/projects/notes/pages →
// repo = ~/projects (not a git repo — pages can never be committed by accident).
const here = import.meta.dirname
const repo = resolve(here, '../../..')
const plansDir = resolve(here, '..') // notes/pages
const mainFile = resolve(here, 'src/main.tsx')
const daemonPort = Number(process.env.PAGE_PORT) || 4317

// --- Per-page project binding (central store) ------------------------------------------------
// A page under notes/pages/<project>/… is "bound" to <project>. .config/projects.json maps a
// project name → { root, aliases?, tailwindContent?, scope?, styles?, extends? }. The projectAlias plugin resolves that
// project's aliases (e.g. "@" → apps/web/src) against its root, keyed off the IMPORTER — so two
// pages in two different projects resolve "@/…" to two different source trees under ONE daemon.
// `extends: "<name>"` copies another entry, so a worktree entry only has to override `root`.
const registry = (() => {
  let raw = {}
  try { raw = JSON.parse(readFileSync(resolve(plansDir, '.config/projects.json'), 'utf8')) } catch { return {} }
  return Object.fromEntries(Object.entries(raw).map(([name, cfg]) =>
    [name, cfg && cfg.extends && raw[cfg.extends] ? { ...raw[cfg.extends], ...cfg } : cfg]))
})()
const projectRoots = Object.values(registry).map(p => p && p.root && resolve(p.root)).filter(Boolean)

// Which registered project owns `file`? Either it is a page in the store's <project>/ subdir,
// OR it lives under a project's root — the latter so a nested import (a resolved project
// component importing its OWN "@/…" sibling) resolves against that component's project, not the
// page's. Longest-root wins when roots nest.
function projectOf(file) {
  if (!file) return null
  const f = resolve(file)
  if (f.startsWith(plansDir + '/')) {
    const rel = f.slice(plansDir.length + 1)
    const seg = rel.split('/')[0]
    return seg && rel.includes('/') && registry[seg] ? seg : null
  }
  let best = null
  for (const [name, cfg] of Object.entries(registry)) {
    if (!cfg || !cfg.root) continue
    const root = resolve(cfg.root) + '/'
    if (f.startsWith(root) && (!best || root.length > best.len)) best = { name, len: root.length }
  }
  return best ? best.name : null
}

// --- Per-project scoped styles ---------------------------------------------------------------
// A registry entry may add `scope: { tailwindPreset, content?, css? }` (paths relative to its root)
// when its real components need their own Tailwind theme (e.g. a design-system preset). For each,
// a SEPARATE Tailwind run (preset, preflight off, every utility prefixed by the scope selector) is
// compiled here to plain CSS in src/generated/<project>.scope.css, never through the daemon's
// PostCSS pipeline: an `@config` file there leaks its config into the default build. page-ui's
// <ProjectScope project="…"> renders the scope class. Content = the scope's globs + the store's
// <project>/ subdir; edits there recompile it. `:not(#_)` adds ID specificity so scoped utilities
// beat the daemon's html.dark remap layer.
const generatedDir = resolve(here, 'src/generated')
const requireCjs = createRequire(import.meta.url)
const projectScopes = Object.entries(registry)
  .filter(([, cfg]) => cfg && cfg.root && cfg.scope && cfg.scope.tailwindPreset)
  .map(([name, cfg]) => {
    const abs = p => resolve(cfg.root, p)
    const storeDir = resolve(plansDir, name)
    return {
      name,
      watchDirs: [...(cfg.scope.content || []).map(g => abs(g.split('*')[0])), storeDir],
      imports: (cfg.scope.css || []).map(c => `@import ${JSON.stringify(abs(c))};`).join('\n'),
      config: {
        presets: [requireCjs(abs(cfg.scope.tailwindPreset))],
        content: [...(cfg.scope.content || []).map(abs), resolve(storeDir, '**/*.{ts,tsx}')],
        important: `.page-scope-${name}:not(#_)`,
        corePlugins: { preflight: false, container: false },
      },
    }
  })
// A scope preset is Tailwind 3, so it compiles with the project's own Tailwind 3, not the daemon's 4.
// Its utilities read v3's `--tw-*` defaults, which the daemon's v4 build no longer sets, so those
// defaults are taken from `@tailwind base` and set inside the scope only, in the base layer so that
// any utility (the scope's own or the page's v4 ones) still overrides them.
async function compileProjectScope(scope) {
  let tailwind3
  try {
    tailwind3 = createRequire(resolve(registry[scope.name].root, 'package.json'))('tailwindcss')
  } catch (error) {
    console.warn(`[pages] skipping ${scope.name}'s scoped styles: ${error.message.split('\n')[0]}`)
    return
  }
  const scopeRoot = `.page-scope-${scope.name}`
  const base = await postcss([tailwind3(scope.config)]).process('@tailwind base;', { from: undefined })
  base.root.walkRules(rule => {
    if (!rule.nodes.every(d => d.type === 'decl' && d.prop.startsWith('--tw-'))) return rule.remove()
    rule.selectors = rule.selectors.flatMap(s => (s === '*' ? [scopeRoot, `${scopeRoot} *`] : [`${scopeRoot} ${s}`]))
  })
  const result = await postcss([tailwind3(scope.config)]).process('@tailwind components;\n@tailwind utilities;\n', { from: undefined })
  writeFileSync(resolve(generatedDir, `${scope.name}.scope.css`), `${scope.imports}\n/* Generated by vite.config.mjs from .config/projects.json; do not edit. */\n@layer base {\n${base.root.toString()}\n}\n${result.css}\n`)
}
mkdirSync(generatedDir, { recursive: true })
for (const f of readdirSync(generatedDir)) rmSync(resolve(generatedDir, f))
await Promise.all(projectScopes.map(compileProjectScope))

// A project's real components that use the daemon's own Tailwind (no theme of their own) list
// their sources in `tailwindContent`; index.css imports them from here.
const cssPath = (to) => {
  const rel = relative(generatedDir, to)
  return JSON.stringify(rel.startsWith('.') ? rel : `./${rel}`)
}
writeFileSync(resolve(generatedDir, 'sources.css'), Object.values(registry)
  .flatMap(cfg => (cfg && cfg.root && Array.isArray(cfg.tailwindContent) ? cfg.tailwindContent : []).map(g => `@source ${cssPath(resolve(cfg.root, g))};`))
  .join('\n') + '\n')

// --- Tailwind 4 projects: their own stylesheet, in a shadow root -------------------------------
// `styles: { css, sources? }` (paths relative to root) names the project's own Tailwind 4 entry
// stylesheet. It compiles as written, with @source for the project's sources and the store's
// <project>/ folder, and is served only as a string: <ProjectScope> loads it on mount and adopts it
// inside a shadow root, so its :root tokens, preflight and body styles never reach the page.
const styledProjects = Object.entries(registry)
  .filter(([, cfg]) => cfg && cfg.root && cfg.styles && cfg.styles.css)
  .flatMap(([name, cfg]) => {
    if (!existsSync(resolve(cfg.root, 'node_modules/tailwindcss'))) {
      console.warn(`[pages] skipping ${name}'s styles: no node_modules/tailwindcss under ${cfg.root} (install its dependencies)`)
      return []
    }
    const lines = [
      `@import ${cssPath(resolve(cfg.root, cfg.styles.css))};`,
      ...(cfg.styles.sources || ['src']).map(s => `@source ${cssPath(resolve(cfg.root, s))};`),
      `@source ${cssPath(resolve(plansDir, name))};`,
    ]
    writeFileSync(resolve(generatedDir, `${name}.styles.css`), lines.join('\n') + '\n')
    return [name]
  })
const projectStylesId = 'virtual:page-project-styles'
function projectStyles() {
  return {
    name: 'project-styles',
    resolveId: id => (id === projectStylesId ? '\0' + projectStylesId : null),
    load: id => id === '\0' + projectStylesId
      ? `export default {${styledProjects.map(n => `${JSON.stringify(n)}: () => import(${JSON.stringify(`/src/generated/${n}.styles.css?inline`)}).then(m => m.default)`).join(', ')}}`
      : null,
  }
}

function projectScopeStyles() {
  return {
    name: 'project-scope-styles',
    configureServer(server) {
      projectScopes.forEach(scope => server.watcher.add(scope.watchDirs))
      server.watcher.on('change', file => {
        if (!/\.(ts|tsx)$/.test(file)) return
        projectScopes.filter(scope => scope.watchDirs.some(d => file.startsWith(d + '/'))).forEach(scope => compileProjectScope(scope))
      })
    },
  }
}

function projectAlias() {
  return {
    name: 'per-page-project-alias',
    enforce: 'pre', // resolve project "@/…" before Vite's static alias plugin
    async resolveId(source, importer) {
      if (!importer || source[0] === '\0') return null
      const proj = projectOf(importer)
      if (!proj) return null
      const aliases = registry[proj].aliases || {}
      for (const [key, sub] of Object.entries(aliases)) {
        if (source === key || source.startsWith(key + '/')) {
          const target = resolve(registry[proj].root, sub) + source.slice(key.length)
          const r = await this.resolve(target, importer, { skipSelf: true })
          if (r) return r.id
        }
      }
      return null
    },
  }
}

// Pages are discovered by the client's import.meta.glob, so without this every /p/ and /t/ URL answers 200.
function pageStatus() {
  const findPageFile = (route, slug) => {
    const dir = route === 't' ? resolve(plansDir, 'templates') : plansDir
    return ['.page.tsx', '.plan.tsx'].map(ext => resolve(dir, slug + ext)).find(file => existsSync(file))
  }
  const isPageSlug = (route, slug) =>
    route === 't' ? /^[\w-]+$/.test(slug) : /^[\w-]+(\/[\w-]+)?$/.test(slug) && !slug.startsWith('templates/')
  return {
    name: 'page-status',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next()
        const match = (req.url || '').split('?')[0].match(/^\/(p|t)\/(.+?)\/?$/)
        if (!match) return next()
        const [, route, encodedSlug] = match
        const slug = decodeURIComponent(encodedSlug)
        if (isPageSlug(route, slug) && findPageFile(route, slug)) return next()
        try {
          const html = await server.transformIndexHtml(req.url, readFileSync(resolve(here, 'index.html'), 'utf8'))
          res.statusCode = 404
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.end(req.method === 'HEAD' ? undefined : html)
        } catch (error) {
          next(error)
        }
      })
    },
  }
}

// Plans live in the parent of the Vite root, which the dev watcher doesn't track — so a
// newly-added *.plan.tsx wouldn't appear without a restart. Watch the plans dir and, on
// add/remove, invalidate main.tsx (the glob owner) + full-reload so the registry re-expands.
function planApi() {
  return {
    name: 'plan-api',
    configureServer(server) {
      server.middlewares.use('/api/state/', (req, res, next) => {
        const slug = cleanSlug(decodeURIComponent((req.url || '').replace(/^\//, '').split('?')[0]))
        if (!slug) { res.statusCode = 400; return res.end('{"error":"bad slug"}') }
        const file = resolve(plansDir, `${slug}.state.json`)
        if (req.method === 'GET') {
          res.setHeader('content-type', 'application/json')
          return res.end(existsSync(file) ? readFileSync(file, 'utf8') : '{}')
        }
        if (req.method === 'POST' || req.method === 'PUT') {
          let body = ''
          req.on('data', c => (body += c))
          req.on('end', () => {
            try {
              JSON.stringify(JSON.parse(body)) // validate
              writeFileSync(file, body)
              res.setHeader('content-type', 'application/json')
              res.end('{"ok":true}')
            } catch {
              res.statusCode = 400
              res.end('{"ok":false,"error":"invalid json"}')
            }
          })
          return
        }
        next()
      })
      server.middlewares.use('/api/asset/', (req, res, next) => {
        const head = req.method === 'HEAD'
        if (req.method !== 'GET' && !head) return next()
        const parts = decodeURIComponent((req.url || '').replace(/^\//, '').split('?')[0]).split('/')
        const slug = cleanSlug(parts[0])
        const name = parts.slice(1).join('/')
        if (!slug || !name) { res.statusCode = 400; return res.end(head ? undefined : 'bad request') }
        const dir = resolve(plansDir, `${slug}-assets`)
        const file = resolve(dir, name)
        const ok = file.startsWith(dir + '/') && existsSync(file) && statSync(file).isFile()
        // HEAD is the existence-probe: always 200, presence in a header — so a missing asset
        // doesn't log a console 404. GET serves the bytes (404 only if probed-then-deleted).
        if (head) {
          res.statusCode = 200
          res.setHeader('x-asset-present', ok ? '1' : '0')
          return res.end()
        }
        if (!ok) { res.statusCode = 404; return res.end('not found') }
        res.setHeader('content-type', MIME[extname(name).toLowerCase()] || 'application/octet-stream')
        res.setHeader('cache-control', 'no-cache')
        // Honor HTTP Range — <video> needs 206 partial responses to load/seek (without it
        // Chromium often won't play the file at all, which showed as a white frame).
        const size = statSync(file).size
        res.setHeader('accept-ranges', 'bytes')
        const range = req.headers.range
        const m = typeof range === 'string' && range.match(/^bytes=(\d*)-(\d*)$/)
        if (m && (m[1] || m[2])) {
          let start = m[1] ? parseInt(m[1], 10) : 0
          let end = m[2] ? parseInt(m[2], 10) : size - 1
          if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
            res.statusCode = 416
            res.setHeader('content-range', `bytes */${size}`)
            return res.end()
          }
          end = Math.min(end, size - 1)
          res.statusCode = 206
          res.setHeader('content-range', `bytes ${start}-${end}/${size}`)
          res.setHeader('content-length', end - start + 1)
          return createReadStream(file, { start, end }).pipe(res)
        }
        res.setHeader('content-length', size)
        return createReadStream(file).pipe(res)
      })
    },
  }
}

// Live GitHub PR status for the shared <PrStatus> component:
//   GET /api/gh/pr/<n>   → { ok, number, state, isDraft, merge, checks, url, title }
// Shells out to the repo's `gh` CLI (inherits the user's auth), cwd-pinned to the repo root so
// the PR number resolves against this repo. Results cached ~20s so a page full of <PrStatus> (and
// its poll loop) doesn't spawn a `gh` per render. Strictly read-only (`gh pr view`).
function ghApi() {
  const cache = new Map() // "cwd#n" -> { at, body }
  const TTL = 20_000
  const run = (n, cwd) =>
    new Promise(resolve => {
      execFile(
        'gh',
        ['pr', 'view', String(n), '--json', 'number,state,isDraft,mergeStateStatus,statusCheckRollup,url,title'],
        { cwd: cwd || repo, timeout: 12_000, maxBuffer: 4 << 20 },
        (err, stdout) => {
          if (err) return resolve({ ok: false, error: String(err.message || err).split('\n')[0] })
          try {
            const d = JSON.parse(stdout)
            const rollup = Array.isArray(d.statusCheckRollup) ? d.statusCheckRollup : []
            const concl = c => c.conclusion || c.state // checks use conclusion; statuses use state
            const fail = rollup.some(c => ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ERROR', 'ACTION_REQUIRED'].includes(concl(c)))
            const pending = rollup.some(c => c.status && c.status !== 'COMPLETED')
            const checks = rollup.length === 0 ? 'none' : fail ? 'fail' : pending ? 'pending' : 'pass'
            resolve({ ok: true, number: d.number, state: d.state, isDraft: !!d.isDraft, merge: d.mergeStateStatus, checks, url: d.url, title: d.title })
          } catch (e) {
            resolve({ ok: false, error: 'parse error' })
          }
        },
      )
    })
  return {
    name: 'plan-gh-api',
    configureServer(server) {
      // Where the QR short-link server (page-assets/qr-short-links.mjs) is listening, so QR
      // components can encode short codes without hard-coding the LAN address. Read-only. While an
      // HTTPS tunnel (tunnel-api.mjs) covers it, the base is the tunnel URL and lanBase the LAN one.
      server.middlewares.use('/api/short-links', (req, res, next) => {
        if (req.method !== 'GET') return next()
        res.setHeader('content-type', 'application/json')
        try {
          const { base, pid } = JSON.parse(readFileSync(resolve(plansDir, '.page-assets/.short-links.json'), 'utf8'))
          process.kill(pid, 0)
          res.end(JSON.stringify({ base: tunnelledShortLinkBase() ?? base, lanBase: base }))
        } catch {
          res.end('{"base":null}')
        }
      })
      server.middlewares.use('/api/gh/pr/', async (req, res, next) => {
        if (req.method !== 'GET') return next()
        const raw = (req.url || '').replace(/^\//, '')
        const n = (decodeURIComponent(raw.split('?')[0]).match(/^\d+$/) || [])[0]
        // Optional ?project=<name> → run gh in that bound project's repo (central store: the
        // daemon's own cwd ~/projects is not a repo, so PR status needs the project's root).
        const projParam = new URLSearchParams(raw.split('?')[1] || '').get('project')
        const cwd = projParam && registry[projParam] ? resolve(registry[projParam].root) : repo
        res.setHeader('content-type', 'application/json')
        if (!n) { res.statusCode = 400; return res.end('{"ok":false,"error":"bad pr number"}') }
        const key = `${cwd}#${n}`
        const hit = cache.get(key)
        const fresh = hit && Date.now() - hit.at < TTL
        const body = fresh ? hit.body : await run(n, cwd)
        if (!fresh) cache.set(key, { at: Date.now(), body })
        res.end(JSON.stringify(body))
      })
    },
  }
}

// Sharing (backed by .page-assets/share.mjs — export/publish/ngrok/status). The ShareBar in
// every plan header (dev-only) polls GET /api/share/status for the Vercel + ngrok chips and
// POSTs actions here. share.mjs prints one JSON line to stdout; we relay it verbatim, so CLI
// failures (vercel not installed / not authed, ngrok missing) arrive as structured
// { ok:false, reason, hint } instead of 500s.
function shareApi() {
  const script = resolve(plansDir, '.page-assets/share.mjs')
  const ACTIONS = ['publish', 'unpublish', 'export', 'ngrok-up', 'ngrok-down', 'sweep']
  const runShare = args =>
    new Promise(done => {
      execFile(process.execPath, [script, ...args], { cwd: repo, timeout: 360_000, maxBuffer: 16 << 20 }, (err, stdout) => {
        const last = String(stdout || '').trim().split('\n').pop() || ''
        try { done(JSON.parse(last)) } catch { done({ ok: false, error: String(err?.message || 'share.mjs produced no JSON').slice(0, 400) }) }
      })
    })
  let statusCache = null
  return {
    name: 'plan-share-api',
    configureServer(server) {
      server.middlewares.use('/api/share', (req, res, next) => {
        const path = decodeURIComponent((req.url || '').replace(/^\//, '').split('?')[0])
        res.setHeader('content-type', 'application/json')
        if (req.method === 'GET' && (path === '' || path === 'status')) {
          const fresh = statusCache && Date.now() - statusCache.at < 10_000
          const p = fresh ? Promise.resolve(statusCache.body) : runShare(['status']).then(body => {
            statusCache = { at: Date.now(), body }
            return body
          })
          p.then(body => res.end(JSON.stringify(body)))
          return
        }
        if (req.method === 'POST') {
          let body = ''
          req.on('data', c => (body += c))
          req.on('end', async () => {
            const j = (() => { try { return JSON.parse(body || '{}') } catch { return {} } })()
            const action = ACTIONS.includes(j.action) ? j.action : null
            const slug = cleanSlug(path)
            const needsSlug = action && !['ngrok-up', 'ngrok-down', 'sweep'].includes(action)
            if (!action || (needsSlug && !slug)) { res.statusCode = 400; return res.end('{"ok":false,"error":"bad action or slug"}') }
            const args = needsSlug ? [action, slug] : [action]
            if (Number.isFinite(j.ttl)) args.push('--ttl', String(j.ttl))
            statusCache = null
            res.end(JSON.stringify(await runShare(args)))
          })
          return
        }
        next()
      })
    },
  }
}

function watchPlans() {
  return {
    name: 'watch-plans',
    configureServer(server) {
      // Watch the DIRECTORY, not glob patterns: chokidar emits add/unlink for
      // files under a watched dir (recursively — this covers project-bound
      // subdirs and templates/), but a glob string passed to .add() is treated
      // as a literal path and never fires — so newly created pages 404 until
      // restart. node_modules is excluded by Vite's default watch.ignored.
      server.watcher.add(plansDir)
      const onChange = file => {
        if (!file.endsWith('.page.tsx') && !file.endsWith('.plan.tsx')) return
        const mods = server.moduleGraph.getModulesByFile(mainFile)
        mods?.forEach(m => server.moduleGraph.invalidateModule(m))
        server.ws.send({ type: 'full-reload' })
      }
      server.watcher.on('add', onChange)
      server.watcher.on('unlink', onChange)
    },
  }
}

export default defineConfig({
  root: here,
  plugins: [react(), tailwindcss(), pageStatus(), projectAlias(), projectScopeStyles(), projectStyles(), planApi(), ghApi(), shareApi(), tunnelApi({ plansDir, daemonPort }), watchPlans()],
  define: { __PAGE_STATIC__: 'false' },
  // Inline, so Vite never loads a stale postcss.config.cjs left in the store by the Tailwind 3 setup.
  css: { postcss: { plugins: [] } },
  resolve: {
    // Real project components import react from their own repo's node_modules; two Reacts break
    // hooks, so always resolve react/react-dom from this app.
    dedupe: ['react', 'react-dom'],
    alias: {
      // the plan component library
      '@page': resolve(here, 'src/lib/page-ui.tsx'),
      '@plan': resolve(here, 'src/lib/page-ui.tsx'), // legacy import specifier
      // catalyst imports next/link; stub it so real components render without a Next router
      'next/link': resolve(here, 'src/stubs/next-link.tsx'),
      // NOTE: project "@/…" imports are resolved per-page by the projectAlias plugin above
      // (keyed off the importing page's project subdir), NOT by a single static alias — one
      // daemon serves pages bound to many different projects.
    },
  },
  server: {
    host: '127.0.0.1',
    port: daemonPort, // per-project override so two repos can serve at once
    strictPort: true, // stable URL for the always-on daemon
    // allow Vite to read real source from the store root (~/projects) plus any registered
    // project root outside it, so project-bound pages can import real components.
    fs: { allow: [repo, ...projectRoots] },
  },
})
