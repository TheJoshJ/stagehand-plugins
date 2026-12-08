(async function () {
  const api = window.stagehandPlugin
  const STORAGE_KEY = 'rs3_tracker_state_v1'

  const DEFAULT_STATE = {
    lives: 3,
    maxLives: 3,
    accountLabel: '',
    selectedBossId: 'rasial',
    favoriteBossIds: ['rasial', 'zamorak', 'kerapac', 'zuk', 'amascut'],
    bosses: {} // { [bossId]: { kc: number, drops: { [dropId]: number } } }
  }

  let state = { ...DEFAULT_STATE, favoriteBossIds: [...DEFAULT_STATE.favoriteBossIds], bosses: {} }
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
    }
    applySettings(settings)
    await syncOverlay()
  }

  function applySettings(settings) {
    if (!settings || typeof settings !== 'object') return
    const max = Math.min(10, Math.max(1, Math.round(Number(settings.maxLives) || 3)))
    state.maxLives = max
    state.lives = Math.min(max, Math.max(0, state.lives))
    state.accountLabel = typeof settings.accountLabel === 'string' ? settings.accountLabel.trim() : ''
  }

  function buildPayload() {
    return {
      ...state,
      overlayBaseUrl,
      updatedAt: Date.now()
    }
  }

  async function syncOverlay() {
    try {
      const res = await api.overlay.setState(buildPayload())
      if (res && res.url) overlayBaseUrl = res.url
    } catch (err) {
      api.log.warn('Overlay sync error:', err instanceof Error ? err.message : String(err))
    }
  }

  async function persistAndBroadcast() {
    await api.storage.set(STORAGE_KEY, {
      lives: state.lives,
      selectedBossId: state.selectedBossId,
      favoriteBossIds: state.favoriteBossIds,
      bosses: state.bosses
    })
    await syncOverlay()
    const payload = buildPayload()
    api.ipc.emit('state', payload)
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

  // RPC handlers for panel.html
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
    entry.kc = Math.max(0, nextValue(toCount(entry.kc), payload))
    return persistAndBroadcast()
  })

  handle('updateDrop', async (payload) => {
    const entry = ensureBoss(requireId(payload.bossId, 'bossId'))
    const key = requireId(payload.dropId, 'dropId')
    const next = Math.max(0, nextValue(toCount(entry.drops[key]), payload))
    if (next === 0) {
      delete entry.drops[key]
    } else {
      entry.drops[key] = next
    }
    return persistAndBroadcast()
  })

  handle('resetBoss', async ({ bossId }) => {
    delete state.bosses[requireId(bossId, 'bossId')]
    return persistAndBroadcast()
  })

  await ready
  api.log.info('RuneScape 3 Tracker ready — OBS overlay server at', overlayBaseUrl)
})()
