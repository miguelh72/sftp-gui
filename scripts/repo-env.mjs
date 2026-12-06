// Runs a build command with every cache and scratch folder pointed inside this repo (.cache/, git-ignored), so a
// build leaves nothing in the user's profile or %TEMP%. pnpm's own store is the one exception.
//
// Usage (from package.json scripts): node scripts/repo-env.mjs <command> [args...]
// The command line is fixed in package.json; it runs through the shell so that bins on pnpm's PATH resolve.
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const repo = join(dirname(fileURLToPath(import.meta.url)), '..')
const cache = join(repo, '.cache')
export const dirs = {
  // Electron's own download (node_modules/electron/install.js, through @electron/get)
  electron: join(cache, 'electron'),
  // electron-builder's tools (winCodeSign, nsis, ...)
  electronBuilder: join(cache, 'electron-builder'),
  // Electron's headers for node-gyp (scripts/build-native.mjs passes it as --devdir)
  electronGyp: join(cache, 'electron-gyp'),
  // node-gyp, MSBuild, Python and the compiler's scratch files
  tmp: join(cache, 'tmp')
}

export function repoEnv() {
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  return {
    ...process.env,
    electron_config_cache: dirs.electron,
    ELECTRON_BUILDER_CACHE: dirs.electronBuilder,
    npm_config_devdir: dirs.electronGyp,
    TEMP: dirs.tmp,
    TMP: dirs.tmp
  }
}

const isMain = (p) => resolve(p).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase()
if (process.argv[1] && isMain(process.argv[1])) {
  const command = process.argv.slice(2).join(' ')
  if (!command) {
    console.error('usage: node scripts/repo-env.mjs <command> [args...]')
    process.exit(2)
  }
  const result = spawnSync(command, { env: repoEnv(), stdio: 'inherit', shell: true })
  process.exit(result.status ?? 1)
}
