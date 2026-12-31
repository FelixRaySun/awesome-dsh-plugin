#!/usr/bin/env node
/**
 * Refresh install-target versions and public Release-asset download totals for
 * GitHub-only catalog entries into data/github-source-stats.json.
 *
 * `probe-downloads.mjs` covers npm's rolling 30-day window; `probe-releases.mjs`
 * covers Release assets only for entries with an author-declared tarball. A
 * plain `github:owner/repo` ("source") entry had neither a `version` nor a
 * download count in plugins.json even when its repository published Releases
 * and declared a version in package.json. dsh-market's card then showed only
 * the GitHub star count.
 *
 * This probe fills that coverage gap with two clearly separated facts:
 *   - `version`: the `version` from package.json at the install target
 *     (default branch HEAD for `github:owner/repo`; the declared `/tree/<ref>/`
 *     subpath for monorepo packages; the release tag when entry.tarball points
 *     at `releases/download/<tag>/...`). This matches what `dsh plugin add`
 *     actually installs, unlike "latest release" which may be ahead of HEAD.
 *   - `githubReleaseDownloads`: cumulative downloads of all non-draft public
 *     Release assets, via the batched GitHub GraphQL statistics helper. It is
 *     lifetime Release-asset traffic, never npm's 30-day download count, so
 *     build-site.mjs keeps `downloads` null and exposes this in its own field.
 *
 * Results: { "<github url>": { version, checkedAt, githubReleaseDownloads?,
 * githubReleaseDownloadsCheckedAt? } }. The file is a committed floor, like
 * data/stars.json: a failed probe keeps the prior observation and its original
 * timestamp rather than publishing a fresh null.
 *
 * Usage: GITHUB_TOKEN=... node scripts/github-source-stats.mjs [--repo=owner/repo]
 */
import fs from 'node:fs'
import { readEntries } from './lib/entries.mjs'
import { repoOf } from './lib/probe-updates-graphql.mjs'
import {
  githubSourceStatsFor,
  manifestAtInstallTarget,
  selectGitHubSourceStatsEntries,
} from './lib/github-source-stats.mjs'
import { repositoryStatistics } from './lib/github-statistics.mjs'

const STATS_FILE = 'data/github-source-stats.json'
const NPM_MAP_FILE = 'data/npm-map.json'
const RECHECK_DAYS = Number(process.env.PROBE_RECHECK_DAYS ?? 1)
const PROBE_ALL = process.env.PROBE_ALL === '1'
const selected = process.argv.find(arg => arg.startsWith('--repo='))?.slice(7)
if (!fs.existsSync(NPM_MAP_FILE)) {
  // Without the npm map every entry would look GitHub-only. probe-npm.mjs
  // always runs first in CI; a bare local run keeps the committed floor.
  console.log(`${NPM_MAP_FILE} does not exist yet — run probe-npm.mjs first`)
  process.exit(0)
}
const previous = fs.existsSync(STATS_FILE) ? JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')) : {}
const npm = JSON.parse(fs.readFileSync(NPM_MAP_FILE, 'utf8'))
const entries = selectGitHubSourceStatsEntries(readEntries(), npm, selected)
const now = new Date().toISOString(), token = process.env.GITHUB_TOKEN

const stale = (entry) => PROBE_ALL
  || !entry?.checkedAt
  || Date.now() - Date.parse(entry.checkedAt) >= RECHECK_DAYS * 86400000
const pending = entries.filter(entry => stale(previous[entry.url]))

let stats = new Map()
if (token && pending.length) {
  stats = await repositoryStatistics(pending.map(entry => repoOf(entry.url)), async query => {
    const response = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': 'awesome-dsh-plugin-github-source-stats' },
      body: JSON.stringify({ query }), signal: AbortSignal.timeout(30000),
    })
    if (!response.ok) throw Error(`HTTP ${response.status}`)
    return await response.json()
  }, { releases: true })
} else if (!token) {
  console.log('no GITHUB_TOKEN — keeping prior GitHub-only versions and Release download counts')
}

let versions = 0, releaseTotals = 0, failed = 0
for (let offset = 0; offset < pending.length; offset += 6) {
  await Promise.all(pending.slice(offset, offset + 6).map(async entry => {
    const fresh = githubSourceStatsFor(entry, stats.get(repoOf(entry.url)), now)
    let observed = fresh.githubReleaseDownloads !== undefined
    try {
      const version = await manifestAtInstallTarget(entry)
      if (version !== null) { fresh.version = version; observed = true }
    } catch { /* a failed manifest read keeps the prior version, never invents one */ }
    if (!observed) { failed++; return }
    // A failed half keeps its prior value AND its original checkedAt, so a
    // retry keeps looking regardless of which source succeeded this run.
    if (fresh.version === undefined && previous[entry.url]?.version !== undefined) {
      fresh.version = previous[entry.url].version
    }
    if (fresh.githubReleaseDownloads === undefined && previous[entry.url]?.githubReleaseDownloads !== undefined) {
      fresh.githubReleaseDownloads = previous[entry.url].githubReleaseDownloads
      fresh.githubReleaseDownloadsCheckedAt = previous[entry.url].githubReleaseDownloadsCheckedAt
    }
    previous[entry.url] = { ...previous[entry.url], ...fresh }
    if (fresh.version !== undefined) versions++
    if (fresh.githubReleaseDownloads !== undefined) releaseTotals++
  }))
}

// A targeted refresh writes only the selected entry's row; an ordinary run
// prunes rows for entries that left the catalog.
if (!selected) {
  const listed = new Set(entries.map(entry => entry.url))
  for (const url of Object.keys(previous)) if (!listed.has(url)) delete previous[url]
}
fs.writeFileSync(STATS_FILE, JSON.stringify(Object.fromEntries(Object.entries(previous).sort(([a], [b]) => a.localeCompare(b))), null, 1) + '\n')
console.log(`GitHub-only stats: ${versions} versions, ${releaseTotals} Release download totals, ${failed} entries without new evidence; ${pending.length} of ${entries.length} probed`)
