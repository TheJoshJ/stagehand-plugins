/// <reference path="../../sdk/stagehand-plugin.d.ts" />
(async function () {
  const api = window.stagehandPlugin

  const PLUGIN_ID = 'chat-commands'
  const PLUGIN_NAME = 'Chat Commands'
  const STORAGE_COMMANDS_KEY = 'commands'
  const STORAGE_INITIALIZED_KEY = 'initialized'
  const MAX_RESPONSE_LENGTH = 450
  const TWITCH_CHAT_LIMIT = 500
  const MAX_ALIASES = 8
  const STREAM_INFO_TTL_MS = 10000
  const PERSIST_DEBOUNCE_MS = 600
  const TRIGGER_RE = /^![a-z0-9_-]{1,32}$/
  const VALID_ROLES = ['everyone', 'subscriber', 'vip', 'moderator', 'broadcaster']
  const TEMPLATE_TOKEN_RE = /\{(user|target|args|rawargs|channel|game|title|viewers|uptime|count)\}/gi

  const VARIABLES = [
    { token: '{user}', label: 'Chatter name', example: 'TheJoshJ' },
    { token: '{channel}', label: 'Channel name', example: 'TheRSGuy' },
    { token: '{target}', label: 'First @target', example: 'Alex' },
    { token: '{args}', label: 'Everything after trigger', example: 'hello world' },
    { token: '{count}', label: 'Times used', example: '42' },
    { token: '{game}', label: 'Current category', example: 'RuneScape' },
    { token: '{title}', label: 'Stream title', example: 'HCIM Bossing' },
    { token: '{viewers}', label: 'Viewer count', example: '128' },
    { token: '{uptime}', label: 'Stream uptime', example: '2h 14m' }
  ]

  let customCommands = []
  let registryCommands = []
  let hasRegistrySnapshot = false
  let settings = { defaultCooldown: 5, replyToMessage: false }
  let cachedStreamInfo = null
  let cachedStreamInfoAt = 0
  let lastKnownChannel = ''
  let persistTimer = null
  let persistChain = Promise.resolve()

  function getErrorMessage(err) {
    if (err instanceof Error && err.message) return err.message
    return String(err || 'Unknown error')
  }

  function generateId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
    return 'cmd_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10)
  }

  function getDefaultCooldown() {
    const val = Number(settings.defaultCooldown)
    return Number.isFinite(val) && val >= 0 ? Math.floor(val) : 5
  }

  function normalizeTrigger(raw) {
    if (typeof raw !== 'string') {
      throw new Error('Command trigger must be a string.')
    }
    const trimmed = raw.trim().toLowerCase()
    if (!trimmed || trimmed === '!') {
      throw new Error('Command trigger cannot be empty.')
    }
    const normalized = trimmed.startsWith('!') ? trimmed : '!' + trimmed
    if (!TRIGGER_RE.test(normalized)) {
      throw new Error(
        'Invalid command trigger "' +
          raw +
          '". Use 1-32 letters, numbers, hyphens, or underscores (e.g. !lurk).'
      )
    }
    return normalized
  }

  function normalizeAliases(raw, primaryTrigger) {
    if (raw === undefined || raw === null || raw === '') return []
    let items
    if (Array.isArray(raw)) {
      items = raw
    } else if (typeof raw === 'string') {
      items = raw.split(/[\s,]+/)
    } else {
      throw new Error('Aliases must be an array or comma-separated string.')
    }

    const seen = new Set([primaryTrigger])
    const out = []
    for (const item of items) {
      const str = String(item == null ? '' : item).trim()
      if (!str) continue
      const normalized = normalizeTrigger(str)
      if (seen.has(normalized)) continue
      seen.add(normalized)
      out.push(normalized)
    }
    if (out.length > MAX_ALIASES) {
      throw new Error('A command can have at most ' + MAX_ALIASES + ' aliases.')
    }
    return out
  }

  function normalizeResponse(raw) {
    if (typeof raw !== 'string') {
      throw new Error('Command response cannot be empty.')
    }
    const trimmed = raw.trim()
    if (!trimmed) {
      throw new Error('Command response cannot be empty.')
    }
    if (trimmed.length > MAX_RESPONSE_LENGTH) {
      throw new Error(
        'Command response must be ' + MAX_RESPONSE_LENGTH + ' characters or fewer.'
      )
    }
    return trimmed
  }

  function normalizeRole(raw) {
    if (raw === undefined || raw === null || raw === '') return 'everyone'
    const role = String(raw).trim().toLowerCase()
    if (VALID_ROLES.indexOf(role) === -1) {
      throw new Error('Invalid minimum role "' + raw + '".')
    }
    return role
  }

  function normalizeCooldown(raw, fallback) {
    if (raw === undefined || raw === null || raw === '') return fallback
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0) return 0
    return Math.floor(n)
  }

  function normalizeDescription(raw) {
    if (typeof raw !== 'string') return ''
    return raw.trim().slice(0, 200)
  }

  function sanitizeStoredCommand(raw) {
    if (!raw || typeof raw !== 'object') return null
    let trigger
    try {
      trigger = normalizeTrigger(raw.trigger)
    } catch {
      return null
    }
    let response
    try {
      response = normalizeResponse(raw.response)
    } catch {
      return null
    }
    let aliases = []
    try {
      aliases = normalizeAliases(raw.aliases, trigger)
    } catch {
      aliases = []
    }
    let minRole = 'everyone'
    try {
      minRole = normalizeRole(raw.minRole)
    } catch {
      minRole = 'everyone'
    }
    return {
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateId(),
      trigger,
      aliases,
      response,
      description: normalizeDescription(raw.description),
      minRole,
      cooldownSec: normalizeCooldown(raw.cooldownSec, getDefaultCooldown()),
      userCooldownSec: normalizeCooldown(raw.userCooldownSec, 0),
      enabled: raw.enabled !== false,
      counter: Number.isSafeInteger(raw.counter) ? raw.counter : null,
      usageCount:
        typeof raw.usageCount === 'number' && Number.isFinite(raw.usageCount) && raw.usageCount >= 0
          ? Math.floor(raw.usageCount)
          : 0,
      lastUsedAt:
        typeof raw.lastUsedAt === 'number' && Number.isFinite(raw.lastUsedAt)
          ? raw.lastUsedAt
          : null,
      createdAt:
        typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
          ? raw.createdAt
          : Date.now()
    }
  }

  function cloneCustomCommand(cmd) {
    return {
      id: cmd.id,
      trigger: cmd.trigger,
      aliases: cmd.aliases.slice(),
      response: cmd.response,
      description: cmd.description,
      minRole: cmd.minRole,
      cooldownSec: cmd.cooldownSec,
      userCooldownSec: cmd.userCooldownSec,
      enabled: cmd.enabled,
      counter: cmd.counter,
      usageCount: cmd.usageCount,
      lastUsedAt: cmd.lastUsedAt,
      createdAt: cmd.createdAt
    }
  }

  function checkLocalCollision(trigger, aliases, ignoreId) {
    const wanted = [trigger].concat(aliases)
    for (const existing of customCommands) {
      if (ignoreId && existing.id === ignoreId) continue
      if (wanted.indexOf(existing.trigger) !== -1) {
        throw new Error('Command "' + existing.trigger + '" already exists.')
      }
      for (const existingAlias of existing.aliases) {
        if (wanted.indexOf(existingAlias) !== -1) {
          throw new Error(
            'Trigger "' + existingAlias + '" is already used as an alias on ' + existing.trigger + '.'
          )
        }
      }
    }
  }

  function enqueuePersist() {
    const snapshot = customCommands.map(cloneCustomCommand)
    persistChain = persistChain
      .then(() => api.storage.set(STORAGE_COMMANDS_KEY, snapshot))
      .catch((err) => {
        api.log.error('Failed to persist commands:', getErrorMessage(err))
      })
    return persistChain
  }

  function schedulePersist() {
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = setTimeout(() => {
      persistTimer = null
      enqueuePersist()
    }, PERSIST_DEBOUNCE_MS)
  }

  async function persistCommandsNow() {
    if (persistTimer) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
    await enqueuePersist()
  }

  async function getStreamInfo(force) {
    const now = Date.now()
    if (!force && cachedStreamInfo && now - cachedStreamInfoAt < STREAM_INFO_TTL_MS) {
      return cachedStreamInfo
    }
    try {
      if (api.twitch && typeof api.twitch.getStreamInfo === 'function') {
        const info = await api.twitch.getStreamInfo()
        if (info && typeof info === 'object') {
          cachedStreamInfo = info
          cachedStreamInfoAt = Date.now()
          const maybeChannel =
            info.channelDisplayName ||
            info.channelName ||
            info.broadcasterDisplayName ||
            info.broadcasterName ||
            ''
          if (maybeChannel) lastKnownChannel = String(maybeChannel)
          return cachedStreamInfo
        }
      }
    } catch (err) {
      api.log.warn('Unable to fetch stream info:', getErrorMessage(err))
    }
    return cachedStreamInfo
  }

  function formatUptime(streamInfo) {
    if (!streamInfo || !streamInfo.isLive || !streamInfo.startedAt) {
      return 'offline'
    }
    const startedMs = Date.parse(streamInfo.startedAt)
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

  function renderResponse(template, ctx) {
    const invocation = (ctx && ctx.invocation) || {}
    const msg = invocation.message || {}
    const streamInfo = (ctx && ctx.streamInfo) || null
    const cmd = (ctx && ctx.cmd) || {}

    const user = msg.userDisplayName || msg.userName || 'viewer'
    const target = invocation.target || msg.userDisplayName || msg.userName || 'someone'
    const rawArgs = typeof invocation.rawArgs === 'string' ? invocation.rawArgs : ''
    const channel =
      (streamInfo &&
        (streamInfo.channelDisplayName ||
          streamInfo.channelName ||
          streamInfo.broadcasterDisplayName ||
          streamInfo.broadcasterName ||
          streamInfo.userDisplayName ||
          streamInfo.userName)) ||
      lastKnownChannel ||
      'Stream'
    const game = (streamInfo && streamInfo.categoryName) || 'Just Chatting'
    const title = (streamInfo && streamInfo.title) || ''
    const viewers = String(
      streamInfo && streamInfo.viewerCount !== undefined && streamInfo.viewerCount !== null
        ? streamInfo.viewerCount
        : 0
    )
    const uptime = formatUptime(streamInfo)
    const count = String(cmd.counter ?? (
      cmd && cmd.usageCount !== undefined && cmd.usageCount !== null ? cmd.usageCount : 0
    ))

    const values = {
      user: String(user),
      target: String(target),
      args: rawArgs,
      rawargs: rawArgs,
      channel: String(channel),
      game: String(game),
      title: String(title),
      viewers,
      uptime,
      count
    }

    const replaced = String(template == null ? '' : template).replace(
      TEMPLATE_TOKEN_RE,
      function (_match, key) {
        const lower = String(key).toLowerCase()
        return Object.prototype.hasOwnProperty.call(values, lower) ? values[lower] : _match
      }
    )

    return clampChatMessage(replaced)
  }

  function toSyntheticAllEntry(cmd) {
    return {
      trigger: cmd.trigger,
      aliases: cmd.aliases.slice(),
      description: cmd.description,
      minRole: cmd.minRole,
      cooldownSec: cmd.cooldownSec,
      userCooldownSec: cmd.userCooldownSec,
      broadcasterBypassCooldown: true,
      enabled: cmd.enabled,
      pluginId: PLUGIN_ID,
      pluginName: PLUGIN_NAME,
      usageCount: cmd.usageCount,
      lastUsedAt: cmd.lastUsedAt,
      customId: cmd.id,
      response: cmd.response
    }
  }

  function buildState() {
    const customList = customCommands.map(cloneCustomCommand)
    const customByTrigger = new Map()
    for (const cmd of customCommands) {
      customByTrigger.set(cmd.trigger, cmd)
    }

    const all = []
    const seenCustomTriggers = new Set()

    if (hasRegistrySnapshot && Array.isArray(registryCommands)) {
      for (const reg of registryCommands) {
        if (!reg || typeof reg !== 'object') continue
        const local = reg.pluginId === PLUGIN_ID ? customByTrigger.get(reg.trigger) : null
        if (local) {
          seenCustomTriggers.add(local.trigger)
          all.push({
            trigger: local.trigger,
            aliases: local.aliases.slice(),
            description: local.description,
            ...(reg.usage ? { usage: reg.usage } : {}),
            minRole: local.minRole,
            cooldownSec: local.cooldownSec,
            userCooldownSec: local.userCooldownSec,
            broadcasterBypassCooldown: reg.broadcasterBypassCooldown !== false,
            enabled: local.enabled,
            pluginId: PLUGIN_ID,
            pluginName: reg.pluginName || PLUGIN_NAME,
            usageCount: local.usageCount,
            lastUsedAt: local.lastUsedAt,
            customId: local.id,
            response: local.response
          })
        } else {
          all.push({
            trigger: reg.trigger,
            aliases: Array.isArray(reg.aliases) ? reg.aliases.slice() : [],
            description: typeof reg.description === 'string' ? reg.description : '',
            ...(reg.usage ? { usage: reg.usage } : {}),
            minRole: reg.minRole || 'everyone',
            cooldownSec: Number(reg.cooldownSec) || 0,
            userCooldownSec: Number(reg.userCooldownSec) || 0,
            broadcasterBypassCooldown: reg.broadcasterBypassCooldown !== false,
            enabled: reg.enabled !== false,
            pluginId: reg.pluginId || 'unknown',
            pluginName: reg.pluginName || reg.pluginId || 'Plugin',
            usageCount: Number(reg.usageCount) || 0,
            lastUsedAt: reg.lastUsedAt ?? null
          })
        }
      }
    }

    for (const cmd of customCommands) {
      if (!seenCustomTriggers.has(cmd.trigger)) {
        all.push(toSyntheticAllEntry(cmd))
      }
    }

    all.sort((a, b) => a.trigger.localeCompare(b.trigger))

    return {
      custom: customList,
      all,
      defaultCooldown: getDefaultCooldown(),
      variables: VARIABLES.slice()
    }
  }

  function pushState() {
    api.ipc.emit('state', buildState())
  }

  async function refreshRegistryList() {
    if (!api.commands || typeof api.commands.list !== 'function') return
    try {
      const list = await api.commands.list()
      if (Array.isArray(list)) {
        registryCommands = list
        hasRegistrySnapshot = true
      }
    } catch (err) {
      api.log.warn('Failed to list registered commands:', getErrorMessage(err))
    }
  }

  async function executeCustomCommand(cmdId, invocation, options) {
    const cmd = customCommands.find((c) => c.id === cmdId)
    if (!cmd) return null

    if (invocation && invocation.message && invocation.message.isBroadcaster) {
      const name = invocation.message.userDisplayName || invocation.message.userName
      if (name) lastKnownChannel = String(name)
    }

    cmd.usageCount = (Number(cmd.usageCount) || 0) + 1
    cmd.lastUsedAt = Date.now()
    schedulePersist()

    const streamInfo = await getStreamInfo(false)
    const rendered = renderResponse(cmd.response, { invocation, streamInfo, cmd })

    const shouldSend = !options || options.sendToChat !== false
    if (shouldSend && rendered) {
      const replyId =
        settings.replyToMessage && invocation && invocation.message && invocation.message.id
          ? invocation.message.id
          : undefined
      try {
        const res = await api.twitch.sendChat(rendered, replyId)
        if (res && res.ok === false) {
          api.log.warn('Failed to send response for ' + cmd.trigger + ':', res.error || 'unknown error')
        }
      } catch (err) {
        api.log.warn('Failed to send response for ' + cmd.trigger + ':', getErrorMessage(err))
      }
    }

    try {
      if (api.bus && typeof api.bus.emit === 'function') {
        await api.bus.emit('command-used', {
          trigger: cmd.trigger,
          user: (invocation && invocation.message && invocation.message.userName) || '',
          count: cmd.usageCount
        })
      }
    } catch {
      // Cross-plugin bus unavailable or permission not granted
    }

    pushState()
    return { trigger: cmd.trigger, response: rendered, usageCount: cmd.usageCount }
  }

  async function registerCustomCommand(cmd) {
    if (!api.commands || typeof api.commands.register !== 'function') {
      return null
    }
    return api.commands.register(
      {
        trigger: cmd.trigger,
        aliases: cmd.aliases,
        description: cmd.description,
        minRole: cmd.minRole,
        cooldownSec: cmd.cooldownSec,
        userCooldownSec: cmd.userCooldownSec,
        enabled: cmd.enabled
      },
      (invocation) => executeCustomCommand(cmd.id, invocation)
    )
  }

  async function unregisterCustomCommand(trigger) {
    if (!api.commands || typeof api.commands.unregister !== 'function') {
      return false
    }
    try {
      return await api.commands.unregister(trigger)
    } catch (err) {
      api.log.warn('Failed to unregister ' + trigger + ':', getErrorMessage(err))
      return false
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

  async function initialize() {
    try {
      const loadedSettings = await api.settings.getAll()
      if (loadedSettings && typeof loadedSettings === 'object') {
        settings = loadedSettings
      }
    } catch (err) {
      api.log.warn('Failed to load settings:', getErrorMessage(err))
    }

    try {
      const initialized = await api.storage.get(STORAGE_INITIALIZED_KEY)
      const stored = await api.storage.get(STORAGE_COMMANDS_KEY)
      if (!initialized) {
        if (Array.isArray(stored) && stored.length > 0) {
          customCommands = stored.map(sanitizeStoredCommand).filter(Boolean)
        } else {
          const now = Date.now()
          customCommands = [
            {
              id: generateId(),
              trigger: '!lurk',
              aliases: [],
              response: 'Thanks for the lurk, {user}!',
              description: 'Thank a viewer for lurking',
              minRole: 'everyone',
              cooldownSec: 10,
              userCooldownSec: 0,
              enabled: true,
              usageCount: 0,
              lastUsedAt: null,
              createdAt: now
            },
            {
              id: generateId(),
              trigger: '!uptime',
              aliases: [],
              response: '{channel} has been live for {uptime} playing {game}.',
              description: 'Show how long the stream has been live',
              minRole: 'everyone',
              cooldownSec: 10,
              userCooldownSec: 0,
              enabled: true,
              usageCount: 0,
              lastUsedAt: null,
              createdAt: now + 1
            }
          ]
        }
        await persistCommandsNow()
        await api.storage.set(STORAGE_INITIALIZED_KEY, true)
      } else if (Array.isArray(stored)) {
        customCommands = stored.map(sanitizeStoredCommand).filter(Boolean)
      } else {
        customCommands = []
      }
    } catch (err) {
      api.log.error('Failed to load stored commands:', getErrorMessage(err))
      customCommands = []
    }

    for (const cmd of customCommands) {
      try {
        await registerCustomCommand(cmd)
      } catch (err) {
        api.log.warn('Could not register ' + cmd.trigger + ':', getErrorMessage(err))
      }
    }

    if (api.commands && typeof api.commands.onChange === 'function') {
      try {
        api.commands.onChange((allList) => {
          if (Array.isArray(allList)) {
            registryCommands = allList
            hasRegistrySnapshot = true
            pushState()
          }
        })
      } catch (err) {
        api.log.warn('Could not subscribe to commands.onChange:', getErrorMessage(err))
      }
    }

    await refreshRegistryList()

    try {
      if (api.ui && typeof api.ui.setBadge === 'function') {
        await api.ui.setBadge(null)
      }
    } catch {
      // Optional on older Stagehand builds
    }

    try {
      if (api.bus && typeof api.bus.expose === 'function') {
        await api.bus.expose(
          'fireCommand',
          async (payload, meta) => {
            const rawTrigger =
              typeof payload === 'string'
                ? payload
                : payload && typeof payload === 'object'
                  ? payload.trigger
                  : ''
            const normalized = normalizeTrigger(rawTrigger)
            const cmd = customCommands.find(
              (c) => c.trigger === normalized || c.aliases.indexOf(normalized) !== -1
            )
            if (!cmd) {
              throw new Error('Custom command "' + normalized + '" not found.')
            }
            const opts = payload && typeof payload === 'object' ? payload : {}
            const rawArgs = typeof opts.rawArgs === 'string'
              ? opts.rawArgs
              : Array.isArray(opts.args)
                ? opts.args.map(String).join(' ')
                : typeof opts.args === 'string'
                  ? opts.args
                  : ''
            const args = rawArgs ? rawArgs.trim().split(/\s+/) : []
            const target =
              typeof opts.target === 'string' && opts.target.trim()
                ? opts.target.trim().replace(/^@/, '')
                : args[0]
                  ? args[0].replace(/^@/, '')
                  : undefined
            const callerName =
              (typeof opts.user === 'string' && opts.user.trim()) ||
              (meta && meta.fromPluginName) ||
              lastKnownChannel ||
              'Stagehand'
            const invocation = {
              trigger: cmd.trigger,
              matchedAlias: normalized,
              args,
              rawArgs,
              ...(target ? { target } : {}),
              message: {
                id: '',
                timestamp: Date.now(),
                userId: '0',
                userName: callerName.toLowerCase(),
                userDisplayName: callerName,
                color: '#9146FF',
                text: rawArgs ? normalized + ' ' + rawArgs : normalized,
                isBroadcaster: true,
                isMod: true,
                isVip: false,
                isSubscriber: true
              }
            }
            return executeCustomCommand(cmd.id, invocation, {
              sendToChat: opts.sendToChat !== false
            })
          },
          'Trigger a custom chat command by its !trigger'
        )

        await api.bus.expose(
          'listCommands',
          async () => {
            await refreshRegistryList()
            return buildState().all
          },
          'List all registered chat commands across Stagehand'
        )
      }
    } catch (err) {
      api.log.warn('Could not expose bus actions:', getErrorMessage(err))
    }

    try {
      if (api.ui && typeof api.ui.registerPaletteCommand === 'function') {
        await api.ui.registerPaletteCommand(
          {
            id: 'open-add',
            label: 'Chat Commands: New Command',
            keywords: 'command chat trigger add'
          },
          () => {
            api.ipc.emit('focus-quick-add', {})
          }
        )
      }
    } catch (err) {
      api.log.warn('Could not register palette command:', getErrorMessage(err))
    }

    // Opportunistically learn broadcaster display name from chat messages
    try {
      if (api.twitch && typeof api.twitch.onChat === 'function') {
        api.twitch.onChat((msg) => {
          if (msg && msg.isBroadcaster) {
            const name = msg.userDisplayName || msg.userName
            if (name) lastKnownChannel = String(name)
          }
        })
      }
    } catch {
      // Ignore if twitch.onChat is unavailable
    }

    api.settings.onChange((next) => {
      if (next && typeof next === 'object') {
        settings = next
      }
    })

    pushState()
    api.log.info('Chat Commands ready (' + customCommands.length + ' custom commands loaded)')
  }

  const initPromise = initialize()

  // RPC handlers for panel.html
  api.ipc.handle('getState', async () => {
    await initPromise
    await refreshRegistryList()
    return buildState()
  })

  api.ipc.handle('addCommand', async (payload) => {
    await initPromise
    try {
      const input = payload && typeof payload === 'object' ? payload : {}
      const trigger = normalizeTrigger(input.trigger)
      const response = normalizeResponse(input.response)
      const aliases = normalizeAliases(input.aliases, trigger)
      const description = normalizeDescription(input.description)
      const minRole = normalizeRole(input.minRole)
      const cooldownSec = normalizeCooldown(input.cooldownSec, getDefaultCooldown())
      const userCooldownSec = normalizeCooldown(input.userCooldownSec, 0)
      const enabled = input.enabled !== false

      checkLocalCollision(trigger, aliases, null)

      const newCmd = {
        id: generateId(),
        trigger,
        aliases,
        response,
        description,
        minRole,
        cooldownSec,
        userCooldownSec,
        enabled,
        counter: input.manualCounter ? 0 : null,
        usageCount: 0,
        lastUsedAt: null,
        createdAt: Date.now()
      }

      // Register with Stagehand FIRST so cross-plugin collisions fail cleanly without touching storage
      await registerCustomCommand(newCmd)

      customCommands.push(newCmd)
      await persistCommandsNow()
      await refreshRegistryList()

      const state = buildState()
      api.ipc.emit('state', state)
      showToast('success', 'Added ' + newCmd.trigger)
      return { ok: true, data: state }
    } catch (err) {
      return { ok: false, error: getErrorMessage(err) }
    }
  })

  api.ipc.handle('updateCommand', async (payload) => {
    await initPromise
    try {
      const input = payload && typeof payload === 'object' ? payload : {}
      const idx = customCommands.findIndex((c) => c.id === input.id)
      if (idx === -1) {
        return { ok: false, error: 'Command not found.' }
      }
      const existing = customCommands[idx]

      const trigger =
        input.trigger !== undefined ? normalizeTrigger(input.trigger) : existing.trigger
      const response =
        input.response !== undefined ? normalizeResponse(input.response) : existing.response
      const aliases =
        input.aliases !== undefined
          ? normalizeAliases(input.aliases, trigger)
          : normalizeAliases(existing.aliases, trigger)
      const description =
        input.description !== undefined
          ? normalizeDescription(input.description)
          : existing.description
      const minRole =
        input.minRole !== undefined ? normalizeRole(input.minRole) : existing.minRole
      const cooldownSec =
        input.cooldownSec !== undefined
          ? normalizeCooldown(input.cooldownSec, existing.cooldownSec)
          : existing.cooldownSec
      const userCooldownSec =
        input.userCooldownSec !== undefined
          ? normalizeCooldown(input.userCooldownSec, existing.userCooldownSec)
          : existing.userCooldownSec
      const enabled = input.enabled !== undefined ? Boolean(input.enabled) : existing.enabled

      checkLocalCollision(trigger, aliases, existing.id)

      const updated = {
        ...existing,
        counter: input.manualCounter === undefined ? existing.counter
          : input.manualCounter ? (existing.counter ?? existing.usageCount) : null,
        trigger,
        aliases,
        response,
        description,
        minRole,
        cooldownSec,
        userCooldownSec,
        enabled
      }

      const triggerChanged = updated.trigger !== existing.trigger
      if (triggerChanged) {
        await unregisterCustomCommand(existing.trigger)
        try {
          await registerCustomCommand(updated)
        } catch (err) {
          // Roll back old trigger registration on collision or validation error
          await registerCustomCommand(existing).catch(() => {})
          return { ok: false, error: getErrorMessage(err) }
        }
      } else {
        await registerCustomCommand(updated)
      }

      customCommands[idx] = updated
      await persistCommandsNow()
      await refreshRegistryList()

      const state = buildState()
      api.ipc.emit('state', state)
      return { ok: true, data: state }
    } catch (err) {
      return { ok: false, error: getErrorMessage(err) }
    }
  })

  api.ipc.handle('toggleCommand', async (payload) => {
    await initPromise
    try {
      const input = payload && typeof payload === 'object' ? payload : {}
      const idx = customCommands.findIndex((c) => c.id === input.id)
      if (idx === -1) {
        return { ok: false, error: 'Command not found.' }
      }
      const existing = customCommands[idx]
      const nextEnabled =
        typeof input.enabled === 'boolean' ? input.enabled : !existing.enabled
      const updated = { ...existing, enabled: nextEnabled }

      await registerCustomCommand(updated)

      customCommands[idx] = updated
      await persistCommandsNow()
      await refreshRegistryList()

      const state = buildState()
      api.ipc.emit('state', state)
      return { ok: true, data: state }
    } catch (err) {
      return { ok: false, error: getErrorMessage(err) }
    }
  })

  api.ipc.handle('deleteCommand', async (payload) => {
    await initPromise
    try {
      const input = payload && typeof payload === 'object' ? payload : {}
      const idx = customCommands.findIndex((c) => c.id === input.id)
      if (idx === -1) {
        return { ok: false, error: 'Command not found.' }
      }
      const removed = customCommands[idx]

      await unregisterCustomCommand(removed.trigger)
      customCommands.splice(idx, 1)
      await persistCommandsNow()
      await refreshRegistryList()

      const state = buildState()
      api.ipc.emit('state', state)
      return { ok: true, data: state }
    } catch (err) {
      return { ok: false, error: getErrorMessage(err) }
    }
  })

  api.ipc.handle('testCommand', async (payload) => {
    await initPromise
    try {
      const input = payload && typeof payload === 'object' ? payload : {}
      let cmd = customCommands.find((c) => c.id === input.id)
      if (!cmd && typeof input.trigger === 'string') {
        try {
          const normalized = normalizeTrigger(input.trigger)
          cmd = customCommands.find((c) => c.trigger === normalized)
        } catch {
          // ignore
        }
      }
      if (!cmd) {
        return { ok: false, error: 'Command not found.' }
      }

      const streamInfo = await getStreamInfo(true)
      const name = lastKnownChannel || streamInfo?.userDisplayName || streamInfo?.userName || ''
      const preview = renderResponse(cmd.response, {
        invocation: { trigger: cmd.trigger, message: { userDisplayName: name, userName: name } },
        streamInfo,
        cmd: { ...cmd, usageCount: cmd.usageCount + 1 }
      })

      if (input.sendToChat) {
        const res = await api.twitch.sendChat(preview)
        if (res && res.ok === false) {
          return {
            ok: false,
            error: res.error || 'Failed to send test message to Twitch chat.'
          }
        }
        return { ok: true, data: { preview, sent: true } }
      }

      return { ok: true, data: { preview, sent: false } }
    } catch (err) {
      return { ok: false, error: getErrorMessage(err) }
    }
  })

  api.ipc.handle('resetCounter', async (payload) => {
    await initPromise
    try {
      const input = payload && typeof payload === 'object' ? payload : {}
      const idx = customCommands.findIndex((c) => c.id === input.id)
      if (idx === -1) {
        return { ok: false, error: 'Command not found.' }
      }
      const cmd = customCommands[idx]
      const change = input.delta ?? 0
      if (![0, 1, -1].includes(change)) throw new Error('Invalid counter adjustment')
      const value = change ? (cmd.counter ?? cmd.usageCount) + change : 0
      if (!Number.isSafeInteger(value)) throw new Error('Counter out of range')
      customCommands[idx] = { ...cmd, counter: Math.max(0, value) }
      await persistCommandsNow()
      await refreshRegistryList()

      const state = buildState()
      api.ipc.emit('state', state)
      return { ok: true, data: state }
    } catch (err) {
      return { ok: false, error: getErrorMessage(err) }
    }
  })

  await initPromise
})()
