(async function () {
  const api = window.stagehandPlugin
  const STORAGE_KEY = 'rs3_tracker_state_v1'

  // Mirrors SCHEMA in assets/overlay-renderer.js — the sandboxed worker cannot load that file.
  const OVERLAY_SCHEMA = {
    lives: {
      direction: { type: 'enum', values: ['row', 'column'], def: 'row' },
      heartSize: { type: 'num', min: 24, max: 72, step: 1, def: 40 },
      gap: { type: 'num', min: 0, max: 24, step: 1, def: 8 },
      scale: { type: 'num', min: 0.5, max: 2.5, step: 0.05, def: 1 },
      showLabel: { type: 'bool', def: true },
      showCount: { type: 'bool', def: false },
      background: { type: 'enum', values: ['none', 'card'], def: 'none' },
      bgOpacity: { type: 'num', min: 0, max: 100, step: 1, def: 85 },
      bgColor: { type: 'color', def: '#0c0c0c' },
      borderRadius: { type: 'num', min: 0, max: 16, step: 1, def: 8 },
      emptyOpacity: { type: 'num', min: 10, max: 70, step: 1, def: 38 }
    },
    log: {
      layoutMode: { type: 'enum', values: ['auto', 'columns', 'rows'], def: 'auto' },
      columns: { type: 'num', min: 1, max: 15, step: 1, def: 5 },
      rows: { type: 'num', min: 1, max: 8, step: 1, def: 2 },
      slotSize: { type: 'num', min: 32, max: 76, step: 1, def: 50 },
      gap: { type: 'num', min: 0, max: 20, step: 1, def: 6 },
      scale: { type: 'num', min: 0.5, max: 2.5, step: 0.05, def: 1 },
      background: { type: 'enum', values: ['card', 'none'], def: 'card' },
      bgOpacity: { type: 'num', min: 0, max: 100, step: 1, def: 88 },
      bgColor: { type: 'color', def: '#0c0c0c' },
      borderRadius: { type: 'num', min: 0, max: 16, step: 1, def: 8 },
      showHeader: { type: 'bool', def: true },
      useShortName: { type: 'bool', def: false },
      showKc: { type: 'bool', def: true },
      showProgress: { type: 'bool', def: true },
      showCounts: { type: 'bool', def: true },
      showItemNames: { type: 'bool', def: false },
      missingStyle: { type: 'enum', values: ['dim', 'silhouette', 'hidden'], def: 'dim' },
      missingOpacity: { type: 'num', min: 5, max: 65, step: 1, def: 28 },
      accentColor: { type: 'color', def: '#f5b142' }
    }
  }

  function overlayDefaults(target) {
    const out = {}
    for (const [k, spec] of Object.entries(OVERLAY_SCHEMA[target])) out[k] = spec.def
    return out
  }

  function sanitizeValue(spec, v) {
    if (spec.type === 'bool') {
      if (typeof v === 'boolean') return v
      if (v === 1 || v === 0) return v === 1
      return undefined
    }
    if (spec.type === 'num') {
      if (v === null || v === '' || typeof v === 'boolean') return undefined
      let n = Number(v)
      if (!Number.isFinite(n)) return undefined
      n = Math.min(spec.max, Math.max(spec.min, n))
      n = spec.min + Math.round((n - spec.min) / spec.step) * spec.step
      return Math.min(spec.max, parseFloat(n.toFixed(4)))
    }
    if (spec.type === 'enum') {
      const s = String(v)
      return spec.values.includes(s) ? s : undefined
    }
    if (spec.type === 'color') {
      let c = String(v || '').trim()
      if (/^[0-9a-f]{6}$/i.test(c)) c = '#' + c
      return /^#[0-9a-f]{6}$/i.test(c) ? c.toLowerCase() : undefined
    }
    return undefined
  }

  function sanitizeOverlayPatch(target, patch) {
    const out = {}
    if (!patch || typeof patch !== 'object') return out
    for (const [k, spec] of Object.entries(OVERLAY_SCHEMA[target])) {
      if (!Object.prototype.hasOwnProperty.call(patch, k)) continue
      const v = sanitizeValue(spec, patch[k])
      if (v !== undefined) out[k] = v
    }
    return out
  }

  function mergeOverlayTarget(target, saved) {
    return { ...overlayDefaults(target), ...sanitizeOverlayPatch(target, saved) }
  }

  function requireTarget(value) {
    if (value !== 'lives' && value !== 'log') throw new Error('Invalid overlay target')
    return value
  }

  const DEFAULT_STATE = {
    lives: 3,
    maxLives: 3,
    accountLabel: '',
    selectedBossId: 'rasial',
    favoriteBossIds: ['rasial', 'zamorak', 'kerapac', 'zuk', 'amascut'],
    bosses: {} // { [bossId]: { kc: number, drops: { [dropId]: number } } }
  }

  let state = {
    ...DEFAULT_STATE,
    favoriteBossIds: [...DEFAULT_STATE.favoriteBossIds],
    bosses: {},
    overlayConfig: { lives: overlayDefaults('lives'), log: overlayDefaults('log') }
  }
  let overlayBaseUrl = ''

  function toCount(v) {
    const n = Math.round(Number(v))
    return Number.isFinite(n) && n > 0 ? n : 0
  }

  async function loadInitial() {
    const [saved, settings] = await Promise.all([
      api.storage.get(STORAGE_KEY),
      api.settings.getAll()
    ])
    if (saved && typeof saved === 'object') {
      // Pick only known keys so retired fields from older saves never leak back into state.
      if (Number.isFinite(Number(saved.lives))) state.lives = Math.round(Number(saved.lives))
      if (typeof saved.selectedBossId === 'string' && saved.selectedBossId) {
        state.selectedBossId = saved.selectedBossId
      }
      if (Array.isArray(saved.favoriteBossIds)) {
        state.favoriteBossIds = saved.favoriteBossIds.filter((id) => typeof id === 'string' && id)
      }
      if (saved.bosses && typeof saved.bosses === 'object') state.bosses = saved.bosses
      const oc = saved.overlayConfig && typeof saved.overlayConfig === 'object' ? saved.overlayConfig : {}
      state.overlayConfig = {
        lives: mergeOverlayTarget('lives', oc.lives),
        log: mergeOverlayTarget('log', oc.log)
      }
    }
    applySettings(settings)
    await syncOverlay(buildPayload())
  }

  function applySettings(settings) {
    if (!settings || typeof settings !== 'object') return
    const max = Math.min(10, Math.max(1, Math.round(Number(settings.maxLives) || 3)))
    state.maxLives = max
    state.lives = Math.min(max, Math.max(0, state.lives))
    state.accountLabel = typeof settings.accountLabel === 'string' ? settings.accountLabel.trim() : ''
  }

  const sessions = new Map()
  function recordChange(payload, before, after, dropId = null) {
    if (before === after) return
    const id = payload.bossId
    const session = sessions.get(id) || { kills: 0, history: [] }
    const delta = !dropId && payload.delta != null ? Math.max(-session.kills, after - before) : 0
    session.kills += delta
    session.history.unshift({ dropId, before, after, delta })
    session.history.splice(50)
    sessions.set(id, session)
  }

  function buildPayload() {
    return {
      ...state,
      session: sessions.get(state.selectedBossId),
      overlayBaseUrl,
      updatedAt: Date.now()
    }
  }

  async function syncOverlay(payload) {
    try {
      const res = await api.overlay.setState(payload)
      if (res && res.url) overlayBaseUrl = res.url
    } catch (err) {
      api.log.warn('Overlay sync error:', err instanceof Error ? err.message : String(err))
    }
  }

  // Pushes to OBS (SSE) and the panel first, then persists — live sources never wait on disk.
  async function persistAndBroadcast() {
    const payload = buildPayload()
    const pushed = syncOverlay(payload)
    api.ipc.emit('state', payload)
    await Promise.all([
      pushed,
      api.storage.set(STORAGE_KEY, {
        lives: state.lives,
        selectedBossId: state.selectedBossId,
        favoriteBossIds: state.favoriteBossIds,
        bosses: state.bosses,
        overlayConfig: state.overlayConfig
      })
    ])
    return payload
  }

  function ensureBoss(bossId) {
    if (!state.bosses[bossId]) {
      state.bosses[bossId] = { kc: 0, drops: {} }
    }
    if (!state.bosses[bossId].drops) {
      state.bosses[bossId].drops = {}
    }
    return state.bosses[bossId]
  }

  function requireId(value, label) {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`Invalid ${label}`)
    return value.trim()
  }

  function nextValue(current, { value, delta } = {}) {
    if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value)
    if (typeof delta === 'number' && Number.isFinite(delta)) return current + Math.round(delta)
    return current
  }

  // Every handler waits for saved state + settings, so an early panel request never sees defaults.
  const ready = loadInitial().catch((err) => {
    api.log.error('Failed to load saved state:', err instanceof Error ? err.message : String(err))
  })
  function handle(channel, fn) {
    api.ipc.handle(channel, async (payload) => {
      await ready
      return fn(payload || {})
    })
  }

  // React to settings updates
  api.settings.onChange(async (nextSettings) => {
    await ready
    applySettings(nextSettings)
    await persistAndBroadcast()
  })

  // RPC handlers for panel.html (live control) and setup.html (overlay studio)
  handle('getState', async () => {
    if (!overlayBaseUrl) {
      try {
        overlayBaseUrl = await api.overlay.getBaseUrl()
      } catch {
        // Overlay server not ready yet; the panel falls back to the default URL.
      }
    }
    return buildPayload()
  })

  handle('setLives', async (payload) => {
    state.lives = Math.min(state.maxLives, Math.max(0, nextValue(state.lives, payload)))
    return persistAndBroadcast()
  })

  handle('selectBoss', async ({ bossId }) => {
    state.selectedBossId = requireId(bossId, 'bossId')
    return persistAndBroadcast()
  })

  handle('toggleFavorite', async ({ bossId }) => {
    const id = requireId(bossId, 'bossId')
    state.favoriteBossIds = state.favoriteBossIds.includes(id)
      ? state.favoriteBossIds.filter((x) => x !== id)
      : [...state.favoriteBossIds, id]
    return persistAndBroadcast()
  })

  handle('updateKc', async (payload) => {
    const entry = ensureBoss(requireId(payload.bossId, 'bossId'))
    const before = toCount(entry.kc)
    entry.kc = Math.max(0, nextValue(before, payload))
    recordChange(payload, before, entry.kc)
    return persistAndBroadcast()
  })

  handle('updateDrop', async (payload) => {
    const entry = ensureBoss(requireId(payload.bossId, 'bossId'))
    const key = requireId(payload.dropId, 'dropId')
    const next = Math.max(0, nextValue(toCount(entry.drops[key]), payload))
    recordChange(payload, toCount(entry.drops[key]), next, key)
    if (next === 0) {
      delete entry.drops[key]
    } else {
      entry.drops[key] = next
    }
    return persistAndBroadcast()
  })

  handle('undo', async ({ bossId }) => {
    const session = sessions.get(bossId)
    const change = session?.history.shift()
    if (!change) throw new Error('Nothing to undo.')
    const entry = ensureBoss(bossId)
    if (change.dropId) {
      if (change.before) entry.drops[change.dropId] = change.before
      else delete entry.drops[change.dropId]
    } else entry.kc = change.before
    session.kills -= change.delta
    return persistAndBroadcast()
  })

  handle('resetBoss', async ({ bossId }) => {
    sessions.delete(bossId)
    delete state.bosses[requireId(bossId, 'bossId')]
    return persistAndBroadcast()
  })

  // Overlay customization — merged field-by-field, then pushed over SSE so open OBS sources restyle live.
  handle('updateOverlayConfig', async ({ target, patch }) => {
    const t = requireTarget(target)
    const clean = sanitizeOverlayPatch(t, patch)
    state.overlayConfig = {
      ...state.overlayConfig,
      [t]: { ...state.overlayConfig[t], ...clean }
    }
    return persistAndBroadcast()
  })

  handle('resetOverlayConfig', async ({ target }) => {
    const t = requireTarget(target)
    state.overlayConfig = { ...state.overlayConfig, [t]: overlayDefaults(t) }
    return persistAndBroadcast()
  })

  await ready
  api.log.info('RuneScape 3 Tracker ready — OBS overlay server at', overlayBaseUrl)
})()
