import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  githubSourceMetadataFor,
  githubSourceStatsFor,
  manifestAtInstallTarget,
  selectGitHubSourceStatsEntries,
  sourceManifestUrl,
} from './lib/github-source-stats.mjs'

const scripts = fileURLToPath(new URL('.', import.meta.url))
const ROOT = 'https://github.com/FelixRaySun/dsh-session-cleanup'
const SUB = 'https://github.com/Owner/repo/tree/main/packages/plugin'
const TARBALL = 'https://github.com/Owner/tarball-repo'
const NPM = 'https://github.com/Owner/published'

test('selection covers GitHub-only root, subpath and tarball entries, never npm rows', () => {
  const entries = [
    { url: ROOT }, { url: SUB }, { url: TARBALL, tarball: 'https://github.com/Owner/tarball-repo/releases/download/v1.2.3/plugin-1.2.3.tgz' },
    { url: NPM }, { url: 'https://gitlab.com/Owner/other' },
  ]
  const npm = { [NPM]: { npm: 'published-pkg', version: '2.0.0' } }
  assert.deepEqual(selectGitHubSourceStatsEntries(entries, npm).map(e => e.url), [ROOT, SUB, TARBALL])
  assert.deepEqual(selectGitHubSourceStatsEntries(entries, npm, 'FelixRaySun/dsh-session-cleanup').map(e => e.url), [ROOT])
})

test('manifest URL matches the install target: HEAD, tree ref/subpath, release tag', () => {
  assert.equal(sourceManifestUrl({ url: ROOT }), 'https://raw.githubusercontent.com/FelixRaySun/dsh-session-cleanup/HEAD/package.json')
  assert.equal(sourceManifestUrl({ url: SUB }), 'https://raw.githubusercontent.com/Owner/repo/main/packages/plugin/package.json')
  assert.equal(sourceManifestUrl({ url: TARBALL, tarball: 'https://github.com/Owner/tarball-repo/releases/download/v1.2.3/plugin-1.2.3.tgz' }),
    'https://raw.githubusercontent.com/Owner/tarball-repo/v1.2.3/package.json')
  assert.equal(sourceManifestUrl({ url: 'https://github.com/Owner/repo/tree/main/../evil' }), null)
})

test('manifest reader rejects non-semver versions and oversized files', async () => {
  const request = async () => ({ ok: true, body: [Buffer.from(JSON.stringify({ version: '1.2.3' }))] })
  assert.equal(await manifestAtInstallTarget({ url: ROOT }, request), '1.2.3')
  const bad = async () => ({ ok: true, body: [Buffer.from(JSON.stringify({ version: 'not-semver' }))] })
  assert.equal(await manifestAtInstallTarget({ url: ROOT }, bad), null)
  const huge = async () => ({ ok: true, body: [Buffer.alloc(1024 * 1024 + 1, 'a')] })
  assert.equal(await manifestAtInstallTarget({ url: ROOT }, huge), null)
})

test('statistics and metadata keep npm and GitHub download fields separate', () => {
  const row = githubSourceStatsFor({ url: ROOT }, { downloads: 8 }, '2026-12-31T00:00:00.000Z')
  assert.equal(row.githubReleaseDownloads, 8)
  assert.equal(row.checkedAt, '2026-12-31T00:00:00.000Z')
  assert.equal('downloads' in row, false)
  assert.deepEqual(githubSourceMetadataFor({ url: ROOT }, { ...row, version: '1.2.4' }), {
    version: '1.2.4', githubReleaseDownloads: 8, githubReleaseDownloadsCheckedAt: '2026-12-31T00:00:00.000Z',
  })
  assert.deepEqual(githubSourceMetadataFor({ url: ROOT }, { version: 'bad' }), {})
})

test('probe writes target version and Release totals, preserves prior values on failure', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'github-source-stats-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'data/plugins'), { recursive: true })
  writeFileSync(join(dir, 'data/plugins/FelixRaySun__dsh-session-cleanup.yml'), `url: ${ROOT}\nname: FelixRaySun/dsh-session-cleanup\ncategory: session\ndescription:\n  en: Description.\n`)
  writeFileSync(join(dir, 'fetch-stub.mjs'), `
    import fs from 'node:fs'
    const replies = JSON.parse(fs.readFileSync('replies.json', 'utf8'))
    globalThis.fetch = async (url, options) => {
      const reply = replies[String(url)] ?? { status: 404 }
      return { ok: reply.status === 200, status: reply.status, json: async () => reply.body, text: async () => JSON.stringify(reply.body) }
    }
  `)
  writeFileSync(join(dir, 'package.json'), '{}')
  writeFileSync(join(dir, 'replies.json'), JSON.stringify({
    'https://api.github.com/graphql': { status: 200, body: { data: { r0: { isPrivate: false, stargazerCount: 1,
      releases: { nodes: [{ id: 'r1', isDraft: false, releaseAssets: { nodes: [{ id: 'a1', downloadCount: 8 }], pageInfo: { hasNextPage: false, endCursor: null } } }],
        pageInfo: { hasNextPage: false, endCursor: null } } } } } },
    'https://raw.githubusercontent.com/FelixRaySun/dsh-session-cleanup/HEAD/package.json': { status: 200, body: { version: '1.2.4' } },
  }))
  writeFileSync(join(dir, 'data/npm-map.json'), JSON.stringify({ [ROOT]: { npm: null, version: null, checkedAt: '2026-12-30' } }))
  writeFileSync(join(dir, 'data/github-source-stats.json'), JSON.stringify({
    [ROOT]: { version: '1.2.3', githubReleaseDownloads: 7, githubReleaseDownloadsCheckedAt: '2026-12-30T00:00:00.000Z' },
  }))
  const run = (name, extra = '') => execFileSync(process.execPath,
    ['--import', pathToFileURL(join(dir, 'fetch-stub.mjs')).href, join(scripts, name), ...extra.split(' ').filter(Boolean)],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_TOKEN: 'test-token', PROBE_ALL: '1' } })
  run('github-source-stats.mjs')
  const row = JSON.parse(readFileSync(join(dir, 'data/github-source-stats.json'), 'utf8'))[ROOT]
  assert.equal(row.version, '1.2.4')
  assert.equal(row.githubReleaseDownloads, 8)
  assert.equal(row.githubReleaseDownloadsCheckedAt, row.checkedAt)
  const firstCheckedAt = row.checkedAt

  // A failing GraphQL + manifest round retains the last complete observation.
  writeFileSync(join(dir, 'replies.json'), '{}')
  run('github-source-stats.mjs')
  const kept = JSON.parse(readFileSync(join(dir, 'data/github-source-stats.json'), 'utf8'))[ROOT]
  assert.equal(kept.version, '1.2.4')
  assert.equal(kept.githubReleaseDownloads, 8)
  assert.equal(kept.checkedAt, firstCheckedAt)
})
