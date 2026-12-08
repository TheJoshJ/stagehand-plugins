// Sandboxed NTH Tracker plugin worker for TheRSGuy Dash
// Talks strictly to https://nth.distortion.me via window.stagehandPlugin.http.fetch
// with main-process {{secret:apiKey}} header injection.

const BASE_URL = 'https://nth.distortion.me'

const BOSS_DEFINITIONS = {
  rasial: {
    id: 'rasial',
    shortName: 'Rasial',
    name: 'Rasial, the First Necromancer',
    drops: [
      { id: 'omni-guard', name: 'Omni guard', image: 'assets/rasial/omni-guard.png' },
      { id: 'soulbound-lantern', name: 'Soulbound lantern', image: 'assets/rasial/soulbound-lantern.png' },
      { id: 'crown', name: 'Crown of the First Necromancer', image: 'assets/rasial/crown.png' },
      { id: 'robe-top', name: 'Robe top of the First Necromancer', image: 'assets/rasial/robe-top.png' },
      { id: 'robe-bottom', name: 'Robe bottom of the First Necromancer', image: 'assets/rasial/robe-bottom.png' },
      { id: 'hand-wrap', name: 'Hand wrap of the First Necromancer', image: 'assets/rasial/hand-wrap.png' },
      { id: 'foot-wraps', name: 'Foot wraps of the First Necromancer', image: 'assets/rasial/foot-wraps.png' }
    ]
  },
  kerapac: {
    id: 'kerapac',
    shortName: 'Kerapac',
    name: 'Kerapac, the bound',
    drops: [
      { id: 'fractured-shaft', name: "Staff of Armadyl's fractured shaft", image: 'assets/kerapac/fractured-shaft.png' },
      { id: 'stabilisation-gem', name: 'Fractured stabilisation gem', image: 'assets/kerapac/stabilisation-gem.png' },
      { id: 'armadyl-symbol', name: 'Fractured Armadyl symbol', image: 'assets/kerapac/armadyl-symbol.png' },
      { id: 'wrist-wraps', name: "Kerapac's wrist wraps", image: 'assets/kerapac/wrist-wraps.png' },
      { id: 'greater-concentrated-blast', name: 'Greater Concentrated Blast', image: 'assets/kerapac/greater-concentrated-blast.png' },
      { id: 'scripture-of-jas', name: 'Scripture of Jas', image: 'assets/kerapac/scripture-of-jas.png' }
    ]
  },
  zuk: {
    id: 'zuk',
    shortName: 'TzKal-Zuk',
    name: 'TzKal-Zuk',
    drops: [
      { id: 'obsidian-blade', name: 'Obsidian blade', image: 'assets/zuk/obsidian-blade.png' },
      { id: 'magma-core', name: 'Magma core', image: 'assets/zuk/magma-core.png' },
      { id: 'ancient-hilt', name: 'Ancient hilt', image: 'assets/zuk/ancient-hilt.png' },
      { id: 'magma-tempest', name: 'Magma Tempest', image: 'assets/zuk/magma-tempest.png' },
      { id: 'scripture-of-ful', name: 'Scripture of Ful', image: 'assets/zuk/scripture-of-ful.png' }
    ]
  },
  zamorak: {
    id: 'zamorak',
    shortName: 'Zamorak',
    name: 'Zamorak, Lord of Chaos',
    drops: [
      { id: 'lost-knowledge', name: 'Codex of lost knowledge', image: 'assets/zamorak/lost-knowledge.png' },
      { id: 'chaos-roar', name: 'Chaos Roar', image: 'assets/zamorak/chaos-roar.png' },
      { id: 'havoc-hood', name: 'Vestments of havoc hood', image: 'assets/zamorak/havoc-hood.png' },
      { id: 'havoc-top', name: 'Vestments of havoc robe top', image: 'assets/zamorak/havoc-top.png' },
      { id: 'havoc-bottom', name: 'Vestments of havoc robe bottom', image: 'assets/zamorak/havoc-bottom.png' },
      { id: 'havoc-boots', name: 'Vestments of havoc boots', image: 'assets/zamorak/havoc-boots.png' },
      { id: 'bow-top', name: "Top of the Last Guardian's bow", image: 'assets/zamorak/bow-top.png' },
      { id: 'bowstring', name: 'Divine bowstring', image: 'assets/zamorak/bowstring.png' },
      { id: 'bow-bottom', name: "Bottom of the Last Guardian's bow", image: 'assets/zamorak/bow-bottom.png' }
    ]
  }
}

