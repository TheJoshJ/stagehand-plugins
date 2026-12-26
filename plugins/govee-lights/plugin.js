// Sandboxed Govee Lights plugin worker for Stagehand (v2.0.0)
// Runs in the background with NO Node.js access; every call goes through window.stagehandPlugin.

const COLOR_MAP = {
  red: '#ef4444',
  crimson: '#c83232',
  orange: '#f97316',
  yellow: '#eab308',
  gold: '#f59e0b',
  green: '#22c55e',
  emerald: '#10b981',
  teal: '#14b8a6',
  cyan: '#06b6d4',
  blue: '#3b82f6',
  indigo: '#6366f1',
  purple: '#a855f7',
  magenta: '#d946ef',
  pink: '#ec4899',
  white: '#ffffff',
  warm: '#ffd28a',
  cool: '#cfe8ff'
}

const RANDOM_PALETTE = [
  '#ef4444',
  '#f97316',
  '#eab308',
  '#22c55e',
  '#06b6d4',
  '#3b82f6',
  '#a855f7',
  '#ec4899'
]

// Rules listen to Channel Point redemptions or to one of these Twitch events.
const EVENT_TRIGGERS = {
  'any-sub': { label: 'Any sub', types: ['sub', 'resub', 'gift_sub'] },
  sub: { label: 'New sub', types: ['sub'] },
  resub: { label: 'Resub', types: ['resub'] },
  gift_sub: { label: 'Gifted subs', types: ['gift_sub'] },
  cheer: { label: 'Bits cheered', types: ['cheer'] },
  follow: { label: 'New follower', types: ['follow'] },
  raid: { label: 'Raid', types: ['raid'] }
}

const MAX_PALETTE = 16
const MAX_RECENT = 12

let rules = []
let devices = [] // { device, sku, deviceName, selected }
let steadyState = { color: '#ffffff', powerOn: true, brightness: 100 }
let lastColor = '#ffffff'
let recentTriggers = []
let revertTimer = null
let activeRevertUntil = null
let pendingRevertType = null
let livePower = true
let liveBrightness = 100
let initialized = false

function makeId() {
  return 'rule-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
}

