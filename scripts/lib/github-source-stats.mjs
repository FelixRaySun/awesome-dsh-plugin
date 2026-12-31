/** Version and Release-download facts for GitHub-only catalog entries. */

const GITHUB_ENTRY = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\/tree\/([^/?#]+)\/(.+?))?\/?$/
const RELEASE_ASSET = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\/[^/?#]+\.(?:tgz|tar\.gz)$/u
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const MAX_MANIFEST_BYTES = 1024 * 1024
const VERSION_REF_MAX = 256

const repoOf = url => url.replace('https://github.com/', '').replace(/\/$/, '').split('/').slice(0, 2).join('/')

/** Only GitHub-only entries with a GitHub repository URL belong in this probe. */
export function selectGitHubSourceStatsEntries(entries, npmMap = {}, selected = undefined) {
  const target = selected === undefined ? '' : selected
  return entries.filter(entry => {
    if (npmMap[entry.url]?.npm) return false
    if (!GITHUB_ENTRY.test(entry.url)) return false
    if (target === '') return true
    if (target.startsWith('https://')) return entry.url === target
    return repoOf(entry.url)?.toLowerCase() === target.toLowerCase()
  })
}

/** Resolve the exact package.json URL that `dsh plugin add` installs from. */
export function sourceManifestUrl(entry) {
  const source = GITHUB_ENTRY.exec(entry.url)
  if (!source) return null
  const asset = RELEASE_ASSET.exec(entry.tarball ?? '')
  let ref = 'HEAD', subpath = source[3] ?? ''
  if (asset) {
    if (asset[1].toLowerCase() !== source[1].toLowerCase()) return null
    try { ref = decodeURIComponent(asset[2]) } catch { return null }
  } else if (source[2]) {
    // `/tree/<ref>/<subpath>` is a git ref, not a literal HEAD path.
    try { ref = decodeURIComponent(source[2]) } catch { return null }
    subpath = source[3] ?? ''
  }
  const segments = [...subpath.split('/').filter(Boolean).map(part => {
    try { return decodeURIComponent(part) } catch { return null }
  }), 'package.json']
  if (!ref || ref.length > VERSION_REF_MAX || segments.some(part => !part || part === '.' || part === '..' || part.includes('\\'))) return null
  return `https://raw.githubusercontent.com/${source[1]}/${encodeURIComponent(ref)}/${segments.map(encodeURIComponent).join('/')}`
}

/** Read the declared version from the install target's package.json. */
export async function manifestAtInstallTarget(entry, request = globalThis.fetch) {
  const url = sourceManifestUrl(entry)
  if (url === null) return null
  const response = await request(url, { signal: AbortSignal.timeout(15000) })
  if (!response.ok) return null
  let body
  if (response.body) {
    const chunks = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > MAX_MANIFEST_BYTES) return null
      chunks.push(chunk)
    }
    body = Buffer.concat(chunks).toString('utf8')
  } else {
    body = await response.text()
    if (Buffer.byteLength(body) > MAX_MANIFEST_BYTES) return null
  }
  const manifest = JSON.parse(body)
  const version = typeof manifest?.version === 'string' ? manifest.version.trim() : null
  return version && SEMVER.test(version) ? version : null
}

/** Turn one GraphQL repository statistics result into an incremental row. */
export function githubSourceStatsFor(entry, statistics, now = new Date().toISOString()) {
  const row = { checkedAt: now }
  const downloads = statistics?.downloads
  if (Number.isSafeInteger(downloads) && downloads >= 0) {
    row.githubReleaseDownloads = downloads
    row.githubReleaseDownloadsCheckedAt = now
  }
  return row
}

/** Merge a GitHub-only probe row into the catalog entry without touching npm facts. */
export function githubSourceMetadataFor(entry, stored) {
  const result = {}
  if (stored?.version && SEMVER.test(stored.version)) result.version = stored.version
  const downloads = stored?.githubReleaseDownloads
  if (Number.isSafeInteger(downloads) && downloads >= 0 && typeof stored.githubReleaseDownloadsCheckedAt === 'string') {
    result.githubReleaseDownloads = downloads
    result.githubReleaseDownloadsCheckedAt = stored.githubReleaseDownloadsCheckedAt
  }
  return result
}
