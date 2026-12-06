// Builds node-pty from its (patched) source for this repo's Electron, with node-gyp directly so that Electron's
// headers go to .cache/electron-gyp: @electron/rebuild (electron-builder install-app-deps) always uses
// ~/.electron-gyp. Run by `postinstall`; electron-builder.yml sets npmRebuild: false so packaging reuses this build.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { repo, dirs, repoEnv } from './repo-env.mjs'

// The build's deepest path (a node-addon-api .tlog under node_modules/.pnpm) is 197 characters below the repo, and
// MSBuild fails past Windows' 260-character limit with a cryptic MSB4018: refuse a longer repo path up front
const MAX_REPO_PATH = 62
if (process.platform === 'win32' && repo.length > MAX_REPO_PATH) {
  console.error(
    `\nThe repo path is ${repo.length} characters long:\n  ${repo}\n` +
      `node-pty's native build needs it to be at most ${MAX_REPO_PATH} (Windows' 260-character path limit).\n` +
      'Clone or move the repo to a shorter path, e.g. C:\\Users\\<you>\\code\\sftp-gui, and run pnpm install again.\n'
  )
  process.exit(1)
}

const req = createRequire(join(repo, 'package.json'))
const electronVersion = req('electron/package.json').version
const ptyDir = dirname(req.resolve('node-pty/package.json'))
// The node-gyp @electron/rebuild would use (pinned by pnpm.overrides), reached through electron-builder's own
// dependencies: electron-builder -> app-builder-lib -> @electron/rebuild -> node-gyp
// (a package's own package.json, found from its entry point: some packages do not export ./package.json)
const packageJson = (entry, name) => {
  for (let dir = dirname(entry); dir !== dirname(dir); dir = dirname(dir)) {
    const file = join(dir, 'package.json')
    if (existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).name === name) return file
  }
  throw new Error(`package.json of ${name} not found above ${entry}`)
}
const step = (fromPackageJson, name) => packageJson(createRequire(fromPackageJson).resolve(name), name)
const rebuildPkg = step(step(step(join(repo, 'package.json'), 'electron-builder'), 'app-builder-lib'), '@electron/rebuild')
const nodeGyp = join(dirname(step(rebuildPkg, 'node-gyp')), 'bin', 'node-gyp.js')

const args = [
  nodeGyp,
  'rebuild',
  '--runtime=electron',
  `--target=${electronVersion}`,
  `--arch=${process.arch}`,
  '--dist-url=https://electronjs.org/headers',
  `--devdir=${dirs.electronGyp}`
]
console.log(`Building node-pty for Electron ${electronVersion} in ${ptyDir}`)
const result = spawnSync(process.execPath, args, { cwd: ptyDir, env: repoEnv(), stdio: 'inherit' })
if (result.status !== 0) process.exit(result.status ?? 1)
for (const file of ['conpty.node', 'conpty_console_list.node']) {
  if (process.platform === 'win32' && !existsSync(join(ptyDir, 'build', 'Release', file))) {
    console.error(`node-pty build finished without build/Release/${file}`)
    process.exit(1)
  }
}