function normalizeHex(hex) {
  const clean = String(hex || '').trim().replace(/^#/, '')
  if (!/^[0-9a-f]{6}$/i.test(clean)) return null
  return '#' + clean.toLowerCase()
}

function hexToRgbInt(hex) {
  const norm = normalizeHex(hex)
  if (!norm) return null
  return parseInt(norm.slice(1), 16)
}

function parseColorInput(text) {
  const raw = String(text || '').trim().toLowerCase()
  if (!raw) return null
  if (COLOR_MAP[raw]) return COLOR_MAP[raw]
  const hexMatch = /#?[0-9a-f]{6}/i.exec(raw)
  if (hexMatch) return normalizeHex(hexMatch[0])
  for (const [name, hex] of Object.entries(COLOR_MAP)) {
    if (raw.includes(name)) return hex
  }
  return null
}

// 'random' picks from the rule's palette, 'random-any' picks from every RGB color.
function sanitizeRule(raw) {
  const trigger = Object.hasOwn(EVENT_TRIGGERS, raw?.trigger) ? raw.trigger : 'redemption'
  const isReward = trigger === 'redemption'
  const actionTypes = ['color', 'random', 'random-any', 'power', 'brightness']
  if (isReward) actionTypes.push('viewer-color')
  const actionType = actionTypes.includes(raw?.actionType) ? raw.actionType : 'color'
  // Rules saved before palettes were editable keep the original colors.
  const palette = Array.isArray(raw?.palette)
    ? [...new Set(raw.palette.map(normalizeHex).filter(Boolean))].slice(0, MAX_PALETTE)
    : [...RANDOM_PALETTE]
  const revertRaw = Number(raw?.revertSeconds ?? 0)
  const brightnessRaw = Number(raw?.brightness ?? 100)
  return {
    id: typeof raw?.id === 'string' && raw.id ? raw.id : makeId(),
    enabled: raw?.enabled !== false,
    trigger,
    // Event rules use the event label as their title in lists, history and logs.
    rewardTitle: isReward ? String(raw?.rewardTitle || '').trim() : EVENT_TRIGGERS[trigger].label,
    rewardId: isReward && typeof raw?.rewardId === 'string' && raw.rewardId ? raw.rewardId : undefined,
    actionType,
    palette,
    color: normalizeHex(raw?.color) || '#c83232',
    brightness: Number.isFinite(brightnessRaw) ? Math.max(1, Math.min(100, Math.round(brightnessRaw))) : 100,
    powerOn: raw?.powerOn === true,
    revertSeconds: Number.isFinite(revertRaw) && revertRaw > 0 ? Math.min(3600, Math.round(revertRaw)) : 0
  }
}

async function ensureInitialized() {
  if (initialized) return
  initialized = true

  const stored = (await window.stagehandPlugin.storage.getAll()) || {}
  if (Array.isArray(stored.devices)) {
    devices = stored.devices.filter((d) => d && d.device && d.sku)
  }
  if (stored.steadyState && typeof stored.steadyState === 'object') {
    steadyState = {
      color: normalizeHex(stored.steadyState.color) || '#ffffff',
      powerOn: stored.steadyState.powerOn !== false,
      brightness: Number(stored.steadyState.brightness) || 100
    }
  }
  if (typeof stored.lastColor === 'string' && normalizeHex(stored.lastColor)) {
    lastColor = normalizeHex(stored.lastColor)
    if (!stored.steadyState) steadyState.color = lastColor
  }
  if (Array.isArray(stored.recentTriggers)) {
    recentTriggers = stored.recentTriggers.slice(0, MAX_RECENT)
  }
  livePower = steadyState.powerOn !== false
  liveBrightness = steadyState.brightness || 100

  if (Array.isArray(stored.rules)) {
    rules = stored.rules.map(sanitizeRule).filter((r) => r.rewardTitle)
  } else {
    // Migrate legacy single rewardTitle setting on first run of v1.1.0
    const settings = (await window.stagehandPlugin.settings.getAll()) || {}
    const legacyTitle = String(settings.rewardTitle || '').trim()
    if (legacyTitle) {
      rules = [
        sanitizeRule({
          id: 'rule-legacy-default',
          enabled: true,
          rewardTitle: legacyTitle,
          actionType: 'viewer-color',
          color: '#c83232',
          revertSeconds: 0
        })
      ]
      await window.stagehandPlugin.storage.set('rules', rules)
    }
  }
}

async function persistRules() {
  await window.stagehandPlugin.storage.set('rules', rules)
}

async function persistDevices() {
  await window.stagehandPlugin.storage.set('devices', devices)
}

async function persistSteadyState() {
  await window.stagehandPlugin.storage.set('steadyState', steadyState)
  await window.stagehandPlugin.storage.set('lastColor', lastColor)
}

async function buildStateSnapshot() {
  await ensureInitialized()
  const settings = (await window.stagehandPlugin.settings.getAll()) || {}
  const hasApiKey = await window.stagehandPlugin.secrets.has('apiKey')
  const fallbackDevice =
    settings.deviceMac && settings.sku
      ? {
          device: String(settings.deviceMac).trim(),
          sku: String(settings.sku).trim(),
          deviceName: `Configured (${settings.sku})`
        }
      : null
  return {
    rules,
    devices,
    fallbackDevice,
    hasApiKey: Boolean(hasApiKey),
    lastColor,
    steadyState,
    live: { powerOn: livePower, brightness: liveBrightness, color: lastColor },
    activeRevertUntil,
    revertActionType: activeRevertUntil ? pendingRevertType : null,
    recentTriggers
  }
}

async function emitState() {
  try {
    const snap = await buildStateSnapshot()
    window.stagehandPlugin.ipc.emit('stateChanged', snap)
  } catch {
    // ignore if no panel open
  }
}

async function resolveTargetDevices() {
  await ensureInitialized()
  const selected = devices.filter((d) => d.selected && d.device && d.sku)
  if (selected.length > 0) return selected

  const settings = (await window.stagehandPlugin.settings.getAll()) || {}
  if (settings.deviceMac && settings.sku) {
    return [
      {
        device: String(settings.deviceMac).trim(),
        sku: String(settings.sku).trim(),
        deviceName: String(settings.sku).trim()
      }
    ]
  }
  throw new Error('No Govee device selected. Open Settings and refresh devices, or enter a Device ID and SKU there.')
}

async function sendCapabilityToDevice(target, capability) {
  const res = await window.stagehandPlugin.http.fetch(
    'https://openapi.api.govee.com/router/api/v1/device/control',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Govee-API-Key': '{{secret:apiKey}}'
      },
      body: JSON.stringify({
        requestId: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        payload: {
          sku: target.sku,
          device: target.device,
          capability
        }
      })
    }
  )
  if (!res.ok) {
    throw new Error(`Govee API ${res.status}: ${res.bodyText.slice(0, 140)}`)
  }
}

