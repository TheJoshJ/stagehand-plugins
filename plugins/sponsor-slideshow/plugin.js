/// <reference path="../../sdk/stagehand-plugin.d.ts" />
(async function () {
  const api = window.stagehandPlugin

  const STORAGE_KEY = 'config'
  const CHAT_COOLDOWN_MS = 30_000
  const TWITCH_CHAT_LIMIT = 500

  const VALID_MODES = ['continuous', 'periodic']
  const VALID_PERIODIC_SCOPES = ['one', 'all']
  const VALID_TRANSITIONS = ['fade', 'slide', 'cut']
  const VALID_FITS = ['contain', 'cover']
  const VALID_FRAME_STYLES = ['clean', 'transparent']

  const DEFAULT_CONFIG = {
    mode: 'periodic',
    periodicScope: 'one',
    intervalSec: 300,
    transition: 'fade',
    fit: 'contain',
    frameStyle: 'clean',
    showLabel: true,
    showProgress: true,
    muted: true,
    paused: false,
    slides: []
  }

  let config = cloneConfig(DEFAULT_CONFIG)
  let overlayBaseUrl = ''

  let runtime = {
    visible: false,
    activeSlideId: null,
    activeIndex: -1,
    phase: 'empty', // 'showing' | 'waiting' | 'paused' | 'empty'
    phaseStartedAt: 0,
    phaseDurationMs: 0,
    cycleVersion: 0
  }

  // Internal playback engine bookkeeping
  let timer = null
  let timerToken = 0
  let nextCursor = 0
  const burstShownIds = new Set()
  const lastChatPostBySlideId = new Map()

  // Settings & managed chat command registration state
  let settings = { enableChatCommand: true }
  let unregisterSponsorsCommand = null

  // Serialized persistence queue so rapid mutations never overwrite newer state
  let persistChain = Promise.resolve()

  function getErrorMessage(err) {
    if (err instanceof Error && err.message) return err.message
    return String(err || 'Unknown error')
  }

  function generateSlideId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return 'sl_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    }
    return 'sl_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8)
  }

  function clampInt(val, min, max, fallback) {
    if (val === undefined || val === null || val === '' || typeof val === 'boolean') {
      return fallback
    }
    const n = Number(val)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, Math.round(n)))
  }

  function sanitizeEnum(val, allowed, fallback) {
    const str = typeof val === 'string' ? val.trim() : ''
    return allowed.indexOf(str) !== -1 ? str : fallback
  }

  function sanitizeSingleLine(val, maxLen) {
    if (typeof val !== 'string') return ''
    return val
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, maxLen)
  }

  function clampChatText(text) {
    const clean = String(text == null ? '' : text)
      .replace(/[\r\n]+/g, ' ')
      .trim()
    if (clean.length <= TWITCH_CHAT_LIMIT) return clean
    return clean.slice(0, TWITCH_CHAT_LIMIT - 3).trimEnd() + '...'
  }

  function resolveAssetKind(asset) {
    if (!asset || typeof asset !== 'object') return null
    const rawKind = typeof asset.kind === 'string' ? asset.kind.trim().toLowerCase() : ''
    if (rawKind === 'image' || rawKind === 'video') return rawKind
    const mime = String(asset.mime || asset.mimeType || '').trim().toLowerCase()
    if (mime.startsWith('image/')) return 'image'
    if (mime.startsWith('video/')) return 'video'
    return null
  }

  function deriveDisplayName(asset) {
    const raw =
      (asset &&
        (asset.originalName || asset.filename || asset.fileName || asset.name || asset.title)) ||
      ''
    const base = String(raw).split(/[\\/]/).pop() || ''
    const withoutExt = base.replace(/\.[^.]+$/, '')
    const cleaned = withoutExt
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!cleaned) return 'Sponsor'
    if (cleaned === cleaned.toLowerCase()) {
      return cleaned
        .replace(/\b[a-z]/g, (ch) => ch.toUpperCase())
        .slice(0, 120)
    }
    return cleaned.slice(0, 120)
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

  function cloneSlide(slide) {
    return {
      id: slide.id,
      assetId: slide.assetId,
      name: slide.name,
      subtitle: slide.subtitle,
      kind: slide.kind,
      mime: slide.mime,
      panelUrl: slide.panelUrl,
      overlayUrl: slide.overlayUrl,
      durationSec: slide.durationSec,
      chatMessage: slide.chatMessage,
      enabled: slide.enabled,
      ...(slide.missing ? { missing: true } : {})
    }
  }

  function cloneConfig(cfg) {
    return {
      mode: cfg.mode,
      periodicScope: cfg.periodicScope,
      intervalSec: cfg.intervalSec,
      transition: cfg.transition,
      fit: cfg.fit,
      frameStyle: cfg.frameStyle,
      showLabel: cfg.showLabel,
      showProgress: cfg.showProgress,
      muted: cfg.muted,
      paused: cfg.paused,
      slides: Array.isArray(cfg.slides) ? cfg.slides.map(cloneSlide) : []
    }
  }

  function sanitizeSlide(raw) {
    if (!raw || typeof raw !== 'object') return null
    const kind = resolveAssetKind(raw) || 'image'
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateSlideId()
    const assetId = typeof raw.assetId === 'string' ? raw.assetId.trim() : ''
    const name = sanitizeSingleLine(raw.name, 120) || 'Sponsor'
    const subtitle = sanitizeSingleLine(raw.subtitle, 160)
    const mime =
      typeof raw.mime === 'string' && raw.mime.trim()
        ? raw.mime.trim()
        : kind === 'video'
          ? 'video/mp4'
          : 'image/png'
    const panelUrl = typeof raw.panelUrl === 'string' ? raw.panelUrl.trim() : ''
    const overlayUrl = typeof raw.overlayUrl === 'string' ? raw.overlayUrl.trim() : ''
    const durationSec = clampInt(raw.durationSec, 2, 300, 12)
    const chatMessage = sanitizeSingleLine(raw.chatMessage, 480)
    const enabled = raw.enabled !== false
    const missing = Boolean(raw.missing)

    return {
      id,
      assetId,
      name,
      subtitle,
      kind,
      mime,
      panelUrl,
      overlayUrl,
      durationSec,
      chatMessage,
      enabled,
      missing
    }
  }

  function sanitizeStoredConfig(raw) {
    if (!raw || typeof raw !== 'object') return cloneConfig(DEFAULT_CONFIG)
    const slides = Array.isArray(raw.slides)
      ? raw.slides.map(sanitizeSlide).filter(Boolean)
      : []

    return {
      mode: sanitizeEnum(raw.mode, VALID_MODES, DEFAULT_CONFIG.mode),
      periodicScope: sanitizeEnum(
        raw.periodicScope,
        VALID_PERIODIC_SCOPES,
        DEFAULT_CONFIG.periodicScope
      ),
      intervalSec: clampInt(raw.intervalSec, 5, 86400, DEFAULT_CONFIG.intervalSec),
      transition: sanitizeEnum(raw.transition, VALID_TRANSITIONS, DEFAULT_CONFIG.transition),
      fit: sanitizeEnum(raw.fit, VALID_FITS, DEFAULT_CONFIG.fit),
      frameStyle: sanitizeEnum(raw.frameStyle, VALID_FRAME_STYLES, DEFAULT_CONFIG.frameStyle),
      showLabel: typeof raw.showLabel === 'boolean' ? raw.showLabel : DEFAULT_CONFIG.showLabel,
      showProgress:
        typeof raw.showProgress === 'boolean' ? raw.showProgress : DEFAULT_CONFIG.showProgress,
      muted: typeof raw.muted === 'boolean' ? raw.muted : DEFAULT_CONFIG.muted,
      paused: typeof raw.paused === 'boolean' ? raw.paused : DEFAULT_CONFIG.paused,
      slides
    }
  }

  function getOverlayUrl() {
    if (!overlayBaseUrl) return ''
    return overlayBaseUrl.replace(/\/+$/, '') + '/'
  }

  function rewriteOverlayOrigin(urlStr) {
    if (!urlStr || !overlayBaseUrl) return urlStr
    try {
      const target = new URL(urlStr)
      const base = new URL(overlayBaseUrl)
      if (target.hostname === '127.0.0.1' && base.hostname === '127.0.0.1' && target.port !== base.port) {
        target.port = base.port
        return target.toString()
      }
    } catch {
      // Leave non-standard URLs untouched
    }
    return urlStr
  }

  function getPlayableSlides() {
    return config.slides.filter((s) => s.enabled !== false && !s.missing)
  }

  function findSlideById(slideId) {
    if (typeof slideId !== 'string' || !slideId.trim()) return null
    const id = slideId.trim()
    return config.slides.find((s) => s.id === id) || null
  }

  function toPublicOverlayConfig() {
    return {
      mode: config.mode,
      periodicScope: config.periodicScope,
      intervalSec: config.intervalSec,
      transition: config.transition,
      fit: config.fit,
      frameStyle: config.frameStyle,
      showLabel: config.showLabel,
      showProgress: config.showProgress,
      muted: config.muted,
      paused: config.paused
    }
  }

  function toPublicOverlaySlide(slide) {
    if (!slide) return null
    return {
      id: slide.id,
      assetId: slide.assetId,
      name: slide.name,
      subtitle: slide.subtitle,
      kind: slide.kind,
      mime: slide.mime,
      overlayUrl: slide.overlayUrl,
      durationSec: slide.durationSec
    }
  }

  // Count scheduled display time, including a paused slide that stays visible.
  const totals = new Map()
  let showing = null
  let reportStart = Date.now()
  function updateReport() {
    const id = runtime.visible ? runtime.activeSlideId : null
    if (showing && showing.id === id && showing.runtime === runtime) return
    const now = Date.now()
    if (showing) totals.get(showing.id).ms += Math.max(0, now - showing.at)
    const slide = id && findSlideById(id)
    if (slide) {
      if (!totals.has(id)) totals.set(id, {id, name:slide.name, count:0, ms:0})
      if (showing?.id !== id || runtime.phase === 'showing' && showing.runtime.phase !== 'paused') totals.get(id).count++
      showing = {id, at:now, runtime}
    } else showing = null
  }
  function buildFullState() {
    return {
      config: cloneConfig(config),
      runtime: { ...runtime },
      reportStart,
      nextId: getPlayableSlides()[nextCursor]?.id || getPlayableSlides()[0]?.id,
      report: Array.from(totals.values(), item=>({...item, since:showing?.id === item.id ? showing.at : null})),
      overlayUrl: getOverlayUrl()
    }
  }

  function buildOverlayPayload() {
    const active = runtime.visible && runtime.activeSlideId ? findSlideById(runtime.activeSlideId) : null
    return {
      config: toPublicOverlayConfig(),
      runtime: { ...runtime },
      activeSlide: active && !active.missing ? toPublicOverlaySlide(active) : null
    }
  }

  function persistConfig() {
    const snapshot = cloneConfig(config)
    persistChain = persistChain
      .then(() => api.storage.set(STORAGE_KEY, snapshot))
      .catch((err) => {
        api.log.error('Failed to persist Sponsor Slideshow config:', getErrorMessage(err))
      })
    return persistChain
  }

  async function pushOverlayState() {
    if (!api.overlay || typeof api.overlay.setState !== 'function') return
    try {
      const res = await api.overlay.setState(buildOverlayPayload())
      if (res && typeof res.url === 'string' && res.url.trim()) {
        overlayBaseUrl = res.url.trim()
      }
    } catch (err) {
      api.log.warn('Failed to push overlay state:', getErrorMessage(err))
    }
  }

  function emitPanelState() {
    api.ipc.emit('state', buildFullState())
  }

  async function broadcastState() {
    updateReport()
    await pushOverlayState()
    emitPanelState()
    return buildFullState()
  }

  function clearTimer() {
    timerToken += 1
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  function scheduleTimer(durationMs, callback) {
    clearTimer()
    const myToken = timerToken
    const delay = Math.max(50, Math.round(durationMs))
    timer = setTimeout(() => {
      if (myToken !== timerToken) return
      timer = null
      Promise.resolve(callback()).catch((err) => {
        api.log.error('Playback timer error:', getErrorMessage(err))
      })
    }, delay)
  }

  async function maybePostSlideChat(slide) {
    if (!slide || !slide.chatMessage) return
    if (!api.twitch || typeof api.twitch.sendChat !== 'function') return
    const now = Date.now()
    const lastAt = lastChatPostBySlideId.get(slide.id) || 0
    if (now - lastAt < CHAT_COOLDOWN_MS) return

    const message = clampChatText(slide.chatMessage)
    if (!message) return

    lastChatPostBySlideId.set(slide.id, now)
    try {
      const res = await api.twitch.sendChat(message)
      if (res && res.ok === false) {
        api.log.warn('Failed to post sponsor chat message:', res.error || 'unknown error')
      }
    } catch (err) {
      api.log.warn('Failed to post sponsor chat message:', getErrorMessage(err))
    }
  }

  async function setEmptyState() {
    clearTimer()
    burstShownIds.clear()
    nextCursor = 0
    runtime = {
      visible: false,
      activeSlideId: null,
      activeIndex: -1,
      phase: 'empty',
      phaseStartedAt: Date.now(),
      phaseDurationMs: 0,
      cycleVersion: runtime.cycleVersion + 1
    }
    return broadcastState()
  }

  async function enterWaitingPhase() {
    clearTimer()
    burstShownIds.clear()
    const playable = getPlayableSlides()
    if (playable.length === 0) {
      return setEmptyState()
    }
    if (config.paused) {
      runtime = {
        ...runtime,
        visible: false,
        phase: 'paused',
        phaseStartedAt: Date.now(),
        phaseDurationMs: 0,
        cycleVersion: runtime.cycleVersion + 1
      }
      return broadcastState()
    }

    const waitMs = config.intervalSec * 1000
    runtime = {
      ...runtime,
      visible: false,
      phase: 'waiting',
      phaseStartedAt: Date.now(),
      phaseDurationMs: waitMs,
      cycleVersion: runtime.cycleVersion + 1
    }

    scheduleTimer(waitMs, async () => {
      const currentPlayable = getPlayableSlides()
      if (currentPlayable.length === 0) {
        await setEmptyState()
        return
      }
      if (config.paused) return
      if (config.mode === 'periodic' && config.periodicScope === 'all') {
        burstShownIds.clear()
        await showSlideRecord(currentPlayable[0], {
          postChat: true,
          resetBurst: true
        })
      } else {
        const idx = nextCursor % currentPlayable.length
        await showSlideRecord(currentPlayable[idx], {
          postChat: true,
          resetBurst: false
        })
      }
    })

    return broadcastState()
  }

  async function handleShowingComplete(finishedSlideId) {
    const playable = getPlayableSlides()
    if (playable.length === 0) {
      await setEmptyState()
      return
    }
    if (config.paused) return

    const currentIdx = playable.findIndex((s) => s.id === finishedSlideId)

    if (config.mode === 'continuous') {
      if (playable.length === 1 && currentIdx === 0) {
        // Keep the single slide steadily visible without flickering
        return
      }
      const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % playable.length : nextCursor % playable.length
      await showSlideRecord(playable[nextIdx], { postChat: true, resetBurst: false })
      return
    }

    // Periodic mode
    if (config.periodicScope === 'all') {
      burstShownIds.add(finishedSlideId)
      const startIdx = currentIdx >= 0 ? (currentIdx + 1) % playable.length : 0
      let nextSlide = null
      for (let offset = 0; offset < playable.length; offset++) {
        const candidate = playable[(startIdx + offset) % playable.length]
        if (!burstShownIds.has(candidate.id)) {
          nextSlide = candidate
          break
        }
      }
      if (nextSlide) {
        await showSlideRecord(nextSlide, { postChat: true, resetBurst: false })
      } else {
        nextCursor = 0
        await enterWaitingPhase()
      }
      return
    }

    // Periodic mode with periodicScope === 'one'
    nextCursor = currentIdx >= 0 ? (currentIdx + 1) % playable.length : (nextCursor + 1) % playable.length
    await enterWaitingPhase()
  }

  async function showSlideRecord(slide, options) {
    const opts = options || {}
    clearTimer()

    if (!slide || slide.missing) {
      const playable = getPlayableSlides()
      if (playable.length === 0) return setEmptyState()
      slide = playable[0]
    }

    const playable = getPlayableSlides()
    const playableIdx = playable.findIndex((s) => s.id === slide.id)

    if (playableIdx >= 0) {
      nextCursor = (playableIdx + 1) % playable.length
    }

    if (opts.resetBurst) {
      burstShownIds.clear()
    }
    if (config.mode === 'periodic' && config.periodicScope === 'all') {
      burstShownIds.add(slide.id)
    }

    const durationMs = slide.durationSec * 1000
    const isPaused = Boolean(config.paused)

    runtime = {
      visible: true,
      activeSlideId: slide.id,
      activeIndex: playableIdx,
      phase: isPaused ? 'paused' : 'showing',
      phaseStartedAt: Date.now(),
      phaseDurationMs: isPaused ? 0 : durationMs,
      cycleVersion: runtime.cycleVersion + 1
    }

    if (!isPaused) {
      const shouldSchedule =
        config.mode === 'periodic' || playable.length > 1 || playableIdx === -1
      if (shouldSchedule) {
        const shownId = slide.id
        scheduleTimer(durationMs, () => handleShowingComplete(shownId))
      }
    }

    const state = await broadcastState()

    if (opts.postChat !== false) {
      maybePostSlideChat(slide).catch(() => {})
    }

    return state
  }

  function syncActiveIndex() {
    const playable = getPlayableSlides()
    if (!runtime.activeSlideId) {
      runtime.activeIndex = -1
      return
    }
    runtime.activeIndex = playable.findIndex((s) => s.id === runtime.activeSlideId)
  }

  async function startEngineFromCurrentConfig() {
    const playable = getPlayableSlides()
    if (playable.length === 0) {
      return setEmptyState()
    }
    if (config.paused) {
      clearTimer()
      runtime = {
        visible: false,
        activeSlideId: null,
        activeIndex: -1,
        phase: 'paused',
        phaseStartedAt: Date.now(),
        phaseDurationMs: 0,
        cycleVersion: runtime.cycleVersion + 1
      }
      return broadcastState()
    }
    nextCursor = 0
    return showSlideRecord(playable[0], { postChat: true, resetBurst: true })
  }

  async function setPausedState(nextPaused) {
    const target = Boolean(nextPaused)
    if (config.paused === target) {
      return buildFullState()
    }

    config.paused = target
    await persistConfig()

    const playable = getPlayableSlides()
    if (playable.length === 0) {
      return setEmptyState()
    }

    if (config.paused) {
      clearTimer()
      runtime = {
        ...runtime,
        phase: 'paused',
        phaseStartedAt: Date.now(),
        phaseDurationMs: 0,
        cycleVersion: runtime.cycleVersion + 1
      }
      return broadcastState()
    }

    // Resuming
    const currentSlide = runtime.activeSlideId ? findSlideById(runtime.activeSlideId) : null
    if (runtime.visible && currentSlide && !currentSlide.missing && currentSlide.enabled !== false) {
      return showSlideRecord(currentSlide, { postChat: false, resetBurst: false })
    }

    const idx = nextCursor % playable.length
    return showSlideRecord(playable[idx], { postChat: true, resetBurst: true })
  }

  async function controlAction(action, slideId) {
    const playable = getPlayableSlides()

    if (action === 'togglePause') {
      return setPausedState(!config.paused)
    }

    if (action === 'hide') {
      return enterWaitingPhase()
    }

    if (action === 'next') {
      if (playable.length === 0) return setEmptyState()
      let targetIdx
      if (runtime.visible && runtime.activeIndex >= 0) {
        targetIdx = (runtime.activeIndex + 1) % playable.length
      } else {
        targetIdx = nextCursor % playable.length
      }
      return showSlideRecord(playable[targetIdx], { postChat: true, resetBurst: true })
    }

    if (action === 'prev') {
      if (playable.length === 0) return setEmptyState()
      let targetIdx
      if (runtime.activeIndex >= 0) {
        targetIdx = (runtime.activeIndex - 1 + playable.length) % playable.length
      } else {
        targetIdx = playable.length - 1
      }
      return showSlideRecord(playable[targetIdx], { postChat: true, resetBurst: true })
    }

    if (action === 'showSlide') {
      const target = findSlideById(slideId)
      if (!target) {
        throw new Error('Slide not found.')
      }
      if (target.missing) {
        throw new Error('Slide media asset is missing.')
      }
      return showSlideRecord(target, { postChat: true, resetBurst: true })
    }

    throw new Error('Unknown slideshow control action: ' + String(action))
  }

  async function syncMediaAssets() {
    if (!api.media || typeof api.media.list !== 'function') {
      // Fallback: rewrite localhost overlay port if overlayBaseUrl changed
      let rewritten = false
      for (const slide of config.slides) {
        const nextUrl = rewriteOverlayOrigin(slide.overlayUrl)
        if (nextUrl !== slide.overlayUrl) {
          slide.overlayUrl = nextUrl
          rewritten = true
        }
      }
      if (rewritten) await persistConfig()
      return
    }

    try {
      const res = await api.media.list()
      const assets = extractAssetList(res)
      const byId = new Map()
      for (const asset of assets) {
        if (!asset || typeof asset !== 'object') continue
        const aid = String(asset.id || asset.assetId || '').trim()
        if (aid) byId.set(aid, asset)
      }

      let changed = false
      for (const slide of config.slides) {
        if (!slide.assetId) continue
        const asset = byId.get(slide.assetId)
        if (!asset) {
          if (!slide.missing) {
            slide.missing = true
            changed = true
          }
          continue
        }

        if (slide.missing) {
          slide.missing = false
          changed = true
        }

        if (typeof asset.panelUrl === 'string' && asset.panelUrl && asset.panelUrl !== slide.panelUrl) {
          slide.panelUrl = asset.panelUrl
          changed = true
        }

        const nextOverlayUrl =
          typeof asset.overlayUrl === 'string' && asset.overlayUrl
            ? asset.overlayUrl
            : rewriteOverlayOrigin(slide.overlayUrl)
        if (nextOverlayUrl && nextOverlayUrl !== slide.overlayUrl) {
          slide.overlayUrl = nextOverlayUrl
          changed = true
        }

        const nextMime = String(asset.mime || asset.mimeType || '').trim()
        if (nextMime && nextMime !== slide.mime) {
          slide.mime = nextMime
          changed = true
        }

        const nextKind = resolveAssetKind(asset)
        if (nextKind && nextKind !== slide.kind) {
          slide.kind = nextKind
          changed = true
        }
      }

      if (changed) {
        await persistConfig()
      }
    } catch (err) {
      api.log.warn('Could not reconcile media assets on startup:', getErrorMessage(err))
    }
  }

  async function syncSponsorsChatCommand() {
    const enabled = settings.enableChatCommand !== false
    if (!api.commands || typeof api.commands.register !== 'function') return

    if (enabled && !unregisterSponsorsCommand) {
      try {
        unregisterSponsorsCommand = await api.commands.register(
          {
            trigger: '!sponsors',
            aliases: ['sponsor'],
            description: 'List active stream sponsors',
            minRole: 'everyone',
            cooldownSec: 15,
            enabled: true
          },
          async () => {
            await ready
            const active = getPlayableSlides()
            if (active.length === 0) {
              if (api.twitch && typeof api.twitch.sendChat === 'function') {
                await api.twitch.sendChat('No active sponsors are listed right now.')
              }
              return
            }
            const parts = active.map((slide) =>
              slide.subtitle ? slide.name + ' (' + slide.subtitle + ')' : slide.name
            )
            const msg = clampChatText('Sponsors: ' + parts.join(' • '))
            if (api.twitch && typeof api.twitch.sendChat === 'function') {
              const res = await api.twitch.sendChat(msg)
              if (res && res.ok === false) {
                api.log.warn('Failed to send !sponsors response:', res.error || 'unknown error')
              }
            }
          }
        )
      } catch (err) {
        api.log.warn('Could not register !sponsors command:', getErrorMessage(err))
      }
    } else if (!enabled && unregisterSponsorsCommand) {
      try {
        const unsub = unregisterSponsorsCommand
        unregisterSponsorsCommand = null
        if (typeof unsub === 'function') {
          unsub()
        } else if (typeof api.commands.unregister === 'function') {
          await api.commands.unregister('!sponsors')
        }
      } catch (err) {
        api.log.warn('Could not unregister !sponsors command:', getErrorMessage(err))
      }
    }
  }

  function findSlideForBus(payload) {
    if (typeof payload === 'string' && payload.trim()) {
      const q = payload.trim()
      const byId = findSlideById(q)
      if (byId) return byId
      const lower = q.toLowerCase()
      return (
        config.slides.find((s) => s.name.toLowerCase() === lower) ||
        config.slides.find((s) => s.name.toLowerCase().includes(lower)) ||
        null
      )
    }
    if (payload && typeof payload === 'object') {
      if (typeof payload.slideId === 'string' && payload.slideId.trim()) {
        return findSlideById(payload.slideId)
      }
      if (typeof payload.name === 'string' && payload.name.trim()) {
        const lower = payload.name.trim().toLowerCase()
        return (
          config.slides.find((s) => s.name.toLowerCase() === lower) ||
          config.slides.find((s) => s.name.toLowerCase().includes(lower)) ||
          null
        )
      }
    }
    return null
  }

  async function registerIntegrations() {
    // 1. Managed !sponsors chat command
    await syncSponsorsChatCommand()

    // 2. Global hotkeys declared in plugin.json
    if (api.hotkeys && typeof api.hotkeys.onTrigger === 'function') {
      try {
        api.hotkeys.onTrigger('show-now', () => {
          ready
            .then(() => controlAction('next'))
            .catch((err) => api.log.warn('Hotkey show-now failed:', getErrorMessage(err)))
        })
        api.hotkeys.onTrigger('toggle-pause', () => {
          ready
            .then(() => controlAction('togglePause'))
            .catch((err) => api.log.warn('Hotkey toggle-pause failed:', getErrorMessage(err)))
        })
      } catch (err) {
        api.log.warn('Could not wire hotkeys:', getErrorMessage(err))
      }
    }

    // 3. Cross-plugin bus actions
    if (api.bus && typeof api.bus.expose === 'function') {
      try {
        await api.bus.expose(
          'showSlide',
          async (payload) => {
            await ready
            const hasSelector =
              (typeof payload === 'string' && payload.trim().length > 0) ||
              (payload &&
                typeof payload === 'object' &&
                ((typeof payload.slideId === 'string' && payload.slideId.trim().length > 0) ||
                  (typeof payload.name === 'string' && payload.name.trim().length > 0)))

            if (!hasSelector) {
              await controlAction('next')
            } else {
              const target = findSlideForBus(payload)
              if (!target) {
                throw new Error('Requested sponsor slide was not found.')
              }
              await controlAction('showSlide', target.id)
            }
            const overlay = buildOverlayPayload()
            return { ok: true, activeSlide: overlay.activeSlide, runtime: overlay.runtime }
          },
          'Immediately show a sponsor slide by slideId or name (or next slide if omitted)'
        )

        await api.bus.expose(
          'nextSlide',
          async () => {
            await ready
            await controlAction('next')
            const overlay = buildOverlayPayload()
            return { ok: true, activeSlide: overlay.activeSlide, runtime: overlay.runtime }
          },
          'Advance and immediately show the next sponsor slide'
        )

        await api.bus.expose(
          'hide',
          async () => {
            await ready
            await controlAction('hide')
            return { ok: true, runtime: { ...runtime } }
          },
          'Hide the sponsor overlay immediately and enter the waiting phase'
        )

        await api.bus.expose(
          'togglePause',
          async () => {
            await ready
            await controlAction('togglePause')
            return { ok: true, paused: config.paused, runtime: { ...runtime } }
          },
          'Pause or resume automatic sponsor slideshow rotation'
        )
      } catch (err) {
        api.log.warn('Could not expose bus actions:', getErrorMessage(err))
      }
    }

    // 4. Command Palette entry
    if (api.ui && typeof api.ui.registerPaletteCommand === 'function') {
      try {
        await api.ui.registerPaletteCommand(
          {
            id: 'show-next',
            label: 'Sponsor Slideshow: Show Next Slide',
            description: 'Immediately show the next sponsor slide on the OBS overlay',
            keywords: 'sponsor slideshow overlay next promo'
          },
          async () => {
            await ready
            const playable = getPlayableSlides()
            if (playable.length === 0) {
              if (api.ui && typeof api.ui.toast === 'function') {
                api.ui
                  .toast({
                    level: 'info',
                    title: 'Sponsor Slideshow',
                    description: 'Add at least one enabled sponsor slide first.'
                  })
                  .catch(() => {})
              }
              return
            }
            await controlAction('next')
          }
        )
      } catch (err) {
        api.log.warn('Could not register Command Palette entry:', getErrorMessage(err))
      }
    }

    // 5. React to plugin settings changes
    if (api.settings && typeof api.settings.onChange === 'function') {
      api.settings.onChange((next) => {
        if (next && typeof next === 'object') {
          settings = { ...settings, ...next }
          syncSponsorsChatCommand().catch((err) => {
            api.log.warn('Failed to update !sponsors registration:', getErrorMessage(err))
          })
        }
      })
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
      if (api.settings && typeof api.settings.getAll === 'function') {
        const loadedSettings = await api.settings.getAll()
        if (loadedSettings && typeof loadedSettings === 'object') {
          settings = { ...settings, ...loadedSettings }
        }
      }
    } catch (err) {
      api.log.warn('Could not load plugin settings:', getErrorMessage(err))
    }

    try {
      const saved = await api.storage.get(STORAGE_KEY)
      config = sanitizeStoredConfig(saved)
    } catch (err) {
      api.log.error('Could not load stored Sponsor Slideshow config:', getErrorMessage(err))
      config = cloneConfig(DEFAULT_CONFIG)
    }

    await syncMediaAssets()
    await registerIntegrations()
    await startEngineFromCurrentConfig()

    api.log.info(
      'Sponsor Slideshow ready (' +
        config.slides.length +
        ' slide' +
        (config.slides.length === 1 ? '' : 's') +
        ') — OBS overlay at ' +
        (getOverlayUrl() || 'pending')
    )
  }

  const ready = initialize().catch((err) => {
    api.log.error('Sponsor Slideshow initialization failed:', getErrorMessage(err))
  })

  function handle(channel, fn) {
    api.ipc.handle(channel, async (payload) => {
      await ready
      return fn(payload === undefined || payload === null ? {} : payload)
    })
  }

  // ---- RPC Handlers for panel.html ----

  handle('resetReport', async () => {
    totals.clear()
    showing = null
    reportStart = Date.now()
    updateReport()
    emitPanelState()
    return buildFullState()
  })
  handle('getState', async () => {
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
    return buildFullState()
  })

  handle('pickSlides', async () => {
    if (!api.media || typeof api.media.pick !== 'function') {
      throw new Error('Stagehand media picker API is not available in this build.')
    }

    const picked = await api.media.pick({
      accept: 'all',
      multiple: true,
      title: 'Add Sponsor Slides'
    })
    const assets = extractAssetList(picked)
    if (assets.length === 0) {
      return buildFullState()
    }

    const wasEmpty = getPlayableSlides().length === 0
    const prevPlayableCount = getPlayableSlides().length
    let addedCount = 0

    for (const asset of assets) {
      const kind = resolveAssetKind(asset)
      if (kind !== 'image' && kind !== 'video') continue

      const slide = {
        id: generateSlideId(),
        assetId: String(asset.id || asset.assetId || '').trim(),
        name: deriveDisplayName(asset),
        subtitle: '',
        kind,
        mime: String(asset.mime || asset.mimeType || (kind === 'video' ? 'video/mp4' : 'image/png')).trim(),
        panelUrl: String(asset.panelUrl || '').trim(),
        overlayUrl: rewriteOverlayOrigin(String(asset.overlayUrl || '').trim()),
        durationSec: 12,
        chatMessage: '',
        enabled: true,
        missing: false
      }
      config.slides.push(slide)
      addedCount += 1
    }

    if (addedCount === 0) {
      return buildFullState()
    }

    await persistConfig()
    const playable = getPlayableSlides()

    if (wasEmpty && playable.length > 0) {
      if (config.paused) {
        runtime = {
          ...runtime,
          phase: 'paused',
          phaseStartedAt: Date.now(),
          phaseDurationMs: 0,
          cycleVersion: runtime.cycleVersion + 1
        }
        return broadcastState()
      }
      return showSlideRecord(playable[0], { postChat: true, resetBurst: true })
    }

    syncActiveIndex()

    // In continuous mode transitioning from 1 slide to 2+ slides, start cycling
    if (
      !config.paused &&
      config.mode === 'continuous' &&
      prevPlayableCount === 1 &&
      playable.length > 1 &&
      runtime.visible &&
      runtime.activeSlideId &&
      !timer
    ) {
      const active = findSlideById(runtime.activeSlideId)
      if (active) {
        return showSlideRecord(active, { postChat: false, resetBurst: false })
      }
    }

    return broadcastState()
  })

  handle('updateSlide', async (payload) => {
    const slide = findSlideById(payload.id)
    if (!slide) {
      throw new Error('Slide not found.')
    }

    const wasPlayableEmpty = getPlayableSlides().length === 0
    const prevPlayableCount = getPlayableSlides().length
    const prevDuration = slide.durationSec
    const wasEnabled = slide.enabled !== false

    if (Object.prototype.hasOwnProperty.call(payload, 'name')) {
      const nextName = sanitizeSingleLine(payload.name, 120)
      if (nextName) slide.name = nextName
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'subtitle')) {
      slide.subtitle = sanitizeSingleLine(payload.subtitle, 160)
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'durationSec')) {
      slide.durationSec = clampInt(payload.durationSec, 2, 300, slide.durationSec)
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'chatMessage')) {
      slide.chatMessage = sanitizeSingleLine(payload.chatMessage, 480)
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'enabled')) {
      slide.enabled = Boolean(payload.enabled)
    }

    await persistConfig()

    const playable = getPlayableSlides()
    if (playable.length === 0) {
      return setEmptyState()
    }

    const isActive = runtime.activeSlideId === slide.id

    // Disabled the currently visible slide -> transition off it immediately
    if (isActive && runtime.visible && wasEnabled && !slide.enabled) {
      if (config.paused) {
        clearTimer()
        runtime = {
          ...runtime,
          visible: false,
          activeSlideId: null,
          activeIndex: -1,
          phase: 'paused',
          phaseStartedAt: Date.now(),
          phaseDurationMs: 0,
          cycleVersion: runtime.cycleVersion + 1
        }
        return broadcastState()
      }
      if (config.mode === 'continuous') {
        const idx = nextCursor % playable.length
        return showSlideRecord(playable[idx], { postChat: true, resetBurst: false })
      }
      return enterWaitingPhase()
    }

    // Re-enabled a slide when deck was previously empty
    if (wasPlayableEmpty && playable.length > 0) {
      if (config.paused) {
        runtime = {
          ...runtime,
          phase: 'paused',
          phaseStartedAt: Date.now(),
          phaseDurationMs: 0,
          cycleVersion: runtime.cycleVersion + 1
        }
        return broadcastState()
      }
      return showSlideRecord(playable[0], { postChat: true, resetBurst: true })
    }

    syncActiveIndex()

    // Duration changed on the currently showing slide -> refresh timer smoothly
    if (isActive && runtime.visible && !config.paused && prevDuration !== slide.durationSec) {
      return showSlideRecord(slide, { postChat: false, resetBurst: false })
    }

    // Continuous mode went from 1 -> 2+ playable slides
    if (
      !config.paused &&
      config.mode === 'continuous' &&
      prevPlayableCount <= 1 &&
      playable.length > 1 &&
      runtime.visible &&
      runtime.activeSlideId &&
      !timer
    ) {
      const active = findSlideById(runtime.activeSlideId)
      if (active) {
        return showSlideRecord(active, { postChat: false, resetBurst: false })
      }
    }

    return broadcastState()
  })

  async function applyReorderByIds(ids) {
    if (!Array.isArray(ids) || ids.length === 0) {
      return buildFullState()
    }
    const byId = new Map()
    for (const s of config.slides) {
      byId.set(s.id, s)
    }
    const reordered = []
    const seen = new Set()
    for (const rawId of ids) {
      const id = typeof rawId === 'string' ? rawId.trim() : ''
      if (!id || seen.has(id) || !byId.has(id)) continue
      seen.add(id)
      reordered.push(byId.get(id))
    }
    for (const s of config.slides) {
      if (!seen.has(s.id)) reordered.push(s)
    }
    config.slides = reordered
    syncActiveIndex()
    await persistConfig()
    return broadcastState()
  }

  handle('reorderSlide', async (payload) => {
    if (Array.isArray(payload.ids)) {
      return applyReorderByIds(payload.ids)
    }

    const id = typeof payload.id === 'string' ? payload.id.trim() : ''
    const direction = payload.direction
    const idx = config.slides.findIndex((s) => s.id === id)
    if (idx === -1) {
      throw new Error('Slide not found.')
    }

    const delta = direction === 'up' ? -1 : direction === 'down' ? 1 : 0
    if (delta === 0) {
      throw new Error('Direction must be "up" or "down".')
    }

    const targetIdx = idx + delta
    if (targetIdx < 0 || targetIdx >= config.slides.length) {
      return buildFullState()
    }

    const nextSlides = config.slides.slice()
    const moved = nextSlides[idx]
    nextSlides[idx] = nextSlides[targetIdx]
    nextSlides[targetIdx] = moved
    config.slides = nextSlides

    syncActiveIndex()
    await persistConfig()
    return broadcastState()
  })

  handle('reorderSlides', async (payload) => {
    const ids = Array.isArray(payload) ? payload : payload.ids
    return applyReorderByIds(ids)
  })

  handle('deleteSlide', async (payload) => {
    const id = typeof payload.id === 'string' ? payload.id.trim() : ''
    const idx = config.slides.findIndex((s) => s.id === id)
    if (idx === -1) {
      throw new Error('Slide not found.')
    }

    const removed = config.slides[idx]
    const wasActive = runtime.activeSlideId === removed.id
    const wasVisible = runtime.visible

    config.slides.splice(idx, 1)
    lastChatPostBySlideId.delete(removed.id)
    burstShownIds.delete(removed.id)

    // Delete underlying media asset only if no other slide still references it
    if (removed.assetId) {
      const stillReferenced = config.slides.some((s) => s.assetId === removed.assetId)
      if (!stillReferenced && api.media && typeof api.media.delete === 'function') {
        try {
          await api.media.delete(removed.assetId)
        } catch (err) {
          api.log.warn('Failed to delete unused media asset:', getErrorMessage(err))
        }
      }
    }

    await persistConfig()

    const playable = getPlayableSlides()
    if (playable.length === 0) {
      return setEmptyState()
    }

    if (nextCursor >= playable.length) {
      nextCursor = 0
    }

    if (wasActive) {
      if (config.paused) {
        clearTimer()
        runtime = {
          ...runtime,
          visible: false,
          activeSlideId: null,
          activeIndex: -1,
          phase: 'paused',
          phaseStartedAt: Date.now(),
          phaseDurationMs: 0,
          cycleVersion: runtime.cycleVersion + 1
        }
        return broadcastState()
      }
      if (wasVisible && config.mode === 'continuous') {
        const nextIdx = Math.min(idx, playable.length - 1)
        return showSlideRecord(playable[nextIdx], { postChat: true, resetBurst: false })
      }
      runtime.activeSlideId = null
      runtime.activeIndex = -1
      return enterWaitingPhase()
    }

    syncActiveIndex()

    // In continuous mode if we dropped down to 1 slide, clear cycling timer
    if (config.mode === 'continuous' && playable.length === 1 && timer) {
      clearTimer()
    }

    return broadcastState()
  })

  handle('updateConfig', async (patch) => {
    const prevMode = config.mode
    const prevPeriodicScope = config.periodicScope
    const prevIntervalSec = config.intervalSec
    const hasPausedPatch = Object.prototype.hasOwnProperty.call(patch, 'paused')
    const targetPaused = hasPausedPatch ? Boolean(patch.paused) : config.paused

    if (Object.prototype.hasOwnProperty.call(patch, 'mode')) {
      config.mode = sanitizeEnum(patch.mode, VALID_MODES, config.mode)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'periodicScope')) {
      config.periodicScope = sanitizeEnum(
        patch.periodicScope,
        VALID_PERIODIC_SCOPES,
        config.periodicScope
      )
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'intervalSec')) {
      config.intervalSec = clampInt(patch.intervalSec, 5, 86400, config.intervalSec)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'transition')) {
      config.transition = sanitizeEnum(patch.transition, VALID_TRANSITIONS, config.transition)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'fit')) {
      config.fit = sanitizeEnum(patch.fit, VALID_FITS, config.fit)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'frameStyle')) {
      config.frameStyle = sanitizeEnum(patch.frameStyle, VALID_FRAME_STYLES, config.frameStyle)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'showLabel')) {
      config.showLabel = Boolean(patch.showLabel)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'showProgress')) {
      config.showProgress = Boolean(patch.showProgress)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'muted')) {
      config.muted = Boolean(patch.muted)
    }

    await persistConfig()

    if (hasPausedPatch && targetPaused !== config.paused) {
      return setPausedState(targetPaused)
    }

    const playable = getPlayableSlides()
    if (playable.length === 0) {
      return setEmptyState()
    }

    if (!config.paused) {
      if (config.mode !== prevMode) {
        if (config.mode === 'continuous') {
          if (!runtime.visible) {
            const idx = nextCursor % playable.length
            return showSlideRecord(playable[idx], { postChat: true, resetBurst: true })
          }
          const active = findSlideById(runtime.activeSlideId) || playable[0]
          return showSlideRecord(active, { postChat: false, resetBurst: true })
        } else {
          // Switched to periodic
          const active = findSlideById(runtime.activeSlideId)
          if (runtime.visible && active) {
            return showSlideRecord(active, { postChat: false, resetBurst: true })
          }
          return enterWaitingPhase()
        }
      }

      if (config.periodicScope !== prevPeriodicScope && config.mode === 'periodic') {
        burstShownIds.clear()
        if (runtime.visible && runtime.activeSlideId) {
          burstShownIds.add(runtime.activeSlideId)
        }
      }

      if (config.intervalSec !== prevIntervalSec && runtime.phase === 'waiting') {
        return enterWaitingPhase()
      }
    }

    return broadcastState()
  })

  handle('control', async (payload) => {
    return controlAction(payload.action, payload.slideId)
  })

  await ready
})()
