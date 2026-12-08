(async function () {
  const api = window.stagehandPlugin
  const STORAGE_KEY = 'rs3_tracker_state_v1'

  const DEFAULT_STATE = {
    lives: 3,
    maxLives: 3,
    signOfLifeReady: true,
    showSignOfLife: true,
    accountLabel: '',
    selectedBossId: 'rasial',
    favoriteBossIds: ['rasial', 'zamorak', 'kerapac', 'zuk', 'amascut'],
    bosses: {} // { [bossId]: { kc: number, drops: { [dropId]: number } } }
  }

  let state = { ...DEFAULT_STATE }
  let overlayBaseUrl = ''

  async function loadInitial() {
    const [saved, settings] = await Promise.all([
      api.storage.get(STORAGE_KEY),
      api.settings.getAll()
    ])
    if (saved && typeof saved === 'object') {
      state = {
        ...DEFAULT_STATE,
        ...saved,
        favoriteBossIds: Array.isArray(saved.favoriteBossIds)
          ? saved.favoriteBossIds
          : DEFAULT_STATE.favoriteBossIds,
        bosses: saved.bosses && typeof saved.bosses === 'object' ? saved.bosses : {}
      }
    }
    applySettings(settings)
    await syncOverlay()
  }

  function applySettings(settings) {
    if (!settings || typeof settings !== 'object') return
    const max = Math.min(10, Math.max(1, Math.round(Number(settings.maxLives) || 3)))
    state.maxLives = max
    if (state.lives > max) state.lives = max
    if (state.lives < 0) state.lives = 0
    state.showSignOfLife = settings.showSignOfLife !== false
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
      signOfLifeReady: state.signOfLifeReady,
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

  // React to settings updates
  api.settings.onChange(async (nextSettings) => {
    applySettings(nextSettings)
    await persistAndBroadcast()
  })

  // RPC handlers for panel.html
  api.ipc.handle('getState', async () => {
    if (!overlayBaseUrl) {
      try {
        overlayBaseUrl = await api.overlay.getBaseUrl()
      } catch {
        // ignore
      }
    }
    return buildPayload()
  })

  api.ipc.handle('setLives', async ({ value, delta }) => {
    let next = state.lives
    if (typeof value === 'number' && Number.isFinite(value)) {
      next = Math.round(value)
    } else if (typeof delta === 'number' && Number.isFinite(delta)) {
      next = state.lives + Math.round(delta)
    }
    state.lives = Math.min(state.maxLives, Math.max(0, next))
    return persistAndBroadcast()
  })

  api.ipc.handle('toggleSignOfLife', async ({ ready } = {}) => {
    state.signOfLifeReady = typeof ready === 'boolean' ? ready : !state.signOfLifeReady
    return persistAndBroadcast()
  })

  api.ipc.handle('selectBoss', async ({ bossId }) => {
    if (typeof bossId !== 'string' || !bossId.trim()) throw new Error('Invalid bossId')
    state.selectedBossId = bossId.trim()
    return persistAndBroadcast()
  })

  api.ipc.handle('toggleFavorite', async ({ bossId }) => {
    if (typeof bossId !== 'string' || !bossId.trim()) throw new Error('Invalid bossId')
    const id = bossId.trim()
    const idx = state.favoriteBossIds.indexOf(id)
    if (idx >= 0) {
      state.favoriteBossIds = state.favoriteBossIds.filter((x) => x !== id)
    } else {
      state.favoriteBossIds = [...state.favoriteBossIds, id]
    }
    return persistAndBroadcast()
  })

  api.ipc.handle('updateKc', async ({ bossId, value, delta }) => {
    const entry = ensureBoss(String(bossId))
    let next = Number(entry.kc) || 0
    if (typeof value === 'number' && Number.isFinite(value)) {
      next = Math.round(value)
    } else if (typeof delta === 'number' && Number.isFinite(delta)) {
      next = next + Math.round(delta)
    }
    entry.kc = Math.max(0, next)
    return persistAndBroadcast()
  })

  api.ipc.handle('updateDrop', async ({ bossId, dropId, value, delta }) => {
    const entry = ensureBoss(String(bossId))
    const key = String(dropId)
    let next = Number(entry.drops[key]) || 0
    if (typeof value === 'number' && Number.isFinite(value)) {
      next = Math.round(value)
    } else if (typeof delta === 'number' && Number.isFinite(delta)) {
      next = next + Math.round(delta)
    }
    next = Math.max(0, next)
    if (next === 0) {
      delete entry.drops[key]
    } else {
      entry.drops[key] = next
    }
    return persistAndBroadcast()
  })

  api.ipc.handle('resetBoss', async ({ bossId }) => {
    delete state.bosses[String(bossId)]
    return persistAndBroadcast()
  })

  await loadInitial()
  api.log.info('RuneScape 3 Tracker ready — OBS overlay server at', overlayBaseUrl)
})()