async function sendCapabilityAll(capability) {
  const targets = await resolveTargetDevices()
  const results = await Promise.allSettled(
    targets.map((t) => sendCapabilityToDevice(t, capability))
  )
  const failed = results.filter((r) => r.status === 'rejected')
  if (failed.length === results.length) {
    const first = failed[0].reason
    throw first instanceof Error ? first : new Error(String(first))
  }
  return targets.length
}

function clearRevertTimer() {
  if (revertTimer) {
    clearTimeout(revertTimer)
    revertTimer = null
  }
  activeRevertUntil = null
  pendingRevertType = null
}

async function applyColorRaw(hex, isPermanent) {
  const rgbInt = hexToRgbInt(hex)
  if (rgbInt === null) throw new Error(`Invalid color: ${hex}`)
  const norm = normalizeHex(hex)
  await sendCapabilityAll({
    type: 'devices.capabilities.color_setting',
    instance: 'colorRgb',
    value: rgbInt
  })
  lastColor = norm
  livePower = true
  if (isPermanent) {
    clearRevertTimer()
    steadyState = { ...steadyState, color: norm, powerOn: true }
    await persistSteadyState()
  }
  return norm
}

async function applyPowerRaw(on, isPermanent) {
  await sendCapabilityAll({
    type: 'devices.capabilities.on_off',
    instance: 'powerSwitch',
    value: on ? 1 : 0
  })
  livePower = Boolean(on)
  if (isPermanent) {
    clearRevertTimer()
    steadyState = { ...steadyState, powerOn: Boolean(on) }
    await persistSteadyState()
  }
}

async function applyBrightnessRaw(value, isPermanent) {
  const clamped = Math.max(1, Math.min(100, Math.round(Number(value) || 100)))
  await sendCapabilityAll({
    type: 'devices.capabilities.range',
    instance: 'brightness',
    value: clamped
  })
  liveBrightness = clamped
  livePower = true
  if (isPermanent) {
    clearRevertTimer()
    steadyState = { ...steadyState, brightness: clamped, powerOn: true }
    await persistSteadyState()
  }
  return clamped
}

