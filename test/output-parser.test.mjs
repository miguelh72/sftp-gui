// parseLsOutput against what sftp prints. No network, no sftp, no dependency: Node's own runner reads the .ts file.
// The `?` lines are as Git for Windows' sftp (OpenSSH 10.3p1) and Debian 13's (10.0) print them.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseLsOutput } from '../src/main/sftp/output-parser.ts'

const names = (raw, directory) => parseLsOutput(raw, directory).map((e) => e.name)
const line = (path, permissions = 'drwxr-xr-x') => `${permissions}    ? nas      nas             2 Dec 30 15:21 ${path}`

test('a server whose lines sftp writes itself: "?" and full paths', () => {
  const raw = [line('/tank/files'), line('/tank/models'), line('/tank/photos')].join('\r\n')
  assert.deepEqual(parseLsOutput(raw, '/tank'), ['files', 'models', 'photos'].map((name) => ({
    name, isDirectory: true, size: 2, modified: 'Dec 30 15:21', permissions: 'drwxr-xr-x', owner: 'nas', group: 'nas'
  })))
})

test('the root directory, and a trailing slash on the listed path', () => {
  assert.deepEqual(names([line('/.'), line('/..'), line('/tank'), line('/etc')].join('\n'), '/'), ['tank', 'etc'])
  assert.deepEqual(names([line('/tank/.'), line('/tank/files')].join('\n'), '/tank/'), ['files'])
})

test('the old numeric format is unchanged', () => {
  const raw = [
    'drwxr-xr-x    2 user     group        4096 Jan  1 12:00 .',
    'drwxr-xr-x    2 user     group        4096 Jan  1 12:00 ..',
    'drwxr-xr-x    2 user     group        4096 Jan  1 12:00 dirname',
    '-rw-r--r--    1 user     group        1234 Jan  1  2025 file name.txt'
  ].join('\r\n')
  assert.deepEqual(parseLsOutput(raw, '/home/user'), [
    { name: 'dirname', isDirectory: true, size: 4096, modified: 'Jan  1 12:00', permissions: 'drwxr-xr-x', owner: 'user', group: 'group' },
    { name: 'file name.txt', isDirectory: false, size: 1234, modified: 'Jan  1  2025', permissions: '-rw-r--r--', owner: 'user', group: 'group' }
  ])
})

test('names and folders with spaces', () => {
  const raw = [line('/tank/my files/two  spaces here.txt', '-rw-r--r--'), line('/tank/my files/ leading', '-rw-r--r--')].join('\n')
  assert.deepEqual(names(raw, '/tank/my files'), ['two  spaces here.txt', ' leading'])
})

test('a path that was quoted and escaped in the command is printed as it is', () => {
  for (const directory of ['/t/back\\slash', '/t/quo"te', '/t/star*q?', '/t/a[b]c', '/t/Ünïcödé', '/t//files', '/t/./files']) {
    assert.deepEqual(names([line(`${directory}/.`), line(`${directory}/..`), line(`${directory}/f`)].join('\n'), directory), ['f'], directory)
  }
})

test('a symlink, with and without its target', () => {
  assert.deepEqual(names(line('/tank/link', 'lrwxrwxrwx'), '/tank'), ['link'])
  assert.deepEqual(names(line('/tank/link -> /target/path', 'lrwxrwxrwx'), '/tank'), ['link -> /target/path'])
  assert.deepEqual(names('lrwxrwxrwx    1 user     group           9 Jan  1 12:00 link -> /target/path', '/tank'), ['link -> /target/path'])
  assert.equal(parseLsOutput(line('/tank/link', 'lrwxrwxrwx'), '/tank')[0].isDirectory, false)
})

test('. and .. never come back: recursive delete would walk out of the folder', () => {
  assert.deepEqual(names([line('/tank/.'), line('/tank/..'), line('/tank/..hidden')].join('\n'), '/tank'), ['..hidden'])
  // Even when the printed path is not the one that was asked for
  assert.deepEqual(names([line('/other/.'), line('/other/..'), line('/other/files')].join('\n'), '/tank'), [])
  // A folder whose name only starts like the listed one
  assert.deepEqual(names(line('/tank2/files'), '/tank'), [])
})

test('a single file listed by its path is not an entry of itself', () => {
  assert.deepEqual(names(line('/tank/note one.txt', '-rw-r--r--'), '/tank/note one.txt'), [])
})

test('a file name with an arrow in it', () => {
  assert.deepEqual(names(line('/tank/x -> y.txt', '-rw-r--r--'), '/tank'), ['x -> y.txt'])
})

test('other output is ignored', () => {
  assert.deepEqual(names('sftp> ls -la "/tank"\r\nCan\'t ls: "/tank" not found\r\n', '/tank'), [])
})
