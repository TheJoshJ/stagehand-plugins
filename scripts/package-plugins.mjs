#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const repoRoot = path.resolve(__dirname, '..')
const pluginsRoot = path.join(repoRoot, 'plugins')
const distDir = path.join(repoRoot, 'dist-zips')

const args = process.argv.slice(2)
const checkOnly = args.includes('--check')

const REQUIRED_STRING_FIELDS = ['id', 'name', 'version', 'description']
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

function resolveInsideDir(baseDir, relPath) {
  const full = path.resolve(baseDir, relPath)
  const rel = path.relative(baseDir, full)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null
  }
  return full
}

function validatePlugin(dirName) {
  const errors = []
  const pluginDir = path.join(pluginsRoot, dirName)
  const manifestPath = path.join(pluginDir, 'plugin.json')

  if (!fs.existsSync(manifestPath)) {
    errors.push('missing plugin.json')
    return { dirName, pluginDir, manifest: null, errors }
  }

  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch (err) {
    errors.push(`invalid plugin.json (${err instanceof Error ? err.message : String(err)})`)
    return { dirName, pluginDir, manifest: null, errors }
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    errors.push('plugin.json must be a JSON object')
    return { dirName, pluginDir, manifest: null, errors }
  }

  for (const field of REQUIRED_STRING_FIELDS) {
    if (typeof manifest[field] !== 'string' || !manifest[field].trim()) {
      errors.push(`missing or empty required field "${field}"`)
    }
  }

  if (manifest.entry == null && manifest.ui == null) {
    errors.push('plugin must declare "entry" or "ui"')
  }

  if (typeof manifest.id === 'string' && manifest.id !== dirName) {
    errors.push(`manifest id "${manifest.id}" does not match directory name "${dirName}"`)
  }

  if (typeof manifest.version === 'string' && manifest.version.trim() && !SEMVER_RE.test(manifest.version.trim())) {
    errors.push(`invalid version "${manifest.version}" (expected semver like 1.0.0)`)
  }

  if (!Array.isArray(manifest.permissions)) {
    errors.push('required field "permissions" must be an array')
  } else if (manifest.permissions.some((p) => typeof p !== 'string' || !p.trim())) {
    errors.push('"permissions" must contain only non-empty strings')
  }

  for (const fileField of ['entry', 'ui', 'setupUi']) {
    if (manifest[fileField] === undefined || manifest[fileField] === null) continue
    if (typeof manifest[fileField] !== 'string' || !manifest[fileField].trim()) {
      errors.push(`field "${fileField}" must be a non-empty string when provided`)
      continue
    }
    const targetPath = resolveInsideDir(pluginDir, manifest[fileField])
    if (!targetPath) {
      errors.push(`field "${fileField}" path "${manifest[fileField]}" escapes plugin directory`)
      continue
    }
    if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
      errors.push(`declared ${fileField} file "${manifest[fileField]}" does not exist`)
      continue
    }
    if (fileField === 'entry' && /\.(?:m?c?js)$/i.test(targetPath)) {
      const check = spawnSync(process.execPath, ['--check', targetPath], { encoding: 'utf8' })
      if (check.error) {
        errors.push(`failed to syntax-check ${manifest[fileField]}: ${check.error.message}`)
      } else if (check.status !== 0) {
        const detail = (check.stderr || check.stdout || 'syntax error').trim().split(/\r?\n/)[0]
        errors.push(`syntax check failed for ${manifest[fileField]}: ${detail}`)
      }
    }
  }

  return { dirName, pluginDir, manifest, errors }
}

function listPluginDirs() {
  if (!fs.existsSync(pluginsRoot)) {
    throw new Error(`Plugins directory not found: ${pluginsRoot}`)
  }
  return fs
    .readdirSync(pluginsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== 'obs-controls')
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((d) => d.name)
}

function main() {
  // Stagehand 0.3.2 resolves these URLs inside the plugin. New hosts serve their own UI kit.
  const sdkDir = path.join(repoRoot, 'sdk')
  const uiFiles = ['stagehand.js', 'icons.js', 'Tabler-LICENSE', 'plugins.css', 'stagehand.css', 'figtree.woff2', 'Figtree-LICENSE']
    .map(name => '__ui__/v1/' + name)
  for (const file of uiFiles) {
    if (!fs.statSync(path.join(sdkDir, file)).isFile()) throw new Error('Missing UI asset: ' + file)
  }

  const dirs = listPluginDirs()
  if (dirs.length === 0) {
    console.error('No plugin directories found under plugins/.')
    process.exit(1)
  }

  const results = dirs.map(validatePlugin)
  let failed = 0

  for (const res of results) {
    if (res.errors.length > 0) {
      failed += 1
      console.error(`FAIL ${res.dirName}:`)
      for (const msg of res.errors) {
        console.error(`  - ${msg}`)
      }
    } else if (checkOnly) {
      console.log(`OK   ${res.manifest.id} v${res.manifest.version} (${res.manifest.name})`)
    }
  }

  if (failed > 0) {
    console.error(`\nPlugin validation failed: ${failed} of ${results.length} plugin(s) have errors.`)
    process.exit(1)
  }

  if (checkOnly) {
    console.log(`\nValidated ${results.length} plugins successfully.`)
    return
  }

  const repo = process.env.REPO
  if (!repo || !repo.trim()) {
    console.error('REPO environment variable is required in publish mode (e.g. REPO=TheJoshJ/stagehand-plugins).')
    process.exit(1)
  }

  fs.mkdirSync(distDir, { recursive: true })
  const entries = []

  for (const { dirName, pluginDir, manifest } of results) {
    const zipName = `${manifest.id}-v${manifest.version}.zip`
    const zipPath = path.join(distDir, zipName)
    fs.rmSync(zipPath, { force: true })

    execFileSync(
      'zip',
      ['-r', zipPath, '.', '-x', '.DS_Store', '*/.DS_Store', 'Thumbs.db', '*/Thumbs.db'],
      { cwd: pluginDir, stdio: 'inherit' }
    )

    execFileSync('zip', [zipPath, ...uiFiles], { cwd: sdkDir, stdio: 'inherit' })

    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex')

    let bannerUrl = manifest.bannerUrl
    if (!bannerUrl) {
      for (const candidate of ['banner.png', 'banner.webp', 'banner.jpg']) {
        if (fs.existsSync(path.join(pluginDir, candidate))) {
          bannerUrl = `https://raw.githubusercontent.com/${repo}/main/plugins/${dirName}/${candidate}`
          break
        }
      }
    }

    const entry = {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      author: manifest.author,
      homepage: manifest.homepage,
      icon: manifest.icon,
      bannerUrl,
      tags: Array.isArray(manifest.tags) && manifest.tags.length > 0 ? manifest.tags : undefined,
      screenshots: Array.isArray(manifest.screenshots) && manifest.screenshots.length > 0 ? manifest.screenshots : undefined,
      changelog: typeof manifest.changelog === 'string' && manifest.changelog.trim() ? manifest.changelog.trim() : undefined,
      permissions: manifest.permissions || [],
      downloadUrl: `https://github.com/${repo}/releases/download/plugins-latest/${zipName}`,
      sha256
    }

    for (const k of Object.keys(entry)) {
      if (entry[k] === undefined) delete entry[k]
    }
    entries.push(entry)
  }

  const feed = { name: repo.split('/')[1] || 'Plugins', plugins: entries }
  fs.writeFileSync(path.join(repoRoot, 'plugins.json'), JSON.stringify(feed, null, 2) + '\n')
  console.log(`\nPackaged ${entries.length} plugins and wrote plugins.json.`)
}

main()