async function performRevert(actionType) {
  try {
    if (actionType === 'power') {
      await applyPowerRaw(steadyState.powerOn !== false, false)
      if (steadyState.powerOn !== false && steadyState.color) {
        await applyColorRaw(steadyState.color, false)
      }
    } else if (actionType === 'brightness') {
      await applyBrightnessRaw(steadyState.brightness || 100, false)
    } else if (actionType === 'full') {
      if (steadyState.powerOn === false) {
        await applyPowerRaw(false, false)
      } else {
        await applyColorRaw(steadyState.color || '#ffffff', false)
        await applyBrightnessRaw(steadyState.brightness || 100, false)
      }
    } else {
      await applyColorRaw(steadyState.color || '#ffffff', false)
    }
    window.stagehandPlugin.log.info(`Reverted lights back to steady state (${steadyState.color})`)
  } catch (err) {
    window.stagehandPlugin.log.error(
      `Auto-revert failed: ${err instanceof Error ? err.message : String(err)}`
    )
    throw err
  } finally {
    void emitState()
  }
}

function scheduleRevert(seconds, actionType) {
  clearRevertTimer()
  activeRevertUntil = Date.now() + seconds * 1000
  pendingRevertType = actionType
  revertTimer = setTimeout(async () => {
    revertTimer = null
    activeRevertUntil = null
    pendingRevertType = null
    try {
      await performRevert(actionType)
    } catch {
      // already logged
    }
  }, seconds * 1000)
}

async function recordTrigger(entry) {
  recentTriggers = [entry, ...recentTriggers].slice(0, MAX_RECENT)
  await window.stagehandPlugin.storage.set('recentTriggers', recentTriggers)
  void emitState()
}

async function executeRule(rule, context) {
  await ensureInitialized()
  const isPermanent = !rule.revertSeconds || rule.revertSeconds <= 0
  let summary = ''

  if (rule.actionType === 'color') {
    const hex = await applyColorRaw(rule.color, isPermanent)
    summary = `Color ${hex}`
  } else if (rule.actionType === 'viewer-color') {
    const hex = parseColorInput(context.message)
    if (!hex) {
      const msg = `Unrecognized color input "${context.message || ''}"`
      window.stagehandPlugin.log.warn(`${rule.rewardTitle} (${context.user}): ${msg}`)
      await recordTrigger({
        timestamp: Date.now(),
        rewardTitle: rule.rewardTitle,
        user: context.user,
        summary: msg,
        ok: false
      })
      return { ok: false, error: msg }
    }
    await applyColorRaw(hex, isPermanent)
    summary = `Color ${hex}`
  } else if (rule.actionType === 'random') {
    const palette = rule.palette.length ? rule.palette : RANDOM_PALETTE
    const pool = palette.filter((c) => c !== lastColor)
    const picked = pool[Math.floor(Math.random() * pool.length)] || palette[0]
    await applyColorRaw(picked, isPermanent)
    summary = `Palette ${picked}`
  } else if (rule.actionType === 'random-any') {
    // Skip 0, black turns the light off.
    const rgb = 1 + Math.floor(Math.random() * 0xffffff)
    const picked = await applyColorRaw('#' + rgb.toString(16).padStart(6, '0'), isPermanent)
    summary = `Random ${picked}`
  } else if (rule.actionType === 'power') {
    await applyPowerRaw(rule.powerOn, isPermanent)
    summary = rule.powerOn ? 'Power On' : 'Power Off'
  } else if (rule.actionType === 'brightness') {
    const lvl = await applyBrightnessRaw(rule.brightness, isPermanent)
    summary = `Brightness ${lvl}%`
  }

  if (!isPermanent) {
    scheduleRevert(rule.revertSeconds, rule.actionType)
    summary += ` (${rule.revertSeconds}s)`
  }

  window.stagehandPlugin.log.info(
    `Triggered "${rule.rewardTitle}" by ${context.user} -> ${summary}`
  )
  await recordTrigger({
    timestamp: Date.now(),
    rewardTitle: rule.rewardTitle,
    user: context.user,
    summary,
    ok: true
  })
  return { ok: true, summary }
}

