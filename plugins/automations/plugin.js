/// <reference path="../../sdk/stagehand-plugin.d.ts" />
(function () {
  'use strict'

  const api = window.stagehandPlugin

  const PLUGIN_ID = 'automations'
  const STORAGE_RULES_KEY = 'rules'
  const MAX_RUN_LOG = 40
  const MAX_PALETTE_RULES = 12
  const MAX_BUS_DISPATCH_DEPTH = 5
  const TWITCH_CHAT_LIMIT = 500
  const TWITCH_MARKER_LIMIT = 140
  const MIN_DELAY_MS = 100
  const MAX_DELAY_MS = 60000
  const STREAM_INFO_TTL_MS = 10000

  const HOTKEY_SLOTS = ['slot-1', 'slot-2', 'slot-3', 'slot-4']
  const VALID_TRIGGER_TYPES = [
    'twitch_event',
    'command',
    'hotkey',
    'stream_status',
    'bus_event',
    'manual'
  ]
  const VALID_TWITCH_EVENTS = [
    'sub',
    'resub',
    'gift_sub',
    'cheer',
    'follow',
    'raid',
    'redemption'
  ]
  const VALID_ROLES = ['everyone', 'subscriber', 'vip', 'moderator', 'broadcaster']
  const ROLE_RANK = {
    everyone: 0,
    subscriber: 1,
    vip: 2,
    moderator: 3,
    broadcaster: 4
  }
  const VALID_ACTION_TYPES = [
    'send_chat',
    'send_announcement',
    'shoutout',
    'create_clip',
    'create_marker',
    'update_chat_settings',
    'run_commercial',
    'bus_invoke',
    'bus_emit',
    'toast',
    'delay'
  ]
  const VALID_ANNOUNCEMENT_COLORS = ['primary', 'blue', 'green', 'orange', 'purple']
  const VALID_COMMERCIAL_LENGTHS = [30, 60, 90, 120, 150, 180]
  const VALID_TOAST_LEVELS = ['info', 'success', 'warn', 'error']
  const COMMAND_TRIGGER_RE = /^![a-z0-9_-]{1,32}$/
  const TEMPLATE_TOKEN_RE =
    /\{(user|userName|target|args|amount|bits|viewers|reward|message|title|game|clipUrl)\}/gi

  const RECIPES = [
    {
      id: 'raid-shoutout',
      name: 'Raid Auto-Shoutout',
      description:
        'Automatically shout out incoming raiders (2+ viewers) and post a welcome announcement in chat.',
      cooldownSec: 10,
      trigger: {
        type: 'twitch_event',
        eventType: 'raid',
        minAmount: 2
      },
      actions: [
        {
          type: 'shoutout',
          targetLogin: '{userName}'
        },
        {
          type: 'send_announcement',
          message:
            'Welcome raiders! Huge thanks to {user} for bringing {viewers} viewers! Go check out their channel!',
          color: 'purple'
        }
      ]
    },
    {
      id: 'quick-clip',
      name: 'Quick Clip Hotkey',
      description:
        'Press Hotkey Slot 1 to clip the moment, post the clip URL in chat, and pop a confirmation toast.',
      cooldownSec: 15,
      trigger: {
        type: 'hotkey',
        hotkeyId: 'slot-1'
      },
      actions: [
        {
          type: 'create_clip',
          postInChat: true,
          chatTemplate: 'New clip created: {clipUrl}'
        },
        {
          type: 'toast',
          level: 'success',
          title: 'Clip Created',
          description: '{clipUrl}'
        }
      ]
    },
    {
      id: 'raid-shield',
      name: 'Raid Shield Panic',
      description:
        'Instantly lock down chat with 10m follower-only, emote-only, and 10s slow mode via Hotkey Slot 4 or manual click.',
      cooldownSec: 0,
      trigger: {
        type: 'hotkey',
        hotkeyId: 'slot-4'
      },
      actions: [
        {
          type: 'update_chat_settings',
          followerMode: true,
          followerModeDuration: 10,
          emoteMode: true,
          slowMode: true,
          slowModeWaitTime: 10
        },
        {
          type: 'toast',
          level: 'warn',
          title: 'Raid Shield Activated',
          description: 'Follower-only (10m), emote-only, and slow mode (10s) enabled.'
        }
      ]
    },
    {
      id: 'sub-marker',
      name: 'Sub Stream Marker',
      description:
        'Drop a Twitch stream marker and thank new subscribers, resubs, and gift subs in chat.',
      cooldownSec: 0,
      trigger: {
        type: 'twitch_event',
        eventType: 'sub',
        eventTypes: ['sub', 'resub', 'gift_sub']
      },
      actions: [
        {
          type: 'create_marker',
          description: 'Sub from {user}'
        },
        {
          type: 'send_chat',
          message: 'Thank you so much for the sub, {user}!'
        }
      ]
    }
  ]

  const OBS_ID = 'stagehand-obs'
  const obsActions = ['scene', 'transition', 'source', 'mute', 'toggleMute', 'volume', 'startStream', 'stopStream',
    'startRecord', 'stopRecord', 'pauseRecord', 'resumeRecord', 'startReplay', 'stopReplay', 'saveReplay', 'startCamera', 'stopCamera']
  if (api.obs) RECIPES.push({
    id: 'obs-replay', name: 'Save an OBS replay', description: 'Save the active replay buffer when a viewer redeems Save replay.',
    cooldownSec: 5, trigger: { type: 'twitch_event', eventType: 'redemption', rewardTitle: 'Save replay' },
    actions: [{ type: 'bus_invoke', targetPluginId: OBS_ID, action: 'saveReplay', payloadJson: '{}' }]
  }, {
    id: 'obs-scene', name: 'Scene change notification', description: 'Show the new program scene in Stagehand.',
    cooldownSec: 0, trigger: { type: 'bus_event', topic: 'obs:scene', fromPluginId: OBS_ID },
    actions: [{ type: 'toast', title: 'OBS Studio', message: 'Switched to {target}', level: 'info' }]
  })
  let obsState = null
  let rules = []
  let runLog = []
  let busActions = []
  let hotkeys = []
  let rewards = []
  let cachedStreamInfo = null
  let cachedStreamInfoAt = 0
  let lastStreamIsLive = null
  let busDispatchDepth = 0

  let persistChain = Promise.resolve()
  let syncChain = Promise.resolve()

  const registeredCommands = new Map() // normalizedTrigger -> { unsub, signature }
  const registeredBusTopics = new Map() // topic -> unsub
  const registeredPaletteUnsubs = new Map() // commandId -> unsub

  function getErrorMessage(err) {
    if (err instanceof Error && err.message) return err.message
    return String(err || 'Unknown error')
  }

  function generateId(prefix) {
    const p = prefix || 'aut'
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return p + '_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    }
    return p + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8)
  }

  function truncate(str, maxLen) {
    const s = String(str == null ? '' : str)
    if (s.length <= maxLen) return s
    return s.slice(0, Math.max(0, maxLen - 3)).trimEnd() + '...'
  }

  function clampSingleLine(text, maxLen) {
    const single = String(text == null ? '' : text)
      .replace(/[\r\n]+/g, ' ')
      .trim()
    if (single.length <= maxLen) return single
    return single.slice(0, Math.max(0, maxLen - 3)).trimEnd() + '...'
  }

  function normalizeCommandTrigger(raw) {
    if (typeof raw !== 'string') {
      throw new Error('Command trigger must be a string.')
    }
    const trimmed = raw.trim().toLowerCase()
    if (!trimmed || trimmed === '!') {
      throw new Error('Command trigger cannot be empty.')
    }
    const normalized = trimmed.startsWith('!') ? trimmed : '!' + trimmed
    if (!COMMAND_TRIGGER_RE.test(normalized)) {
      throw new Error(
        'Invalid command trigger "' +
          raw +
          '". Use 1-32 letters, numbers, hyphens, or underscores (e.g. !clip).'
      )
    }
    return normalized
  }

  function normalizeRole(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return 'everyone'
    const role = raw.trim().toLowerCase()
    return VALID_ROLES.indexOf(role) !== -1 ? role : 'everyone'
  }

  function normalizeCooldownSec(raw) {
    if (raw === undefined || raw === null || raw === '') return 0
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0) return 0
    return Math.min(86400, Math.floor(n))
  }

  function normalizeDelayMs(raw) {
    const n = Number(raw)
    if (!Number.isFinite(n)) return 1000
    return Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, Math.round(n)))
  }

  function normalizeCommercialLength(raw) {
    const n = Number(raw)
    if (VALID_COMMERCIAL_LENGTHS.indexOf(n) !== -1) return n
    if (!Number.isFinite(n) || n <= 30) return 30
    let best = 30
    for (let i = 0; i < VALID_COMMERCIAL_LENGTHS.length; i++) {
      if (Math.abs(VALID_COMMERCIAL_LENGTHS[i] - n) < Math.abs(best - n)) {
        best = VALID_COMMERCIAL_LENGTHS[i]
      }
    }
    return best
  }

  function normalizeTrigger(raw, strict) {
    const src = raw && typeof raw === 'object' ? raw : {}
    const type =
      typeof src.type === 'string' && VALID_TRIGGER_TYPES.indexOf(src.type) !== -1
        ? src.type
        : 'manual'

    if (type === 'twitch_event') {
      const rawEventType = typeof src.eventType === 'string' ? src.eventType.trim() : ''
      const eventType =
        VALID_TWITCH_EVENTS.indexOf(rawEventType) !== -1 ? rawEventType : 'sub'
      const out = { type: 'twitch_event', eventType }

      if (rawEventType === 'any_sub') {
        out.eventTypes = ['sub', 'resub', 'gift_sub']
      } else if (Array.isArray(src.eventTypes) && src.eventTypes.length > 0) {
        const cleaned = []
        for (let i = 0; i < src.eventTypes.length; i++) {
          const et = String(src.eventTypes[i] || '').trim()
          if (VALID_TWITCH_EVENTS.indexOf(et) !== -1 && cleaned.indexOf(et) === -1) {
            cleaned.push(et)
          }
        }
        // Only preserve multi-event list if it still includes the primary eventType
        if (cleaned.length > 1 && cleaned.indexOf(eventType) !== -1) {
          out.eventTypes = cleaned
        }
      }

      if (typeof src.rewardTitle === 'string' && src.rewardTitle.trim()) {
        out.rewardTitle = src.rewardTitle.trim().slice(0, 200)
      }
      if (src.minAmount !== undefined && src.minAmount !== null && src.minAmount !== '') {
        const minNum = Number(src.minAmount)
        if (Number.isFinite(minNum) && minNum > 0) {
          out.minAmount = Math.floor(minNum)
        }
      }
      return out
    }

    if (type === 'command') {
      let commandTrigger = '!action'
      if (typeof src.commandTrigger === 'string' && src.commandTrigger.trim()) {
        if (strict) {
          commandTrigger = normalizeCommandTrigger(src.commandTrigger)
        } else {
          try {
            commandTrigger = normalizeCommandTrigger(src.commandTrigger)
          } catch {
            commandTrigger = '!action'
          }
        }
      } else if (strict) {
        throw new Error('Command trigger is required (e.g. !clip).')
      }
      return {
        type: 'command',
        commandTrigger,
        minRole: normalizeRole(src.minRole)
      }
    }

    if (type === 'hotkey') {
      const hotkeyId =
        typeof src.hotkeyId === 'string' && HOTKEY_SLOTS.indexOf(src.hotkeyId) !== -1
          ? src.hotkeyId
          : 'slot-1'
      return { type: 'hotkey', hotkeyId }
    }

    if (type === 'stream_status') {
      const status = src.status === 'offline' ? 'offline' : 'live'
      return { type: 'stream_status', status }
    }

    if (type === 'bus_event') {
      const topic = typeof src.topic === 'string' ? src.topic.trim().slice(0, 120) : ''
      if (strict && !topic) {
        throw new Error('Bus event topic is required.')
      }
      const out = { type: 'bus_event', topic }
      if (topic.startsWith('obs:') && typeof src.obsValue === 'string' && src.obsValue) out.obsValue = src.obsValue
      if (typeof src.fromPluginId === 'string' && src.fromPluginId.trim()) {
        out.fromPluginId = src.fromPluginId.trim().slice(0, 120)
      }
      return out
    }

    return { type: 'manual' }
  }

  function normalizeAction(raw) {
    if (!raw || typeof raw !== 'object') return null
    const type =
      typeof raw.type === 'string' && VALID_ACTION_TYPES.indexOf(raw.type) !== -1
        ? raw.type
        : null
    if (!type) return null

    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateId('act')

    switch (type) {
      case 'send_chat':
        return {
          id,
          type,
          message: typeof raw.message === 'string' ? raw.message : ''
        }

      case 'send_announcement': {
        const color =
          typeof raw.color === 'string' && VALID_ANNOUNCEMENT_COLORS.indexOf(raw.color) !== -1
            ? raw.color
            : 'primary'
        return {
          id,
          type,
          message: typeof raw.message === 'string' ? raw.message : '',
          color
        }
      }

      case 'shoutout':
        return {
          id,
          type,
          targetLogin: typeof raw.targetLogin === 'string' ? raw.targetLogin : '{userName}'
        }

      case 'create_clip':
        return {
          id,
          type,
          postInChat: Boolean(raw.postInChat),
          chatTemplate:
            typeof raw.chatTemplate === 'string' ? raw.chatTemplate : 'New clip: {clipUrl}'
        }

      case 'create_marker':
        return {
          id,
          type,
          description: typeof raw.description === 'string' ? raw.description : ''
        }

      case 'update_chat_settings': {
        const out = { id, type }
        if (typeof raw.emoteMode === 'boolean') out.emoteMode = raw.emoteMode
        if (typeof raw.slowMode === 'boolean') out.slowMode = raw.slowMode
        if (raw.slowModeWaitTime !== undefined && raw.slowModeWaitTime !== null && raw.slowModeWaitTime !== '') {
          const wait = Number(raw.slowModeWaitTime)
          if (Number.isFinite(wait) && wait >= 0) {
            out.slowModeWaitTime = Math.min(120, Math.floor(wait))
          }
        }
        if (typeof raw.followerMode === 'boolean') out.followerMode = raw.followerMode
        if (
          raw.followerModeDuration !== undefined &&
          raw.followerModeDuration !== null &&
          raw.followerModeDuration !== ''
        ) {
          const dur = Number(raw.followerModeDuration)
          if (Number.isFinite(dur) && dur >= 0) {
            out.followerModeDuration = Math.min(129600, Math.floor(dur))
          }
        }
        if (typeof raw.subscriberMode === 'boolean') out.subscriberMode = raw.subscriberMode
        if (typeof raw.uniqueChatMode === 'boolean') out.uniqueChatMode = raw.uniqueChatMode
        return out
      }

      case 'run_commercial':
        return {
          id,
          type,
          length: normalizeCommercialLength(raw.length)
        }

      case 'bus_invoke':
        return {
          id,
          type,
          targetPluginId: typeof raw.targetPluginId === 'string' ? raw.targetPluginId.trim() : '',
          action: typeof raw.action === 'string' ? raw.action.trim() : '',
          payloadJson:
            typeof raw.payloadJson === 'string'
              ? raw.payloadJson
              : raw.payload !== undefined
                ? JSON.stringify(raw.payload)
                : ''
        }

      case 'bus_emit':
        return {
          id,
          type,
          topic: typeof raw.topic === 'string' ? raw.topic.trim() : '',
          payloadJson:
            typeof raw.payloadJson === 'string'
              ? raw.payloadJson
              : raw.payload !== undefined
                ? JSON.stringify(raw.payload)
                : ''
        }

      case 'toast': {
        const level =
          typeof raw.level === 'string' && VALID_TOAST_LEVELS.indexOf(raw.level) !== -1
            ? raw.level
            : 'info'
        return {
          id,
          type,
          level,
          title: typeof raw.title === 'string' ? raw.title : '',
          description: typeof raw.description === 'string' ? raw.description : ''
        }
      }

      case 'delay':
        return {
          id,
          type,
          delayMs: normalizeDelayMs(raw.delayMs)
        }

      default:
        return null
    }
  }

  function normalizeRule(raw, existing, strict) {
    if (!raw || typeof raw !== 'object') {
      if (strict) throw new Error('Rule payload must be an object.')
      return null
    }

    const name =
      typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim().slice(0, 100)
        : existing && existing.name
          ? existing.name
          : 'Untitled Automation'

    const trigger = normalizeTrigger(raw.trigger, strict)

    const rawActions = Array.isArray(raw.actions) ? raw.actions : []
    const actions = []
    for (let i = 0; i < rawActions.length; i++) {
      const normalized = normalizeAction(rawActions[i])
      if (normalized) actions.push(normalized)
    }

    const id =
      typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim()
        : existing && existing.id
          ? existing.id
          : generateId('aut')

    const runCount =
      typeof raw.runCount === 'number' && Number.isFinite(raw.runCount) && raw.runCount >= 0
        ? Math.floor(raw.runCount)
        : existing && typeof existing.runCount === 'number'
          ? existing.runCount
          : 0

    const lastRunAt =
      typeof raw.lastRunAt === 'number' && Number.isFinite(raw.lastRunAt)
        ? raw.lastRunAt
        : raw.lastRunAt === null
          ? null
          : existing && existing.lastRunAt !== undefined
            ? existing.lastRunAt
            : null

    return {
      id,
      name,
      enabled: raw.enabled !== false,
      cooldownSec: normalizeCooldownSec(raw.cooldownSec),
      runCount,
      lastRunAt,
      trigger,
      actions
    }
  }

  function cloneData(val) {
    return JSON.parse(JSON.stringify(val))
  }

  function buildState() {
    return {
      rules: cloneData(rules),
      runLog: cloneData(runLog),
      busActions: cloneData(busActions),
      obsState,
      hotkeys: cloneData(hotkeys),
      rewards: cloneData(rewards),
      recipes: cloneData(RECIPES)
    }
  }

  function pushState() {
    try {
      if (api.ipc && typeof api.ipc.emit === 'function') {
        api.ipc.emit('state', buildState())
      }
    } catch {
      // ignore if no panel attached
    }
  }

  function persistRules() {
    const snapshot = cloneData(rules)
    persistChain = persistChain
      .then(() => api.storage.set(STORAGE_RULES_KEY, snapshot))
      .catch((err) => {
        api.log.error('Failed to persist automation rules:', getErrorMessage(err))
      })
    return persistChain
  }

  function unwrapArray(res) {
    if (Array.isArray(res)) return res
    if (res && typeof res === 'object' && Array.isArray(res.data)) return res.data
    return []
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
          return cachedStreamInfo
        }
      }
    } catch {
      // Twitch may be disconnected
    }
    return cachedStreamInfo
  }

  async function refreshDiscoveryData() {
    const [busRes, hkRes, rewRes] = await Promise.all([
      (async () => {
        try {
          if (api.bus && typeof api.bus.listActions === 'function') {
            return unwrapArray(await api.bus.listActions())
          }
        } catch (err) {
          api.log.warn('Discovery bus.listActions failed:', getErrorMessage(err))
        }
        return []
      })(),
      (async () => {
        try {
          if (api.hotkeys && typeof api.hotkeys.list === 'function') {
            return unwrapArray(await api.hotkeys.list())
          }
        } catch (err) {
          api.log.warn('Discovery hotkeys.list failed:', getErrorMessage(err))
        }
        return []
      })(),
      (async () => {
        try {
          if (api.twitch && typeof api.twitch.getRewards === 'function') {
            return unwrapArray(await api.twitch.getRewards())
          }
        } catch {
          // Twitch may not be connected or channel is not affiliate/partner
        }
        return []
      })()
    ])

    busActions = busRes.filter(a => a.pluginId !== OBS_ID)
    if (api.obs) {
      obsState = await api.obs.getState().catch(() => null)
      for (const action of obsActions) busActions.push({ pluginId: OBS_ID, pluginName: 'OBS Studio', action })
    }
    hotkeys = hkRes
    rewards = rewRes
  }

  function renderTemplate(template, ctx) {
    const safeCtx = ctx || {}
    const values = {
      user: safeCtx.user != null ? String(safeCtx.user) : '',
      username: safeCtx.userName != null ? String(safeCtx.userName) : '',
      target: safeCtx.target != null ? String(safeCtx.target) : '',
      args: safeCtx.args != null ? String(safeCtx.args) : '',
      amount: safeCtx.amount != null ? String(safeCtx.amount) : '',
      bits: safeCtx.bits != null ? String(safeCtx.bits) : '',
      viewers: safeCtx.viewers != null ? String(safeCtx.viewers) : '',
      reward: safeCtx.reward != null ? String(safeCtx.reward) : '',
      message: safeCtx.message != null ? String(safeCtx.message) : '',
      title: safeCtx.title != null ? String(safeCtx.title) : '',
      game: safeCtx.game != null ? String(safeCtx.game) : '',
      clipurl: safeCtx.clipUrl != null ? String(safeCtx.clipUrl) : ''
    }

    return String(template == null ? '' : template).replace(
      TEMPLATE_TOKEN_RE,
      function (_match, token) {
        const key = String(token).toLowerCase()
        return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : _match
      }
    )
  }

  function renderJsonDeep(value, ctx) {
    if (typeof value === 'string') {
      return renderTemplate(value, ctx)
    }
    if (Array.isArray(value)) {
      return value.map((item) => renderJsonDeep(item, ctx))
    }
    if (value && typeof value === 'object') {
      const out = {}
      const keys = Object.keys(value)
      for (let i = 0; i < keys.length; i++) {
        out[keys[i]] = renderJsonDeep(value[keys[i]], ctx)
      }
      return out
    }
    return value
  }

  function parseBusPayload(payloadJson, ctx) {
    if (payloadJson === undefined || payloadJson === null) return undefined
    if (typeof payloadJson !== 'string') {
      return renderJsonDeep(payloadJson, ctx)
    }
    const trimmed = payloadJson.trim()
    if (!trimmed) return undefined

    // First try parsing raw JSON so substituted string values containing quotes/newlines remain valid JSON
    try {
      const parsed = JSON.parse(trimmed)
      return renderJsonDeep(parsed, ctx)
    } catch {
      // Fallback: substitute tokens directly (supports unquoted numeric placeholders like {"bits": {bits}})
      const rendered = renderTemplate(trimmed, ctx)
      try {
        return JSON.parse(rendered)
      } catch (err) {
        throw new Error('Invalid JSON payload: ' + getErrorMessage(err))
      }
    }
  }

  function getEventAmount(event) {
    if (!event || typeof event !== 'object') return 0
    const meta = event.meta || {}
    switch (event.type) {
      case 'raid':
        return Number(meta.viewers) || 0
      case 'cheer':
        return Number(meta.bits) || 0
      case 'gift_sub':
        return Number(meta.giftCount) || 1
      case 'resub':
        return Number(meta.months) || 1
      case 'redemption':
        return Number(meta.rewardCost) || 0
      case 'sub':
      case 'follow':
        return 1
      default:
        return 0
    }
  }

  function buildContext(partial, streamInfo) {
    const p = partial && typeof partial === 'object' ? partial : {}
    const info = streamInfo || cachedStreamInfo || null
    const user = p.user != null ? String(p.user) : 'Viewer'
    const userName =
      p.userName != null ? String(p.userName) : user.toLowerCase().replace(/\s+/g, '')
    const target = p.target != null ? String(p.target) : userName || user
    return {
      user,
      userName,
      target,
      args: p.args != null ? String(p.args) : '',
      amount: p.amount != null ? String(p.amount) : '0',
      bits: p.bits != null ? String(p.bits) : '0',
      viewers:
        p.viewers != null
          ? String(p.viewers)
          : String(info && info.viewerCount != null ? info.viewerCount : 0),
      reward: p.reward != null ? String(p.reward) : '',
      message: p.message != null ? String(p.message) : '',
      title: p.title != null ? String(p.title) : String((info && info.title) || ''),
      game: p.game != null ? String(p.game) : String((info && info.categoryName) || ''),
      clipUrl: p.clipUrl != null ? String(p.clipUrl) : ''
    }
  }

  function buildSampleContextForRule(rule, streamInfo, overrides) {
    const trigger = (rule && rule.trigger) || { type: 'manual' }
    const base = {
      user: 'TheJoshJ',
      userName: 'thejoshj',
      target: 'thejoshj',
      args: 'sample args',
      amount: '1',
      bits: '100',
      viewers: String((streamInfo && streamInfo.viewerCount) || 25),
      reward: trigger.rewardTitle || 'Channel Reward',
      message: 'Test automation trigger!',
      clipUrl: ''
    }

    if (trigger.type === 'twitch_event') {
      if (trigger.eventType === 'raid') {
        const viewers = Math.max(trigger.minAmount || 0, 25)
        base.amount = String(viewers)
        base.viewers = String(viewers)
      } else if (trigger.eventType === 'cheer') {
        const bits = Math.max(trigger.minAmount || 0, 500)
        base.amount = String(bits)
        base.bits = String(bits)
      } else if (trigger.eventType === 'gift_sub') {
        const gifts = Math.max(trigger.minAmount || 0, 5)
        base.amount = String(gifts)
      } else if (trigger.eventType === 'resub') {
        const months = Math.max(trigger.minAmount || 0, 6)
        base.amount = String(months)
      }
    }

    const merged = Object.assign({}, base, overrides && typeof overrides === 'object' ? overrides : {})
    return buildContext(merged, streamInfo)
  }

  function recordRunLog(entry) {
    runLog.unshift(entry)
    if (runLog.length > MAX_RUN_LOG) {
      runLog.length = MAX_RUN_LOG
    }
  }

  async function executeStep(action, ctx, rule) {
    const type = action.type
    try {
      switch (type) {
        case 'send_chat': {
          const msg = clampSingleLine(renderTemplate(action.message, ctx), TWITCH_CHAT_LIMIT)
          if (!msg) {
            return { type, ok: false, detail: 'Chat message is empty.' }
          }
          const res = await api.twitch.sendChat(msg)
          if (res && res.ok === false) {
            return { type, ok: false, detail: res.error || 'Failed to send chat message.' }
          }
          return { type, ok: true, detail: 'Sent: ' + truncate(msg, 80) }
        }

        case 'send_announcement': {
          const msg = clampSingleLine(renderTemplate(action.message, ctx), TWITCH_CHAT_LIMIT)
          if (!msg) {
            return { type, ok: false, detail: 'Announcement message is empty.' }
          }
          const color =
            VALID_ANNOUNCEMENT_COLORS.indexOf(action.color) !== -1 ? action.color : 'primary'
          const res = await api.twitch.sendAnnouncement(msg, color)
          if (res && res.ok === false) {
            return { type, ok: false, detail: res.error || 'Failed to send announcement.' }
          }
          return { type, ok: true, detail: 'Announcement (' + color + '): ' + truncate(msg, 72) }
        }

        case 'shoutout': {
          const rawTarget = renderTemplate(action.targetLogin || '{userName}', ctx)
          const login = rawTarget.trim().replace(/^@+/, '').toLowerCase()
          if (!login) {
            return { type, ok: false, detail: 'Shoutout target login is empty.' }
          }
          const res = await api.twitch.shoutout(login)
          if (res && res.ok === false) {
            return { type, ok: false, detail: res.error || 'Shoutout failed.' }
          }
          return { type, ok: true, detail: 'Shouted out @' + login }
        }

        case 'create_clip': {
          const res = await api.twitch.createClip()
          if (res && res.ok === false) {
            return { type, ok: false, detail: res.error || 'Failed to create clip.' }
          }
          const clipData = (res && res.data) || res || {}
          const clipUrl =
            (typeof clipData.url === 'string' && clipData.url) ||
            (typeof clipData.editUrl === 'string' && clipData.editUrl) ||
            ''
          if (clipUrl) {
            ctx.clipUrl = clipUrl
          }
          if (action.postInChat && clipUrl) {
            const tpl =
              typeof action.chatTemplate === 'string' && action.chatTemplate.trim()
                ? action.chatTemplate
                : 'New clip: {clipUrl}'
            const chatMsg = clampSingleLine(renderTemplate(tpl, ctx), TWITCH_CHAT_LIMIT)
            if (chatMsg) {
              const chatRes = await api.twitch.sendChat(chatMsg)
              if (chatRes && chatRes.ok === false) {
                return {
                  type,
                  ok: false,
                  detail:
                    'Clip created (' +
                    clipUrl +
                    '), but chat post failed: ' +
                    (chatRes.error || 'unknown error')
                }
              }
            }
          }
          return {
            type,
            ok: true,
            detail: clipUrl
              ? 'Created clip: ' + clipUrl + (action.postInChat ? ' (posted in chat)' : '')
              : 'Clip created'
          }
        }

        case 'create_marker': {
          const desc = clampSingleLine(
            renderTemplate(action.description || '', ctx),
            TWITCH_MARKER_LIMIT
          )
          const res = await api.twitch.createMarker(desc || undefined)
          if (res && res.ok === false) {
            return { type, ok: false, detail: res.error || 'Failed to create stream marker.' }
          }
          return {
            type,
            ok: true,
            detail: desc ? 'Marker: ' + truncate(desc, 80) : 'Stream marker created'
          }
        }

        case 'update_chat_settings': {
          const patch = {}
          if (typeof action.emoteMode === 'boolean') patch.emoteMode = action.emoteMode
          if (typeof action.slowMode === 'boolean') patch.slowMode = action.slowMode
          if (typeof action.slowModeWaitTime === 'number' && Number.isFinite(action.slowModeWaitTime)) {
            patch.slowModeWaitTime = action.slowModeWaitTime
          }
          if (typeof action.followerMode === 'boolean') patch.followerMode = action.followerMode
          if (
            typeof action.followerModeDuration === 'number' &&
            Number.isFinite(action.followerModeDuration)
          ) {
            patch.followerModeDuration = action.followerModeDuration
          }
          if (typeof action.subscriberMode === 'boolean') {
            patch.subscriberMode = action.subscriberMode
          }
          if (typeof action.uniqueChatMode === 'boolean') {
            patch.uniqueChatMode = action.uniqueChatMode
          }
          const keys = Object.keys(patch)
          if (keys.length === 0) {
            return { type, ok: false, detail: 'No chat settings specified.' }
          }
          const res = await api.twitch.updateChatSettings(patch)
          if (res && res.ok === false) {
            return { type, ok: false, detail: res.error || 'Failed to update chat settings.' }
          }
          const summary = keys.map((k) => k + '=' + String(patch[k])).join(', ')
          return { type, ok: true, detail: 'Updated chat: ' + summary }
        }

        case 'run_commercial': {
          const length = normalizeCommercialLength(action.length)
          const res = await api.twitch.runCommercial(length)
          if (res && res.ok === false) {
            return { type, ok: false, detail: res.error || 'Failed to run commercial.' }
          }
          return { type, ok: true, detail: 'Started ' + length + 's commercial' }
        }

        case 'bus_invoke': {
          const targetPluginId = (action.targetPluginId || '').trim()
          const actionName = (action.action || '').trim()
          if (!targetPluginId || !actionName) {
            return {
              type,
              ok: false,
              detail: 'Target plugin ID and bus action name are required.'
            }
          }
          const payload = parseBusPayload(action.payloadJson, ctx)
          if (targetPluginId === OBS_ID) {
            if (!api.obs) throw new Error('Update Stagehand to use OBS.')
            await api.obs.command({ ...payload, action: actionName })
            return { type, ok: true, detail: 'OBS Studio · ' + actionName }
          }
          const res = await api.bus.invoke(targetPluginId, actionName, payload)
          if (res && res.ok === false) {
            return {
              type,
              ok: false,
              detail: res.error || 'Bus action ' + targetPluginId + ':' + actionName + ' failed.'
            }
          }
          return { type, ok: true, detail: 'Invoked ' + targetPluginId + ':' + actionName }
        }

        case 'bus_emit': {
          const topic = (action.topic || '').trim()
          if (!topic) {
            return { type, ok: false, detail: 'Bus event topic is required.' }
          }
          const payload = parseBusPayload(action.payloadJson, ctx)
          await api.bus.emit(topic, payload)
          return { type, ok: true, detail: 'Emitted "' + topic + '"' }
        }

        case 'toast': {
          const level =
            VALID_TOAST_LEVELS.indexOf(action.level) !== -1 ? action.level : 'info'
          const title =
            renderTemplate(action.title || '', ctx).trim() || (rule && rule.name) || 'Automation'
          const description = renderTemplate(action.description || '', ctx).trim()
          const opts = { level, title }
          if (description) opts.description = description
          await api.ui.toast(opts)
          return { type, ok: true, detail: 'Toast [' + level + ']: ' + truncate(title, 60) }
        }

        case 'delay': {
          const ms = normalizeDelayMs(action.delayMs)
          await new Promise((resolve) => setTimeout(resolve, ms))
          return { type, ok: true, detail: 'Waited ' + ms + 'ms' }
        }

        default:
          return { type: String(type), ok: false, detail: 'Unknown action type: ' + String(type) }
      }
    } catch (err) {
      return { type, ok: false, detail: getErrorMessage(err) }
    }
  }

  async function executeRule(ruleId, options) {
    const opts = options || {}
    const rule = rules.find((r) => r.id === ruleId)
    if (!rule) {
      throw new Error('Automation rule not found.')
    }

    if (!opts.bypassEnabled && !rule.enabled) {
      return { skipped: true, reason: 'disabled' }
    }

    const now = Date.now()
    if (
      !opts.bypassCooldown &&
      rule.cooldownSec > 0 &&
      rule.lastRunAt &&
      now - rule.lastRunAt < rule.cooldownSec * 1000
    ) {
      return { skipped: true, reason: 'cooldown' }
    }

    rule.lastRunAt = now
    rule.runCount = (Number(rule.runCount) || 0) + 1
    persistRules()

    const streamInfo = await getStreamInfo(false)
    const ctx = opts.useSampleContext
      ? buildSampleContextForRule(rule, streamInfo, opts.context)
      : buildContext(opts.context, streamInfo)

    const actionsSnapshot = cloneData(rule.actions)
    const stepResults = []
    let firstError = null

    for (let i = 0; i < actionsSnapshot.length; i++) {
      const stepRes = await executeStep(actionsSnapshot[i], ctx, rule)
      stepResults.push(stepRes)
      if (!stepRes.ok && !firstError) {
        firstError = stepRes.detail
      }
    }

    const ok = stepResults.every((s) => s.ok)
    const entry = {
      id: generateId('run'),
      ruleId: rule.id,
      ruleName: rule.name,
      triggerSummary: opts.triggerSummary || 'Manual run',
      timestamp: now,
      ok,
      stepResults
    }
    if (!ok && firstError) {
      entry.error = firstError
    }

    recordRunLog(entry)
    await persistRules()
    pushState()

    return entry
  }

  function getUserRoleRank(msg) {
    if (!msg || typeof msg !== 'object') return ROLE_RANK.everyone
    if (msg.isBroadcaster) return ROLE_RANK.broadcaster
    if (msg.isMod) return ROLE_RANK.moderator
    if (msg.isVip) return ROLE_RANK.vip
    if (msg.isSubscriber) return ROLE_RANK.subscriber
    return ROLE_RANK.everyone
  }

  function handleCommandInvocation(normalizedTrigger, invocation) {
    const msg = (invocation && invocation.message) || {}
    const userRank = getUserRoleRank(msg)
    const matching = rules.filter(
      (r) =>
        r.enabled &&
        r.trigger &&
        r.trigger.type === 'command' &&
        r.trigger.commandTrigger === normalizedTrigger
    )

    for (let i = 0; i < matching.length; i++) {
      const rule = matching[i]
      const requiredRank = ROLE_RANK[normalizeRole(rule.trigger.minRole)] || 0
      if (userRank < requiredRank) continue

      const user = msg.userDisplayName || msg.userName || 'viewer'
      const userName = (msg.userName || msg.userDisplayName || '').toLowerCase()
      const args =
        typeof invocation.rawArgs === 'string'
          ? invocation.rawArgs
          : Array.isArray(invocation.args)
            ? invocation.args.join(' ')
            : ''
      const target = invocation.target || userName || user

      void executeRule(rule.id, {
        triggerSummary: 'Command ' + normalizedTrigger + ' by ' + user,
        context: {
          user,
          userName,
          target,
          args,
          message: msg.text || ''
        }
      }).catch((err) => {
        api.log.error('Command rule "' + rule.name + '" failed:', getErrorMessage(err))
      })
    }
  }

  function handleBusEvent(topic, event) {
    if (!event || typeof event !== 'object') return
    if (busDispatchDepth >= MAX_BUS_DISPATCH_DEPTH) {
      api.log.warn('Skipping bus event "' + topic + '" — max automation dispatch depth reached.')
      return
    }

    const matching = rules.filter((r) => {
      if (!r.enabled || !r.trigger || r.trigger.type !== 'bus_event') return false
      if (r.trigger.topic !== topic) return false
      if (r.trigger.obsValue && r.trigger.obsValue !== event.payload?.target) return false
      if (r.trigger.fromPluginId && r.trigger.fromPluginId !== event.fromPluginId) return false
      return true
    })

    if (matching.length === 0) return

    const payload = event.payload && typeof event.payload === 'object' ? event.payload : {}
    const fromLabel = event.fromPluginId || event.fromPluginName || 'plugin'
    const baseContext = {
      user: payload.user || payload.userDisplayName || event.fromPluginName || fromLabel,
      userName: payload.userName || payload.user || fromLabel,
      target: payload.target || payload.userName || payload.user || '',
      args: payload.args != null ? String(payload.args) : '',
      amount: payload.amount != null ? String(payload.amount) : '0',
      bits: payload.bits != null ? String(payload.bits) : '0',
      viewers: payload.viewers != null ? String(payload.viewers) : undefined,
      reward: payload.reward != null ? String(payload.reward) : '',
      message:
        payload.message != null
          ? String(payload.message)
          : typeof event.payload === 'string'
            ? event.payload
            : '',
      clipUrl: payload.clipUrl != null ? String(payload.clipUrl) : ''
    }

    for (let i = 0; i < matching.length; i++) {
      const rule = matching[i]
      busDispatchDepth++
      void executeRule(rule.id, {
        triggerSummary: 'Bus event "' + topic + '" from ' + fromLabel,
        context: baseContext
      })
        .catch((err) => {
          api.log.error('Bus rule "' + rule.name + '" failed:', getErrorMessage(err))
        })
        .finally(() => {
          busDispatchDepth = Math.max(0, busDispatchDepth - 1)
        })
    }
  }

  function handleTwitchEvent(event) {
    if (!event || typeof event !== 'object') return

    const amount = getEventAmount(event)
    const meta = event.meta || {}
    const rewardTitle = typeof meta.rewardTitle === 'string' ? meta.rewardTitle.trim() : ''

    const matching = rules.filter((r) => {
      if (!r.enabled || !r.trigger || r.trigger.type !== 'twitch_event') return false
      const t = r.trigger
      const matchesType =
        Array.isArray(t.eventTypes) && t.eventTypes.length > 0
          ? t.eventTypes.indexOf(event.type) !== -1
          : t.eventType === 'any_sub'
            ? ['sub', 'resub', 'gift_sub'].indexOf(event.type) !== -1
            : t.eventType === event.type
      if (!matchesType) return false

      if (event.type === 'redemption' && t.rewardTitle) {
        if (rewardTitle.toLowerCase() !== t.rewardTitle.trim().toLowerCase()) {
          return false
        }
      }

      if (typeof t.minAmount === 'number' && t.minAmount > 0) {
        if (amount < t.minAmount) return false
      }

      return true
    })

    if (matching.length === 0) return

    const user = event.userDisplayName || event.userName || 'viewer'
    const userName = (event.userName || event.userDisplayName || '').toLowerCase()
    const eventSummary = buildTwitchEventSummary(event, user, amount, rewardTitle)

    for (let i = 0; i < matching.length; i++) {
      const rule = matching[i]
      void executeRule(rule.id, {
        triggerSummary: eventSummary,
        context: {
          user,
          userName,
          target: userName || user,
          args: '',
          amount: String(amount),
          bits: meta.bits != null ? String(meta.bits) : '0',
          viewers: meta.viewers != null ? String(meta.viewers) : undefined,
          reward: rewardTitle,
          message: event.message || ''
        }
      }).catch((err) => {
        api.log.error('Twitch event rule "' + rule.name + '" failed:', getErrorMessage(err))
      })
    }
  }

  function buildTwitchEventSummary(event, user, amount, rewardTitle) {
    switch (event.type) {
      case 'raid':
        return 'Raid by ' + user + ' (' + amount + ' viewers)'
      case 'cheer':
        return 'Cheer by ' + user + ' (' + amount + ' bits)'
      case 'gift_sub':
        return 'Gift Sub by ' + user + ' (x' + amount + ')'
      case 'resub':
        return 'Resub by ' + user + ' (' + amount + 'm)'
      case 'sub':
        return 'Sub by ' + user
      case 'follow':
        return 'Follow by ' + user
      case 'redemption':
        return 'Redemption' + (rewardTitle ? ': ' + rewardTitle : '') + ' by ' + user
      default:
        return String(event.type) + ' by ' + user
    }
  }

  function handleStreamInfoChange(info) {
    if (!info || typeof info !== 'object') return
    cachedStreamInfo = info
    cachedStreamInfoAt = Date.now()

    const isLive = Boolean(info.isLive)
    const prev = lastStreamIsLive
    lastStreamIsLive = isLive

    if (prev === null || prev === isLive) return

    const nextStatus = isLive ? 'live' : 'offline'
    const matching = rules.filter(
      (r) =>
        r.enabled &&
        r.trigger &&
        r.trigger.type === 'stream_status' &&
        r.trigger.status === nextStatus
    )

    for (let i = 0; i < matching.length; i++) {
      const rule = matching[i]
      void executeRule(rule.id, {
        triggerSummary: isLive ? 'Stream went live' : 'Stream went offline',
        context: {
          user: 'Stream',
          userName: 'stream',
          title: info.title || '',
          game: info.categoryName || '',
          viewers: String(info.viewerCount || 0)
        }
      }).catch((err) => {
        api.log.error('Stream status rule "' + rule.name + '" failed:', getErrorMessage(err))
      })
    }
  }

  function handleHotkeyTrigger(slotId) {
    const slotLabel = 'Hotkey Slot ' + slotId.replace('slot-', '')
    const matching = rules.filter(
      (r) =>
        r.enabled &&
        r.trigger &&
        r.trigger.type === 'hotkey' &&
        r.trigger.hotkeyId === slotId
    )

    for (let i = 0; i < matching.length; i++) {
      const rule = matching[i]
      void executeRule(rule.id, {
        triggerSummary: slotLabel,
        context: {
          user: 'Broadcaster',
          userName: 'broadcaster'
        }
      }).catch((err) => {
        api.log.error('Hotkey rule "' + rule.name + '" failed:', getErrorMessage(err))
      })
    }
  }

  function buildRuleDescription(rule) {
    const count = Array.isArray(rule.actions) ? rule.actions.length : 0
    return count === 1 ? '1 action step' : count + ' action steps'
  }

  async function syncCommandTriggers() {
    if (!api.commands || typeof api.commands.register !== 'function') return

    // Group enabled command rules by normalized trigger
    const desired = new Map() // trigger -> { minRole, description }
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i]
      if (!r.enabled || !r.trigger || r.trigger.type !== 'command') continue
      const trig = r.trigger.commandTrigger
      if (!trig || !COMMAND_TRIGGER_RE.test(trig)) continue

      const role = normalizeRole(r.trigger.minRole)
      const existing = desired.get(trig)
      if (!existing) {
        desired.set(trig, {
          minRole: role,
          description: 'Automation: ' + r.name
        })
      } else {
        // Use the most permissive minRole at registry level; per-rule minRole is enforced in handler
        if ((ROLE_RANK[role] || 0) < (ROLE_RANK[existing.minRole] || 0)) {
          existing.minRole = role
        }
        existing.description = 'Automation rules (' + trig + ')'
      }
    }

    // Unregister commands no longer present
    for (const [trig, entry] of Array.from(registeredCommands.entries())) {
      if (!desired.has(trig)) {
        registeredCommands.delete(trig)
        try {
          if (typeof entry.unsub === 'function') {
            entry.unsub()
          } else if (typeof api.commands.unregister === 'function') {
            await api.commands.unregister(trig)
          }
        } catch (err) {
          api.log.warn('Failed to unregister command ' + trig + ':', getErrorMessage(err))
        }
      }
    }

    // Register new or updated commands
    for (const [trig, def] of desired.entries()) {
      const signature = def.minRole + '|' + def.description
      const existing = registeredCommands.get(trig)
      if (existing && existing.signature === signature) continue

      try {
        const unsub = await api.commands.register(
          {
            trigger: trig,
            description: def.description,
            minRole: def.minRole,
            cooldownSec: 0,
            enabled: true
          },
          (invocation) => handleCommandInvocation(trig, invocation)
        )
        registeredCommands.set(trig, { unsub, signature })
      } catch (err) {
        api.log.warn('Failed to register command ' + trig + ':', getErrorMessage(err))
      }
    }
  }

  function syncBusTriggers() {
    if (!api.bus || typeof api.bus.on !== 'function') return

    const desiredTopics = new Set()
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i]
      if (!r.enabled || !r.trigger || r.trigger.type !== 'bus_event') continue
      const topic = typeof r.trigger.topic === 'string' ? r.trigger.topic.trim() : ''
      if (topic && !topic.startsWith('obs:')) desiredTopics.add(topic)
    }

    // Unsubscribe removed topics
    for (const [topic, unsub] of Array.from(registeredBusTopics.entries())) {
      if (!desiredTopics.has(topic)) {
        registeredBusTopics.delete(topic)
        try {
          if (typeof unsub === 'function') unsub()
        } catch {
          // ignore
        }
      }
    }

    // Subscribe newly needed topics
    for (const topic of desiredTopics) {
      if (registeredBusTopics.has(topic)) continue
      try {
        const unsub = api.bus.on(topic, (evt) => handleBusEvent(topic, evt))
        registeredBusTopics.set(topic, unsub)
      } catch (err) {
        api.log.warn('Failed to subscribe to bus topic "' + topic + '":', getErrorMessage(err))
      }
    }
  }

  async function syncPaletteCommands() {
    if (!api.ui || typeof api.ui.registerPaletteCommand !== 'function') return

    // Clean up existing palette commands first
    for (const [cmdId, unsub] of Array.from(registeredPaletteUnsubs.entries())) {
      registeredPaletteUnsubs.delete(cmdId)
      try {
        if (typeof unsub === 'function') unsub()
      } catch {
        // ignore
      }
    }

    const manualRules = rules
      .filter((r) => r.enabled && r.trigger && r.trigger.type === 'manual')
      .slice(0, MAX_PALETTE_RULES)

    for (let i = 0; i < manualRules.length; i++) {
      const rule = manualRules[i]
      const cmdId = 'run-' + rule.id
      try {
        const unsub = await api.ui.registerPaletteCommand(
          {
            id: cmdId,
            label: 'Automations: ' + rule.name,
            description: buildRuleDescription(rule),
            keywords: 'automation run rule ' + rule.name.toLowerCase()
          },
          () =>
            executeRule(rule.id, {
              triggerSummary: 'Command Palette',
              bypassCooldown: true,
              useSampleContext: false,
              context: { user: 'Broadcaster', userName: 'broadcaster' }
            })
        )
        registeredPaletteUnsubs.set(cmdId, unsub)
      } catch (err) {
        api.log.warn('Failed to register palette command for "' + rule.name + '":', getErrorMessage(err))
      }
    }
  }

  function syncTriggersAndPalette() {
    syncChain = syncChain
      .then(async () => {
        await syncCommandTriggers()
        syncBusTriggers()
        await syncPaletteCommands()
      })
      .catch((err) => {
        api.log.warn('Failed to sync automation triggers:', getErrorMessage(err))
      })
    return syncChain
  }

  async function initialize() {
    try {
      const stored = await api.storage.get(STORAGE_RULES_KEY)
      if (Array.isArray(stored)) {
        rules = stored.map((r) => normalizeRule(r, null, false)).filter(Boolean)
      } else {
        rules = []
      }
    } catch (err) {
      api.log.error('Failed to load stored automation rules:', getErrorMessage(err))
      rules = []
    }

    // Seed initial stream info so stream_status transitions detect live/offline accurately
    const initialStreamInfo = await getStreamInfo(true)
    if (initialStreamInfo && typeof initialStreamInfo === 'object') {
      lastStreamIsLive = Boolean(initialStreamInfo.isLive)
    }

    // Subscribe to Twitch events & stream status changes
    try {
      if (api.twitch && typeof api.twitch.onEvent === 'function') {
        api.twitch.onEvent(handleTwitchEvent)
      }
    } catch (err) {
      api.log.warn('Could not subscribe to twitch.onEvent:', getErrorMessage(err))
    }

    try {
      if (api.twitch && typeof api.twitch.onStreamInfoChange === 'function') {
        api.twitch.onStreamInfoChange(handleStreamInfoChange)
      }
    } catch (err) {
      api.log.warn('Could not subscribe to twitch.onStreamInfoChange:', getErrorMessage(err))
    }

    // Subscribe to Hotkey slots 1-4 and binding changes
    try {
      if (api.hotkeys && typeof api.hotkeys.onTrigger === 'function') {
        for (let i = 0; i < HOTKEY_SLOTS.length; i++) {
          const slotId = HOTKEY_SLOTS[i]
          api.hotkeys.onTrigger(slotId, () => handleHotkeyTrigger(slotId))
        }
      }
      if (api.hotkeys && typeof api.hotkeys.onChange === 'function') {
        api.hotkeys.onChange((bindings) => {
          hotkeys = unwrapArray(bindings)
          pushState()
        })
      }
    } catch (err) {
      api.log.warn('Could not subscribe to hotkeys:', getErrorMessage(err))
    }

    // Expose bus action so other plugins can trigger any automation rule
    try {
      if (api.bus && typeof api.bus.expose === 'function') {
        await api.bus.expose(
          'runRule',
          async (payload, meta) => {
            const input = payload && typeof payload === 'object' ? payload : {}
            let targetRule = null
            if (typeof input.id === 'string' && input.id.trim()) {
              targetRule = rules.find((r) => r.id === input.id.trim())
            }
            if (!targetRule && typeof input.name === 'string' && input.name.trim()) {
              const wanted = input.name.trim().toLowerCase()
              targetRule = rules.find((r) => r.name.trim().toLowerCase() === wanted)
            }
            if (!targetRule) {
              throw new Error('Automation rule not found.')
            }
            if (targetRule.actions.some(a => a.targetPluginId === OBS_ID)) throw new Error('OBS rules require a configured trigger.')
            const caller =
              (meta && (meta.fromPluginName || meta.fromPluginId)) || 'another plugin'
            return executeRule(targetRule.id, {
              triggerSummary: 'Bus invoke from ' + caller,
              bypassEnabled: true,
              bypassCooldown: input.respectCooldown !== true,
              context: input.context && typeof input.context === 'object' ? input.context : {}
            })
          },
          'Trigger an Automation rule by { id } or { name } with optional { context }'
        )
      }
    } catch (err) {
      api.log.warn('Could not expose bus action runRule:', getErrorMessage(err))
    }

    await syncTriggersAndPalette()
    await refreshDiscoveryData()

    pushState()
    api.obs?.onEvent(event => handleBusEvent(event.topic, {
      fromPluginId: OBS_ID, fromPluginName: 'OBS Studio', payload: { target: event.value, args: event.value }
    }))
    api.log.info('Automations ready (' + rules.length + ' rules loaded)')
  }

  const initPromise = initialize()

  // RPC handlers for panel.html
  api.ipc.handle('getState', async () => {
    await initPromise
    return buildState()
  })

  api.ipc.handle('refreshDiscovery', async () => {
    await initPromise
    await refreshDiscoveryData()
    const state = buildState()
    pushState()
    return state
  })

  api.ipc.handle('saveRule', async (payload) => {
    await initPromise
    const rawRule =
      payload && typeof payload === 'object' && payload.rule && typeof payload.rule === 'object'
        ? payload.rule
        : payload
    if (!rawRule || typeof rawRule !== 'object') {
      throw new Error('Invalid rule payload.')
    }

    const existingIdx =
      typeof rawRule.id === 'string' && rawRule.id.trim()
        ? rules.findIndex((r) => r.id === rawRule.id.trim())
        : -1
    const existing = existingIdx >= 0 ? rules[existingIdx] : null
    const normalized = normalizeRule(rawRule, existing, true)

    if (existingIdx >= 0) {
      rules[existingIdx] = normalized
    } else {
      rules.push(normalized)
    }

    await syncTriggersAndPalette()
    await persistRules()
    const state = buildState()
    pushState()
    return state
  })

  api.ipc.handle('addRecipe', async (payload) => {
    await initPromise
    const recipeId =
      typeof payload === 'string'
        ? payload.trim()
        : payload && typeof payload === 'object'
          ? String(payload.recipeId || payload.id || '').trim()
          : ''
    const recipe = RECIPES.find((r) => r.id === recipeId)
    if (!recipe) {
      throw new Error('Unknown starter recipe "' + recipeId + '".')
    }

    const clonedActions = recipe.actions.map((act) =>
      normalizeAction(Object.assign({}, cloneData(act), { id: generateId('act') }))
    )

    const newRule = normalizeRule(
      {
        id: generateId('aut'),
        name: recipe.name,
        enabled: true,
        cooldownSec: recipe.cooldownSec,
        runCount: 0,
        lastRunAt: null,
        trigger: cloneData(recipe.trigger),
        actions: clonedActions
      },
      null,
      true
    )

    rules.push(newRule)
    await syncTriggersAndPalette()
    await persistRules()
    const state = buildState()
    pushState()
    return state
  })

  api.ipc.handle('toggleRule', async (payload) => {
    await initPromise
    const input = payload && typeof payload === 'object' ? payload : {}
    const idx = rules.findIndex((r) => r.id === input.id)
    if (idx === -1) {
      throw new Error('Automation rule not found.')
    }
    const nextEnabled =
      typeof input.enabled === 'boolean' ? input.enabled : !rules[idx].enabled
    rules[idx] = Object.assign({}, rules[idx], { enabled: nextEnabled })

    await syncTriggersAndPalette()
    await persistRules()
    const state = buildState()
    pushState()
    return state
  })

  api.ipc.handle('deleteRule', async (payload) => {
    await initPromise
    const input = payload && typeof payload === 'object' ? payload : {}
    const id = typeof payload === 'string' ? payload : input.id
    const idx = rules.findIndex((r) => r.id === id)
    if (idx === -1) {
      throw new Error('Automation rule not found.')
    }
    rules.splice(idx, 1)

    await syncTriggersAndPalette()
    await persistRules()
    const state = buildState()
    pushState()
    return state
  })

  api.ipc.handle('previewRule', async ({ id }) => {
    await initPromise
    const rule = rules.find(r => r.id === id)
    if (!rule) throw new Error('Rule no longer exists.')
    return renderJsonDeep(rule.actions, buildSampleContextForRule(rule, cachedStreamInfo, {}))
  })

  api.ipc.handle('runRule', async (payload) => {
    await initPromise
    const input = payload && typeof payload === 'object' ? payload : {}
    const id = typeof payload === 'string' ? payload : input.id
    const hasTestContext = input.testContext && typeof input.testContext === 'object'
    const result = await executeRule(id, {
      triggerSummary: hasTestContext ? 'Manual test run' : 'Manual run',
      bypassEnabled: true,
      bypassCooldown: true,
      useSampleContext: true,
      context: hasTestContext ? input.testContext : {}
    })
    return {
      state: buildState(),
      result
    }
  })

  api.ipc.handle('clearLog', async () => {
    await initPromise
    runLog = []
    const state = buildState()
    pushState()
    return state
  })
})()