const OBS_PAGES = [
  { label: 'PUP lives', url: `${BASE_URL}/pup`, hint: 'Group lives & PUP signs' },
  { label: 'Ryan lives', url: `${BASE_URL}/ryan`, hint: 'Group lives & Ryan signs' },
  { label: 'PUP wheel', url: `${BASE_URL}/wheel/pup`, hint: 'Synchronized dueling wheel' },
  { label: 'Ryan wheel', url: `${BASE_URL}/wheel/ryan`, hint: 'Synchronized dueling wheel' },
  { label: 'Rasial', url: `${BASE_URL}/rasial`, hint: 'Rasial drops & kills' },
  { label: 'Kerapac', url: `${BASE_URL}/kerapac`, hint: 'Kerapac drops & kills' },
  { label: 'TzKal-Zuk', url: `${BASE_URL}/zuk`, hint: 'Zuk drops & kills' },
  { label: 'Zamorak', url: `${BASE_URL}/zamorak`, hint: 'Zamorak drops & kills' }
]

let selectedBossId = 'rasial'
let livesState = null
let bossStates = {}
let status = 'connecting'
let lastError = null
let lastSyncAt = null
let hasApiKey = false
let pollTimer = null
let pollInFlight = false

function buildSnapshot() {
  return {
    baseUrl: BASE_URL,
    bossDefinitions: BOSS_DEFINITIONS,
    bossOrder: ['rasial', 'kerapac', 'zuk', 'zamorak'],
    obsPages: OBS_PAGES,
    selectedBossId,
    lives: livesState,
    bosses: bossStates,
    status,
    error: lastError,
    lastSyncAt,
    hasApiKey
  }
}

function emitState() {
  window.stagehandPlugin.ipc.emit('state', buildSnapshot())
}

async function fetchJson(path, init) {
  const res = await window.stagehandPlugin.http.fetch(`${BASE_URL}${path}`, init)
  if (!res.ok) {
    let detail = res.statusText || `HTTP ${res.status}`
    try {
      const parsed = JSON.parse(res.bodyText)
      if (parsed && parsed.error) detail = parsed.error
    } catch {
      // ignore non-JSON error
    }
    const err = new Error(detail)
    err.status = res.status
    throw err
  }
  return JSON.parse(res.bodyText)
}

const BOSS_ORDER = ['rasial', 'kerapac', 'zuk', 'zamorak']

async function syncAll(silent = false) {
  if (pollInFlight) return buildSnapshot()
  pollInFlight = true
  try {
    hasApiKey = await window.stagehandPlugin.secrets.has('apiKey')
    const [nextLives, ...bossResults] = await Promise.all([
      fetchJson('/api/lives'),
      ...BOSS_ORDER.map((id) => fetchJson(`/api/bosses/${id}`).catch(() => bossStates[id] ?? null))
    ])
    livesState = nextLives
    const nextBosses = { ...bossStates }
    BOSS_ORDER.forEach((id, idx) => {
      if (bossResults[idx]) nextBosses[id] = bossResults[idx]
    })
    bossStates = nextBosses
    status = 'live'
    lastError = null
    lastSyncAt = Date.now()
    emitState()
  } catch (err) {
    status = 'error'
    lastError = err instanceof Error ? err.message : String(err)
    if (!silent) {
      window.stagehandPlugin.log.warn(`Sync failed: ${lastError}`)
    }
    emitState()
  } finally {
    pollInFlight = false
  }
  return buildSnapshot()
}