async function fetchDevicesFromApi() {
  await ensureInitialized()
  const res = await window.stagehandPlugin.http.fetch(
    'https://openapi.api.govee.com/router/api/v1/user/devices',
    {
      method: 'GET',
      headers: {
        'Govee-API-Key': '{{secret:apiKey}}'
      }
    }
  )
  if (!res.ok) {
    throw new Error(`Govee API ${res.status}: ${res.bodyText.slice(0, 160)}`)
  }
  const parsed = JSON.parse(res.bodyText)
  const list = Array.isArray(parsed?.data) ? parsed.data : []
  const settings = (await window.stagehandPlugin.settings.getAll()) || {}
  const prevSelected = new Set(devices.filter((d) => d.selected).map((d) => d.device))
  const hadAnySelected = prevSelected.size > 0

  devices = list.map((d, idx) => {
    const isSelected = hadAnySelected
      ? prevSelected.has(d.device)
      : settings.deviceMac
        ? String(d.device).toLowerCase() === String(settings.deviceMac).trim().toLowerCase()
        : idx === 0
    return {
      device: String(d.device),
      sku: String(d.sku),
      deviceName: String(d.deviceName || d.sku || 'Govee Light'),
      selected: isSelected
    }
  })

  // Ensure at least one device is selected if any exist
  if (devices.length > 0 && !devices.some((d) => d.selected)) {
    devices[0].selected = true
  }

  await persistDevices()
  void emitState()
  return devices
}

function ruleMatches(rule, evt) {
  if (rule.trigger !== 'redemption') return EVENT_TRIGGERS[rule.trigger].types.includes(evt.type)
  const title = String(evt.meta?.rewardTitle || '').trim().toLowerCase()
  return evt.type === 'redemption' && Boolean(title) && rule.rewardTitle.toLowerCase() === title
}

