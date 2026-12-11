/// <reference path="../../sdk/stagehand-plugin.d.ts" />
(function () {
  'use strict'

  const api = window.stagehandPlugin

  const STORAGE_CONFIG_KEY = 'config'
  const STORAGE_MANUAL_TRACK_KEY = 'manualTrack'
  const STORAGE_MANUAL_ART_KEY = 'manualArt'

  const TWITCH_CHAT_LIMIT = 500
  const TRIGGER_RE = /^![a-z0-9_-]{1,32}$/
  const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i
  const LASTFM_PLACEHOLDER_HASH = '2a96cbd8b46e442fc41c2b86b821562f'

  const VALID_PROVIDERS = ['manual', 'lastfm', 'spotify']
  const VALID_THEMES = ['card', 'compact', 'minimal']
  const LASTFM_IMAGE_PRIORITY = ['mega', 'extralarge', 'large', 'medium', 'small']

  const DEFAULT_OVERLAY = {
    theme: 'card',
    accentColor: '#e53935',
    hideWhenPaused: true,
    showAlbumArt: true,
    showProgress: true,
    showEqualizer: true
  }

  const DEFAULT_CONFIG = {
    provider: 'manual',
    lastfmUsername: '',
    spotifyClientId: '',
    pollIntervalSec: 6,
    enableSongCommand: true,
    songCommandTrigger: '!song',
    songCommandTemplate: 'Now Playing: {title} — {artist}',
    overlay: { ...DEFAULT_OVERLAY }
  }

  // ---- Runtime State ----
  let config = cloneConfig(DEFAULT_CONFIG)
  let track = null
  let canControl = false
  const recent = []
  let manualTrack = null
  let manualArt = null // { assetId, panelUrl, overlayUrl }
  let status = 'ready' // 'ready' | 'connecting' | 'connected' | 'needs_setup' | 'error'
  let lastError = null
  let overlayBaseUrl = ''

  let hasLastfmKey = false
  let hasSpotifySecret = false
  let hasSpotifyRefresh = false

  // Polling & token cache state
  let pollTimer = null
  let pollGeneration = 0
  let pollBackoffMs = 0
  let demoOverride = false

  let spotifyAccessToken = null
  let spotifyTokenExpiresAt = 0
  let spotifyTokenClientId = ''

  // Managed chat command state
  let unregisterSongCommand = null
  let registeredSongTrigger = null

  // Serialized storage write queue
  let persistChain = Promise.resolve()

  // ---- Utilities ----

  function getErrorMessage(err) {
    if (err instanceof Error && err.message) return err.message
    return String(err || 'Unknown error')
  }

  function clampInt(val, min, max, fallback) {
    if (val === undefined || val === null || val === '' || typeof val === 'boolean') {
      return fallback
    }
    const n = Number(val)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, Math.round(n)))
  }

  function clampNonNegInt(val, fallback) {
    if (val === undefined || val === null || val === '' || typeof val === 'boolean') {
      return fallback
    }
    const n = Number(val)
    if (!Number.isFinite(n) || n < 0) return fallback
    return Math.round(n)
  }

  function sanitizeEnum(val, allowed, fallback) {
    const s = typeof val === 'string' ? val.trim() : ''
    return allowed.indexOf(s) !== -1 ? s : fallback
  }

  function sanitizeSingleLine(val, maxLen) {
    if (typeof val !== 'string') return ''
    return val
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, maxLen)
  }

  function sanitizeColor(val, fallback) {
    if (typeof val !== 'string') return fallback
    let c = val.trim()
    if (/^[0-9a-f]{6}$/i.test(c)) c = '#' + c
    return HEX_COLOR_RE.test(c) ? c.toLowerCase() : fallback
  }

  function sanitizeTrigger(val, fallback) {
    if (typeof val !== 'string') return fallback
    const trimmed = val.trim().toLowerCase()
    if (!trimmed || trimmed === '!') return fallback
    const normalized = trimmed.startsWith('!') ? trimmed : '!' + trimmed
    return TRIGGER_RE.test(normalized) ? normalized : fallback
  }

  function sanitizeHttpUrl(val) {
    if (typeof val !== 'string') return ''
    const trimmed = val.trim()
    if (!trimmed) return ''
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.toString()
      }
    } catch {
      // ignore invalid URL
    }
    return ''
  }

  function sanitizeArtUrl(val) {
    if (typeof val !== 'string') return ''
    const trimmed = val.trim()
    if (!trimmed) return ''
    if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(trimmed)) {
      return trimmed
    }
    return sanitizeHttpUrl(trimmed)
  }

  function clampChatText(text) {
    const clean = String(text == null ? '' : text)
      .replace(/[\r\n]+/g, ' ')
      .trim()
    if (clean.length <= TWITCH_CHAT_LIMIT) return clean
    return clean.slice(0, TWITCH_CHAT_LIMIT - 3).trimEnd() + '...'
  }

  function encodeBase64(str) {
    if (typeof btoa === 'function') {
      const bytes = encodeURIComponent(str).replace(/%([0-9A-F]{2})/g, function (_, hex) {
        return String.fromCharCode(parseInt(hex, 16))
      })
      return btoa(bytes)
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(str, 'utf8').toString('base64')
    }
    throw new Error('Base64 encoding is not supported in this environment.')
  }

  function extractAssetList(res) {
    if (Array.isArray(res)) return res
    if (res && typeof res === 'object') {
      if (Array.isArray(res.assets)) return res.assets
      if (Array.isArray(res.files)) return res.files
      if (Array.isArray(res.items)) return res.items
      if (Array.isArray(res.data)) return res.data
    }
    return []
  }

  function getOverlayUrl() {
    if (!overlayBaseUrl) return ''
    return overlayBaseUrl.replace(/\/+$/, '') + '/'
  }

  function rewriteOverlayOrigin(urlStr) {
    if (!urlStr || !overlayBaseUrl) return urlStr || ''
    try {
      const target = new URL(urlStr)
      const base = new URL(overlayBaseUrl)
      if (
        target.hostname === '127.0.0.1' &&
        base.hostname === '127.0.0.1' &&
        target.port !== base.port
      ) {
        target.port = base.port
        return target.toString()
      }
    } catch {
      // Leave non-standard URLs untouched
    }
    return urlStr
  }

  // ---- Cloning & Sanitization ----

  function cloneOverlayConfig(ov) {
    const src = ov && typeof ov === 'object' ? ov : DEFAULT_OVERLAY
    return {
      theme: src.theme,
      accentColor: src.accentColor,
      hideWhenPaused: Boolean(src.hideWhenPaused),
      showAlbumArt: Boolean(src.showAlbumArt),
      showProgress: Boolean(src.showProgress),
      showEqualizer: Boolean(src.showEqualizer)
    }
  }

  function cloneConfig(cfg) {
    const src = cfg && typeof cfg === 'object' ? cfg : DEFAULT_CONFIG
    return {
      provider: src.provider,
      lastfmUsername: src.lastfmUsername,
      spotifyClientId: src.spotifyClientId,
      pollIntervalSec: src.pollIntervalSec,
      enableSongCommand: Boolean(src.enableSongCommand),
      songCommandTrigger: src.songCommandTrigger,
      songCommandTemplate: src.songCommandTemplate,
      overlay: cloneOverlayConfig(src.overlay)
    }
  }

  function cloneTrack(t) {
    if (!t || typeof t !== 'object') return null
    const out = {
      title: t.title || '',
      artist: t.artist || '',
      album: t.album || '',
      artUrl: t.artUrl || '',
      isPlaying: Boolean(t.isPlaying),
      durationMs: clampNonNegInt(t.durationMs, 0),
      progressMs: clampNonNegInt(t.progressMs, 0),
      updatedAt: Number.isFinite(Number(t.updatedAt)) ? Number(t.updatedAt) : Date.now(),
      url: t.url || '',
      provider: t.provider || 'manual'
    }
    if (t.artPanelUrl) out.artPanelUrl = t.artPanelUrl
    if (t.artOverlayUrl) out.artOverlayUrl = t.artOverlayUrl
    if (t.artAssetId) out.artAssetId = t.artAssetId
    return out
  }

  function sanitizeOverlayPatch(raw, base) {
    const current = cloneOverlayConfig(base || DEFAULT_OVERLAY)
    if (!raw || typeof raw !== 'object') return current
    if (Object.prototype.hasOwnProperty.call(raw, 'theme')) {
      current.theme = sanitizeEnum(raw.theme, VALID_THEMES, current.theme)
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'accentColor')) {
      current.accentColor = sanitizeColor(raw.accentColor, current.accentColor)
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'hideWhenPaused')) {
      current.hideWhenPaused = Boolean(raw.hideWhenPaused)
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'showAlbumArt')) {
      current.showAlbumArt = Boolean(raw.showAlbumArt)
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'showProgress')) {
      current.showProgress = Boolean(raw.showProgress)
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'showEqualizer')) {
      current.showEqualizer = Boolean(raw.showEqualizer)
    }
    return current
  }

  function sanitizeStoredConfig(raw) {
    if (!raw || typeof raw !== 'object') return cloneConfig(DEFAULT_CONFIG)
    return {
      provider: sanitizeEnum(raw.provider, VALID_PROVIDERS, DEFAULT_CONFIG.provider),
      lastfmUsername: sanitizeSingleLine(raw.lastfmUsername, 120),
      spotifyClientId: sanitizeSingleLine(raw.spotifyClientId, 120),
      pollIntervalSec: clampInt(raw.pollIntervalSec, 3, 30, DEFAULT_CONFIG.pollIntervalSec),
      enableSongCommand:
        typeof raw.enableSongCommand === 'boolean'
          ? raw.enableSongCommand
          : DEFAULT_CONFIG.enableSongCommand,
      songCommandTrigger: sanitizeTrigger(raw.songCommandTrigger, DEFAULT_CONFIG.songCommandTrigger),
      songCommandTemplate:
        sanitizeSingleLine(raw.songCommandTemplate, 300) || DEFAULT_CONFIG.songCommandTemplate,
      overlay: sanitizeOverlayPatch(raw.overlay, DEFAULT_OVERLAY)
    }
  }

  function sanitizeStoredArt(raw) {
    if (!raw || typeof raw !== 'object') return null
    const assetId = typeof raw.assetId === 'string' ? raw.assetId.trim() : ''
    const panelUrl = typeof raw.panelUrl === 'string' ? raw.panelUrl.trim() : ''
    const overlayUrl = rewriteOverlayOrigin(
      typeof raw.overlayUrl === 'string' ? raw.overlayUrl.trim() : ''
    )
    if (!assetId && !panelUrl && !overlayUrl) return null
    return { assetId, panelUrl, overlayUrl }
  }

  function sanitizeStoredManualTrack(raw) {
    if (!raw || typeof raw !== 'object') return null
    const title = sanitizeSingleLine(raw.title, 200)
    if (!title) return null
    const durationMs = clampNonNegInt(raw.durationMs, 0)
    const rawProgress = clampNonNegInt(raw.progressMs, 0)
    const progressMs = durationMs > 0 ? Math.min(rawProgress, durationMs) : rawProgress
    const out = {
      title,
      artist: sanitizeSingleLine(raw.artist, 200),
      album: sanitizeSingleLine(raw.album, 200),
      artUrl: sanitizeArtUrl(raw.artUrl),
      isPlaying: raw.isPlaying !== false,
      durationMs,
      progressMs,
      updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : Date.now(),
      url: sanitizeHttpUrl(raw.url),
      provider: 'manual'
    }
    const panelUrl = typeof raw.artPanelUrl === 'string' ? raw.artPanelUrl.trim() : ''
    const overlayUrl = rewriteOverlayOrigin(
      typeof raw.artOverlayUrl === 'string' ? raw.artOverlayUrl.trim() : ''
    )
    const assetId = typeof raw.artAssetId === 'string' ? raw.artAssetId.trim() : ''
    if (panelUrl) out.artPanelUrl = panelUrl
    if (overlayUrl) out.artOverlayUrl = overlayUrl
    if (assetId) out.artAssetId = assetId
    return out
  }

  // ---- Persistence ----

  function enqueuePersist(fn, label) {
    persistChain = persistChain
      .then(fn)
      .catch(function (err) {
        api.log.error('Failed to persist ' + label + ':', getErrorMessage(err))
      })
    return persistChain
  }

  function persistConfig() {
    const snapshot = cloneConfig(config)
    return enqueuePersist(function () {
      return api.storage.set(STORAGE_CONFIG_KEY, snapshot)
    }, 'Now Playing config')
  }

  function persistManualTrack() {
    const snapshot = cloneTrack(manualTrack)
    return enqueuePersist(function () {
      return api.storage.set(STORAGE_MANUAL_TRACK_KEY, snapshot)
    }, 'manual track')
  }

  function persistManualArt() {
    const snapshot = manualArt ? { ...manualArt } : null
    return enqueuePersist(function () {
      return api.storage.set(STORAGE_MANUAL_ART_KEY, snapshot)
    }, 'manual album art')
  }

  // ---- Secrets Status ----

  async function refreshSecretFlags() {
    if (!api.secrets || typeof api.secrets.has !== 'function') {
      hasLastfmKey = false
      hasSpotifySecret = false
      hasSpotifyRefresh = false
      return
    }
    try {
      const results = await Promise.all([
        api.secrets.has('lastfmApiKey').catch(function () {
          return false
        }),
        api.secrets.has('spotifyClientSecret').catch(function () {
          return false
        }),
        api.secrets.has('spotifyRefreshToken').catch(function () {
          return false
        })
      ])
      hasLastfmKey = Boolean(results[0])
      hasSpotifySecret = Boolean(results[1])
      hasSpotifyRefresh = Boolean(results[2])
    } catch (err) {
      api.log.warn('Could not read secret presence flags:', getErrorMessage(err))
    }
  }

  function invalidateSpotifyToken() {
    spotifyAccessToken = null
    spotifyTokenExpiresAt = 0
    canControl = false
    spotifyTokenClientId = ''
  }

  // ---- State Building & Broadcasting ----

  function buildState() {
    return {
      config: cloneConfig(config),
      track: cloneTrack(track),
      canControl: canControl && config.provider === 'spotify' && !demoOverride,
      recent: recent.slice(),
      status,
      lastError,
      hasLastfmKey,
      hasSpotifySecret,
      hasSpotifyRefresh,
      overlayUrl: getOverlayUrl()
    }
  }

  function hasTrackMeaningfullyChanged(prev, next) {
    if (prev === next) return false
    if (!prev || !next) return true
    return (
      prev.title !== next.title ||
      prev.artist !== next.artist ||
      prev.album !== next.album ||
      Boolean(prev.isPlaying) !== Boolean(next.isPlaying) ||
      prev.provider !== next.provider
    )
  }

  function emitBusTrackChanged(nextTrack) {
    if (!api.bus || typeof api.bus.emit !== 'function') return
    try {
      Promise.resolve(api.bus.emit('track-changed', { track: cloneTrack(nextTrack) })).catch(
        function (err) {
          api.log.warn('Failed to emit bus track-changed event:', getErrorMessage(err))
        }
      )
    } catch (err) {
      api.log.warn('Failed to emit bus track-changed event:', getErrorMessage(err))
    }
  }

  async function pushOverlayState() {
    if (!api.overlay || typeof api.overlay.setState !== 'function') return
    try {
      const payload = {
        overlay: cloneOverlayConfig(config.overlay),
        track: cloneTrack(track),
        updatedAt: Date.now()
      }
      const res = await api.overlay.setState(payload)
      if (res && typeof res.url === 'string' && res.url.trim()) {
        overlayBaseUrl = res.url.trim()
      }
    } catch (err) {
      api.log.warn('Failed to push Now Playing overlay state:', getErrorMessage(err))
    }
  }

  function emitPanelState() {
    if (!api.ipc || typeof api.ipc.emit !== 'function') return
    api.ipc.emit('state', buildState())
  }

  async function broadcastState() {
    await pushOverlayState()
    emitPanelState()
    return buildState()
  }

  async function applyTrackUpdate(nextTrack, options) {
    const opts = options || {}
    const prev = track
    const changed = hasTrackMeaningfullyChanged(prev, nextTrack)
    if (prev && (!nextTrack || prev.title !== nextTrack.title || prev.artist !== nextTrack.artist)) {
      recent.unshift({ title: prev.title, artist: prev.artist })
      recent.splice(8)
    }
    track = cloneTrack(nextTrack)

    if (changed && opts.emitBus !== false) {
      emitBusTrackChanged(track)
    }

    return broadcastState()
  }

  // ---- Media Reconciliation ----

  function attachManualArtToTrack(targetTrack) {
    if (!targetTrack) return null
    if (manualArt) {
      targetTrack.artPanelUrl = manualArt.panelUrl || ''
      targetTrack.artOverlayUrl = manualArt.overlayUrl || ''
      targetTrack.artAssetId = manualArt.assetId || ''
    } else {
      delete targetTrack.artPanelUrl
      delete targetTrack.artOverlayUrl
      delete targetTrack.artAssetId
    }
    return targetTrack
  }

  async function reconcileManualArt() {
    if (!manualArt || !manualArt.assetId) return
    if (!api.media || typeof api.media.list !== 'function') {
      const rewritten = rewriteOverlayOrigin(manualArt.overlayUrl)
      if (rewritten !== manualArt.overlayUrl) {
        manualArt.overlayUrl = rewritten
        if (manualTrack && manualTrack.artAssetId === manualArt.assetId) {
          manualTrack.artOverlayUrl = rewritten
          await persistManualTrack()
        }
        await persistManualArt()
      }
      return
    }

    try {
      const res = await api.media.list()
      const assets = extractAssetList(res)
      const hit = assets.find(function (a) {
        return a && String(a.id || a.assetId || '').trim() === manualArt.assetId
      })

      if (!hit) {
        manualArt = null
        if (manualTrack) {
          attachManualArtToTrack(manualTrack)
          await persistManualTrack()
        }
        await persistManualArt()
        return
      }

      let changed = false
      if (typeof hit.panelUrl === 'string' && hit.panelUrl && hit.panelUrl !== manualArt.panelUrl) {
        manualArt.panelUrl = hit.panelUrl
        changed = true
      }
      const nextOverlayUrl =
        typeof hit.overlayUrl === 'string' && hit.overlayUrl
          ? hit.overlayUrl
          : rewriteOverlayOrigin(manualArt.overlayUrl)
      if (nextOverlayUrl && nextOverlayUrl !== manualArt.overlayUrl) {
        manualArt.overlayUrl = nextOverlayUrl
        changed = true
      }

      if (changed) {
        if (manualTrack && manualTrack.artAssetId === manualArt.assetId) {
          attachManualArtToTrack(manualTrack)
          await persistManualTrack()
        }
        await persistManualArt()
      }
    } catch (err) {
      api.log.warn('Could not reconcile manual album art asset:', getErrorMessage(err))
    }
  }

  // ---- Last.fm Provider ----

  function pickLastfmImageUrl(images) {
    if (!Array.isArray(images) || images.length === 0) return ''

    function cleanCandidate(raw) {
      const url = sanitizeArtUrl(raw)
      if (!url) return ''
      if (url.indexOf(LASTFM_PLACEHOLDER_HASH) !== -1) return ''
      return url
    }

    for (let i = 0; i < LASTFM_IMAGE_PRIORITY.length; i++) {
      const wantedSize = LASTFM_IMAGE_PRIORITY[i]
      const match = images.find(function (img) {
        return img && typeof img.size === 'string' && img.size.toLowerCase() === wantedSize
      })
      if (match) {
        const cleaned = cleanCandidate(match['#text'] || match.url || '')
        if (cleaned) return cleaned
      }
    }

    for (let i = images.length - 1; i >= 0; i--) {
      const img = images[i]
      if (!img || typeof img !== 'object') continue
      const cleaned = cleanCandidate(img['#text'] || img.url || '')
      if (cleaned) return cleaned
    }

    return ''
  }

  function parseLastfmResponse(data) {
    const rawTracks = data && data.recenttracks ? data.recenttracks.track : null
    const first = Array.isArray(rawTracks)
      ? rawTracks[0]
      : rawTracks && typeof rawTracks === 'object'
        ? rawTracks
        : null

    if (!first) return null

    const title = sanitizeSingleLine(first.name, 200)
    if (!title) return null

    const artistRaw =
      typeof first.artist === 'string'
        ? first.artist
        : first.artist && typeof first.artist === 'object'
          ? first.artist['#text'] || first.artist.name || ''
          : ''
    const albumRaw =
      typeof first.album === 'string'
        ? first.album
        : first.album && typeof first.album === 'object'
          ? first.album['#text'] || first.album.name || ''
          : ''

    const attr = first['@attr']
    const isPlaying = Boolean(
      attr && (attr.nowplaying === 'true' || attr.nowplaying === true)
    )

    return {
      title,
      artist: sanitizeSingleLine(artistRaw, 200),
      album: sanitizeSingleLine(albumRaw, 200),
      artUrl: pickLastfmImageUrl(first.image),
      isPlaying,
      durationMs: 0,
      progressMs: 0,
      updatedAt: Date.now(),
      url: sanitizeHttpUrl(first.url),
      provider: 'lastfm'
    }
  }

  async function pollLastfm(isExplicit) {
    const username = config.lastfmUsername.trim()
    const apiKey =
      api.secrets && typeof api.secrets.get === 'function'
        ? String((await api.secrets.get('lastfmApiKey')) || '').trim()
        : ''

    hasLastfmKey = Boolean(apiKey)

    if (!username || !apiKey) {
      status = 'needs_setup'
      lastError = isExplicit
        ? !username && !apiKey
          ? 'Enter your Last.fm username and save your Last.fm API Key in Plugin Settings.'
          : !username
            ? 'Enter your Last.fm username in Setup.'
            : 'Save your Last.fm API Key in Plugin Settings.'
        : null
      return broadcastState()
    }

    const url =
      'https://ws.audioscrobbler.com/2.0/?method=user.getrecenttracks&user=' +
      encodeURIComponent(username) +
      '&api_key=' +
      encodeURIComponent(apiKey) +
      '&format=json&limit=1'

    const res = await api.http.fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      timeoutMs: 10000
    })

    let parsed = null
    if (res.bodyText) {
      try {
        parsed = JSON.parse(res.bodyText)
      } catch {
        parsed = null
      }
    }

    if (!res.ok) {
      const msg =
        (parsed && parsed.message) ||
        'Last.fm API returned HTTP ' + res.status + (res.statusText ? ' ' + res.statusText : '')
      throw new Error(msg)
    }

    if (parsed && parsed.error) {
      throw new Error('Last.fm error ' + parsed.error + ': ' + (parsed.message || 'Request failed'))
    }

    const nextTrack = parseLastfmResponse(parsed)
    status = 'connected'
    lastError = null
    pollBackoffMs = 0
    return applyTrackUpdate(nextTrack)
  }

  // ---- Spotify Provider ----

  function pickSpotifyImageUrl(images) {
    if (!Array.isArray(images) || images.length === 0) return ''
    let bestUrl = ''
    let bestWidth = -1
    for (let i = 0; i < images.length; i++) {
      const img = images[i]
      if (!img || typeof img !== 'object') continue
      const url = sanitizeArtUrl(img.url)
      if (!url) continue
      const w = Number(img.width) || 0
      if (!bestUrl || w > bestWidth) {
        bestUrl = url
        bestWidth = w
      }
    }
    return bestUrl
  }

  function parseSpotifyCurrentlyPlaying(data) {
    if (!data || typeof data !== 'object') return null
    const item = data.item
    if (!item || typeof item !== 'object') {
      if (track && track.provider === 'spotify') {
        return {
          ...cloneTrack(track),
          isPlaying: false,
          updatedAt: Date.now()
        }
      }
      return null
    }

    const title = sanitizeSingleLine(item.name, 200)
    if (!title) return null

    let artist = ''
    if (Array.isArray(item.artists) && item.artists.length > 0) {
      artist = sanitizeSingleLine(
        item.artists
          .map(function (a) {
            return a && typeof a.name === 'string' ? a.name.trim() : ''
          })
          .filter(Boolean)
          .join(', '),
        200
      )
    } else if (item.show && typeof item.show === 'object') {
      artist = sanitizeSingleLine(item.show.publisher || item.show.name || '', 200)
    }

    const album = sanitizeSingleLine(
      (item.album && item.album.name) || (item.show && item.show.name) || '',
      200
    )

    const images = (item.album && item.album.images) || item.images || []
    const durationMs = clampNonNegInt(item.duration_ms, 0)
    const rawProgress = clampNonNegInt(data.progress_ms, 0)
    const progressMs = durationMs > 0 ? Math.min(rawProgress, durationMs) : rawProgress

    return {
      title,
      artist,
      album,
      artUrl: pickSpotifyImageUrl(images),
      isPlaying: Boolean(data.is_playing),
      durationMs,
      progressMs,
      updatedAt: Date.now(),
      url: sanitizeHttpUrl(item.external_urls && item.external_urls.spotify),
      provider: 'spotify'
    }
  }

  async function refreshSpotifyAccessToken(clientId, clientSecret, refreshToken) {
    const authHeader = 'Basic ' + encodeBase64(clientId + ':' + clientSecret)
    const body =
      'grant_type=refresh_token&refresh_token=' + encodeURIComponent(refreshToken)

    const res = await api.http.fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body,
      timeoutMs: 10000
    })

    let parsed = null
    if (res.bodyText) {
      try {
        parsed = JSON.parse(res.bodyText)
      } catch {
        parsed = null
      }
    }

    if (!res.ok || !parsed || !parsed.access_token) {
      invalidateSpotifyToken()
      const detail =
        (parsed && (parsed.error_description || parsed.error)) ||
        'Spotify token exchange failed (HTTP ' + res.status + ')'
      throw new Error(detail)
    }

    const expiresInSec = Math.max(60, Number(parsed.expires_in) || 3600)
    canControl = String(parsed.scope || '').split(/\s+/).includes('user-modify-playback-state')
    spotifyAccessToken = String(parsed.access_token)
    spotifyTokenExpiresAt = Date.now() + expiresInSec * 1000
    spotifyTokenClientId = clientId
    return spotifyAccessToken
  }

  async function getSpotifyAccessToken(clientId, clientSecret, refreshToken, forceRefresh) {
    const now = Date.now()
    if (
      !forceRefresh &&
      spotifyAccessToken &&
      spotifyTokenClientId === clientId &&
      now < spotifyTokenExpiresAt - 60000
    ) {
      return spotifyAccessToken
    }
    return refreshSpotifyAccessToken(clientId, clientSecret, refreshToken)
  }

  async function fetchSpotifyCurrentlyPlaying(accessToken) {
    return api.http.fetch('https://api.spotify.com/v1/me/player/currently-playing', {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + accessToken,
        Accept: 'application/json'
      },
      timeoutMs: 10000
    })
  }

  async function pollSpotify(isExplicit) {
    const clientId = config.spotifyClientId.trim()
    const secretVals =
      api.secrets && typeof api.secrets.get === 'function'
        ? await Promise.all([
            api.secrets.get('spotifyClientSecret'),
            api.secrets.get('spotifyRefreshToken')
          ])
        : [null, null]

    const clientSecret = String(secretVals[0] || '').trim()
    const refreshToken = String(secretVals[1] || '').trim()

    hasSpotifySecret = Boolean(clientSecret)
    hasSpotifyRefresh = Boolean(refreshToken)

    if (!clientId || !clientSecret || !refreshToken) {
      status = 'needs_setup'
      if (isExplicit) {
        const missing = []
        if (!clientId) missing.push('Spotify Client ID')
        if (!clientSecret) missing.push('Spotify Client Secret')
        if (!refreshToken) missing.push('Spotify Refresh Token')
        lastError = 'Missing Spotify credentials: ' + missing.join(', ') + '.'
      } else {
        lastError = null
      }
      return broadcastState()
    }

    let token = await getSpotifyAccessToken(clientId, clientSecret, refreshToken, false)
    let res = await fetchSpotifyCurrentlyPlaying(token)

    // Handle 401 by refreshing token once and retrying once
    if (res.status === 401) {
      invalidateSpotifyToken()
      token = await getSpotifyAccessToken(clientId, clientSecret, refreshToken, true)
      res = await fetchSpotifyCurrentlyPlaying(token)
    }

    if (res.status === 429) {
      const retryAfterSec = clampInt(
        res.headers && (res.headers['retry-after'] || res.headers['Retry-After']),
        5,
        120,
        15
      )
      pollBackoffMs = retryAfterSec * 1000
      throw new Error('Spotify rate limited; retrying in ' + retryAfterSec + 's.')
    }

    if (res.status === 204 || (res.ok && (!res.bodyText || !res.bodyText.trim()))) {
      status = 'connected'
      lastError = null
      pollBackoffMs = 0
      const pausedTrack =
        track && track.provider === 'spotify'
          ? {
              ...cloneTrack(track),
              isPlaying: false,
              updatedAt: Date.now()
            }
          : null
      return applyTrackUpdate(pausedTrack)
    }

    let parsed = null
    if (res.bodyText) {
      try {
        parsed = JSON.parse(res.bodyText)
      } catch {
        parsed = null
      }
    }

    if (!res.ok) {
      const msg =
        (parsed && parsed.error && parsed.error.message) ||
        'Spotify API returned HTTP ' + res.status
      throw new Error(msg)
    }

    const nextTrack = parseSpotifyCurrentlyPlaying(parsed)
    status = 'connected'
    lastError = null
    pollBackoffMs = 0
    return applyTrackUpdate(nextTrack)
  }

  // ---- Polling Scheduler ----

  function stopPolling() {
    pollGeneration += 1
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
  }

  function scheduleNextPoll(gen) {
    if (gen !== pollGeneration) return
    if (config.provider !== 'lastfm' && config.provider !== 'spotify') return
    if (demoOverride) return
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    const baseMs = config.pollIntervalSec * 1000
    const delayMs = pollBackoffMs > baseMs ? pollBackoffMs : baseMs
    pollTimer = setTimeout(function () {
      pollTimer = null
      if (gen !== pollGeneration) return
      runPollCycle(gen, false).catch(function (err) {
        api.log.warn('Poll cycle error:', getErrorMessage(err))
      })
    }, delayMs)
  }

  async function runPollCycle(gen, isExplicit) {
    if (gen !== pollGeneration) return buildState()
    if (config.provider === 'manual') {
      status = 'ready'
      lastError = null
      return broadcastState()
    }

    try {
      if (config.provider === 'lastfm') {
        await pollLastfm(isExplicit)
      } else if (config.provider === 'spotify') {
        await pollSpotify(isExplicit)
      }
    } catch (err) {
      if (gen !== pollGeneration) return buildState()
      status = 'error'
      lastError = getErrorMessage(err)
      api.log.warn('Now Playing poll failed (' + config.provider + '):', lastError)
      await broadcastState()
    } finally {
      scheduleNextPoll(gen)
    }

    return buildState()
  }

  async function triggerImmediatePoll(isExplicit) {
    demoOverride = false
    stopPolling()
    const gen = pollGeneration

    if (config.provider === 'manual') {
      status = 'ready'
      lastError = null
      await refreshSecretFlags()
      return broadcastState()
    }

    if (status !== 'connected') {
      status = 'connecting'
    }
    return runPollCycle(gen, Boolean(isExplicit))
  }

  // ---- Managed !song Chat Command ----

  function formatSongChatReply() {
    if (!track || !track.isPlaying || !track.title) {
      return 'Nothing is playing right now.'
    }
    const template =
      sanitizeSingleLine(config.songCommandTemplate, 300) || DEFAULT_CONFIG.songCommandTemplate
    const replacements = {
      '{title}': track.title || '',
      '{artist}': track.artist || 'Unknown Artist',
      '{album}': track.album || '',
      '{url}': track.url || ''
    }
    const rendered = template.replace(/\{(title|artist|album|url)\}/gi, function (match) {
      const key = match.toLowerCase()
      return Object.prototype.hasOwnProperty.call(replacements, key) ? replacements[key] : match
    })
    const cleaned = clampChatText(rendered)
    return cleaned || 'Nothing is playing right now.'
  }

  async function unregisterExistingSongCommand() {
    const prevUnsub = unregisterSongCommand
    const prevTrigger = registeredSongTrigger
    unregisterSongCommand = null
    registeredSongTrigger = null

    if (typeof prevUnsub === 'function') {
      try {
        prevUnsub()
      } catch (err) {
        api.log.warn('Could not unregister previous song command:', getErrorMessage(err))
      }
    } else if (prevTrigger && api.commands && typeof api.commands.unregister === 'function') {
      try {
        await api.commands.unregister(prevTrigger)
      } catch (err) {
        api.log.warn('Could not unregister previous song command:', getErrorMessage(err))
      }
    }
  }

  async function syncSongChatCommand() {
    if (!api.commands || typeof api.commands.register !== 'function') return

    const desiredTrigger = sanitizeTrigger(
      config.songCommandTrigger,
      DEFAULT_CONFIG.songCommandTrigger
    )

    if (!config.enableSongCommand) {
      await unregisterExistingSongCommand()
      return
    }

    if (unregisterSongCommand && registeredSongTrigger === desiredTrigger) {
      return
    }

    await unregisterExistingSongCommand()

    const aliases = ['music', 'np'].filter(function (a) {
      return '!' + a !== desiredTrigger
    })

    try {
      unregisterSongCommand = await api.commands.register(
        {
          trigger: desiredTrigger,
          aliases,
          description: 'Show the currently playing song',
          minRole: 'everyone',
          cooldownSec: 10,
          enabled: true
        },
        async function () {
          await ready
          if (!api.twitch || typeof api.twitch.sendChat !== 'function') return
          const msg = formatSongChatReply()
          const res = await api.twitch.sendChat(msg)
          if (res && res.ok === false) {
            api.log.warn('Failed to send ' + desiredTrigger + ' response:', res.error || 'unknown error')
          }
        }
      )
      registeredSongTrigger = desiredTrigger
    } catch (err) {
      api.log.warn('Could not register ' + desiredTrigger + ' command:', getErrorMessage(err))
    }
  }

  // ---- Shared Track Mutations (IPC + Bus) ----

  async function applyManualTrack(payload) {
    const input = payload && typeof payload === 'object' ? payload : {}
    const hasTitleProp = Object.prototype.hasOwnProperty.call(input, 'title')
    const base = track && track.provider === 'manual' ? track : manualTrack

    const nextTitle = hasTitleProp
      ? sanitizeSingleLine(input.title, 200)
      : base
        ? base.title
        : ''

    if (!nextTitle) {
      throw new Error('Track title is required.')
    }

    const nextArtist = Object.prototype.hasOwnProperty.call(input, 'artist')
      ? sanitizeSingleLine(input.artist, 200)
      : base
        ? base.artist
        : ''
    const nextAlbum = Object.prototype.hasOwnProperty.call(input, 'album')
      ? sanitizeSingleLine(input.album, 200)
      : base
        ? base.album
        : ''
    const nextIsPlaying = Object.prototype.hasOwnProperty.call(input, 'isPlaying')
      ? Boolean(input.isPlaying)
      : true
    const nextDurationMs = Object.prototype.hasOwnProperty.call(input, 'durationMs')
      ? clampNonNegInt(input.durationMs, 0)
      : base
        ? clampNonNegInt(base.durationMs, 0)
        : 0
    const rawProgressMs = Object.prototype.hasOwnProperty.call(input, 'progressMs')
      ? clampNonNegInt(input.progressMs, 0)
      : base && base.title === nextTitle && base.artist === nextArtist
        ? clampNonNegInt(base.progressMs, 0)
        : 0
    const nextProgressMs =
      nextDurationMs > 0 ? Math.min(rawProgressMs, nextDurationMs) : rawProgressMs
    const nextUrl = Object.prototype.hasOwnProperty.call(input, 'url')
      ? sanitizeHttpUrl(input.url)
      : base
        ? base.url || ''
        : ''
    const nextArtUrl = Object.prototype.hasOwnProperty.call(input, 'artUrl')
      ? sanitizeArtUrl(input.artUrl)
      : base
        ? base.artUrl || ''
        : ''

    if (input.clearArt === true && manualArt) {
      const oldAssetId = manualArt.assetId
      manualArt = null
      await persistManualArt()
      if (oldAssetId && api.media && typeof api.media.delete === 'function') {
        api.media.delete(oldAssetId).catch(function () {})
      }
    }

    demoOverride = false
    if (config.provider !== 'manual') {
      config.provider = 'manual'
      stopPolling()
      await persistConfig()
    }
    status = 'ready'
    lastError = null

    const nextTrack = {
      title: nextTitle,
      artist: nextArtist,
      album: nextAlbum,
      artUrl: nextArtUrl,
      isPlaying: nextIsPlaying,
      durationMs: nextDurationMs,
      progressMs: nextProgressMs,
      updatedAt: Date.now(),
      url: nextUrl,
      provider: 'manual'
    }
    attachManualArtToTrack(nextTrack)

    manualTrack = cloneTrack(nextTrack)
    await persistManualTrack()
    return applyTrackUpdate(nextTrack)
  }

  async function applyClearTrack() {
    demoOverride = false
    manualTrack = null
    await persistManualTrack()
    if (config.provider === 'manual') {
      status = 'ready'
      lastError = null
    }
    return applyTrackUpdate(null)
  }

  async function applyLoadDemoTrack() {
    const demoTrack = {
      title: 'Midnight City (Synthwave Session)',
      artist: 'Neon Drift',
      album: 'After Hours Live',
      artUrl: '',
      isPlaying: true,
      durationMs: 243000,
      progressMs: 74000,
      updatedAt: Date.now(),
      url: '',
      provider: 'manual'
    }
    attachManualArtToTrack(demoTrack)

    if (config.provider === 'manual') {
      status = 'ready'
      lastError = null
      manualTrack = cloneTrack(demoTrack)
      await persistManualTrack()
    } else {
      // Keep user's selected provider intact while pausing background polls during OBS preview
      demoOverride = true
      stopPolling()
    }

    return applyTrackUpdate(demoTrack)
  }

  async function applyPickManualArt() {
    if (!api.media || typeof api.media.pick !== 'function') {
      throw new Error('Stagehand media picker API is not available in this build.')
    }

    const picked = await api.media.pick({
      accept: 'image',
      multiple: false,
      title: 'Select Album Cover Art'
    })
    const assets = extractAssetList(picked)
    if (assets.length === 0) {
      return buildState()
    }

    const asset = assets[0]
    if (!asset || typeof asset !== 'object') {
      return buildState()
    }

    const nextAssetId = String(asset.id || asset.assetId || '').trim()
    const nextPanelUrl = String(asset.panelUrl || '').trim()
    const nextOverlayUrl = rewriteOverlayOrigin(String(asset.overlayUrl || '').trim())

    const prevAssetId = manualArt && manualArt.assetId ? manualArt.assetId : ''
    manualArt = {
      assetId: nextAssetId,
      panelUrl: nextPanelUrl,
      overlayUrl: nextOverlayUrl
    }
    await persistManualArt()

    if (
      prevAssetId &&
      prevAssetId !== nextAssetId &&
      api.media &&
      typeof api.media.delete === 'function'
    ) {
      api.media.delete(prevAssetId).catch(function (err) {
        api.log.warn('Failed to delete previous album art asset:', getErrorMessage(err))
      })
    }

    if (manualTrack) {
      attachManualArtToTrack(manualTrack)
      manualTrack.updatedAt = Date.now()
      await persistManualTrack()
    }

    if (track) {
      const updated = cloneTrack(track)
      attachManualArtToTrack(updated)
      updated.updatedAt = Date.now()
      track = updated
    }

    return broadcastState()
  }

  // ---- Bus & Settings Integrations ----

  async function registerIntegrations() {
    await syncSongChatCommand()

    if (api.bus && typeof api.bus.expose === 'function') {
      try {
        await api.bus.expose(
          'getTrack',
          async function () {
            await ready
            return cloneTrack(track)
          },
          'Get the currently playing track (or null if nothing is playing)'
        )

        await api.bus.expose(
          'setManualTrack',
          async function (payload) {
            await ready
            const st = await applyManualTrack(payload || {})
            return { ok: true, track: st.track }
          },
          'Set the current Now Playing track manually'
        )

        await api.bus.expose(
          'clearTrack',
          async function () {
            await ready
            await applyClearTrack()
            return { ok: true, track: null }
          },
          'Clear the currently playing track'
        )
      } catch (err) {
        api.log.warn('Could not expose Now Playing bus actions:', getErrorMessage(err))
      }
    }

    if (api.settings && typeof api.settings.onChange === 'function') {
      api.settings.onChange(function () {
        ready
          .then(async function () {
            invalidateSpotifyToken()
            await refreshSecretFlags()
            if ((config.provider === 'lastfm' || config.provider === 'spotify') && !demoOverride) {
              await triggerImmediatePoll(false)
            } else {
              emitPanelState()
            }
          })
          .catch(function (err) {
            api.log.warn('Failed to handle settings change:', getErrorMessage(err))
          })
      })
    }
  }

  // ---- Initialization ----

  async function initialize() {
    try {
      if (api.overlay && typeof api.overlay.getBaseUrl === 'function') {
        const base = await api.overlay.getBaseUrl()
        if (typeof base === 'string' && base.trim()) {
          overlayBaseUrl = base.trim()
        }
      }
    } catch (err) {
      api.log.warn('Could not fetch overlay base URL on boot:', getErrorMessage(err))
    }

    try {
      const results = await Promise.all([
        api.storage.get(STORAGE_CONFIG_KEY),
        api.storage.get(STORAGE_MANUAL_TRACK_KEY),
        api.storage.get(STORAGE_MANUAL_ART_KEY)
      ])
      config = sanitizeStoredConfig(results[0])
      manualArt = sanitizeStoredArt(results[2])
      manualTrack = sanitizeStoredManualTrack(results[1])
      if (manualTrack && manualArt) {
        attachManualArtToTrack(manualTrack)
      }
    } catch (err) {
      api.log.error('Could not load Now Playing storage:', getErrorMessage(err))
      config = cloneConfig(DEFAULT_CONFIG)
      manualTrack = null
      manualArt = null
    }

    await reconcileManualArt()
    await refreshSecretFlags()
    await registerIntegrations()

    if (config.provider === 'manual') {
      status = 'ready'
      lastError = null
      track = cloneTrack(manualTrack)
      await broadcastState()
    } else {
      await triggerImmediatePoll(false)
    }

    api.log.info(
      'Now Playing ready (provider: ' +
        config.provider +
        ') — OBS overlay at ' +
        (getOverlayUrl() || 'pending')
    )
  }

  const ready = initialize().catch(function (err) {
    api.log.error('Now Playing initialization failed:', getErrorMessage(err))
  })

  function handle(channel, fn) {
    api.ipc.handle(channel, async function (payload) {
      await ready
      return fn(payload === undefined || payload === null ? {} : payload)
    })
  }

  // ---- RPC Handlers for panel.html & setup.html ----

  handle('getState', async function () {
    if (!overlayBaseUrl && api.overlay && typeof api.overlay.getBaseUrl === 'function') {
      try {
        const base = await api.overlay.getBaseUrl()
        if (typeof base === 'string' && base.trim()) {
          overlayBaseUrl = base.trim()
        }
      } catch {
        // Overlay server still starting
      }
    }
    await refreshSecretFlags()
    return buildState()
  })

  handle('updateConfig', async function (patch) {
    const prevProvider = config.provider
    const prevLastfmUser = config.lastfmUsername
    const prevSpotifyClientId = config.spotifyClientId
    const prevPollInterval = config.pollIntervalSec
    const prevEnableCmd = config.enableSongCommand
    const prevCmdTrigger = config.songCommandTrigger

    if (Object.prototype.hasOwnProperty.call(patch, 'provider')) {
      config.provider = sanitizeEnum(patch.provider, VALID_PROVIDERS, config.provider)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'lastfmUsername')) {
      config.lastfmUsername = sanitizeSingleLine(patch.lastfmUsername, 120)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'spotifyClientId')) {
      config.spotifyClientId = sanitizeSingleLine(patch.spotifyClientId, 120)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'pollIntervalSec')) {
      config.pollIntervalSec = clampInt(patch.pollIntervalSec, 3, 30, config.pollIntervalSec)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'enableSongCommand')) {
      config.enableSongCommand = Boolean(patch.enableSongCommand)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'songCommandTrigger')) {
      config.songCommandTrigger = sanitizeTrigger(
        patch.songCommandTrigger,
        config.songCommandTrigger
      )
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'songCommandTemplate')) {
      const nextTpl = sanitizeSingleLine(patch.songCommandTemplate, 300)
      if (nextTpl) config.songCommandTemplate = nextTpl
    }
    if (patch.overlay && typeof patch.overlay === 'object') {
      config.overlay = sanitizeOverlayPatch(patch.overlay, config.overlay)
    }

    await persistConfig()

    if (
      config.enableSongCommand !== prevEnableCmd ||
      config.songCommandTrigger !== prevCmdTrigger
    ) {
      await syncSongChatCommand()
    }

    if (config.spotifyClientId !== prevSpotifyClientId) {
      invalidateSpotifyToken()
    }

    const providerChanged = config.provider !== prevProvider
    const lastfmCredChanged =
      config.provider === 'lastfm' && config.lastfmUsername !== prevLastfmUser
    const spotifyCredChanged =
      config.provider === 'spotify' && config.spotifyClientId !== prevSpotifyClientId

    if (providerChanged) {
      demoOverride = false
      pollBackoffMs = 0
      if (config.provider === 'manual') {
        stopPolling()
        status = 'ready'
        lastError = null
        return applyTrackUpdate(cloneTrack(manualTrack))
      }
      return triggerImmediatePoll(false)
    }

    if (lastfmCredChanged || spotifyCredChanged) {
      pollBackoffMs = 0
      return triggerImmediatePoll(false)
    }

    if (
      config.pollIntervalSec !== prevPollInterval &&
      (config.provider === 'lastfm' || config.provider === 'spotify') &&
      !demoOverride
    ) {
      scheduleNextPoll(pollGeneration)
    }

    return broadcastState()
  })

  handle('shareTrack', async () => {
    if (!track) throw new Error('No current track.')
    const res = await api.twitch.sendChat(formatSongChatReply())
    if (!res.ok) throw new Error(res.error || 'Unable to send to chat.')
  })

  handle('playback', async ({ action }) => {
    if (!canControl || demoOverride || config.provider !== 'spotify' || track?.provider !== 'spotify' ||
        !['play', 'pause', 'previous', 'next'].includes(action)) throw new Error('Playback control unavailable.')
    const token = await getSpotifyAccessToken(config.spotifyClientId.trim(),
      await api.secrets.get('spotifyClientSecret'), await api.secrets.get('spotifyRefreshToken'), false)
    const res = await api.http.fetch('https://api.spotify.com/v1/me/player/' + action, {
      method: action === 'play' || action === 'pause' ? 'PUT' : 'POST',
      headers: { Authorization: 'Bearer ' + token }
    })
    if (!res.ok) throw new Error('Spotify ' + res.status + ' · Check Premium, playback scope and active device.')
    await triggerImmediatePoll(true)
    return buildState()
  })

  handle('pollNow', async function () {
    await refreshSecretFlags()
    pollBackoffMs = 0
    return triggerImmediatePoll(true)
  })

  handle('setManualTrack', async function (payload) {
    return applyManualTrack(payload)
  })

  handle('pickManualArt', async function () {
    return applyPickManualArt()
  })

  handle('clearManualArt', async function () {
    if (manualArt) {
      const oldAssetId = manualArt.assetId
      manualArt = null
      await persistManualArt()
      if (oldAssetId && api.media && typeof api.media.delete === 'function') {
        api.media.delete(oldAssetId).catch(function () {})
      }
    }
    if (manualTrack) {
      attachManualArtToTrack(manualTrack)
      manualTrack.updatedAt = Date.now()
      await persistManualTrack()
    }
    if (track) {
      const updated = cloneTrack(track)
      attachManualArtToTrack(updated)
      updated.updatedAt = Date.now()
      track = updated
    }
    return broadcastState()
  })

  handle('clearTrack', async function () {
    return applyClearTrack()
  })

  handle('loadDemoTrack', async function () {
    return applyLoadDemoTrack()
  })
})()