async function mutate(path, body, applyResult) {
  hasApiKey = await window.stagehandPlugin.secrets.has('apiKey')
  if (!hasApiKey) {
    throw new Error('Set your NTH API Key in Plugins -> NTH Tracker settings first.')
  }
  const data = await fetchJson(path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': '{{secret:apiKey}}'
    },
    body: body ? JSON.stringify(body) : undefined
  })
  applyResult(data)
  status = 'live'
  lastError = null
  lastSyncAt = Date.now()
  emitState()
  return buildSnapshot()
}

async function restartPolling() {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  const secRaw = await window.stagehandPlugin.settings.get('pollIntervalSec')
  const sec = Math.min(60, Math.max(2, Number(secRaw) || 4))
  pollTimer = setInterval(() => {
    void syncAll(true)
  }, sec * 1000)
}

let initDone = false
const initPromise = (async () => {
  try {
    const savedBoss = await window.stagehandPlugin.storage.get('selectedBossId')
    if (typeof savedBoss === 'string' && BOSS_DEFINITIONS[savedBoss]) {
      selectedBossId = savedBoss
    }
  } catch {
    // ignore storage read error
  }
  initDone = true
})()

// RPC Handlers for panel.html
window.stagehandPlugin.ipc.handle('getState', async () => {
  if (!initDone) await initPromise
  hasApiKey = await window.stagehandPlugin.secrets.has('apiKey')
  if (!livesState) {
    await syncAll(true)
  }
  return buildSnapshot()
})

window.stagehandPlugin.ipc.handle('refresh', async () => syncAll(false))

window.stagehandPlugin.ipc.handle('selectBoss', async ({ bossId }) => {
  if (!BOSS_DEFINITIONS[bossId]) throw new Error(`Unknown boss: ${bossId}`)
  selectedBossId = bossId
  await window.stagehandPlugin.storage.set('selectedBossId', bossId)
  if (!bossStates[bossId]) {
    try {
      const nextBoss = await fetchJson(`/api/bosses/${bossId}`)
      bossStates = { ...bossStates, [bossId]: nextBoss }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
    }
  }
  emitState()
  return buildSnapshot()
})

window.stagehandPlugin.ipc.handle('updateLives', async ({ action, amount, value }) => {
  const body = action === 'set' ? { value } : { amount: amount ?? 1 }
  return mutate(`/api/lives/${action}`, body, (data) => {
    livesState = data
  })
})

window.stagehandPlugin.ipc.handle('updateSignOfLife', async ({ tracker, action, amount, value }) => {
  const body = action === 'set' ? { value } : { amount: amount ?? 1 }
  return mutate(`/api/signs-of-life/${tracker}/${action}`, body, (data) => {
    livesState = data
  })
})

window.stagehandPlugin.ipc.handle('updateBossKills', async ({ bossId, tracker, action, amount, value }) => {
  const body = action === 'set' ? { value } : { amount: amount ?? 1 }
  return mutate(`/api/bosses/${bossId}/kills/${tracker}/${action}`, body, (data) => {
    bossStates = { ...bossStates, [bossId]: data }
  })
})

window.stagehandPlugin.ipc.handle('updateBossDrop', async ({ bossId, dropId, action, amount, value }) => {
  const body = action === 'set' ? { value } : { amount: amount ?? 1 }
  return mutate(`/api/bosses/${bossId}/drops/${dropId}/${action}`, body, (data) => {
    bossStates = { ...bossStates, [bossId]: data }
  })
})

window.stagehandPlugin.ipc.handle('spinWheel', async ({ participant }) => {
  await fetchJson('/api/wheel/spin', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ initiatedBy: participant })
  })
  window.stagehandPlugin.log.info(`Spun wheel for ${participant}`)
  return { ok: true }
})

window.stagehandPlugin.ipc.handle('resetWheel', async () => {
  await fetchJson('/api/wheel/reset', { method: 'POST' })
  window.stagehandPlugin.log.info('Reset wheel round')
  return { ok: true }
})

window.stagehandPlugin.settings.onChange(() => {
  void restartPolling()
  void syncAll(true)
})

;(async () => {
  await initPromise
  await syncAll(false)
  await restartPolling()
  window.stagehandPlugin.log.info('NTH Tracker worker connected to nth.distortion.me')
})()
