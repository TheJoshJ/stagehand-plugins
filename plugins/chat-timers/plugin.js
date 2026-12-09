/// <reference path="../../sdk/stagehand-plugin.d.ts" />
;(function () {
  const api = window.stagehandPlugin

  const STORAGE_INITIALIZED_KEY = 'initialized'
  const STORAGE_TIMERS_KEY = 'timers'
  const STORAGE_PAUSED_KEY = 'paused'

  const TICK_INTERVAL_MS = 5000
  const CHAT_PUSH_THROTTLE_MS = 750
  const FAILURE_BACKOFF_MS = 30000
  const ECHO_TTL_MS = 10000

  const TWITCH_CHAT_LIMIT = 500
  const MAX_NAME_LENGTH = 60
  const MAX_MESSAGE_LENGTH = 500
  const MIN_INTERVAL_MIN = 1
  const MAX_INTERVAL_MIN = 1440
  const MIN_CHAT_LINES = 0
  const MAX_CHAT_LINES = 500
  const DEFAULT_INTERVAL_MIN = 15
  const DEFAULT_MIN_CHAT_LINES = 0
  const DEFAULT_STAGGER_SECONDS = 60
  const MAX_STAGGER_SECONDS = 3600

  const TEMPLATE_TOKEN_RE = /\{(game|title|viewers|uptime|count)\}/gi

  const VARIABLES = [
    { token: '{game}', label: 'Current category', example: 'Just Chatting' },
    { token: '{title}', label: 'Stream title', example: 'Chill Stream' },
    { token: '{viewers}', label: 'Viewer count', example: '128' },
    { token: '{uptime}', label: 'Stream uptime', example: '2h 14m' },
    { token: '{count}', label: 'Times fired', example: '4' }
  ]

  let timers = []
  let paused = false
  let settings = { globalPaused: false, staggerSeconds: DEFAULT_STAGGER_SECONDS }
  let lastSettingGlobalPaused = false
  let totalChatLines = 0
  let lastAnyTimerFiredAt = 0
  let isTicking = false
  let tickIntervalId = null
  let chatPushTimer = null
  let persistChain = Promise.resolve()

  let streamInfo = {
    isLive: false,
    title: '',
    categoryId: '',
    categoryName: '',
    tags: [],
    viewerCount: 0,
    startedAt: null,
    followerCount: 0,
    subscriberCount: 0
  }

  const linesSinceLastFire = new Map() // timerId -> number
  const lastFailedAt = new Map() // timerId -> epoch ms
  const recentSentMessages = [] // { text, at }

  function getErrorMessage(err) {
    if (err instanceof Error && err.message) return err.message
    return String(err || 'Unknown error')
  }

  function generateId() {
    return 'tm_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8)
  }

  function getStaggerSeconds() {
    const val = Number(settings.staggerSeconds)
    if (!Number.isFinite(val) || val < 0) return DEFAULT_STAGGER_SECONDS
    return Math.min(MAX_STAGGER_SECONDS, Math.floor(val))
  }

  function normalizeName(raw) {
    if (typeof raw !== 'string') {
      throw new Error('Timer name cannot be empty.')
    }
    const trimmed = raw.trim()
    if (!trimmed) {
      throw new Error('Timer name cannot be empty.')
    }
    if (trimmed.length > MAX_NAME_LENGTH) {
      throw new Error('Timer name must be ' + MAX_NAME_LENGTH + ' characters or fewer.')
    }
    return trimmed
  }

  function normalizeMessage(raw) {
    if (typeof raw !== 'string') {
      throw new Error('Timer message cannot be empty.')
    }
    const trimmed = raw.trim()
    if (!trimmed) {
      throw new Error('Timer message cannot be empty.')
    }
    if (trimmed.length > MAX_MESSAGE_LENGTH) {
      throw new Error('Timer message must be ' + MAX_MESSAGE_LENGTH + ' characters or fewer.')
    }
    return trimmed
  }

  function normalizeIntervalMin(raw, fallback) {
    if (raw === undefined || raw === null || raw === '') return fallback
    const n = Number(raw)
    if (!Number.isFinite(n)) {
      throw new Error(
        'Interval must be a number between ' + MIN_INTERVAL_MIN + ' and ' + MAX_INTERVAL_MIN + ' minutes.'
      )
    }
    const rounded = Math.round(n)
    if (rounded < MIN_INTERVAL_MIN || rounded > MAX_INTERVAL_MIN) {
      throw new Error(
        'Interval must be between ' + MIN_INTERVAL_MIN + ' and ' + MAX_INTERVAL_MIN + ' minutes.'
      )
    }
    return rounded
  }

  function normalizeMinChatLines(raw, fallback) {
    if (raw === undefined || raw === null || raw === '') return fallback
    const n = Number(raw)
    if (!Number.isFinite(n)) {
      throw new Error(
        'Minimum chat lines must be a number between ' + MIN_CHAT_LINES + ' and ' + MAX_CHAT_LINES + '.'
      )
    }
    const rounded = Math.round(n)
    if (rounded < MIN_CHAT_LINES || rounded > MAX_CHAT_LINES) {
      throw new Error(
        'Minimum chat lines must be between ' + MIN_CHAT_LINES + ' and ' + MAX_CHAT_LINES + '.'
      )
    }
    return rounded
  }

  function sanitizeStoredTimer(raw) {
    if (!raw || typeof raw !== 'object') return null
    const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, MAX_NAME_LENGTH) : ''
    const message =
      typeof raw.message === 'string' ? raw.message.trim().slice(0, MAX_MESSAGE_LENGTH) : ''
    if (!name || !message) return null

    const rawInterval = Number(raw.intervalMin)
    const intervalMin = Number.isFinite(rawInterval)
      ? Math.max(MIN_INTERVAL_MIN, Math.min(MAX_INTERVAL_MIN, Math.round(rawInterval)))
      : DEFAULT_INTERVAL_MIN

    const rawLines = Number(raw.minChatLines)
    const minChatLines = Number.isFinite(rawLines)
      ? Math.max(MIN_CHAT_LINES, Math.min(MAX_CHAT_LINES, Math.round(rawLines)))
      : DEFAULT_MIN_CHAT_LINES

    return {
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateId(),
      name,
      message,
      intervalMin,
      minChatLines,
      onlyWhenLive: raw.onlyWhenLive !== false,
      enabled: raw.enabled !== false,
      fireCount:
        typeof raw.fireCount === 'number' && Number.isFinite(raw.fireCount) && raw.fireCount >= 0
          ? Math.floor(raw.fireCount)
          : 0,
      lastFiredAt:
        typeof raw.lastFiredAt === 'number' && Number.isFinite(raw.lastFiredAt)
          ? raw.lastFiredAt
          : null,
      createdAt:
        typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
          ? raw.createdAt
          : Date.now()
    }
  }

  function cloneStoredTimer(timer) {
    return {
      id: timer.id,
      name: timer.name,
      message: timer.message,
      intervalMin: timer.intervalMin,
      minChatLines: timer.minChatLines,
      onlyWhenLive: timer.onlyWhenLive,
      enabled: timer.enabled,
      fireCount: timer.fireCount,
      lastFiredAt: timer.lastFiredAt,
      createdAt: timer.createdAt
    }
  }

  function normalizeStreamInfo(raw) {
    if (!raw || typeof raw !== 'object') return streamInfo
    return {
      isLive: Boolean(raw.isLive),
      title: typeof raw.title === 'string' ? raw.title : '',
      categoryId: typeof raw.categoryId === 'string' ? raw.categoryId : '',
      categoryName: typeof raw.categoryName === 'string' ? raw.categoryName : '',
      tags: Array.isArray(raw.tags) ? raw.tags.slice() : [],
      viewerCount:
        typeof raw.viewerCount === 'number' && Number.isFinite(raw.viewerCount) && raw.viewerCount >= 0
          ? Math.floor(raw.viewerCount)
          : 0,
      startedAt: typeof raw.startedAt === 'string' && raw.startedAt ? raw.startedAt : null,
      followerCount:
        typeof raw.followerCount === 'number' && Number.isFinite(raw.followerCount)
          ? Math.floor(raw.followerCount)
          : 0,
      subscriberCount:
        typeof raw.subscriberCount === 'number' && Number.isFinite(raw.subscriberCount)
          ? Math.floor(raw.subscriberCount)
          : 0
    }
  }

  function persistTimersNow() {
    const snapshot = timers.map(cloneStoredTimer)
    persistChain = persistChain
      .then(() => api.storage.set(STORAGE_TIMERS_KEY, snapshot))
      .catch((err) => {
        api.log.error('Failed to persist timers:', getErrorMessage(err))
      })
    return persistChain
  }

  function persistPausedNow(value) {
    const boolVal = Boolean(value)
    persistChain = persistChain
      .then(() => api.storage.set(STORAGE_PAUSED_KEY, boolVal))
      .catch((err) => {
        api.log.error('Failed to persist paused state:', getErrorMessage(err))
      })
    return persistChain
  }

  function formatUptime(info) {
    if (!info || !info.isLive || !info.startedAt) {
      return 'offline'
    }
    const startedMs = Date.parse(info.startedAt)
    if (!Number.isFinite(startedMs)) {
      return 'offline'
    }
    const totalSec = Math.max(0, Math.floor((Date.now() - startedMs) / 1000))
    const days = Math.floor(totalSec / 86400)
    const hours = Math.floor((totalSec % 86400) / 3600)
    const minutes = Math.floor((totalSec % 3600) / 60)
    const seconds = totalSec % 60
    if (days > 0) return days + 'd ' + hours + 'h ' + minutes + 'm'
    if (hours > 0) return hours + 'h ' + minutes + 'm'
    if (minutes > 0) return minutes + 'm'
    return seconds + 's'
  }

  function clampChatMessage(text) {
    const singleLine = String(text == null ? '' : text)
      .replace(/[\r\n]+/g, ' ')
      .trim()
    if (singleLine.length <= TWITCH_CHAT_LIMIT) return singleLine
    return singleLine.slice(0, TWITCH_CHAT_LIMIT - 3).trimEnd() + '...'
  }

  function renderTemplate(template, nextFireCount) {
    const values = {
      game: streamInfo.categoryName || 'Just Chatting',
      title: streamInfo.title || '',
      viewers: String(streamInfo.viewerCount || 0),
      uptime: formatUptime(streamInfo),
      count: String(nextFireCount)
    }

    const replaced = String(template == null ? '' : template).replace(
      TEMPLATE_TOKEN_RE,
      function (match, key) {
        const lower = String(key).toLowerCase()
        return Object.prototype.hasOwnProperty.call(values, lower) ? values[lower] : match
      }
    )

    return clampChatMessage(replaced)
  }

  function getReferenceTime(timer) {
    return timer.lastFiredAt != null ? timer.lastFiredAt : timer.createdAt
  }

  function buildState() {
    const staggerMs = getStaggerSeconds() * 1000
    const staggerDueAt =
      lastAnyTimerFiredAt && staggerMs > 0 ? lastAnyTimerFiredAt + staggerMs : 0

    const enrichedTimers = timers.map((timer) => {
      const lines = linesSinceLastFire.get(timer.id) || 0
      const linesRemaining = Math.max(0, timer.minChatLines - lines)
      const intervalDueAt = getReferenceTime(timer) + timer.intervalMin * 60000
      const nextDueAt = timer.enabled ? Math.max(intervalDueAt, staggerDueAt) : null

      return {
        id: timer.id,
        name: timer.name,
        message: timer.message,
        intervalMin: timer.intervalMin,
        minChatLines: timer.minChatLines,
        onlyWhenLive: timer.onlyWhenLive,
        enabled: timer.enabled,
        fireCount: timer.fireCount,
        lastFiredAt: timer.lastFiredAt,
        createdAt: timer.createdAt,
        linesSinceLastFire: lines,
        linesRemaining,
        nextDueAt
      }
    })

    return {
      timers: enrichedTimers,
      paused: Boolean(paused),
      isLive: Boolean(streamInfo.isLive),
      streamInfo: {
        isLive: Boolean(streamInfo.isLive),
        title: streamInfo.title,
        categoryName: streamInfo.categoryName,
        viewerCount: streamInfo.viewerCount,
        startedAt: streamInfo.startedAt
      },
      totalChatLines,
      staggerSeconds: getStaggerSeconds(),
      variables: VARIABLES.slice()
    }
  }

  function emitState(state) {
    if (chatPushTimer) {
      clearTimeout(chatPushTimer)
      chatPushTimer = null
    }
    api.ipc.emit('state', state)
  }

  function pushState() {
    emitState(buildState())
  }

  function scheduleChatPushState() {
    if (chatPushTimer) return
    chatPushTimer = setTimeout(() => {
      chatPushTimer = null
      api.ipc.emit('state', buildState())
    }, CHAT_PUSH_THROTTLE_MS)
  }

  async function syncBadge() {
    try {
      if (api.ui && typeof api.ui.setBadge === 'function') {
        await api.ui.setBadge(paused ? 'PAUSED' : null)
      }
    } catch {
      // Optional on older Stagehand builds
    }
  }

  function showToast(level, title, description) {
    try {
      if (api.ui && typeof api.ui.toast === 'function') {
        api.ui.toast({ level, title, ...(description ? { description } : {}) }).catch(() => {})
      }
    } catch {
      // Ignore if ui.toast is unavailable
    }
  }

  async function applyPaused(nextPaused) {
    paused = Boolean(nextPaused)
    await persistPausedNow(paused)
    await syncBadge()
    const state = buildState()
    emitState(state)
    return state
  }

  function recordSentEcho(text, now) {
    const cutoff = now - ECHO_TTL_MS
    while (recentSentMessages.length > 0 && recentSentMessages[0].at < cutoff) {
      recentSentMessages.shift()
    }
    recentSentMessages.push({ text: text.trim(), at: now })
  }

  function isOwnRecentEcho(msg, now) {
    if (!msg || !msg.isBroadcaster || typeof msg.text !== 'string') return false
    const cutoff = now - ECHO_TTL_MS
    while (recentSentMessages.length > 0 && recentSentMessages[0].at < cutoff) {
      recentSentMessages.shift()
    }
    const incoming = msg.text.trim()
    for (let i = 0; i < recentSentMessages.length; i++) {
      if (recentSentMessages[i].text === incoming) {
        recentSentMessages.splice(i, 1)
        return true
      }
    }
    return false
  }

  async function executeTimerSend(timer) {
    const nextCount = (Number(timer.fireCount) || 0) + 1
    const rendered = renderTemplate(timer.message, nextCount)
    if (!rendered) {
      return { ok: false, sentText: '', error: 'Rendered timer message is empty.' }
    }

    const now = Date.now()
    recordSentEcho(rendered, now)

    try {
      const res = await api.twitch.sendChat(rendered)
      if (res && res.ok === false) {
        const errMsg = res.error || 'Failed to send timer message to Twitch chat.'
        lastFailedAt.set(timer.id, Date.now())
        api.log.warn('Failed to send timer "' + timer.name + '":', errMsg)
        return { ok: false, sentText: rendered, error: errMsg }
      }
    } catch (err) {
      const errMsg = getErrorMessage(err)
      lastFailedAt.set(timer.id, Date.now())
      api.log.warn('Failed to send timer "' + timer.name + '":', errMsg)
      return { ok: false, sentText: rendered, error: errMsg }
    }

    const firedAt = Date.now()
    timer.fireCount = nextCount
    timer.lastFiredAt = firedAt
    linesSinceLastFire.set(timer.id, 0)
    lastFailedAt.delete(timer.id)
    lastAnyTimerFiredAt = firedAt

    await persistTimersNow()

    try {
      if (api.bus && typeof api.bus.emit === 'function') {
        await api.bus.emit('timer-fired', {
          id: timer.id,
          name: timer.name,
          message: rendered
        })
      }
    } catch {
      // Bus unavailable or permission not granted
    }

    pushState()
    return { ok: true, sentText: rendered }
  }

  async function runSchedulerTick() {
    if (isTicking || paused) return
    isTicking = true
    try {
      const now = Date.now()
      const staggerMs = getStaggerSeconds() * 1000

      if (lastAnyTimerFiredAt && staggerMs > 0 && now - lastAnyTimerFiredAt < staggerMs) {
        return
      }

      const eligible = []
      for (const timer of timers) {
        if (!timer.enabled) continue
        if (timer.onlyWhenLive && !streamInfo.isLive) continue

        const dueAt = getReferenceTime(timer) + timer.intervalMin * 60000
        if (now < dueAt) continue

        const lines = linesSinceLastFire.get(timer.id) || 0
        if (lines < timer.minChatLines) continue

        const failedAt = lastFailedAt.get(timer.id) || 0
        if (failedAt && now - failedAt < FAILURE_BACKOFF_MS) continue

        eligible.push({ timer, dueAt })
      }

      if (eligible.length === 0) return

      // Fire the most overdue timer first
      eligible.sort((a, b) => a.dueAt - b.dueAt)

      for (const entry of eligible) {
        if (paused) break
        const currentNow = Date.now()
        if (lastAnyTimerFiredAt && staggerMs > 0 && currentNow - lastAnyTimerFiredAt < staggerMs) {
          break
        }
        await executeTimerSend(entry.timer)
        if (staggerMs > 0) {
          break
        }
      }
    } finally {
      isTicking = false
    }
  }

  function findTimerByIdOrName(input) {
    if (typeof input === 'string') {
      const trimmed = input.trim()
      if (!trimmed) return null
      const byId = timers.find((t) => t.id === trimmed)
      if (byId) return byId
      const lower = trimmed.toLowerCase()
      return timers.find((t) => t.name.toLowerCase() === lower) || null
    }
    if (!input || typeof input !== 'object') return null
    if (typeof input.id === 'string' && input.id.trim()) {
      const byId = timers.find((t) => t.id === input.id.trim())
      if (byId) return byId
    }
    if (typeof input.name === 'string' && input.name.trim()) {
      const lower = input.name.trim().toLowerCase()
      return timers.find((t) => t.name.toLowerCase() === lower) || null
    }
    return null
  }

  async function initialize() {
    try {
      const loadedSettings = await api.settings.getAll()
      if (loadedSettings && typeof loadedSettings === 'object') {
        settings = { ...settings, ...loadedSettings }
        lastSettingGlobalPaused = Boolean(settings.globalPaused)
      }
    } catch (err) {
      api.log.warn('Failed to load settings:', getErrorMessage(err))
    }

    try {
      const initialized = await api.storage.get(STORAGE_INITIALIZED_KEY)
      const storedTimers = await api.storage.get(STORAGE_TIMERS_KEY)
      const storedPaused = await api.storage.get(STORAGE_PAUSED_KEY)

      if (typeof storedPaused === 'boolean') {
        paused = storedPaused
      } else {
        paused = Boolean(settings.globalPaused)
      }

      if (!initialized) {
        if (Array.isArray(storedTimers) && storedTimers.length > 0) {
          timers = storedTimers.map(sanitizeStoredTimer).filter(Boolean)
        } else {
          const now = Date.now()
          timers = [
            {
              id: generateId(),
              name: 'Discord',
              message: 'Join the community Discord! https://discord.gg/yourserver',
              intervalMin: 20,
              minChatLines: 8,
              onlyWhenLive: true,
              enabled: false,
              fireCount: 0,
              lastFiredAt: null,
              createdAt: now
            },
            {
              id: generateId(),
              name: 'Socials',
              message:
                'Enjoying {game}? Follow the channel and find all links at https://linktr.ee/yourhandle',
              intervalMin: 30,
              minChatLines: 12,
              onlyWhenLive: true,
              enabled: false,
              fireCount: 0,
              lastFiredAt: null,
              createdAt: now + 1
            }
          ]
        }
        await persistTimersNow()
        await persistPausedNow(paused)
        await api.storage.set(STORAGE_INITIALIZED_KEY, true)
      } else if (Array.isArray(storedTimers)) {
        timers = storedTimers.map(sanitizeStoredTimer).filter(Boolean)
      } else {
        timers = []
      }
    } catch (err) {
      api.log.error('Failed to load stored timers:', getErrorMessage(err))
      timers = []
    }

    const bootNow = Date.now()
    for (const timer of timers) {
      linesSinceLastFire.set(timer.id, 0)
      if (
        typeof timer.lastFiredAt === 'number' &&
        timer.lastFiredAt <= bootNow &&
        timer.lastFiredAt > lastAnyTimerFiredAt
      ) {
        lastAnyTimerFiredAt = timer.lastFiredAt
      }
    }

    try {
      if (api.twitch && typeof api.twitch.getStreamInfo === 'function') {
        const info = await api.twitch.getStreamInfo()
        streamInfo = normalizeStreamInfo(info)
      }
    } catch (err) {
      api.log.warn('Unable to fetch initial stream info:', getErrorMessage(err))
    }

    try {
      if (api.twitch && typeof api.twitch.onStreamInfoChange === 'function') {
        api.twitch.onStreamInfoChange((info) => {
          streamInfo = normalizeStreamInfo(info)
          pushState()
        })
      }
    } catch (err) {
      api.log.warn('Could not subscribe to stream info changes:', getErrorMessage(err))
    }

    try {
      if (api.twitch && typeof api.twitch.onChat === 'function') {
        api.twitch.onChat((msg) => {
          if (!msg || msg.deleted) return
          const now = Date.now()
          if (isOwnRecentEcho(msg, now)) return

          totalChatLines += 1
          for (const timer of timers) {
            linesSinceLastFire.set(timer.id, (linesSinceLastFire.get(timer.id) || 0) + 1)
          }
          scheduleChatPushState()
        })
      }
    } catch (err) {
      api.log.warn('Could not subscribe to Twitch chat:', getErrorMessage(err))
    }

    await syncBadge()

    try {
      if (api.bus && typeof api.bus.expose === 'function') {
        await api.bus.expose(
          'fireTimer',
          async (payload) => {
            await initPromise
            const timer = findTimerByIdOrName(payload)
            if (!timer) {
              throw new Error('Timer not found.')
            }
            const result = await executeTimerSend(timer)
            return {
              id: timer.id,
              name: timer.name,
              sentText: result.sentText,
              fireCount: timer.fireCount,
              ...(result.error ? { error: result.error } : {})
            }
          },
          'Immediately send a chat timer by id or name'
        )

        await api.bus.expose(
          'setPaused',
          async (payload) => {
            await initPromise
            let nextPaused
            if (typeof payload === 'boolean') {
              nextPaused = payload
            } else if (payload && typeof payload === 'object' && typeof payload.paused === 'boolean') {
              nextPaused = payload.paused
            } else {
              nextPaused = !paused
            }
            await applyPaused(nextPaused)
            return { paused }
          },
          'Pause or resume all chat timers'
        )
      }
    } catch (err) {
      api.log.warn('Could not expose bus actions:', getErrorMessage(err))
    }

    try {
      if (api.ui && typeof api.ui.registerPaletteCommand === 'function') {
        await api.ui.registerPaletteCommand(
          {
            id: 'new-timer',
            label: 'Chat Timers: New Timer',
            keywords: 'timer chat schedule message add new'
          },
          () => {
            api.ipc.emit('focus-quick-add', {})
          }
        )

        await api.ui.registerPaletteCommand(
          {
            id: 'toggle-pause',
            label: 'Chat Timers: Pause / Resume All',
            keywords: 'timer pause resume mute stop start chat'
          },
          async () => {
            await initPromise
            await applyPaused(!paused)
            showToast('info', paused ? 'Chat Timers paused' : 'Chat Timers resumed')
          }
        )
      }
    } catch (err) {
      api.log.warn('Could not register palette commands:', getErrorMessage(err))
    }

    if (api.settings && typeof api.settings.onChange === 'function') {
      api.settings.onChange((next) => {
        if (!next || typeof next !== 'object') return
        settings = { ...settings, ...next }
        if (
          typeof next.globalPaused === 'boolean' &&
          next.globalPaused !== lastSettingGlobalPaused
        ) {
          lastSettingGlobalPaused = next.globalPaused
          applyPaused(next.globalPaused).catch((err) => {
            api.log.warn('Failed to apply globalPaused setting:', getErrorMessage(err))
          })
          return
        }
        pushState()
      })
    }

    if (!tickIntervalId) {
      tickIntervalId = setInterval(() => {
        runSchedulerTick().catch((err) => {
          api.log.error('Scheduler tick failed:', getErrorMessage(err))
        })
      }, TICK_INTERVAL_MS)
    }

    pushState()
    api.log.info('Chat Timers ready (' + timers.length + ' timers loaded)')
  }

  const initPromise = initialize()

  // RPC handlers for panel.html
  api.ipc.handle('getState', async () => {
    await initPromise
    return buildState()
  })

  api.ipc.handle('addTimer', async (payload) => {
    await initPromise
    const input = payload && typeof payload === 'object' ? payload : {}
    const name = normalizeName(input.name)
    const message = normalizeMessage(input.message)
    const intervalMin = normalizeIntervalMin(input.intervalMin, DEFAULT_INTERVAL_MIN)
    const minChatLines = normalizeMinChatLines(input.minChatLines, DEFAULT_MIN_CHAT_LINES)
    const onlyWhenLive = input.onlyWhenLive !== false
    const enabled = input.enabled !== false

    const newTimer = {
      id: generateId(),
      name,
      message,
      intervalMin,
      minChatLines,
      onlyWhenLive,
      enabled,
      fireCount: 0,
      lastFiredAt: null,
      createdAt: Date.now()
    }

    timers.push(newTimer)
    linesSinceLastFire.set(newTimer.id, 0)
    await persistTimersNow()

    const state = buildState()
    emitState(state)
    return state
  })

  api.ipc.handle('updateTimer', async (payload) => {
    await initPromise
    const input = payload && typeof payload === 'object' ? payload : {}
    const idx = timers.findIndex((t) => t.id === input.id)
    if (idx === -1) {
      throw new Error('Timer not found.')
    }
    const existing = timers[idx]

    const name = input.name !== undefined ? normalizeName(input.name) : existing.name
    const message = input.message !== undefined ? normalizeMessage(input.message) : existing.message
    const intervalMin =
      input.intervalMin !== undefined
        ? normalizeIntervalMin(input.intervalMin, existing.intervalMin)
        : existing.intervalMin
    const minChatLines =
      input.minChatLines !== undefined
        ? normalizeMinChatLines(input.minChatLines, existing.minChatLines)
        : existing.minChatLines
    const onlyWhenLive =
      input.onlyWhenLive !== undefined ? Boolean(input.onlyWhenLive) : existing.onlyWhenLive
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : existing.enabled

    timers[idx] = {
      ...existing,
      name,
      message,
      intervalMin,
      minChatLines,
      onlyWhenLive,
      enabled
    }

    await persistTimersNow()

    const state = buildState()
    emitState(state)
    return state
  })

  api.ipc.handle('toggleTimer', async (payload) => {
    await initPromise
    const input = payload && typeof payload === 'object' ? payload : {}
    const idx = timers.findIndex((t) => t.id === input.id)
    if (idx === -1) {
      throw new Error('Timer not found.')
    }
    const existing = timers[idx]
    const nextEnabled =
      typeof input.enabled === 'boolean' ? input.enabled : !existing.enabled

    timers[idx] = { ...existing, enabled: nextEnabled }
    await persistTimersNow()

    const state = buildState()
    emitState(state)
    return state
  })

  api.ipc.handle('deleteTimer', async (payload) => {
    await initPromise
    const input = payload && typeof payload === 'object' ? payload : {}
    const idx = timers.findIndex((t) => t.id === input.id)
    if (idx === -1) {
      throw new Error('Timer not found.')
    }
    const removed = timers[idx]
    timers.splice(idx, 1)
    linesSinceLastFire.delete(removed.id)
    lastFailedAt.delete(removed.id)

    await persistTimersNow()

    const state = buildState()
    emitState(state)
    return state
  })

  api.ipc.handle('fireTimer', async (payload) => {
    await initPromise
    const input = payload && typeof payload === 'object' ? payload : {}
    const timer = timers.find((t) => t.id === input.id)
    if (!timer) {
      throw new Error('Timer not found.')
    }
    const result = await executeTimerSend(timer)
    return {
      state: buildState(),
      sentText: result.sentText,
      ...(result.error ? { error: result.error } : {})
    }
  })

  api.ipc.handle('setPaused', async (payload) => {
    await initPromise
    const input = payload && typeof payload === 'object' ? payload : {}
    const nextPaused = typeof input.paused === 'boolean' ? input.paused : !paused
    return applyPaused(nextPaused)
  })
})()