// Listen for Channel Point redemptions and Twitch events in the background
window.stagehandPlugin.twitch.onEvent(async (evt) => {
  if (!evt) return
  await ensureInitialized()

  const matched = rules.filter((r) => r.enabled && ruleMatches(r, evt))
  if (matched.length === 0) return

  for (const rule of matched) {
    try {
      await executeRule(rule, {
        user: evt.userDisplayName || evt.userName || 'Viewer',
        message: evt.message || ''
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      window.stagehandPlugin.log.error(`Rule "${rule.rewardTitle}" failed: ${msg}`)
      await recordTrigger({
        timestamp: Date.now(),
        rewardTitle: rule.rewardTitle,
        user: evt.userDisplayName || evt.userName || 'Viewer',
        summary: msg,
        ok: false
      })
    }
  }
})

// RPC handlers callable from panel.html
window.stagehandPlugin.ipc.handle('getState', async () => buildStateSnapshot())

window.stagehandPlugin.ipc.handle('saveRule', async (raw) => {
  await ensureInitialized()
  const next = sanitizeRule(raw)
  if (!next.rewardTitle) throw new Error('Reward title is required.')
  if (next.actionType === 'random' && !next.palette.length) throw new Error('Add at least one palette color.')
  const idx = rules.findIndex((r) => r.id === next.id)
  if (idx >= 0) {
    rules[idx] = next
  } else {
    rules.push(next)
  }
  await persistRules()
  void emitState()
  return buildStateSnapshot()
})

window.stagehandPlugin.ipc.handle('deleteRule', async ({ id }) => {
  await ensureInitialized()
  rules = rules.filter((r) => r.id !== id)
  await persistRules()
  void emitState()
  return buildStateSnapshot()
})

window.stagehandPlugin.ipc.handle('toggleRule', async ({ id, enabled }) => {
  await ensureInitialized()
  const hit = rules.find((r) => r.id === id)
  if (hit) {
    hit.enabled = Boolean(enabled)
    await persistRules()
    void emitState()
  }
  return buildStateSnapshot()
})

window.stagehandPlugin.ipc.handle('testRule', async ({ id, sampleMessage }) => {
  await ensureInitialized()
  const rule = rules.find((r) => r.id === id)
  if (!rule) throw new Error('Rule not found.')
  return executeRule(rule, {
    user: 'Test',
    message: sampleMessage || 'purple'
  })
})

window.stagehandPlugin.ipc.handle('setColor', async ({ hex }) => {
  const norm = await applyColorRaw(hex, true)
  void emitState()
  return { hex: norm }
})

window.stagehandPlugin.ipc.handle('setPower', async ({ on }) => {
  await applyPowerRaw(Boolean(on), true)
  void emitState()
  return { on: Boolean(on) }
})

window.stagehandPlugin.ipc.handle('setBrightness', async ({ value }) => {
  const lvl = await applyBrightnessRaw(value, true)
  void emitState()
  return { value: lvl }
})

window.stagehandPlugin.ipc.handle('fetchDevices', async () => fetchDevicesFromApi())

window.stagehandPlugin.ipc.handle('toggleDevice', async ({ device, selected }) => {
  await ensureInitialized()
  const hit = devices.find((d) => d.device === device)
  if (hit) {
    hit.selected = Boolean(selected)
    await persistDevices()
    void emitState()
  }
  return buildStateSnapshot()
})

window.stagehandPlugin.ipc.handle('revertNow', async () => {
  await ensureInitialized()
  const type = activeRevertUntil ? pendingRevertType || 'color' : 'full'
  clearRevertTimer()
  await performRevert(type)
  return buildStateSnapshot()
})

window.stagehandPlugin.ipc.handle('setDefaults', async (raw) => {
  await ensureInitialized()
  const next = { ...steadyState }
  const color = normalizeHex(raw?.color)
  if (color) next.color = color
  const b = Number(raw?.brightness)
  if (Number.isFinite(b) && b > 0) next.brightness = Math.max(1, Math.min(100, Math.round(b)))
  if (typeof raw?.powerOn === 'boolean') next.powerOn = raw.powerOn
  steadyState = next
  await window.stagehandPlugin.storage.set('steadyState', steadyState)
  void emitState()
  return buildStateSnapshot()
})

window.stagehandPlugin.ipc.handle('getTwitchRewards', async () => {
  if (typeof window.stagehandPlugin.twitch.getRewards === 'function') {
    return window.stagehandPlugin.twitch.getRewards()
  }
  return []
})

// Settings (including the API key) are saved beside the plugin's own page: keep it current.
window.stagehandPlugin.settings.onChange(() => void emitState())

void ensureInitialized().then(() => {
  window.stagehandPlugin.log.info('Govee Lights v2.0.0 worker ready')
})

window.stagehandPlugin.ipc.handle('applyScene', async ({ color, brightness, group, powerOn = true }) => {
  const rgb = hexToRgbInt(color)
  if (rgb === null || !Number.isInteger(brightness) || brightness < 1 || brightness > 100 || !Array.isArray(group)) throw new Error('Invalid scene')
  const selected = await resolveTargetDevices()
  const targets = selected.filter(d => !group.length || group.includes(d.device))
  if (!targets.length) throw new Error('Select the lights for this scene in Settings')
  const results = await Promise.allSettled(targets.map(async d => {
    await sendCapabilityToDevice(d, { type: 'devices.capabilities.on_off', instance: 'powerSwitch', value: powerOn ? 1 : 0 })
    if (!powerOn) return
    await sendCapabilityToDevice(d, { type: 'devices.capabilities.color_setting', instance: 'colorRgb', value: rgb })
    await sendCapabilityToDevice(d, { type: 'devices.capabilities.range', instance: 'brightness', value: brightness })
  }))
  const failed = results.filter(r => r.status === 'rejected').length
  if (failed) throw new Error(failed + ' of ' + targets.length + ' lights failed to respond')
  if (targets.length === selected.length) {
    lastColor = normalizeHex(color)
    liveBrightness = brightness
    livePower = Boolean(powerOn)
  }
  await emitState()
  return targets.length
})
