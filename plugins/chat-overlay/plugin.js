/// <reference path="../../sdk/stagehand-plugin.d.ts" />
(async function () {
  const api = window.stagehandPlugin

  const STORAGE_KEY = 'config'
  const VALID_LAYOUTS = ['stack', 'compact', 'ticker']
  const MAX_IGNORED_USERS = 200
  const MAX_MESSAGE_TEXT_LENGTH = 500
  const FALLBACK_USER_COLORS = [
    '#ff6b6b',
    '#f59e0b',
    '#22c55e',
    '#38bdf8',
    '#a855f7',
    '#ec4899',
    '#14b8a6',
    '#f97316'
  ]

  const DEFAULT_CONFIG = {
    layout: 'stack',
    fontSize: 15,
    maxMessages: 12,
    fadeAfterSec: 30,
    showBadges: true,
    showTimestamps: false,
    hideCommands: true,
    ignoredUsers: ['nightbot', 'streamelements', 'moobot', 'fossabot', 'wizebot'],
    highlightFirstMessage: true,
    backgroundOpacity: 0.72,
    accentColor: '#e53935',
    hidden: false,
    paused: false
  }

  const TEST_VARIANTS = {
    normal: [
      {
        userName: 'cozy_kestrel',
        userDisplayName: 'Cozy_Kestrel',
        color: '#38bdf8',
        text: 'Yo! Audio and video look super crisp today.',
        isBroadcaster: false,
        isMod: false,
        isVip: false,
        isSubscriber: false,
        isFirstMessage: false
      },
      {
        userName: 'midnight_latte',
        userDisplayName: 'Midnight_Latte',
        color: '#f59e0b',
        text: 'What are we grinding on stream tonight?',
        isBroadcaster: false,
        isMod: false,
        isVip: false,
        isSubscriber: false,
        isFirstMessage: false
      }
    ],
    mod: [
      {
        userName: 'shield_warden',
        userDisplayName: 'ShieldWarden',
        color: '#22c55e',
        text: 'Welcome in everyone! Remember to hydrate and keep chat chill.',
        isBroadcaster: false,
        isMod: true,
        isVip: false,
        isSubscriber: true,
        isFirstMessage: false
      },
      {
        userName: 'mod_caliber',
        userDisplayName: 'ModCaliber',
        color: '#10b981',
        text: 'Links are off for non-subs, ping a mod if you need a permit!',
        isBroadcaster: false,
        isMod: true,
        isVip: false,
        isSubscriber: true,
        isFirstMessage: false
      }
    ],
    vip: [
      {
        userName: 'velvet_comet',
        userDisplayName: 'VelvetComet',
        color: '#ec4899',
        text: 'That clutch play just saved the whole run!!',
        isBroadcaster: false,
        isMod: false,
        isVip: true,
        isSubscriber: true,
        isFirstMessage: false
      },
      {
        userName: 'diamond_fox',
        userDisplayName: 'DiamondFox',
        color: '#e879f9',
        text: 'No shot you pulled that off first try, huge GG!',
        isBroadcaster: false,
        isMod: false,
        isVip: true,
        isSubscriber: false,
        isFirstMessage: false
      }
    ],
    sub: [
      {
        userName: 'starlight_kai',
        userDisplayName: 'Starlight_Kai',
        color: '#a855f7',
        text: '14 months strong! Always love hanging out in this stream.',
        isBroadcaster: false,
        isMod: false,
        isVip: false,
        isSubscriber: true,
        isFirstMessage: false
      },
      {
        userName: 'pixel_forge',
        userDisplayName: 'PixelForge',
        color: '#818cf8',
        text: 'Sub squad checking in — let us get some W runs today!',
        isBroadcaster: false,
        isMod: false,
        isVip: false,
        isSubscriber: true,
        isFirstMessage: false
      }
    ],
    first: [
      {
        userName: 'sunny_wanderer',
        userDisplayName: 'SunnyWanderer',
        color: '#fb923c',
        text: 'First time catching you live! Found your channel from YouTube and loving the vibes.',
        isBroadcaster: false,
        isMod: false,
        isVip: false,
        isSubscriber: false,
        isFirstMessage: true
      },
      {
        userName: 'newcomer_jules',
        userDisplayName: 'NewcomerJules',
        color: '#2dd4bf',
        text: 'Hey chat! Just dropped a follow, excited to watch!',
        isBroadcaster: false,
        isMod: false,
        isVip: false,
        isSubscriber: false,
        isFirstMessage: true
      }
    ],
    broadcaster: [
      {
        userName: 'stagehand_host',
        userDisplayName: 'StagehandHost',
        color: '#e53935',
        text: 'Testing the new chat overlay styling — how does it look on stream?',
        isBroadcaster: true,
        isMod: false,
        isVip: false,
        isSubscriber: true,
        isFirstMessage: false
      }
    ]
  }

  let config = cloneConfig(DEFAULT_CONFIG)
  let ignoredUserSet = new Set(config.ignoredUsers)
  let messages = []
  let seq = 0
  let overlayBaseUrl = ''
  let lastBadge = undefined
  let messageCounter = 0
  const variantCursor = {}
  let persistChain = Promise.resolve()

  function getErrorMessage(err) {
    if (err instanceof Error && err.message) return err.message
    return String(err || 'Unknown error')
  }

  function generateMessageId(prefix) {
    const tag = prefix || 'msg'
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return tag + '_' + crypto.randomUUID()
    }
    messageCounter += 1
    return (
      tag +
      '_' +
      Date.now().toString(36) +
      '_' +
      messageCounter.toString(36) +
      '_' +
      Math.random().toString(36).slice(2, 8)
    )
  }

  function cloneConfig(cfg) {
    return {
      layout: cfg.layout,
      fontSize: cfg.fontSize,
      maxMessages: cfg.maxMessages,
      fadeAfterSec: cfg.fadeAfterSec,
      showBadges: cfg.showBadges,
      showTimestamps: cfg.showTimestamps,
      hideCommands: cfg.hideCommands,
      ignoredUsers: Array.isArray(cfg.ignoredUsers) ? cfg.ignoredUsers.slice() : [],
      highlightFirstMessage: cfg.highlightFirstMessage,
      backgroundOpacity: cfg.backgroundOpacity,
      accentColor: cfg.accentColor,
      hidden: !!cfg.hidden,
      paused: cfg.paused
    }
  }

  function cloneMessage(msg) {
    return {
      id: msg.id,
      timestamp: msg.timestamp,
      badges: msg.badges || [],
      userName: msg.userName,
      userDisplayName: msg.userDisplayName,
      color: msg.color,
      text: msg.text,
      isBroadcaster: msg.isBroadcaster,
      isMod: msg.isMod,
      isVip: msg.isVip,
      isSubscriber: msg.isSubscriber,
      isFirstMessage: msg.isFirstMessage,
      ...(msg.isNotice ? { isNotice: true } : {})
    }
  }

  function sanitizeColor(raw) {
    if (typeof raw !== 'string') return undefined
    let c = raw.trim()
    if (/^[0-9a-f]{3}$/i.test(c)) {
      c = '#' + c[0] + c[0] + c[1] + c[1] + c[2] + c[2]
    } else if (/^#[0-9a-f]{3}$/i.test(c)) {
      c = '#' + c[1] + c[1] + c[2] + c[2] + c[3] + c[3]
    } else if (/^[0-9a-f]{6}$/i.test(c)) {
      c = '#' + c
    }
    return /^#[0-9a-f]{6}$/i.test(c) ? c.toLowerCase() : undefined
  }

  function pickFallbackColor(seed) {
    const str = String(seed || '')
    let hash = 0
    for (let i = 0; i < str.length; i++) {
      hash = (hash * 31 + str.charCodeAt(i)) >>> 0
    }
    return FALLBACK_USER_COLORS[hash % FALLBACK_USER_COLORS.length]
  }

  function clampInt(raw, min, max) {
    if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') {
      return undefined
    }
    const n = Number(raw)
    if (!Number.isFinite(n)) return undefined
    return Math.min(max, Math.max(min, Math.round(n)))
  }

  function clampFloat(raw, min, max, decimals) {
    if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') {
      return undefined
    }
    const n = Number(raw)
    if (!Number.isFinite(n)) return undefined
    const clamped = Math.min(max, Math.max(min, n))
    const factor = Math.pow(10, decimals)
    return Math.round(clamped * factor) / factor
  }

  function sanitizeFadeAfterSec(raw) {
    if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') {
      return undefined
    }
    const n = Number(raw)
    if (!Number.isFinite(n)) return undefined
    if (n <= 0) return 0
    return Math.min(300, Math.max(5, Math.round(n)))
  }

  function sanitizeIgnoredUsers(raw) {
    let items
    if (Array.isArray(raw)) {
      items = raw
    } else if (typeof raw === 'string') {
      items = raw.split(/[\s,]+/)
    } else {
      return undefined
    }

    const seen = new Set()
    const out = []
    for (const item of items) {
      if (typeof item !== 'string' && typeof item !== 'number') continue
      const normalized = String(item).trim().replace(/^@+/, '').toLowerCase()
      if (!normalized || seen.has(normalized)) continue
      seen.add(normalized)
      out.push(normalized)
      if (out.length >= MAX_IGNORED_USERS) break
    }
    return out
  }

  function sanitizeConfigPatch(patch) {
    const out = {}
    if (!patch || typeof patch !== 'object') return out

    if (typeof patch.layout === 'string') {
      const layout = patch.layout.trim().toLowerCase()
      if (VALID_LAYOUTS.indexOf(layout) !== -1) {
        out.layout = layout
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'fontSize')) {
      const fontSize = clampInt(patch.fontSize, 11, 28)
      if (fontSize !== undefined) out.fontSize = fontSize
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'maxMessages')) {
      const maxMessages = clampInt(patch.maxMessages, 3, 40)
      if (maxMessages !== undefined) out.maxMessages = maxMessages
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'fadeAfterSec')) {
      const fadeAfterSec = sanitizeFadeAfterSec(patch.fadeAfterSec)
      if (fadeAfterSec !== undefined) out.fadeAfterSec = fadeAfterSec
    }
    if (typeof patch.showBadges === 'boolean') {
      out.showBadges = patch.showBadges
    }
    if (typeof patch.showTimestamps === 'boolean') {
      out.showTimestamps = patch.showTimestamps
    }
    if (typeof patch.hideCommands === 'boolean') {
      out.hideCommands = patch.hideCommands
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'ignoredUsers')) {
      const ignoredUsers = sanitizeIgnoredUsers(patch.ignoredUsers)
      if (ignoredUsers !== undefined) out.ignoredUsers = ignoredUsers
    }
    if (typeof patch.highlightFirstMessage === 'boolean') {
      out.highlightFirstMessage = patch.highlightFirstMessage
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'backgroundOpacity')) {
      const opacity = clampFloat(patch.backgroundOpacity, 0, 1, 2)
      if (opacity !== undefined) out.backgroundOpacity = opacity
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'accentColor')) {
      const accentColor = sanitizeColor(patch.accentColor)
      if (accentColor !== undefined) out.accentColor = accentColor
    }
    if (typeof patch.hidden === 'boolean') out.hidden = patch.hidden
    if (typeof patch.paused === 'boolean') {
      out.paused = patch.paused
    }

    return out
  }

  function mergeStoredConfig(saved) {
    const base = cloneConfig(DEFAULT_CONFIG)
    if (!saved || typeof saved !== 'object') return base
    return {
      ...base,
      ...sanitizeConfigPatch(saved)
    }
  }

  function rebuildIgnoredUserSet() {
    ignoredUserSet = new Set(config.ignoredUsers)
  }

  function getOverlayUrl() {
    if (!overlayBaseUrl) return ''
    return overlayBaseUrl.replace(/\/+$/, '') + '/'
  }

  // Share each image once per snapshot, even for frequently repeated badges.
  const images = new Map()
  function badgeImages() {
    const result = {}
    let remaining = 700000
    for (const msg of messages) {
      for (const { url } of msg.badges || []) {
        const image = images.get(url)
        if (!image || result[url] || image.length > remaining) continue
        result[url] = image
        remaining -= image.length
      }
    }
    return result
  }

  function loadBadges(entry) {
    if (!api.twitch.getBadgeImage) return
    for (const { url } of entry.badges) {
      if (images.has(url)) continue
      images.set(url, null)
      api.twitch.getBadgeImage(url).then(image => {
        if (!image) return images.delete(url)
        images.set(url, image)
        if (images.size > 256) images.delete(images.keys().next().value)
        if (messages.some(m => m.badges?.some(b => b.url === url))) syncOverlayAndPanel(true)
      }).catch(() => images.delete(url))
    }
  }

  function buildPanelState() {
    return {
      config: cloneConfig(config),
      badgeImages: badgeImages(),
      messages: messages.map(cloneMessage),
      overlayUrl: getOverlayUrl()
    }
  }

  function buildOverlayPayload() {
    return {
      config: cloneConfig(config),
      badgeImages: config.hidden ? {} : badgeImages(),
      messages: config.hidden ? [] : messages.map(cloneMessage),
      seq
    }
  }

  function updateBadge() {
    const next = config.paused ? 'PAUSED' : null
    if (next === lastBadge) return
    lastBadge = next
    try {
      if (api.ui && typeof api.ui.setBadge === 'function') {
        const res = api.ui.setBadge(next)
        if (res && typeof res.catch === 'function') res.catch(() => {})
      }
    } catch {
      // Optional on older Stagehand builds
    }
  }

  function emitPanelState() {
    try {
      if (api.ipc && typeof api.ipc.emit === 'function') {
        api.ipc.emit('state', buildPanelState())
      }
    } catch (err) {
      api.log.warn('Failed to emit panel state:', getErrorMessage(err))
    }
  }

  async function publishOverlayState() {
    if (!api.overlay || typeof api.overlay.setState !== 'function') return
    try {
      const res = await api.overlay.setState(buildOverlayPayload())
      if (res && typeof res.url === 'string' && res.url.trim()) {
        const nextBase = res.url.trim()
        if (nextBase !== overlayBaseUrl) {
          overlayBaseUrl = nextBase
          emitPanelState()
        }
      }
    } catch (err) {
      api.log.warn('Failed to push overlay state:', getErrorMessage(err))
    }
  }

  function persistConfig() {
    const snapshot = cloneConfig(config)
    persistChain = persistChain
      .then(() => api.storage.set(STORAGE_KEY, snapshot))
      .catch((err) => {
        api.log.error('Failed to persist Chat Overlay config:', getErrorMessage(err))
      })
    return persistChain
  }

  function syncOverlayAndPanel(bumpSeq) {
    if (bumpSeq) seq += 1
    updateBadge()
    emitPanelState()
    return publishOverlayState()
  }

  function trimMessagesToCap() {
    if (messages.length > config.maxMessages) {
      messages = messages.slice(messages.length - config.maxMessages)
      return true
    }
    return false
  }

  function appendMessage(entry) {
    const existingIdx = messages.findIndex((m) => m.id === entry.id)
    if (existingIdx !== -1) {
      messages.splice(existingIdx, 1)
    }
    messages.push(entry)
    trimMessagesToCap()
  }

  function normalizeIncomingMessage(msg) {
    const rawText = typeof msg.text === 'string' ? msg.text : String(msg.text == null ? '' : msg.text)
    const text = rawText.trim().slice(0, MAX_MESSAGE_TEXT_LENGTH)
    const userName = String(msg.userName || msg.userDisplayName || '')
      .trim()
      .toLowerCase()
    const userDisplayName = String(msg.userDisplayName || msg.userName || 'Viewer').trim() || 'Viewer'
    const color = sanitizeColor(msg.color) || pickFallbackColor(userName || userDisplayName)
    const id =
      typeof msg.id === 'string' && msg.id.trim() ? msg.id.trim() : generateMessageId('chat')
    const timestamp =
      typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)
        ? msg.timestamp
        : Date.now()

    return {
      id,
      timestamp,
      userName,
      userDisplayName,
      color,
      text,
      badges: (msg.badges || []).filter(b => b.imageUrl).map(b => ({ label: b.label, url: b.imageUrl })),
      isBroadcaster: Boolean(msg.isBroadcaster),
      isMod: Boolean(msg.isMod),
      isVip: Boolean(msg.isVip),
      isSubscriber: Boolean(msg.isSubscriber),
      isFirstMessage: Boolean(msg.isFirstMessage)
    }
  }

  function handleIncomingChat(msg) {
    if (!msg || typeof msg !== 'object') return
    if (config.paused) return
    if (msg.deleted) return

    const rawText = typeof msg.text === 'string' ? msg.text : String(msg.text == null ? '' : msg.text)
    const trimmedText = rawText.trim()
    if (!trimmedText) return
    if (config.hideCommands && trimmedText.startsWith('!')) return

    const normalizedUserName = String(msg.userName || '')
      .trim()
      .toLowerCase()
    if (normalizedUserName && ignoredUserSet.has(normalizedUserName)) return

    const entry = normalizeIncomingMessage(msg)
    appendMessage(entry)
    loadBadges(entry)
    syncOverlayAndPanel(true)
  }

  function removeMessageById(rawId) {
    const targetId =
      typeof rawId === 'string'
        ? rawId.trim()
        : rawId && typeof rawId === 'object'
          ? String(rawId.id || rawId.messageId || '').trim()
          : ''
    if (!targetId) return false

    const prevLen = messages.length
    messages = messages.filter((m) => m.id !== targetId)
    if (messages.length === prevLen) return false

    syncOverlayAndPanel(true)
    return true
  }

  function createTestMessage(rawVariant) {
    const key =
      typeof rawVariant === 'string' && Object.prototype.hasOwnProperty.call(TEST_VARIANTS, rawVariant.trim().toLowerCase())
        ? rawVariant.trim().toLowerCase()
        : 'normal'
    const pool = TEST_VARIANTS[key]
    const idx = variantCursor[key] || 0
    variantCursor[key] = (idx + 1) % pool.length
    const sample = pool[idx]

    return {
      id: generateMessageId('test'),
      timestamp: Date.now(),
      userName: sample.userName,
      userDisplayName: sample.userDisplayName,
      color: sample.color,
      text: sample.text,
      isBroadcaster: sample.isBroadcaster,
      isMod: sample.isMod,
      isVip: sample.isVip,
      isSubscriber: sample.isSubscriber,
      isFirstMessage: sample.isFirstMessage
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

    try {
      const saved = await api.storage.get(STORAGE_KEY)
      config = mergeStoredConfig(saved)
      rebuildIgnoredUserSet()
    } catch (err) {
      api.log.error('Failed to load Chat Overlay config:', getErrorMessage(err))
      config = cloneConfig(DEFAULT_CONFIG)
      rebuildIgnoredUserSet()
    }

    updateBadge()

    try {
      if (api.twitch && typeof api.twitch.onChat === 'function') {
        api.twitch.onChat((msg) => {
          handleIncomingChat(msg)
        })
      }
    } catch (err) {
      api.log.warn('Could not subscribe to twitch.onChat:', getErrorMessage(err))
    }

    try {
      if (api.twitch && typeof api.twitch.onChatDelete === 'function') {
        api.twitch.onChatDelete((messageId) => {
          removeMessageById(messageId)
        })
      }
    } catch (err) {
      api.log.warn('Could not subscribe to twitch.onChatDelete:', getErrorMessage(err))
    }

    try {
      if (api.bus && typeof api.bus.expose === 'function') {
        await api.bus.expose(
          'clearChat',
          async () => {
            await ready
            const cleared = messages.length
            messages = []
            await syncOverlayAndPanel(true)
            return { ok: true, cleared }
          },
          'Clear all messages currently displayed on the Chat Overlay'
        )

        await api.bus.expose(
          'pushNotice',
          async (payload, meta) => {
            await ready
            const input =
              typeof payload === 'string'
                ? { text: payload }
                : payload && typeof payload === 'object'
                  ? payload
                  : {}
            const rawText = typeof input.text === 'string' ? input.text : ''
            const text = rawText.replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_MESSAGE_TEXT_LENGTH)
            if (!text) {
              throw new Error('Notice text is required.')
            }

            const displayName =
              typeof input.userDisplayName === 'string' && input.userDisplayName.trim()
                ? input.userDisplayName.trim().slice(0, 64)
                : (meta && typeof meta.fromPluginName === 'string' && meta.fromPluginName.trim()) ||
                  'Stagehand'
            const userName = displayName.toLowerCase().replace(/\s+/g, '_')
            const color = sanitizeColor(input.color) || config.accentColor

            const entry = {
              id: generateMessageId('notice'),
              timestamp: Date.now(),
              userName,
              userDisplayName: displayName,
              color,
              text,
              isBroadcaster: false,
              isMod: false,
              isVip: false,
              isSubscriber: false,
              isFirstMessage: false,
              isNotice: true
            }

            appendMessage(entry)
            await syncOverlayAndPanel(true)
            return { ok: true, message: cloneMessage(entry) }
          },
          'Push a custom notice message onto the Chat Overlay'
        )
      }
    } catch (err) {
      api.log.warn('Could not expose bus actions:', getErrorMessage(err))
    }

    await syncOverlayAndPanel(false)
    api.log.info('Chat Overlay ready — OBS overlay at', getOverlayUrl() || '(pending)')
  }

  const ready = initialize().catch((err) => {
    api.log.error('Chat Overlay initialization failed:', getErrorMessage(err))
  })

  function handle(channel, fn) {
    api.ipc.handle(channel, async (payload) => {
      await ready
      return fn(payload && typeof payload === 'object' ? payload : payload)
    })
  }

  // RPC Handlers for panel.html
  handle('getState', async () => {
    if (!overlayBaseUrl && api.overlay && typeof api.overlay.getBaseUrl === 'function') {
      try {
        const base = await api.overlay.getBaseUrl()
        if (typeof base === 'string' && base.trim()) {
          overlayBaseUrl = base.trim()
        }
      } catch {
        // Leave overlayUrl empty until overlay server responds
      }
    }
    return buildPanelState()
  })

  handle('updateConfig', async (patch) => {
    const clean = sanitizeConfigPatch(patch)
    config = { ...config, ...clean }
    if (Object.prototype.hasOwnProperty.call(clean, 'ignoredUsers')) {
      rebuildIgnoredUserSet()
    }
    trimMessagesToCap()
    await persistConfig()
    await syncOverlayAndPanel(true)
    return buildPanelState()
  })

  handle('sendTestMessage', async (payload) => {
    const variant =
      typeof payload === 'string'
        ? payload
        : payload && typeof payload === 'object'
          ? payload.variant
          : undefined
    const entry = createTestMessage(variant)
    appendMessage(entry)
    await syncOverlayAndPanel(true)
    return buildPanelState()
  })

  handle('deleteMessage', async (payload) => {
    const targetId =
      typeof payload === 'string'
        ? payload.trim()
        : payload && typeof payload === 'object'
          ? String(payload.id || '').trim()
          : ''
    if (targetId) {
      const prevLen = messages.length
      messages = messages.filter((m) => m.id !== targetId)
      if (messages.length !== prevLen) {
        await syncOverlayAndPanel(true)
      }
    }
    return buildPanelState()
  })

  handle('clearMessages', async () => {
    messages = []
    await syncOverlayAndPanel(true)
    return buildPanelState()
  })

  handle('togglePause', async () => {
    config.paused = !config.paused
    await persistConfig()
    await syncOverlayAndPanel(true)
    return buildPanelState()
  })

  await ready
})()
