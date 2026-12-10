/// <reference path="../../sdk/stagehand-plugin.d.ts" />
(async function () {
  const api = window.stagehandPlugin

  const API_BASE = 'https://api.streamelements.com/kappa/v2'
  const ASTRO_WS_URL = 'wss://astro.streamelements.com/'
  const STORAGE_KEY = 'config'
  const MAX_TIPS = 80
  const BACKFILL_LIMIT = 20
  const PING_INTERVAL_MS = 25_000
  const RECONNECT_MIN_MS = 2_000
  const RECONNECT_MAX_MS = 30_000

  const DEFAULT_CONFIG = {
    pushToActivityFeed: true,
    backfillTips: true,
    includeTestTips: true,
    forwardToStreamAlerts: false,
    minAlertAmount: 1,
    alertTtsEnabled: true
  }

  let config = { ...DEFAULT_CONFIG }
  let hasToken = false
  let activityWriteSupported = false
  let activityWriteGranted = false
  let connectionStatus = 'disconnected' // 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error'
  let lastError = null

  let channel = null // { id, username, displayName, avatar, provider }
  let loyalty = { enabled: true, name: 'Points' }

  let tips = []
  let seenTipIds = new Set()
  let seenTipSignatures = new Map()
  let sessionStartedAt = Date.now()
  let sessionTipCount = 0
  let sessionTotalsByCurrency = {}

  let commands = []
  let timers = []
  let leaderboard = []
  let loadedSections = { tips: false, commands: false, timers: false, points: false }

  let wsId = null
  let wsConnecting = false
  let wsSubscribed = false
  let wsReconnectToken = null
  let wsAttempt = 0
  let reconnectTimer = null
  let pingTimer = null
  let subscribeFallbackTimer = null
  let persistChain = Promise.resolve()
  let connectSeq = 0

  function getErrorMessage(err) {
    if (err instanceof Error && err.message) return err.message
    return String(err || 'Unknown error')
  }

  function randomId(prefix) {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return prefix + '_' + crypto.randomUUID()
    }
    return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8)
  }

  function formatMoney(amount, currency) {
    const num = Number(amount)
    const safe = Number.isFinite(num) ? num : 0
    const code = typeof currency === 'string' && currency.trim() ? currency.trim().toUpperCase() : 'USD'
    try {
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: code,
        minimumFractionDigits: safe % 1 === 0 ? 2 : 2,
        maximumFractionDigits: 2
      }).format(safe)
    } catch {
      return code + ' ' + safe.toFixed(2)
    }
  }

  function sanitizeConfigPatch(patch) {
    const out = {}
    if (!patch || typeof patch !== 'object') return out
    if (typeof patch.pushToActivityFeed === 'boolean') out.pushToActivityFeed = patch.pushToActivityFeed
    if (typeof patch.backfillTips === 'boolean') out.backfillTips = patch.backfillTips
    if (typeof patch.includeTestTips === 'boolean') out.includeTestTips = patch.includeTestTips
    if (typeof patch.forwardToStreamAlerts === 'boolean') out.forwardToStreamAlerts = patch.forwardToStreamAlerts
    if (typeof patch.alertTtsEnabled === 'boolean') out.alertTtsEnabled = patch.alertTtsEnabled
    if (Object.prototype.hasOwnProperty.call(patch, 'minAlertAmount')) {
      const n = Number(patch.minAlertAmount)
      if (Number.isFinite(n) && n >= 0) {
        out.minAlertAmount = Math.min(100000, Math.round(n * 100) / 100)
      }
    }
    return out
  }

  function persistConfig() {
    const snapshot = { ...config }
    persistChain = persistChain
      .then(() => api.storage.set(STORAGE_KEY, snapshot))
      .catch((err) => api.log.error('Failed to persist config:', getErrorMessage(err)))
    return persistChain
  }

  function buildState() {
    return {
      hasToken,
      connectionStatus,
      lastError,
      channel: channel ? { ...channel } : null,
      loyalty: { ...loyalty },
      config: { ...config },
      capabilities: {
        activityWriteSupported,
        activityWriteGranted
      },
      tips: tips.slice(0, MAX_TIPS),
      session: {
        startedAt: sessionStartedAt,
        count: sessionTipCount,
        totalsByCurrency: { ...sessionTotalsByCurrency }
      },
      commands: commands.slice(),
      timers: timers.slice(),
      leaderboard: leaderboard.slice(),
      loadedSections: { ...loadedSections }
    }
  }

  function emitState() {
    try {
      api.ipc.emit('state', buildState())
    } catch (err) {
      api.log.warn('Failed to emit state:', getErrorMessage(err))
    }
  }

  function updateBadge() {
    let next = null
    if (sessionTipCount > 0) {
      next = String(sessionTipCount)
    } else if (hasToken && connectionStatus === 'error') {
      next = '!'
    }
    try {
      if (api.ui && typeof api.ui.setBadge === 'function') {
        const res = api.ui.setBadge(next)
        if (res && typeof res.catch === 'function') res.catch(() => {})
      }
    } catch {
      // Optional
    }
  }

  async function seRequest(path, options) {
    const opts = options && typeof options === 'object' ? options : {}
    const method = opts.method || 'GET'
    const headers = {
      Authorization: 'Bearer {{secret:jwtToken}}',
      Accept: 'application/json'
    }
    let body
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)
    }

    const res = await api.http.fetch(API_BASE + path, {
      method,
      headers,
      body,
      timeoutMs: opts.timeoutMs || 12_000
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
      const apiMsg =
        (parsed && (parsed.message || parsed.error || parsed.msg)) ||
        res.statusText ||
        ('HTTP ' + res.status)
      if (res.status === 401 || res.status === 403) {
        throw new Error('StreamElements rejected the JWT token (' + res.status + '). Check Settings -> StreamElements JWT Token.')
      }
      if (res.status === 404) {
        throw new Error('Not found: ' + apiMsg)
      }
      if (res.status === 429) {
        throw new Error('StreamElements rate limit reached. Try again in a few seconds.')
      }
      throw new Error(String(apiMsg))
    }

    return parsed
  }

  function parseTimestamp(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return raw < 1e12 ? raw * 1000 : raw
    }
    if (typeof raw === 'string' && raw.trim()) {
      const ms = Date.parse(raw)
      if (Number.isFinite(ms)) return ms
    }
    return Date.now()
  }

  function normalizeTipFromRest(doc) {
    if (!doc || typeof doc !== 'object') return null
    const donation = doc.donation && typeof doc.donation === 'object' ? doc.donation : doc
    const userObj = donation.user && typeof donation.user === 'object' ? donation.user : {}
    const username =
      String(userObj.username || userObj.displayName || donation.username || doc.username || 'Anonymous').trim() ||
      'Anonymous'
    const amount = Number(donation.amount ?? doc.amount ?? 0)
    if (!Number.isFinite(amount) || amount <= 0) return null
    const currency = String(donation.currency || doc.currency || 'USD').trim().toUpperCase() || 'USD'
    const message = typeof (donation.message ?? doc.message) === 'string'
      ? String(donation.message ?? doc.message).trim().slice(0, 500)
      : ''
    const provider = String(doc.provider || donation.paymentMethod || 'streamelements').trim().toLowerCase()
    const status = String(doc.status || 'approved').trim().toLowerCase()
    const timestamp = parseTimestamp(doc.createdAt || doc.updatedAt || doc.ts)
    const id = String(doc._id || doc.id || randomId('tip'))

    return {
      id,
      username,
      amount: Math.round(amount * 100) / 100,
      currency,
      message,
      provider,
      status,
      timestamp,
      isTest: Boolean(doc.isMock || doc.isTest || provider === 'test')
    }
  }

  function normalizeTipFromAstro(msg) {
    if (!msg || typeof msg !== 'object') return null
    const topic = String(msg.topic || '')
    const data = msg.data && typeof msg.data === 'object' ? msg.data : null
    if (!data) return null

    if (topic === 'channel.tips') {
      const tip = normalizeTipFromRest(data)
      if (!tip) return null
      if (tip.status && tip.status !== 'approved' && tip.status !== 'completed' && tip.status !== 'success') {
        return null
      }
      return tip
    }

    if (topic === 'channel.activities') {
      if (String(data.type || '').toLowerCase() !== 'tip') return null
      const inner = data.data && typeof data.data === 'object' ? data.data : data
      const username = String(inner.displayName || inner.username || 'Anonymous').trim() || 'Anonymous'
      const amount = Number(inner.amount ?? 0)
      if (!Number.isFinite(amount) || amount <= 0) return null
      const currency = String(inner.currency || 'USD').trim().toUpperCase() || 'USD'
      const message = typeof inner.message === 'string' ? inner.message.trim().slice(0, 500) : ''
      const id = String(data._id || msg.id || randomId('tip'))
      const timestamp = parseTimestamp(data.createdAt || msg.ts)
      return {
        id,
        username,
        amount: Math.round(amount * 100) / 100,
        currency,
        message,
        provider: String(inner.provider || data.provider || 'streamelements').trim().toLowerCase(),
        status: 'approved',
        timestamp,
        isTest: Boolean(data.isMock || inner.isMock || data.isTest)
      }
    }

    return null
  }

  function isDuplicateTip(tip) {
    if (seenTipIds.has(tip.id)) return true
    // Deduplicate identical tips emitted simultaneously on channel.tips and channel.activities
    const bucket = Math.floor(tip.timestamp / 10_000)
    const sig = tip.username.toLowerCase() + '|' + tip.amount.toFixed(2) + '|' + tip.currency + '|' + tip.message + '|' + bucket
    if (seenTipSignatures.has(sig)) return true
    seenTipIds.add(tip.id)
    seenTipSignatures.set(sig, Date.now())
    if (seenTipSignatures.size > 300) {
      const cutoff = Date.now() - 120_000
      for (const [k, t] of seenTipSignatures) {
        if (t < cutoff) seenTipSignatures.delete(k)
      }
    }
    return false
  }

  async function pushTipToActivityFeed(tip, opts) {
    const options = opts && typeof opts === 'object' ? opts : {}
    if (!config.pushToActivityFeed) return false
    if (tip.isTest && !config.includeTestTips) return false
    if (!activityWriteSupported || !activityWriteGranted) return false
    if (!api.activity || typeof api.activity.push !== 'function') return false

    try {
      await api.activity.push({
        id: tip.id,
        type: 'tip',
        user: tip.username,
        userName: tip.username.toLowerCase(),
        headline: 'tipped ' + formatMoney(tip.amount, tip.currency),
        message: tip.message || undefined,
        timestamp: tip.timestamp,
        acknowledged: Boolean(options.silent),
        silent: Boolean(options.silent),
        meta: {
          amount: tip.amount,
          currency: tip.currency,
          provider: tip.provider,
          source: 'StreamElements',
          isTest: Boolean(tip.isTest)
        }
      })
      return true
    } catch (err) {
      api.log.warn('Activity feed push failed:', getErrorMessage(err))
      return false
    }
  }

  async function forwardTipToStreamAlerts(tip) {
    if (!api.bus || typeof api.bus.invoke !== 'function') return false
    try {
      const res = await api.bus.invoke('stream-alerts', 'triggerAlert', {
        type: 'custom',
        label: 'Tip',
        user: tip.username,
        headline: tip.username + ' tipped ' + formatMoney(tip.amount, tip.currency) + '!',
        subtext: tip.isTest ? 'Test Tip · StreamElements' : 'StreamElements',
        message: tip.message || '',
        accentColor: '#10b981',
        soundPreset: 'coins',
        ttsEnabled: Boolean(config.alertTtsEnabled && tip.message)
      })
      return Boolean(res && res.ok)
    } catch (err) {
      api.log.warn('Stream Alerts bridge skipped:', getErrorMessage(err))
      return false
    }
  }

  async function handleIncomingTip(tip, options) {
    const opts = options && typeof options === 'object' ? options : {}
    if (!tip || isDuplicateTip(tip)) return false

    tips = [tip, ...tips]
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, MAX_TIPS)

    if (!opts.backfill) {
      sessionTipCount += 1
      const cur = tip.currency || 'USD'
      sessionTotalsByCurrency[cur] = Math.round(((sessionTotalsByCurrency[cur] || 0) + tip.amount) * 100) / 100
      updateBadge()
    }

    emitState()

    await pushTipToActivityFeed(tip, { silent: Boolean(opts.backfill) })

    if (!opts.backfill) {
      try {
        if (api.bus && typeof api.bus.emit === 'function') {
          await api.bus.emit('tip', tip)
        }
      } catch {
        // Optional bus listeners
      }

      if (config.forwardToStreamAlerts && tip.amount >= (Number(config.minAlertAmount) || 0)) {
        if (!tip.isTest || config.includeTestTips) {
          await forwardTipToStreamAlerts(tip)
        }
      }
    }

    return true
  }

  function normalizeCommand(raw) {
    if (!raw || typeof raw !== 'object') return null
    const id = String(raw._id || raw.id || '')
    if (!id) return null
    const cd = raw.cooldown && typeof raw.cooldown === 'object' ? raw.cooldown : {}
    return {
      id,
      command: String(raw.command || '').replace(/^!+/, '').trim(),
      reply: String(raw.reply || ''),
      enabled: raw.enabled !== false,
      accessLevel: Number.isFinite(Number(raw.accessLevel)) ? Number(raw.accessLevel) : 100,
      cooldownGlobal: Math.max(0, Math.floor(Number(cd.global ?? raw.cooldownGlobal ?? 5) || 0)),
      cooldownUser: Math.max(0, Math.floor(Number(cd.user ?? raw.cooldownUser ?? 15) || 0)),
      aliases: Array.isArray(raw.aliases)
        ? raw.aliases.map((a) => String(a || '').replace(/^!+/, '').trim()).filter(Boolean)
        : [],
      cost: Math.max(0, Math.floor(Number(raw.cost) || 0)),
      hidden: Boolean(raw.hidden),
      type: String(raw.type || 'say')
    }
  }

  function normalizeTimer(raw) {
    if (!raw || typeof raw !== 'object') return null
    const id = String(raw._id || raw.id || '')
    if (!id) return null
    const online = raw.online && typeof raw.online === 'object' ? raw.online : {}
    const offline = raw.offline && typeof raw.offline === 'object' ? raw.offline : {}
    return {
      id,
      name: String(raw.name || 'Timer').trim(),
      message: String(raw.message || ''),
      enabled: raw.enabled !== false,
      onlineEnabled: online.enabled !== false,
      onlineInterval: Math.max(1, Math.floor(Number(online.interval ?? raw.onlineInterval ?? 15) || 15)),
      offlineEnabled: Boolean(offline.enabled),
      offlineInterval: Math.max(1, Math.floor(Number(offline.interval ?? raw.offlineInterval ?? 30) || 30)),
      chatLines: Math.max(0, Math.floor(Number(raw.chatLines) || 0))
    }
  }

  function normalizeLeaderboardUser(raw, idx) {
    if (!raw || typeof raw !== 'object') return null
    const username = String(raw.username || '').trim()
    if (!username) return null
    return {
      rank: Number.isFinite(Number(raw.rank)) ? Number(raw.rank) : idx + 1,
      username,
      points: Math.max(0, Math.floor(Number(raw.points) || 0)),
      pointsAlltime: Math.max(0, Math.floor(Number(raw.pointsAlltime) || 0)),
      watchtime: Math.max(0, Math.floor(Number(raw.watchtime) || 0))
    }
  }

  async function fetchChannelAndLoyalty() {
    const me = await seRequest('/channels/me')
    if (!me || !me._id) {
      throw new Error('Could not resolve StreamElements channel from JWT token.')
    }
    channel = {
      id: String(me._id),
      username: String(me.username || me.alias || ''),
      displayName: String(me.displayName || me.username || me.alias || 'StreamElements'),
      avatar: typeof me.avatar === 'string' ? me.avatar : null,
      provider: String(me.provider || 'twitch')
    }

    try {
      const loy = await seRequest('/loyalty/' + encodeURIComponent(channel.id))
      if (loy && loy.loyalty && typeof loy.loyalty === 'object') {
        loyalty = {
          enabled: loy.loyalty.enabled !== false,
          name: String(loy.loyalty.name || 'Points').trim() || 'Points'
        }
      }
    } catch {
      // Optional loyalty settings
    }
  }

  async function fetchTips(backfillToFeed) {
    if (!channel) return
    const data = await seRequest('/tips/' + encodeURIComponent(channel.id) + '?limit=' + BACKFILL_LIMIT + '&offset=0')
    const list = Array.isArray(data) ? data : (data && Array.isArray(data.docs) ? data.docs : [])
    const normalized = list.map(normalizeTipFromRest).filter(Boolean)
    // Sort oldest->newest when processing backfill so deduplication and ordering stay clean
    normalized.sort((a, b) => a.timestamp - b.timestamp)
    for (const tip of normalized) {
      if (isDuplicateTip(tip)) continue
      tips.push(tip)
      if (backfillToFeed && config.backfillTips) {
        await pushTipToActivityFeed(tip, { silent: true })
      }
    }
    tips = tips.sort((a, b) => b.timestamp - a.timestamp).slice(0, MAX_TIPS)
    loadedSections.tips = true
    emitState()
  }

  async function fetchCommands() {
    if (!channel) return
    const data = await seRequest('/bot/commands/' + encodeURIComponent(channel.id))
    const list = Array.isArray(data) ? data : []
    commands = list
      .map(normalizeCommand)
      .filter(Boolean)
      .sort((a, b) => a.command.localeCompare(b.command))
    loadedSections.commands = true
    emitState()
  }

  async function fetchTimers() {
    if (!channel) return
    const data = await seRequest('/bot/timers/' + encodeURIComponent(channel.id))
    const list = Array.isArray(data) ? data : []
    timers = list
      .map(normalizeTimer)
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name))
    loadedSections.timers = true
    emitState()
  }

  async function fetchLeaderboard() {
    if (!channel) return
    const data = await seRequest('/points/' + encodeURIComponent(channel.id) + '/top?limit=25&offset=0')
    const list = Array.isArray(data) ? data : (data && Array.isArray(data.users) ? data.users : [])
    leaderboard = list.map(normalizeLeaderboardUser).filter(Boolean)
    loadedSections.points = true
    emitState()
  }

  function clearWsTimers() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (pingTimer) {
      clearInterval(pingTimer)
      pingTimer = null
    }
    if (subscribeFallbackTimer) {
      clearTimeout(subscribeFallbackTimer)
      subscribeFallbackTimer = null
    }
  }

  async function disconnectWs() {
    clearWsTimers()
    wsConnecting = false
    wsSubscribed = false
    const id = wsId
    wsId = null
    if (id && api.ws && typeof api.ws.close === 'function') {
      try {
        await api.ws.close(id)
      } catch {
        // Ignore close errors
      }
    }
  }

  async function sendAstroSubscriptions(socketId) {
    if (!socketId || socketId !== wsId || wsSubscribed || !channel) return
    const jwt = await api.secrets.get('jwtToken')
    if (!jwt || socketId !== wsId) return
    wsSubscribed = true
    const topics = ['channel.tips', 'channel.activities']
    for (const topic of topics) {
      await api.ws.send(
        socketId,
        JSON.stringify({
          type: 'subscribe',
          nonce: randomId('sub'),
          data: {
            topic,
            room: channel.id,
            token: jwt,
            token_type: 'jwt'
          }
        })
      )
    }
  }

  function scheduleReconnect() {
    if (!hasToken || !channel || reconnectTimer) return
    wsAttempt += 1
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * Math.pow(1.8, Math.min(wsAttempt - 1, 5)))
    connectionStatus = 'reconnecting'
    emitState()
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (hasToken && channel) {
        void openAstroSocket()
      }
    }, Math.round(delay))
  }

  async function openAstroSocket() {
    if (!hasToken || !channel || wsConnecting) return
    await disconnectWs()
    wsConnecting = true
    connectionStatus = wsAttempt > 0 ? 'reconnecting' : 'connecting'
    emitState()

    try {
      const url = wsReconnectToken
        ? ASTRO_WS_URL + '?reconnect_token=' + encodeURIComponent(wsReconnectToken)
        : ASTRO_WS_URL
      const id = await api.ws.connect(url)
      wsId = id
      wsConnecting = false
    } catch (err) {
      wsConnecting = false
      lastError = 'WebSocket connection failed: ' + getErrorMessage(err)
      api.log.warn(lastError)
      scheduleReconnect()
    }
  }

  async function connectAll(isStartup) {
    const seq = ++connectSeq
    await disconnectWs()
    lastError = null
    hasToken = await api.secrets.has('jwtToken')
    if (seq !== connectSeq) return

    if (!hasToken) {
      channel = null
      connectionStatus = 'disconnected'
      updateBadge()
      emitState()
      return
    }

    connectionStatus = 'connecting'
    emitState()

    try {
      await fetchChannelAndLoyalty()
      if (seq !== connectSeq) return
      wsAttempt = 0
      emitState()
      await Promise.allSettled([
        fetchTips(Boolean(isStartup)),
        fetchCommands(),
        fetchTimers(),
        fetchLeaderboard()
      ])
      if (seq !== connectSeq) return
      await openAstroSocket()
    } catch (err) {
      if (seq !== connectSeq) return
      connectionStatus = 'error'
      lastError = getErrorMessage(err)
      api.log.error('StreamElements connect failed:', lastError)
      updateBadge()
      emitState()
    }
  }

  function bindWsEvents() {
    if (!api.ws || typeof api.ws.onEvent !== 'function') return
    api.ws.onEvent((evt) => {
      if (!evt || evt.socketId !== wsId) return

      if (evt.type === 'open') {
        wsAttempt = 0
        lastError = null
        connectionStatus = 'connected'
        updateBadge()
        emitState()

        if (pingTimer) clearInterval(pingTimer)
        pingTimer = setInterval(() => {
          if (wsId && api.ws && typeof api.ws.send === 'function') {
            api.ws.send(wsId, JSON.stringify({ type: 'ping' })).catch(() => {})
          }
        }, PING_INTERVAL_MS)

        if (subscribeFallbackTimer) clearTimeout(subscribeFallbackTimer)
        subscribeFallbackTimer = setTimeout(() => {
          subscribeFallbackTimer = null
          sendAstroSubscriptions(evt.socketId).catch((err) => {
            api.log.warn('Astro subscribe failed:', getErrorMessage(err))
          })
        }, 1200)
        return
      }

      if (evt.type === 'message' && typeof evt.data === 'string') {
        let msg
        try {
          msg = JSON.parse(evt.data)
        } catch {
          return
        }
        if (!msg || typeof msg !== 'object') return

        if (msg.type === 'ping') {
          api.ws.send(evt.socketId, JSON.stringify({ type: 'pong' })).catch(() => {})
          return
        }

        if (msg.type === 'welcome') {
          if (subscribeFallbackTimer) {
            clearTimeout(subscribeFallbackTimer)
            subscribeFallbackTimer = null
          }
          if (msg.data && typeof msg.data.reconnect_token === 'string') {
            wsReconnectToken = msg.data.reconnect_token
          }
          sendAstroSubscriptions(evt.socketId).catch((err) => {
            api.log.warn('Astro subscribe failed:', getErrorMessage(err))
          })
          return
        }

        if (msg.type === 'response' && msg.error) {
          api.log.warn('StreamElements Astro subscribe warning:', String(msg.error))
          return
        }

        if (msg.type === 'message') {
          const tip = normalizeTipFromAstro(msg)
          if (tip) {
            handleIncomingTip(tip, { backfill: false }).catch((err) => {
              api.log.error('Failed handling live tip:', getErrorMessage(err))
            })
          }
        }
        return
      }

      if (evt.type === 'error') {
        lastError = evt.error ? String(evt.error) : 'WebSocket error'
        api.log.warn('StreamElements WebSocket error:', lastError)
        return
      }

      if (evt.type === 'close') {
        clearWsTimers()
        wsId = null
        wsSubscribed = false
        if (hasToken && channel) {
          scheduleReconnect()
        } else {
          connectionStatus = 'disconnected'
          emitState()
        }
      }
    })
  }

  async function init() {
    try {
      const saved = await api.storage.get(STORAGE_KEY)
      if (saved && typeof saved === 'object') {
        config = { ...DEFAULT_CONFIG, ...sanitizeConfigPatch(saved) }
      }
    } catch (err) {
      api.log.warn('Could not load saved config:', getErrorMessage(err))
    }

    try {
      const info = await api.getInfo()
      const perms = Array.isArray(info && info.permissions) ? info.permissions : []
      activityWriteGranted = perms.includes('activity:write')
      activityWriteSupported = Boolean(api.activity && typeof api.activity.push === 'function')
    } catch {
      activityWriteSupported = Boolean(api.activity && typeof api.activity.push === 'function')
    }

    bindWsEvents()

    if (api.settings && typeof api.settings.onChange === 'function') {
      api.settings.onChange(() => {
        void connectAll(false)
      })
    }

    try {
      if (api.bus && typeof api.bus.expose === 'function') {
        await api.bus.expose(
          'sendBotMessage',
          async (payload) => {
            await ready
            const msg = payload && typeof payload === 'object' ? String(payload.message || '').trim() : String(payload || '').trim()
            if (!msg) throw new Error('Message is required.')
            if (!channel) throw new Error('StreamElements is not connected.')
            await seRequest('/bot/' + encodeURIComponent(channel.id) + '/say', {
              method: 'POST',
              body: { message: msg.slice(0, 450) }
            })
            return { ok: true }
          },
          'Send a chat message through the StreamElements bot'
        )

        await api.bus.expose(
          'adjustPoints',
          async (payload) => {
            await ready
            const p = payload && typeof payload === 'object' ? payload : {}
            const username = String(p.username || '').trim().replace(/^@/, '').toLowerCase()
            const delta = Math.round(Number(p.delta))
            if (!username) throw new Error('Username is required.')
            if (!Number.isFinite(delta) || delta === 0) throw new Error('Non-zero delta is required.')
            if (!channel) throw new Error('StreamElements is not connected.')
            const res = await seRequest(
              '/points/' + encodeURIComponent(channel.id) + '/' + encodeURIComponent(username) + '/' + delta,
              { method: 'PUT' }
            )
            return res
          },
          'Add or remove StreamElements loyalty points for a viewer'
        )
      }
    } catch (err) {
      api.log.warn('Could not expose bus actions:', getErrorMessage(err))
    }

    try {
      if (api.ui && typeof api.ui.registerPaletteCommand === 'function') {
        await api.ui.registerPaletteCommand(
          {
            id: 'test-tip',
            label: 'StreamElements: Send Test Tip',
            description: 'Trigger a sample donation to verify Activity Feed and alerts',
            keywords: 'streamelements tip donation test'
          },
          async () => {
            await ready
            await triggerTestTip({})
          }
        )

        await api.ui.registerPaletteCommand(
          {
            id: 'refresh',
            label: 'StreamElements: Refresh Data',
            description: 'Reload tips, commands, timers, and loyalty leaderboard',
            keywords: 'streamelements refresh reload sync'
          },
          async () => {
            await ready
            await connectAll(false)
          }
        )
      }
    } catch (err) {
      api.log.warn('Could not register palette commands:', getErrorMessage(err))
    }

    await connectAll(true)
  }

  async function triggerTestTip(input) {
    const p = input && typeof input === 'object' ? input : {}
    const username = String(p.username || 'Starlight_Kai').trim().slice(0, 60) || 'Starlight_Kai'
    const amountRaw = Number(p.amount)
    const amount = Number.isFinite(amountRaw) && amountRaw > 0 ? Math.round(amountRaw * 100) / 100 : 10
    const currency = String(p.currency || 'USD').trim().toUpperCase().slice(0, 8) || 'USD'
    const message = typeof p.message === 'string' && p.message.trim()
      ? p.message.trim().slice(0, 500)
      : 'Love the stream — keep it up!'

    const tip = {
      id: randomId('test_tip'),
      username,
      amount,
      currency,
      message,
      provider: 'test',
      status: 'approved',
      timestamp: Date.now(),
      isTest: true
    }
    await handleIncomingTip(tip, { backfill: false })
    return tip
  }

  const ready = init().catch((err) => {
    api.log.error('StreamElements init failed:', getErrorMessage(err))
  })

  function handle(name, fn) {
    api.ipc.handle(name, async (payload) => {
      await ready
      return fn(payload && typeof payload === 'object' ? payload : {})
    })
  }

  function requireChannel() {
    if (!hasToken || !channel) {
      throw new Error('Connect your StreamElements JWT token in Settings first.')
    }
    return channel
  }

  handle('getState', async () => buildState())

  handle('updateConfig', async (patch) => {
    config = { ...config, ...sanitizeConfigPatch(patch) }
    await persistConfig()
    emitState()
    return buildState()
  })

  handle('reconnect', async () => {
    await connectAll(false)
    return buildState()
  })

  handle('refreshSection', async ({ section }) => {
    requireChannel()
    const target = String(section || 'all')
    if (target === 'tips' || target === 'all') await fetchTips(false)
    if (target === 'commands' || target === 'all') await fetchCommands()
    if (target === 'timers' || target === 'all') await fetchTimers()
    if (target === 'points' || target === 'all') await fetchLeaderboard()
    return buildState()
  })

  handle('simulateTip', async (payload) => {
    await triggerTestTip(payload)
    return buildState()
  })

  handle('replayTipToAlerts', async ({ tipId }) => {
    const tip = tips.find((t) => t.id === String(tipId || ''))
    if (!tip) throw new Error('Tip not found.')
    const ok = await forwardTipToStreamAlerts(tip)
    if (!ok) {
      throw new Error('Stream Alerts & Goals plugin is not running or did not accept the alert.')
    }
    return { ok: true }
  })

  handle('botSay', async ({ message }) => {
    const ch = requireChannel()
    const clean = String(message || '').trim().slice(0, 450)
    if (!clean) throw new Error('Enter a message to send.')
    await seRequest('/bot/' + encodeURIComponent(ch.id) + '/say', {
      method: 'POST',
      body: { message: clean }
    })
    return { ok: true }
  })

  handle('saveCommand', async (payload) => {
    const ch = requireChannel()
    const cmdName = String(payload.command || '').replace(/^!+/, '').trim().toLowerCase()
    const reply = String(payload.reply || '').trim()
    if (!cmdName) throw new Error('Command trigger is required.')
    if (!reply) throw new Error('Command reply is required.')
    const aliases = Array.isArray(payload.aliases)
      ? payload.aliases.map((a) => String(a || '').trim().replace(/^!+/, '').toLowerCase()).filter(Boolean)
      : String(payload.aliases || '')
          .split(',')
          .map((a) => a.trim().replace(/^!+/, '').toLowerCase())
          .filter(Boolean)

    const cdGlobalRaw = Number(payload.cooldownGlobal)
    const cdUserRaw = Number(payload.cooldownUser)
    const body = {
      command: cmdName,
      reply,
      enabled: payload.enabled !== false,
      accessLevel: Number.isFinite(Number(payload.accessLevel)) ? Number(payload.accessLevel) : 100,
      cooldown: {
        global: payload.cooldownGlobal !== '' && payload.cooldownGlobal != null && Number.isFinite(cdGlobalRaw)
          ? Math.max(0, Math.floor(cdGlobalRaw))
          : 5,
        user: payload.cooldownUser !== '' && payload.cooldownUser != null && Number.isFinite(cdUserRaw)
          ? Math.max(0, Math.floor(cdUserRaw))
          : 15
      },
      aliases,
      cost: Math.max(0, Math.floor(Number(payload.cost) || 0)),
      type: 'say'
    }

    const id = typeof payload.id === 'string' && payload.id.trim() ? payload.id.trim() : null
    if (id) {
      await seRequest('/bot/commands/' + encodeURIComponent(ch.id) + '/' + encodeURIComponent(id), {
        method: 'PUT',
        body
      })
    } else {
      await seRequest('/bot/commands/' + encodeURIComponent(ch.id), {
        method: 'POST',
        body
      })
    }
    await fetchCommands()
    return buildState()
  })

  handle('toggleCommand', async ({ id, enabled }) => {
    const ch = requireChannel()
    const existing = commands.find((c) => c.id === String(id || ''))
    if (!existing) throw new Error('Command not found.')
    await seRequest('/bot/commands/' + encodeURIComponent(ch.id) + '/' + encodeURIComponent(existing.id), {
      method: 'PUT',
      body: {
        command: existing.command,
        reply: existing.reply,
        enabled: Boolean(enabled),
        accessLevel: existing.accessLevel,
        cooldown: { global: existing.cooldownGlobal, user: existing.cooldownUser },
        aliases: existing.aliases,
        cost: existing.cost,
        type: existing.type || 'say'
      }
    })
    await fetchCommands()
    return buildState()
  })

  handle('deleteCommand', async ({ id }) => {
    const ch = requireChannel()
    const cleanId = String(id || '').trim()
    if (!cleanId) throw new Error('Command ID is required.')
    await seRequest('/bot/commands/' + encodeURIComponent(ch.id) + '/' + encodeURIComponent(cleanId), {
      method: 'DELETE'
    })
    await fetchCommands()
    return buildState()
  })

  handle('saveTimer', async (payload) => {
    const ch = requireChannel()
    const name = String(payload.name || '').trim()
    const message = String(payload.message || '').trim()
    if (!name) throw new Error('Timer name is required.')
    if (!message) throw new Error('Timer message is required.')
    const onlineInterval = Math.max(1, Math.min(1440, Math.floor(Number(payload.onlineInterval) || 15)))
    const offlineInterval = Math.max(1, Math.min(1440, Math.floor(Number(payload.offlineInterval) || 30)))
    const chatLines = Math.max(0, Math.min(1000, Math.floor(Number(payload.chatLines) || 0)))

    const body = {
      name,
      message,
      enabled: payload.enabled !== false,
      online: { enabled: payload.onlineEnabled !== false, interval: onlineInterval },
      offline: { enabled: Boolean(payload.offlineEnabled), interval: offlineInterval },
      chatLines
    }

    const id = typeof payload.id === 'string' && payload.id.trim() ? payload.id.trim() : null
    if (id) {
      await seRequest('/bot/timers/' + encodeURIComponent(ch.id) + '/' + encodeURIComponent(id), {
        method: 'PUT',
        body
      })
    } else {
      await seRequest('/bot/timers/' + encodeURIComponent(ch.id), {
        method: 'POST',
        body
      })
    }
    await fetchTimers()
    return buildState()
  })

  handle('toggleTimer', async ({ id, enabled }) => {
    const ch = requireChannel()
    const existing = timers.find((t) => t.id === String(id || ''))
    if (!existing) throw new Error('Timer not found.')
    await seRequest('/bot/timers/' + encodeURIComponent(ch.id) + '/' + encodeURIComponent(existing.id), {
      method: 'PUT',
      body: {
        name: existing.name,
        message: existing.message,
        enabled: Boolean(enabled),
        online: { enabled: existing.onlineEnabled, interval: existing.onlineInterval },
        offline: { enabled: existing.offlineEnabled, interval: existing.offlineInterval },
        chatLines: existing.chatLines
      }
    })
    await fetchTimers()
    return buildState()
  })

  handle('deleteTimer', async ({ id }) => {
    const ch = requireChannel()
    const cleanId = String(id || '').trim()
    if (!cleanId) throw new Error('Timer ID is required.')
    await seRequest('/bot/timers/' + encodeURIComponent(ch.id) + '/' + encodeURIComponent(cleanId), {
      method: 'DELETE'
    })
    await fetchTimers()
    return buildState()
  })

  handle('lookupUserPoints', async ({ username }) => {
    const ch = requireChannel()
    const clean = String(username || '').trim().replace(/^@/, '').toLowerCase()
    if (!clean) throw new Error('Enter a username.')
    const data = await seRequest('/points/' + encodeURIComponent(ch.id) + '/' + encodeURIComponent(clean))
    return {
      username: String((data && data.username) || clean),
      points: Math.max(0, Math.floor(Number(data && data.points) || 0)),
      pointsAlltime: Math.max(0, Math.floor(Number(data && data.pointsAlltime) || 0)),
      rank: Number.isFinite(Number(data && data.rank)) ? Number(data.rank) : null,
      watchtime: Math.max(0, Math.floor(Number(data && data.watchtime) || 0))
    }
  })

  handle('adjustUserPoints', async ({ username, delta }) => {
    const ch = requireChannel()
    const clean = String(username || '').trim().replace(/^@/, '').toLowerCase()
    const step = Math.round(Number(delta))
    if (!clean) throw new Error('Enter a username.')
    if (!Number.isFinite(step) || step === 0) throw new Error('Amount must be non-zero.')
    const res = await seRequest(
      '/points/' + encodeURIComponent(ch.id) + '/' + encodeURIComponent(clean) + '/' + step,
      { method: 'PUT' }
    )
    await fetchLeaderboard().catch(() => {})
    return {
      user: {
        username: String((res && res.username) || clean),
        points: Math.max(0, Math.floor(Number((res && (res.newAmount ?? res.points)) ?? 0))),
        delta: step
      },
      state: buildState()
    }
  })

  await ready
})()
