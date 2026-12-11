/// <reference path="../../sdk/stagehand-plugin.d.ts" />
(async function () {
  const api = window.stagehandPlugin

  const STORAGE_KEY = 'config'
  const DEFAULT_OVERLAY_BASE = 'http://127.0.0.1:47291/p/soundboard-tts'
  const MAX_TTS_QUEUE = 30
  const MAX_PADS = 120

  const VALID_SYNTH_PRESETS = ['airhorn', 'rimshot', 'ding', 'fail', 'applause', 'laser']
  const VALID_HOTKEY_SLOTS = ['pad-1', 'pad-2', 'pad-3', 'pad-4']
  const PAD_COLOR_PALETTE = [
    '#e53935',
    '#f59e0b',
    '#22c55e',
    '#6366f1',
    '#06b6d4',
    '#ec4899',
    '#8b5cf6',
    '#14b8a6',
    '#f97316',
    '#3b82f6'
  ]

  const SYNTH_PRESET_DEFAULTS = {
    airhorn: { label: 'Airhorn', color: '#e53935' },
    rimshot: { label: 'Rimshot', color: '#f59e0b' },
    ding: { label: 'Ding!', color: '#22c55e' },
    fail: { label: 'Sad Trombone', color: '#6366f1' },
    laser: { label: 'Laser', color: '#06b6d4' },
    applause: { label: 'Hype Chime', color: '#ec4899' }
  }

  const DEFAULT_TTS = {
    enabled: true,
    onCheer: true,
    minBits: 100,
    onRedemption: true,
    redemptionRewardTitle: '',
    voiceName: '',
    rate: 1.0,
    pitch: 1.0,
    volume: 0.9,
    maxChars: 240,
    prefixUser: true
  }

  const KNOWN_CHEERMOTE_RE =
    /(?:^|(?<=\s))(?:cheer\w*|doodlecheer|biblethump|cheerwhal|corgo|scoops|uni|showlove|party|seemsgood|pride|kappa|frankerz|heyguys|dansgame|elegiggle|trihard|kreygasm|4head|swiftrage|notlikethis|failfish|vohiyo|pjsalt|mrdestructoid|bday|ripcheer|shamrock|bitboss|streamlabs|muxy|holidaycheer|goal|anon|pogchamp|lul|bits)\d+(?=\s|$|[.,!?])/gi
  const SUFFIX_CHEERMOTE_RE = /(?:^|(?<=\s))[a-z0-9_]*cheer\d+(?=\s|$|[.,!?])/gi

  let config = createDefaultConfig()
  let seq = 0
  let stopSeq = 0
  let ttsSeq = 0
  let previewSeq = 0
  let padCounter = 0
  let colorCursor = 0

  let soundCommand = null
  let activeTts = null
  let ttsQueue = []
  let ttsTimer = null
  let ttsTimerToken = 0

  let overlayBaseUrl = ''
  let cachedHotkeys = []
  let cachedRewards = []
  let lastBadge = undefined
  let persistChain = Promise.resolve()
  const padCooldowns = new Map()

  function getErrorMessage(err) {
    if (err instanceof Error && err.message) return err.message
    return String(err || 'Unknown error')
  }

  function clampNumber(raw, min, max, fallback) {
    const n = Number(raw)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, n))
  }

  function clampInt(raw, min, max, fallback) {
    const n = Number(raw)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, Math.round(n)))
  }

  function sanitizeColor(raw, fallback) {
    if (typeof raw === 'string') {
      let c = raw.trim()
      if (/^[0-9a-f]{3}$/i.test(c)) {
        c = '#' + c[0] + c[0] + c[1] + c[1] + c[2] + c[2]
      } else if (/^#[0-9a-f]{3}$/i.test(c)) {
        c = '#' + c[1] + c[1] + c[2] + c[2] + c[3] + c[3]
      } else if (/^[0-9a-f]{6}$/i.test(c)) {
        c = '#' + c
      }
      if (/^#[0-9a-f]{6}$/i.test(c)) return c.toLowerCase()
    }
    return fallback
  }

  function sanitizeSynthPreset(raw) {
    if (typeof raw !== 'string') return null
    const clean = raw.trim().toLowerCase()
    return VALID_SYNTH_PRESETS.indexOf(clean) !== -1 ? clean : null
  }

  function sanitizeHotkeySlot(raw) {
    if (raw === null || raw === undefined || raw === '') return null
    if (typeof raw !== 'string') return null
    const clean = raw.trim().toLowerCase()
    return VALID_HOTKEY_SLOTS.indexOf(clean) !== -1 ? clean : null
  }

  function sanitizeNullableString(raw, maxLen) {
    if (raw === null || raw === undefined) return null
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    return trimmed ? trimmed.slice(0, maxLen) : null
  }

  function generatePadId() {
    padCounter += 1
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return 'pad_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    }
    return (
      'pad_' +
      Date.now().toString(36) +
      '_' +
      padCounter.toString(36) +
      '_' +
      Math.random().toString(36).slice(2, 6)
    )
  }

  function nextPadColor() {
    const color = PAD_COLOR_PALETTE[colorCursor % PAD_COLOR_PALETTE.length]
    colorCursor += 1
    return color
  }

  function labelFromFileName(fileName) {
    if (typeof fileName !== 'string' || !fileName.trim()) return 'Sound Clip'
    const base = fileName
      .trim()
      .replace(/^.*[\\/]/, '')
      .replace(/\.[a-z0-9]{1,8}$/i, '')
      .trim()
    return (base || 'Sound Clip').slice(0, 48)
  }

  function createDefaultPads() {
    return [
      {
        id: 'pad_airhorn',
        label: 'Airhorn',
        color: '#e53935',
        sourceType: 'synth',
        synthPreset: 'airhorn',
        assetId: null,
        panelUrl: null,
        overlayUrl: null,
        fileName: null,
        volume: 0.9,
        hotkeySlot: 'pad-1',
        rewardTitle: '',
        cooldownSec: 3,
        playCount: 0
      },
      {
        id: 'pad_rimshot',
        label: 'Rimshot',
        color: '#f59e0b',
        sourceType: 'synth',
        synthPreset: 'rimshot',
        assetId: null,
        panelUrl: null,
        overlayUrl: null,
        fileName: null,
        volume: 0.9,
        hotkeySlot: 'pad-2',
        rewardTitle: '',
        cooldownSec: 3,
        playCount: 0
      },
      {
        id: 'pad_ding',
        label: 'Ding!',
        color: '#22c55e',
        sourceType: 'synth',
        synthPreset: 'ding',
        assetId: null,
        panelUrl: null,
        overlayUrl: null,
        fileName: null,
        volume: 0.9,
        hotkeySlot: 'pad-3',
        rewardTitle: '',
        cooldownSec: 3,
        playCount: 0
      },
      {
        id: 'pad_fail',
        label: 'Sad Trombone',
        color: '#6366f1',
        sourceType: 'synth',
        synthPreset: 'fail',
        assetId: null,
        panelUrl: null,
        overlayUrl: null,
        fileName: null,
        volume: 0.9,
        hotkeySlot: 'pad-4',
        rewardTitle: '',
        cooldownSec: 3,
        playCount: 0
      },
      {
        id: 'pad_laser',
        label: 'Laser',
        color: '#06b6d4',
        sourceType: 'synth',
        synthPreset: 'laser',
        assetId: null,
        panelUrl: null,
        overlayUrl: null,
        fileName: null,
        volume: 0.9,
        hotkeySlot: null,
        rewardTitle: '',
        cooldownSec: 3,
        playCount: 0
      },
      {
        id: 'pad_applause',
        label: 'Hype Chime',
        color: '#ec4899',
        sourceType: 'synth',
        synthPreset: 'applause',
        assetId: null,
        panelUrl: null,
        overlayUrl: null,
        fileName: null,
        volume: 0.9,
        hotkeySlot: null,
        rewardTitle: '',
        cooldownSec: 3,
        playCount: 0
      }
    ]
  }

  function createDefaultConfig() {
    return {
      masterVolume: 0.85,
      muted: false,
      pads: createDefaultPads(),
      tts: { ...DEFAULT_TTS }
    }
  }

  function clonePad(pad) {
    return {
      id: pad.id,
      label: pad.label,
      color: pad.color,
      sourceType: pad.sourceType,
      synthPreset: pad.synthPreset,
      assetId: pad.assetId,
      panelUrl: pad.panelUrl,
      overlayUrl: pad.overlayUrl,
      fileName: pad.fileName,
      volume: pad.volume,
      hotkeySlot: pad.hotkeySlot,
      rewardTitle: pad.rewardTitle,
      cooldownSec: pad.cooldownSec,
      playCount: pad.playCount
    }
  }

  function cloneConfig(src) {
    return {
      masterVolume: src.masterVolume,
      muted: src.muted,
      pads: src.pads.map(clonePad),
      tts: { ...src.tts }
    }
  }

  function sanitizeTtsPatch(patch) {
    const out = {}
    if (!patch || typeof patch !== 'object') return out
    if (typeof patch.enabled === 'boolean') out.enabled = patch.enabled
    if (typeof patch.onCheer === 'boolean') out.onCheer = patch.onCheer
    if (Object.prototype.hasOwnProperty.call(patch, 'minBits')) {
      out.minBits = clampInt(patch.minBits, 0, 1000000, DEFAULT_TTS.minBits)
    }
    if (typeof patch.onRedemption === 'boolean') out.onRedemption = patch.onRedemption
    if (typeof patch.redemptionRewardTitle === 'string') {
      out.redemptionRewardTitle = patch.redemptionRewardTitle.trim().slice(0, 120)
    }
    if (typeof patch.voiceName === 'string') {
      out.voiceName = patch.voiceName.trim().slice(0, 160)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'rate')) {
      out.rate = Math.round(clampNumber(patch.rate, 0.5, 2.0, DEFAULT_TTS.rate) * 100) / 100
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'pitch')) {
      out.pitch = Math.round(clampNumber(patch.pitch, 0.5, 2.0, DEFAULT_TTS.pitch) * 100) / 100
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'volume')) {
      out.volume = Math.round(clampNumber(patch.volume, 0, 1, DEFAULT_TTS.volume) * 100) / 100
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'maxChars')) {
      out.maxChars = clampInt(patch.maxChars, 20, 500, DEFAULT_TTS.maxChars)
    }
    if (typeof patch.prefixUser === 'boolean') out.prefixUser = patch.prefixUser
    return out
  }

  function sanitizePad(raw, usedIds, usedHotkeys) {
    if (!raw || typeof raw !== 'object') return null

    let id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 64) : generatePadId()
    if (usedIds.has(id)) {
      id = generatePadId()
    }
    usedIds.add(id)

    const sourceType = raw.sourceType === 'media' ? 'media' : 'synth'
    const synthPreset = sourceType === 'synth' ? sanitizeSynthPreset(raw.synthPreset) || 'ding' : null
    const presetMeta = synthPreset ? SYNTH_PRESET_DEFAULTS[synthPreset] : null

    const assetId = sourceType === 'media' ? sanitizeNullableString(raw.assetId, 160) : null
    const panelUrl = sourceType === 'media' ? sanitizeNullableString(raw.panelUrl, 2048) : null
    const rawOverlayUrl = sourceType === 'media' ? sanitizeNullableString(raw.overlayUrl, 2048) : null
    const overlayUrl = rawOverlayUrl ? rewriteOverlayOrigin(rawOverlayUrl) : null
    const fileName = sourceType === 'media' ? sanitizeNullableString(raw.fileName, 260) : null

    const fallbackLabel =
      sourceType === 'media'
        ? labelFromFileName(fileName || 'Sound Clip')
        : (presetMeta && presetMeta.label) || 'Sound Pad'
    const label =
      typeof raw.label === 'string' && raw.label.trim()
        ? raw.label.trim().slice(0, 48)
        : fallbackLabel

    const fallbackColor = (presetMeta && presetMeta.color) || nextPadColor()
    const color = sanitizeColor(raw.color, fallbackColor)
    const volume = Math.round(clampNumber(raw.volume, 0, 1, 0.9) * 100) / 100

    let hotkeySlot = sanitizeHotkeySlot(raw.hotkeySlot)
    if (hotkeySlot && usedHotkeys.has(hotkeySlot)) {
      hotkeySlot = null
    } else if (hotkeySlot) {
      usedHotkeys.add(hotkeySlot)
    }

    const rewardTitle =
      typeof raw.rewardTitle === 'string' ? raw.rewardTitle.trim().slice(0, 120) : ''
    const cooldownSec = clampInt(raw.cooldownSec, 0, 3600, 3)
    const playCount = clampInt(raw.playCount, 0, 100000000, 0)

    return {
      id,
      label,
      color,
      sourceType,
      synthPreset,
      assetId,
      panelUrl,
      overlayUrl,
      fileName,
      volume,
      hotkeySlot,
      rewardTitle,
      cooldownSec,
      playCount
    }
  }

  function sanitizeStoredConfig(saved) {
    if (!saved || typeof saved !== 'object') {
      return { config: createDefaultConfig(), seeded: true }
    }

    const masterVolume =
      Math.round(clampNumber(saved.masterVolume, 0, 1, 0.85) * 100) / 100
    const muted = typeof saved.muted === 'boolean' ? saved.muted : false
    const tts = { ...DEFAULT_TTS, ...sanitizeTtsPatch(saved.tts) }

    let pads
    let seeded = false
    if (Array.isArray(saved.pads)) {
      const usedIds = new Set()
      const usedHotkeys = new Set()
      pads = saved.pads
        .slice(0, MAX_PADS)
        .map((p) => sanitizePad(p, usedIds, usedHotkeys))
        .filter(Boolean)
    } else {
      pads = createDefaultPads()
      seeded = true
    }

    return {
      config: { masterVolume, muted, pads, tts },
      seeded
    }
  }

  function getOverlayUrl() {
    const base = overlayBaseUrl || DEFAULT_OVERLAY_BASE
    return base.replace(/\/+$/, '') + '/'
  }

  function rewriteOverlayOrigin(urlStr) {
    if (!urlStr || !overlayBaseUrl) return urlStr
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

  function extractAssetList(raw) {
    if (Array.isArray(raw)) return raw.filter((item) => item && typeof item === 'object')
    if (raw && typeof raw === 'object') {
      if (Array.isArray(raw.assets)) {
        return raw.assets.filter((item) => item && typeof item === 'object')
      }
      if (raw.id || raw.assetId) return [raw]
    }
    return []
  }

  function isAssetReferenced(assetId) {
    if (!assetId) return false
    return config.pads.some((pad) => pad.sourceType === 'media' && pad.assetId === assetId)
  }

  async function deleteAssetIfUnreferenced(assetId) {
    if (!assetId || isAssetReferenced(assetId)) return
    if (!api.media || typeof api.media.delete !== 'function') return
    try {
      await api.media.delete(assetId)
    } catch (err) {
      api.log.warn('Could not delete unused media asset ' + assetId + ':', getErrorMessage(err))
    }
  }

  function findPadById(id) {
    if (typeof id !== 'string' || !id.trim()) return null
    const clean = id.trim()
    return config.pads.find((p) => p.id === clean) || null
  }

  function findPadByLabel(label) {
    if (typeof label !== 'string' || !label.trim()) return null
    const lower = label.trim().toLowerCase()
    return (
      config.pads.find((p) => p.label.trim().toLowerCase() === lower) ||
      config.pads.find((p) => p.label.trim().toLowerCase().indexOf(lower) !== -1) ||
      null
    )
  }

  function persistConfig() {
    const snapshot = cloneConfig(config)
    persistChain = persistChain
      .then(() => api.storage.set(STORAGE_KEY, snapshot))
      .catch((err) => {
        api.log.error('Failed to persist Soundboard & TTS config:', getErrorMessage(err))
      })
    return persistChain
  }

  function buildTtsCommand() {
    if (!activeTts) return null
    return {
      id: activeTts.id,
      user: activeTts.user,
      text: activeTts.spokenText,
      spokenText: activeTts.spokenText,
      rawText: activeTts.text,
      rate: activeTts.rate,
      pitch: activeTts.pitch,
      volume: Math.round(clampNumber(activeTts.volume * config.masterVolume, 0, 1, 0.8) * 1000) / 1000,
      voiceName: activeTts.voiceName,
      createdAt: activeTts.createdAt,
      timestamp: activeTts.startedAt || Date.now()
    }
  }

  function buildOverlayPayload() {
    return {
      seq,
      masterVolume: config.masterVolume,
      muted: config.muted,
      soundCommand: soundCommand ? { ...soundCommand } : null,
      ttsCommand: buildTtsCommand(),
      stopSeq
    }
  }

  function buildPanelState() {
    return {
      config: cloneConfig(config),
      playback: soundCommand && { id: soundCommand.id, padId: soundCommand.padId, at: soundCommand.timestamp },
      stopSeq,
      activeTts: activeTts ? { ...activeTts } : null,
      ttsQueue: ttsQueue.map((item) => ({ ...item })),
      overlayUrl: getOverlayUrl(),
      hotkeys: cachedHotkeys.map((hk) => ({ ...hk })),
      rewards: cachedRewards.map((rw) => ({ ...rw }))
    }
  }

  async function pushOverlayState() {
    if (!api.overlay || typeof api.overlay.setState !== 'function') return
    try {
      const res = await api.overlay.setState(buildOverlayPayload())
      if (res && typeof res.url === 'string' && res.url.trim()) {
        overlayBaseUrl = res.url.trim()
      }
    } catch (err) {
      api.log.warn('Failed to push Soundboard & TTS overlay state:', getErrorMessage(err))
    }
  }

  function emitState() {
    if (api.ipc && typeof api.ipc.emit === 'function') {
      api.ipc.emit('state', buildPanelState())
    }
  }

  function updateBadge() {
    if (!api.ui || typeof api.ui.setBadge !== 'function') return
    let nextBadge = null
    if (config.muted) {
      nextBadge = 'MUTE'
    } else if (activeTts || ttsQueue.length > 0) {
      const total = ttsQueue.length + (activeTts ? 1 : 0)
      nextBadge = total > 1 ? String(total) : 'TTS'
    }
    if (nextBadge === lastBadge) return
    lastBadge = nextBadge
    api.ui.setBadge(nextBadge).catch(() => {})
  }

  function stripCheerEmotes(rawText) {
    if (typeof rawText !== 'string') return ''
    return rawText
      .replace(KNOWN_CHEERMOTE_RE, ' ')
      .replace(SUFFIX_CHEERMOTE_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  }

  function cleanTtsText(rawText, options) {
    if (typeof rawText !== 'string') return ''
    const opts = options || {}
    let text = opts.stripCheer ? stripCheerEmotes(rawText) : rawText
    text = text.replace(/\s+/g, ' ').trim()
    if (!text) return ''
    const maxChars = clampInt(config.tts.maxChars, 20, 500, DEFAULT_TTS.maxChars)
    if (text.length > maxChars) {
      text = text.slice(0, maxChars).trim()
    }
    return text
  }

  function formatSpokenText(text, user) {
    if (config.tts.prefixUser && user) {
      return user + ' says: ' + text
    }
    return text
  }

  function estimateTtsDurationMs(spokenText, rate) {
    const safeRate = clampNumber(rate, 0.5, 2.0, 1.0)
    const len = typeof spokenText === 'string' ? spokenText.length : 0
    const ms = 1200 + Math.round((len * 75) / safeRate)
    return clampInt(ms, 1800, 35000, 3000)
  }

  function clearTtsTimer() {
    ttsTimerToken += 1
    if (ttsTimer) {
      clearTimeout(ttsTimer)
      ttsTimer = null
    }
  }

  async function startTtsItem(item) {
    clearTtsTimer()
    if (!item) {
      activeTts = null
      await pushOverlayState()
      updateBadge()
      emitState()
      return
    }

    const estimatedMs = estimateTtsDurationMs(item.spokenText, item.rate)
    activeTts = {
      ...item,
      startedAt: Date.now(),
      estimatedMs
    }

    const myToken = ttsTimerToken
    ttsTimer = setTimeout(() => {
      if (myToken !== ttsTimerToken) return
      ttsTimer = null
      const next = ttsQueue.shift() || null
      startTtsItem(next).catch((err) => {
        api.log.error('Failed to advance TTS queue:', getErrorMessage(err))
      })
    }, estimatedMs)

    await pushOverlayState()
    updateBadge()
    emitState()
  }

  async function enqueueTtsMessage(input, options) {
    const opts = options || {}
    const rawText = input && typeof input.text === 'string' ? input.text : ''
    const cleanText = cleanTtsText(rawText, { stripCheer: Boolean(opts.stripCheer) })
    if (!cleanText) {
      return null
    }

    const cleanUser =
      input && typeof input.user === 'string' ? input.user.trim().slice(0, 64) : ''
    const item = {
      id: ++ttsSeq,
      user: cleanUser,
      text: cleanText,
      spokenText: formatSpokenText(cleanText, cleanUser),
      rate: config.tts.rate,
      pitch: config.tts.pitch,
      volume: config.tts.volume,
      voiceName: config.tts.voiceName,
      createdAt: Date.now()
    }

    if (!activeTts) {
      await startTtsItem(item)
    } else {
      if (ttsQueue.length >= MAX_TTS_QUEUE) {
        ttsQueue.shift()
        api.log.warn('TTS queue reached max (' + MAX_TTS_QUEUE + '); dropped oldest queued message.')
      }
      ttsQueue.push(item)
      updateBadge()
      emitState()
    }

    return item
  }

  async function skipActiveTts() {
    clearTtsTimer()
    activeTts = null
    const next = ttsQueue.shift() || null
    await startTtsItem(next)
    return buildPanelState()
  }

  async function clearPendingTtsQueue() {
    ttsQueue = []
    updateBadge()
    emitState()
    return buildPanelState()
  }

  async function playPadById(padId, options) {
    const pad = findPadById(padId)
    if (!pad) {
      throw new Error('Soundboard pad not found: ' + String(padId))
    }

    const localOnly = Boolean(options && options.localOnly)
    const effectiveVolume =
      Math.round(clampNumber(pad.volume * config.masterVolume, 0, 1, 0.85) * 1000) / 1000

    if (localOnly) {
      if (api.ipc && typeof api.ipc.emit === 'function') {
        api.ipc.emit('preview-sound', {
          id: ++previewSeq,
          padId: pad.id,
          label: pad.label,
          sourceType: pad.sourceType,
          synthPreset: pad.synthPreset,
          panelUrl: pad.panelUrl,
          overlayUrl: pad.overlayUrl,
          volume: effectiveVolume,
          muted: config.muted,
          timestamp: Date.now()
        })
      }
      return buildPanelState()
    }

    pad.playCount = (pad.playCount || 0) + 1
    seq += 1
    soundCommand = {
      id: seq,
      padId: pad.id,
      label: pad.label,
      sourceType: pad.sourceType,
      synthPreset: pad.synthPreset,
      overlayUrl: pad.overlayUrl,
      volume: effectiveVolume,
      timestamp: Date.now()
    }

    await pushOverlayState()
    await persistConfig()
    emitState()
    return buildPanelState()
  }

  async function stopAllPlayback() {
    stopSeq += 1
    clearTtsTimer()
    soundCommand = null
    activeTts = null
    ttsQueue = []

    await pushOverlayState()
    if (api.ipc && typeof api.ipc.emit === 'function') {
      api.ipc.emit('preview-stop', { stopSeq, timestamp: Date.now() })
    }
    updateBadge()
    emitState()
    return buildPanelState()
  }

  async function refreshHotkeys() {
    if (!api.hotkeys || typeof api.hotkeys.list !== 'function') return cachedHotkeys
    try {
      const list = await api.hotkeys.list()
      if (Array.isArray(list)) {
        cachedHotkeys = list
      }
    } catch (err) {
      api.log.warn('Could not list Soundboard & TTS hotkeys:', getErrorMessage(err))
    }
    return cachedHotkeys
  }

  async function refreshRewards() {
    if (!api.twitch || typeof api.twitch.getRewards !== 'function') return cachedRewards
    try {
      const rewards = await api.twitch.getRewards()
      if (Array.isArray(rewards)) {
        cachedRewards = rewards
      }
    } catch (err) {
      api.log.warn('Could not fetch Twitch Channel Point rewards:', getErrorMessage(err))
    }
    return cachedRewards
  }

  async function syncMediaAssets() {
    if (!api.media || typeof api.media.list !== 'function') return
    try {
      const rawList = await api.media.list()
      const assets = extractAssetList(rawList)
      const byId = new Map()
      for (const asset of assets) {
        const assetId = asset.id || asset.assetId
        if (assetId) byId.set(assetId, asset)
      }

      let changed = false
      for (const pad of config.pads) {
        if (pad.sourceType !== 'media' || !pad.assetId) continue
        const asset = byId.get(pad.assetId)
        if (!asset) continue

        const nextPanelUrl = asset.panelUrl || asset.overlayUrl || pad.panelUrl
        const rawOverlay = asset.overlayUrl || pad.overlayUrl
        const nextOverlayUrl = rawOverlay ? rewriteOverlayOrigin(rawOverlay) : null
        const nextFileName = pad.fileName || asset.name || null

        if (
          pad.panelUrl !== nextPanelUrl ||
          pad.overlayUrl !== nextOverlayUrl ||
          pad.fileName !== nextFileName
        ) {
          pad.panelUrl = nextPanelUrl
          pad.overlayUrl = nextOverlayUrl
          pad.fileName = nextFileName
          changed = true
        }
      }

      if (changed) {
        await persistConfig()
      }
    } catch (err) {
      api.log.warn('Could not sync Soundboard media assets on boot:', getErrorMessage(err))
    }
  }

  async function handleTwitchEvent(event) {
    if (!event || typeof event !== 'object') return

    if (event.type === 'redemption') {
      const rewardTitle = String((event.meta && event.meta.rewardTitle) || '').trim()
      if (!rewardTitle) return
      const rewardLower = rewardTitle.toLowerCase()
      const now = Date.now()

      // 1. Trigger any soundboard pad bound to this Channel Point reward (with cooldown)
      for (const pad of config.pads) {
        if (!pad.rewardTitle || pad.rewardTitle.trim().toLowerCase() !== rewardLower) continue
        const cooldownMs = Math.max(0, pad.cooldownSec || 0) * 1000
        const lastAt = padCooldowns.get(pad.id) || 0
        if (cooldownMs > 0 && now - lastAt < cooldownMs) {
          api.log.info('Skipped pad "' + pad.label + '" (reward cooldown active).')
          continue
        }
        padCooldowns.set(pad.id, now)
        try {
          await playPadById(pad.id, { localOnly: false })
        } catch (err) {
          api.log.warn('Failed to play reward-triggered pad "' + pad.label + '":', getErrorMessage(err))
        }
      }

      // 2. Enqueue TTS if redemption TTS is enabled and matches configured reward title
      if (
        config.tts.enabled &&
        config.tts.onRedemption &&
        config.tts.redemptionRewardTitle &&
        config.tts.redemptionRewardTitle.trim().toLowerCase() === rewardLower
      ) {
        const message = typeof event.message === 'string' ? event.message : ''
        const user =
          (event.meta && event.meta.isAnonymous
            ? 'Anonymous'
            : event.userDisplayName || event.userName || '') || ''
        if (message.trim()) {
          await enqueueTtsMessage({ text: message, user }, { stripCheer: false })
        }
      }
      return
    }

    if (event.type === 'cheer') {
      if (!config.tts.enabled || !config.tts.onCheer) return
      const bits = Number(event.meta && event.meta.bits != null ? event.meta.bits : 0)
      if (!Number.isFinite(bits) || bits < config.tts.minBits) return
      const message = typeof event.message === 'string' ? event.message : ''
      if (!message.trim()) return

      const user =
        (event.meta && event.meta.isAnonymous
          ? 'Anonymous'
          : event.userDisplayName || event.userName || '') || ''
      await enqueueTtsMessage({ text: message, user }, { stripCheer: true })
    }
  }

  async function registerIntegrations() {
    // 1. Twitch stream events (redemptions & cheers)
    if (api.twitch && typeof api.twitch.onEvent === 'function') {
      try {
        api.twitch.onEvent((event) => {
          ready
            .then(() => handleTwitchEvent(event))
            .catch((err) => {
              api.log.warn('Twitch event handler failed:', getErrorMessage(err))
            })
        })
      } catch (err) {
        api.log.warn('Could not subscribe to Twitch events:', getErrorMessage(err))
      }
    }

    // 2. Global hotkeys (pad-1..4 + stop-all)
    if (api.hotkeys && typeof api.hotkeys.onTrigger === 'function') {
      try {
        for (const slotId of VALID_HOTKEY_SLOTS) {
          api.hotkeys.onTrigger(slotId, () => {
            ready
              .then(() => {
                const pad = config.pads.find((p) => p.hotkeySlot === slotId)
                if (!pad) return
                return playPadById(pad.id, { localOnly: false })
              })
              .catch((err) => {
                api.log.warn('Hotkey ' + slotId + ' failed:', getErrorMessage(err))
              })
          })
        }

        api.hotkeys.onTrigger('stop-all', () => {
          ready
            .then(() => stopAllPlayback())
            .catch((err) => {
              api.log.warn('Hotkey stop-all failed:', getErrorMessage(err))
            })
        })

        if (typeof api.hotkeys.onChange === 'function') {
          api.hotkeys.onChange((bindings) => {
            if (Array.isArray(bindings)) {
              cachedHotkeys = bindings
              emitState()
            }
          })
        }
      } catch (err) {
        api.log.warn('Could not wire global hotkeys:', getErrorMessage(err))
      }
    }

    // 3. Cross-plugin bus actions
    if (api.bus && typeof api.bus.expose === 'function') {
      try {
        await api.bus.expose(
          'playPad',
          async (payload) => {
            await ready
            let pad = null
            if (typeof payload === 'string') {
              pad = findPadById(payload) || findPadByLabel(payload)
            } else if (payload && typeof payload === 'object') {
              if (typeof payload.id === 'string' && payload.id.trim()) {
                pad = findPadById(payload.id)
              }
              if (!pad && typeof payload.label === 'string' && payload.label.trim()) {
                pad = findPadByLabel(payload.label)
              }
            }
            if (!pad) {
              throw new Error('Requested soundboard pad was not found.')
            }
            await playPadById(pad.id, { localOnly: false })
            return {
              ok: true,
              padId: pad.id,
              label: pad.label,
              seq
            }
          },
          'Play a Soundboard pad by id or label through the OBS overlay'
        )

        await api.bus.expose(
          'speak',
          async (payload) => {
            await ready
            const input =
              typeof payload === 'string'
                ? { text: payload, user: '' }
                : payload && typeof payload === 'object'
                  ? {
                      text: typeof payload.text === 'string' ? payload.text : '',
                      user: typeof payload.user === 'string' ? payload.user : ''
                    }
                  : { text: '', user: '' }
            const item = await enqueueTtsMessage(input, { stripCheer: false })
            if (!item) {
              throw new Error('TTS text cannot be empty.')
            }
            return {
              ok: true,
              id: item.id,
              speaking: Boolean(activeTts && activeTts.id === item.id),
              queueLength: ttsQueue.length
            }
          },
          'Speak a text-to-speech message through the Soundboard & TTS queue'
        )

        await api.bus.expose(
          'stopAll',
          async () => {
            await ready
            await stopAllPlayback()
            return { ok: true, stopSeq }
          },
          'Immediately silence all active soundboard audio and clear the TTS queue'
        )
      } catch (err) {
        api.log.warn('Could not expose Soundboard & TTS bus actions:', getErrorMessage(err))
      }
    }

    // 4. Command Palette entry
    if (api.ui && typeof api.ui.registerPaletteCommand === 'function') {
      try {
        await api.ui.registerPaletteCommand(
          {
            id: 'stop-all',
            label: 'Soundboard & TTS: Stop All Audio',
            description: 'Immediately silence active soundboard & TTS playback',
            keywords: 'soundboard tts stop mute silence audio panic'
          },
          async () => {
            await ready
            await stopAllPlayback()
          }
        )
      } catch (err) {
        api.log.warn('Could not register Command Palette command:', getErrorMessage(err))
      }
    }
  }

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

    let seeded = false
    try {
      const saved = await api.storage.get(STORAGE_KEY)
      const parsed = sanitizeStoredConfig(saved)
      config = parsed.config
      seeded = parsed.seeded
    } catch (err) {
      api.log.error('Could not load stored Soundboard & TTS config:', getErrorMessage(err))
      config = createDefaultConfig()
      seeded = true
    }

    if (seeded) {
      await persistConfig()
    }

    await syncMediaAssets()
    await refreshHotkeys()
    await refreshRewards()
    await registerIntegrations()
    await pushOverlayState()
    updateBadge()

    api.log.info(
      'Soundboard & TTS ready (' +
        config.pads.length +
        ' pad' +
        (config.pads.length === 1 ? '' : 's') +
        ') — OBS overlay at ' +
        getOverlayUrl()
    )
  }

  const ready = initialize().catch((err) => {
    api.log.error('Soundboard & TTS initialization failed:', getErrorMessage(err))
  })

  function handle(channel, fn) {
    api.ipc.handle(channel, async (payload) => {
      await ready
      return fn(payload && typeof payload === 'object' ? payload : {})
    })
  }

  // ---- RPC Handlers for panel.html ----

  handle('getState', async () => {
    if (!overlayBaseUrl && api.overlay && typeof api.overlay.getBaseUrl === 'function') {
      try {
        const base = await api.overlay.getBaseUrl()
        if (typeof base === 'string' && base.trim()) {
          overlayBaseUrl = base.trim()
        }
      } catch {
        // Fallback overlay URL used by getOverlayUrl()
      }
    }
    await Promise.all([refreshHotkeys(), refreshRewards()])
    return buildPanelState()
  })

  handle('addMediaPads', async () => {
    if (!api.media || typeof api.media.pick !== 'function') {
      throw new Error('Stagehand media library API is not available in this build.')
    }

    const picked = await api.media.pick({
      accept: 'audio',
      multiple: true,
      title: 'Add Sound Clips'
    })
    const assets = extractAssetList(picked)
    if (assets.length === 0) {
      return buildPanelState()
    }

    let added = 0
    for (const asset of assets) {
      if (config.pads.length >= MAX_PADS) break
      const assetId = asset.id || asset.assetId || null
      if (!assetId) continue

      const fileName = asset.name || asset.fileName || assetId
      const panelUrl = asset.panelUrl || asset.overlayUrl || asset.url || null
      const rawOverlayUrl = asset.overlayUrl || asset.url || null
      const overlayUrl = rawOverlayUrl ? rewriteOverlayOrigin(rawOverlayUrl) : null

      config.pads.push({
        id: generatePadId(),
        label: labelFromFileName(fileName),
        color: nextPadColor(),
        sourceType: 'media',
        synthPreset: null,
        assetId,
        panelUrl,
        overlayUrl,
        fileName: String(fileName).slice(0, 260),
        volume: 0.9,
        hotkeySlot: null,
        rewardTitle: '',
        cooldownSec: 3,
        playCount: 0
      })
      added += 1
    }

    if (added > 0) {
      await persistConfig()
      emitState()
    }
    return buildPanelState()
  })

  handle('addSynthPad', async (payload) => {
    if (config.pads.length >= MAX_PADS) {
      throw new Error('Maximum number of soundboard pads (' + MAX_PADS + ') reached.')
    }

    const synthPreset = sanitizeSynthPreset(payload.synthPreset) || 'ding'
    const presetMeta = SYNTH_PRESET_DEFAULTS[synthPreset] || { label: 'Sound Pad', color: nextPadColor() }
    const label =
      typeof payload.label === 'string' && payload.label.trim()
        ? payload.label.trim().slice(0, 48)
        : presetMeta.label
    const color = sanitizeColor(payload.color, presetMeta.color)

    config.pads.push({
      id: generatePadId(),
      label,
      color,
      sourceType: 'synth',
      synthPreset,
      assetId: null,
      panelUrl: null,
      overlayUrl: null,
      fileName: null,
      volume: 0.9,
      hotkeySlot: null,
      rewardTitle: '',
      cooldownSec: 3,
      playCount: 0
    })

    await persistConfig()
    emitState()
    return buildPanelState()
  })

  handle('updatePad', async (payload) => {
    const id = typeof payload.id === 'string' ? payload.id.trim() : ''
    const pad = findPadById(id)
    if (!pad) {
      throw new Error('Soundboard pad not found: ' + String(id))
    }

    const patch =
      payload.patch && typeof payload.patch === 'object' ? { ...payload.patch, ...payload } : payload

    if (typeof patch.label === 'string' && patch.label.trim()) {
      pad.label = patch.label.trim().slice(0, 48)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'color')) {
      pad.color = sanitizeColor(patch.color, pad.color)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'volume')) {
      pad.volume = Math.round(clampNumber(patch.volume, 0, 1, pad.volume) * 100) / 100
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'hotkeySlot')) {
      const nextSlot = sanitizeHotkeySlot(patch.hotkeySlot)
      if (nextSlot) {
        for (const other of config.pads) {
          if (other.id !== pad.id && other.hotkeySlot === nextSlot) {
            other.hotkeySlot = null
          }
        }
      }
      pad.hotkeySlot = nextSlot
    }
    if (typeof patch.rewardTitle === 'string') {
      pad.rewardTitle = patch.rewardTitle.trim().slice(0, 120)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'cooldownSec')) {
      pad.cooldownSec = clampInt(patch.cooldownSec, 0, 3600, pad.cooldownSec)
    }
    if (
      pad.sourceType === 'synth' &&
      Object.prototype.hasOwnProperty.call(patch, 'synthPreset')
    ) {
      const nextPreset = sanitizeSynthPreset(patch.synthPreset)
      if (nextPreset) {
        pad.synthPreset = nextPreset
      }
    }

    await persistConfig()
    emitState()
    return buildPanelState()
  })

  handle('replacePadAudio', async ({ id }) => {
    const pad = findPadById(id)
    if (!pad) {
      throw new Error('Soundboard pad not found: ' + String(id))
    }
    if (!api.media || typeof api.media.pick !== 'function') {
      throw new Error('Stagehand media library API is not available in this build.')
    }

    const picked = await api.media.pick({
      accept: 'audio',
      multiple: false,
      title: 'Select Sound Clip'
    })
    const assets = extractAssetList(picked)
    const asset = assets[0]
    if (!asset) {
      return buildPanelState()
    }

    const assetId = asset.id || asset.assetId || null
    if (!assetId) {
      return buildPanelState()
    }

    const oldAssetId = pad.assetId
    const fileName = asset.name || asset.fileName || assetId
    const panelUrl = asset.panelUrl || asset.overlayUrl || asset.url || null
    const rawOverlayUrl = asset.overlayUrl || asset.url || null
    const overlayUrl = rawOverlayUrl ? rewriteOverlayOrigin(rawOverlayUrl) : null

    pad.sourceType = 'media'
    pad.synthPreset = null
    pad.assetId = assetId
    pad.panelUrl = panelUrl
    pad.overlayUrl = overlayUrl
    pad.fileName = String(fileName).slice(0, 260)

    await persistConfig()
    if (oldAssetId && oldAssetId !== assetId) {
      await deleteAssetIfUnreferenced(oldAssetId)
    }
    emitState()
    return buildPanelState()
  })

  handle('deletePad', async ({ id }) => {
    const cleanId = typeof id === 'string' ? id.trim() : ''
    const idx = config.pads.findIndex((p) => p.id === cleanId)
    if (idx === -1) {
      return buildPanelState()
    }

    const [removed] = config.pads.splice(idx, 1)
    padCooldowns.delete(removed.id)

    await persistConfig()
    if (removed.assetId) {
      await deleteAssetIfUnreferenced(removed.assetId)
    }
    emitState()
    return buildPanelState()
  })

  handle('playPad', async ({ id, localOnly }) => {
    return playPadById(id, { localOnly: Boolean(localOnly) })
  })

  handle('stopAll', async () => {
    return stopAllPlayback()
  })

  handle('updateMaster', async (payload) => {
    if (Object.prototype.hasOwnProperty.call(payload, 'masterVolume')) {
      config.masterVolume =
        Math.round(clampNumber(payload.masterVolume, 0, 1, config.masterVolume) * 100) / 100
    }
    if (typeof payload.muted === 'boolean') {
      config.muted = payload.muted
    }

    await persistConfig()
    await pushOverlayState()
    updateBadge()
    emitState()
    return buildPanelState()
  })

  handle('updateTts', async (patch) => {
    const clean = sanitizeTtsPatch(patch)
    config.tts = { ...config.tts, ...clean }
    await persistConfig()
    emitState()
    return buildPanelState()
  })

  handle('enqueueTts', async ({ text, user }) => {
    const item = await enqueueTtsMessage(
      {
        text: typeof text === 'string' ? text : '',
        user: typeof user === 'string' ? user : ''
      },
      { stripCheer: false }
    )
    if (!item) {
      throw new Error('TTS message cannot be empty.')
    }
    return buildPanelState()
  })

  handle('skipTts', async () => {
    return skipActiveTts()
  })

  handle('clearTtsQueue', async () => {
    return clearPendingTtsQueue()
  })

  await ready
})()
