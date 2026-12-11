/// <reference path="../../sdk/stagehand-plugin.d.ts" />
(async function () {
  const api = window.stagehandPlugin

  const STORAGE_KEY = 'config'
  const DEFAULT_OVERLAY_BASE = 'http://127.0.0.1:47291/p/stream-alerts'
  const MAX_QUEUE_SIZE = 50
  const MAX_HISTORY_SIZE = 30

  const RULE_TYPES = ['sub', 'resub', 'gift_sub', 'cheer', 'follow', 'raid', 'redemption']
  const ALERT_TYPES = RULE_TYPES.concat(['custom'])
  const LAYOUTS = ['card', 'banner', 'minimal']
  const POSITIONS = ['top', 'center', 'bottom']
  const ANIMATIONS = ['slide', 'pop', 'fade']
  const SOUND_PRESETS = ['chime', 'fanfare', 'coins', 'horn', 'soft', 'none']
  const SOUND_PRESET_DURATIONS = {
    chime: 0.9,
    fanfare: 1.4,
    coins: 1.0,
    horn: 1.2,
    soft: 0.8,
    none: 0
  }
  const DURATION_MODES = ['fixed', 'match_media']
  const GOAL_KINDS = ['subs', 'followers', 'bits', 'custom']
  const GOAL_MODES = ['session', 'total']
  const TEMPLATE_TOKEN_RE = /\{(user|amount|months|tier|bits|viewers|reward|message)\}/gi
  const CHEER_PREFIX_RE = /\b(?:cheer|doodlecheer|biblethump|cheerwhal|corgo|uni|showlove|party|seemsgood|pride|kappa|frankerz|heyguys|dansgame|elegiggle|trihard|kreygasm|4head|swiftrage|notlikethis|failfish|vohiyo|pjsalt|mrdestructoid|bday|ripcheer|shamrock|anon|bitboss|streamlabs|muxy)\d+\b/gi
  const URL_RE = /\bhttps?:\/\/\S+|\bwww\.\S+/gi
  const OWN_OVERLAY_MEDIA_PATH_RE = /^\/p\/stream-alerts\/media\/m_[a-f0-9]+\.[a-z0-9]+$/i
  const OWN_PLUGIN_MEDIA_URL_RE = /^stagehand-plugin:\/\/stream-alerts\/__media__\/m_[a-f0-9]+\.[a-z0-9]+$/i

  const DEFAULT_GLOBAL = {
    paused: false,
    muted: false,
    masterVolume: 0.75,
    layout: 'card',
    position: 'top',
    animation: 'slide',
    gapMs: 700,
    ttsVoice: null,
    ttsRate: 1.0,
    ttsPitch: 1.0,
    ttsVolume: 0.9,
    ttsMaxLength: 240
  }

  function makeRuleDefaults(overrides) {
    return {
      enabled: true,
      label: 'Alert',
      accentColor: '#e53935',
      headlineTemplate: '{user}',
      subtextTemplate: '',
      durationSec: 6,
      durationMode: 'fixed',
      soundPreset: 'chime',
      soundVolume: 1.0,
      soundDurationSec: null,
      soundAssetId: null,
      soundOverlayUrl: null,
      soundPanelUrl: null,
      soundName: null,
      mediaAssetId: null,
      mediaOverlayUrl: null,
      mediaPanelUrl: null,
      mediaKind: null,
      mediaName: null,
      mediaDurationSec: null,
      videoAudioEnabled: false,
      minAmount: 0,
      ttsEnabled: false,
      ttsVoice: null,
      ttsRate: null,
      ttsPitch: null,
      ttsVolume: null,
      ttsMinAmount: 0,
      ...overrides
    }
  }

  const DEFAULT_RULES = {
    sub: makeRuleDefaults({
      label: 'New Sub',
      accentColor: '#e53935',
      headlineTemplate: '{user} just subscribed!',
      subtextTemplate: '{tier}',
      durationSec: 6,
      soundPreset: 'fanfare'
    }),
    resub: makeRuleDefaults({
      label: 'Resub',
      accentColor: '#f97316',
      headlineTemplate: '{user} resubscribed for {months} months!',
      subtextTemplate: '{tier}',
      durationSec: 6,
      soundPreset: 'fanfare'
    }),
    gift_sub: makeRuleDefaults({
      label: 'Gift Subs',
      accentColor: '#f59e0b',
      headlineTemplate: '{user} gifted {amount} subs!',
      subtextTemplate: '{tier}',
      durationSec: 7,
      soundPreset: 'fanfare'
    }),
    cheer: makeRuleDefaults({
      label: 'Cheer / Bits',
      accentColor: '#eab308',
      headlineTemplate: '{user} cheered {bits} bits!',
      subtextTemplate: '',
      durationSec: 6,
      soundPreset: 'coins'
    }),
    follow: makeRuleDefaults({
      label: 'New Follower',
      accentColor: '#22c55e',
      headlineTemplate: '{user} followed!',
      subtextTemplate: 'Welcome to the stream',
      durationSec: 5,
      soundPreset: 'soft'
    }),
    raid: makeRuleDefaults({
      label: 'Raid',
      accentColor: '#ef4444',
      headlineTemplate: '{user} raided with {viewers} viewers!',
      subtextTemplate: 'Welcome raiders!',
      durationSec: 8,
      soundPreset: 'horn'
    }),
    redemption: makeRuleDefaults({
      label: 'Channel Points',
      accentColor: '#14b8a6',
      headlineTemplate: '{user} redeemed {reward}',
      subtextTemplate: '{amount} pts',
      durationSec: 5,
      soundPreset: 'chime'
    })
  }

  const DEFAULT_GOAL = {
    enabled: true,
    kind: 'subs',
    mode: 'session',
    title: 'Sub Goal',
    startValue: 0,
    current: 0,
    target: 50,
    accentColor: '#e53935',
    showPercent: true,
    autoTrack: true
  }

  let config = createDefaultConfig()
  let activeAlert = null
  let queue = []
  let extraGoals = []
  let history = []
  let seq = 0
  let overlayBaseUrl = ''
  let lastStreamInfo = null
  let lastSyncedTwitchTotal = null
  let lastBadge = undefined
  let playTimer = null
  let gapTimer = null
  let inGap = false
  let alertCounter = 0
  let persistChain = Promise.resolve()

  function getErrorMessage(err) {
    if (err instanceof Error && err.message) return err.message
    return String(err || 'Unknown error')
  }

  function generateAlertId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
    alertCounter += 1
    return 'alert_' + Date.now().toString(36) + '_' + alertCounter.toString(36) + '_' + Math.random().toString(36).slice(2, 6)
  }

  function createDefaultConfig() {
    const rules = {}
    for (const type of RULE_TYPES) {
      rules[type] = { ...DEFAULT_RULES[type] }
    }
    return {
      global: { ...DEFAULT_GLOBAL },
      rules,
      goal: { ...DEFAULT_GOAL }
    }
  }

  function cloneConfig(src) {
    const rules = {}
    for (const type of RULE_TYPES) {
      rules[type] = { ...src.rules[type] }
    }
    return {
      global: { ...src.global },
      rules,
      goal: { ...src.goal }
    }
  }

  function cloneAlert(alert) {
    return alert ? { ...alert } : null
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

  function sanitizeNumber(raw, min, max, integer) {
    if (raw === null || raw === '' || typeof raw === 'boolean') return undefined
    let n = Number(raw)
    if (!Number.isFinite(n)) return undefined
    n = Math.min(max, Math.max(min, n))
    return integer ? Math.round(n) : Math.round(n * 1000) / 1000
  }

  function sanitizeNullableString(raw, maxLen) {
    if (raw === null) return null
    if (typeof raw !== 'string') return undefined
    const trimmed = raw.trim()
    return trimmed ? trimmed.slice(0, maxLen) : null
  }

  function sanitizeOwnMediaUrl(raw) {
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    if (!trimmed || trimmed.length > 1000) return null
    if (OWN_OVERLAY_MEDIA_PATH_RE.test(trimmed)) return trimmed
    if (OWN_PLUGIN_MEDIA_URL_RE.test(trimmed)) return trimmed
    try {
      const u = new URL(trimmed)
      if (
        u.protocol === 'http:' &&
        (u.hostname === '127.0.0.1' || u.hostname === 'localhost') &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        OWN_OVERLAY_MEDIA_PATH_RE.test(u.pathname)
      ) {
        return trimmed
      }
    } catch {
      return null
    }
    return null
  }

  function sanitizeGlobalPatch(patch) {
    const out = {}
    if (!patch || typeof patch !== 'object') return out
    if (typeof patch.paused === 'boolean') out.paused = patch.paused
    if (typeof patch.muted === 'boolean') out.muted = patch.muted
    if (Object.prototype.hasOwnProperty.call(patch, 'masterVolume')) {
      const v = sanitizeNumber(patch.masterVolume, 0, 1, false)
      if (v !== undefined) out.masterVolume = v
    }
    if (typeof patch.layout === 'string' && LAYOUTS.indexOf(patch.layout) !== -1) {
      out.layout = patch.layout
    }
    if (typeof patch.position === 'string' && POSITIONS.indexOf(patch.position) !== -1) {
      out.position = patch.position
    }
    if (typeof patch.animation === 'string' && ANIMATIONS.indexOf(patch.animation) !== -1) {
      out.animation = patch.animation
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'gapMs')) {
      const g = sanitizeNumber(patch.gapMs, 0, 10000, true)
      if (g !== undefined) out.gapMs = g
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'ttsVoice')) {
      const v = sanitizeNullableString(patch.ttsVoice, 200)
      if (v !== undefined) out.ttsVoice = v
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'ttsRate')) {
      const r = sanitizeNumber(patch.ttsRate, 0.5, 2.0, false)
      if (r !== undefined) out.ttsRate = r
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'ttsPitch')) {
      const p = sanitizeNumber(patch.ttsPitch, 0.5, 2.0, false)
      if (p !== undefined) out.ttsPitch = p
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'ttsVolume')) {
      const v = sanitizeNumber(patch.ttsVolume, 0, 1, false)
      if (v !== undefined) out.ttsVolume = v
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'ttsMaxLength')) {
      const m = sanitizeNumber(patch.ttsMaxLength, 40, 500, true)
      if (m !== undefined) out.ttsMaxLength = m
    }
    return out
  }

  function sanitizeNullableNumber(raw, min, max, integer) {
    if (raw === null) return null
    return sanitizeNumber(raw, min, max, integer)
  }

  function sanitizeRulePatch(patch) {
    const out = {}
    if (!patch || typeof patch !== 'object') return out
    if (typeof patch.enabled === 'boolean') out.enabled = patch.enabled
    if (typeof patch.label === 'string') {
      const trimmed = patch.label.trim().slice(0, 64)
      if (trimmed) out.label = trimmed
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'accentColor')) {
      const color = sanitizeColor(patch.accentColor)
      if (color) out.accentColor = color
    }
    if (typeof patch.headlineTemplate === 'string') {
      out.headlineTemplate = patch.headlineTemplate.slice(0, 240)
    }
    if (typeof patch.subtextTemplate === 'string') {
      out.subtextTemplate = patch.subtextTemplate.slice(0, 240)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'durationSec')) {
      const d = sanitizeNumber(patch.durationSec, 1, 30, false)
      if (d !== undefined) out.durationSec = d
    }
    if (typeof patch.durationMode === 'string' && DURATION_MODES.indexOf(patch.durationMode) !== -1) {
      out.durationMode = patch.durationMode
    }
    if (typeof patch.soundPreset === 'string' && SOUND_PRESETS.indexOf(patch.soundPreset) !== -1) {
      out.soundPreset = patch.soundPreset
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'soundVolume')) {
      const v = sanitizeNumber(patch.soundVolume, 0, 1, false)
      if (v !== undefined) out.soundVolume = v
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'soundDurationSec')) {
      const d = sanitizeNullableNumber(patch.soundDurationSec, 0, 60, false)
      if (d !== undefined) out.soundDurationSec = d
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'soundAssetId')) {
      const v = sanitizeNullableString(patch.soundAssetId, 200)
      if (v !== undefined) out.soundAssetId = v
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'soundOverlayUrl')) {
      const v = sanitizeNullableString(patch.soundOverlayUrl, 1000)
      if (v !== undefined) out.soundOverlayUrl = v
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'soundPanelUrl')) {
      const v = sanitizeNullableString(patch.soundPanelUrl, 1000)
      if (v !== undefined) out.soundPanelUrl = v
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'soundName')) {
      const v = sanitizeNullableString(patch.soundName, 200)
      if (v !== undefined) out.soundName = v
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'mediaAssetId')) {
      const v = sanitizeNullableString(patch.mediaAssetId, 200)
      if (v !== undefined) out.mediaAssetId = v
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'mediaOverlayUrl')) {
      const v = sanitizeNullableString(patch.mediaOverlayUrl, 1000)
      if (v !== undefined) out.mediaOverlayUrl = v
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'mediaPanelUrl')) {
      const v = sanitizeNullableString(patch.mediaPanelUrl, 1000)
      if (v !== undefined) out.mediaPanelUrl = v
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'mediaKind')) {
      if (patch.mediaKind === null) out.mediaKind = null
      else if (patch.mediaKind === 'image' || patch.mediaKind === 'video') {
        out.mediaKind = patch.mediaKind
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'mediaName')) {
      const v = sanitizeNullableString(patch.mediaName, 200)
      if (v !== undefined) out.mediaName = v
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'mediaDurationSec')) {
      const d = sanitizeNullableNumber(patch.mediaDurationSec, 0, 60, false)
      if (d !== undefined) out.mediaDurationSec = d
    }
    if (typeof patch.videoAudioEnabled === 'boolean') {
      out.videoAudioEnabled = patch.videoAudioEnabled
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'minAmount')) {
      const m = sanitizeNumber(patch.minAmount, 0, 10000000, true)
      if (m !== undefined) out.minAmount = m
    }
    if (typeof patch.ttsEnabled === 'boolean') out.ttsEnabled = patch.ttsEnabled
    if (Object.prototype.hasOwnProperty.call(patch, 'ttsVoice')) {
      const v = sanitizeNullableString(patch.ttsVoice, 200)
      if (v !== undefined) out.ttsVoice = v
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'ttsRate')) {
      const r = sanitizeNullableNumber(patch.ttsRate, 0.5, 2.0, false)
      if (r !== undefined) out.ttsRate = r
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'ttsPitch')) {
      const p = sanitizeNullableNumber(patch.ttsPitch, 0.5, 2.0, false)
      if (p !== undefined) out.ttsPitch = p
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'ttsVolume')) {
      const v = sanitizeNullableNumber(patch.ttsVolume, 0, 1, false)
      if (v !== undefined) out.ttsVolume = v
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'ttsMinAmount')) {
      const m = sanitizeNumber(patch.ttsMinAmount, 0, 10000000, true)
      if (m !== undefined) out.ttsMinAmount = m
    }
    return out
  }

  function sanitizeGoalPatch(patch) {
    const out = {}
    if (!patch || typeof patch !== 'object') return out
    if (typeof patch.enabled === 'boolean') out.enabled = patch.enabled
    if (typeof patch.kind === 'string' && GOAL_KINDS.indexOf(patch.kind) !== -1) {
      out.kind = patch.kind
    }
    if (typeof patch.mode === 'string' && GOAL_MODES.indexOf(patch.mode) !== -1) {
      out.mode = patch.mode
    }
    if (typeof patch.title === 'string') {
      out.title = patch.title.trim().slice(0, 80)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'startValue')) {
      const s = sanitizeNumber(patch.startValue, 0, 100000000, true)
      if (s !== undefined) out.startValue = s
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'current')) {
      const c = sanitizeNumber(patch.current, 0, 100000000, true)
      if (c !== undefined) out.current = c
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'target')) {
      const t = sanitizeNumber(patch.target, 1, 100000000, true)
      if (t !== undefined) out.target = t
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'accentColor')) {
      const color = sanitizeColor(patch.accentColor)
      if (color) out.accentColor = color
    }
    if (typeof patch.showPercent === 'boolean') out.showPercent = patch.showPercent
    if (typeof patch.autoTrack === 'boolean') out.autoTrack = patch.autoTrack
    return out
  }

  function mergeStoredConfig(saved) {
    const merged = createDefaultConfig()
    if (!saved || typeof saved !== 'object') return merged
    if (saved.global && typeof saved.global === 'object') {
      merged.global = { ...merged.global, ...sanitizeGlobalPatch(saved.global) }
    }
    if (saved.rules && typeof saved.rules === 'object') {
      for (const type of RULE_TYPES) {
        if (saved.rules[type] && typeof saved.rules[type] === 'object') {
          merged.rules[type] = {
            ...merged.rules[type],
            ...sanitizeRulePatch(saved.rules[type])
          }
        }
      }
    }
    if (saved.goal && typeof saved.goal === 'object') {
      merged.goal = { ...merged.goal, ...sanitizeGoalPatch(saved.goal) }
    }
    return merged
  }

  function requireRuleType(type) {
    if (typeof type !== 'string' || RULE_TYPES.indexOf(type) === -1) {
      throw new Error('Invalid alert rule type: ' + String(type))
    }
    return type
  }

  function requireMediaSlot(slot) {
    if (slot !== 'media' && slot !== 'sound') {
      throw new Error('Invalid media slot: ' + String(slot))
    }
    return slot
  }

  function getOverlayBase() {
    const base = overlayBaseUrl || DEFAULT_OVERLAY_BASE
    return base.replace(/\/+$/, '')
  }

  function buildState() {
    const base = getOverlayBase()
    return {
      config: cloneConfig(config),
      activeAlert: cloneAlert(activeAlert),
      queue: queue.map(cloneAlert),
      extraGoals: extraGoals.map(g => ({...g})),
      history: history.map(cloneAlert),
      alertsOverlayUrl: base + '/alerts',
      goalOverlayUrl: base + '/goal'
    }
  }

  function emitUiState() {
    try {
      api.ipc.emit('state', buildState())
    } catch (err) {
      api.log.warn('Failed to emit UI state:', getErrorMessage(err))
    }
  }

  function updateBadge() {
    const next = config.global.paused
      ? 'PAUSED'
      : queue.length > 0
        ? String(queue.length)
        : null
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

  async function publishOverlayState() {
    const payload = {
      global: { ...config.global },
      activeAlert: cloneAlert(activeAlert),
      goal: { ...config.goal },
      extraGoals,
      seq
    }
    try {
      const res = await api.overlay.setState(payload)
      if (res && typeof res.url === 'string' && res.url) {
        overlayBaseUrl = res.url
      }
    } catch (err) {
      api.log.warn('Overlay sync error:', getErrorMessage(err))
    }
  }

  function persistConfig() {
    const snapshot = { ...cloneConfig(config), extraGoals: extraGoals.map(g=>({...g})) }
    persistChain = persistChain
      .then(() => api.storage.set(STORAGE_KEY, snapshot))
      .catch((err) => {
        api.log.error('Failed to persist config:', getErrorMessage(err))
      })
    return persistChain
  }

  function syncOverlayAndUi(bumpSeq) {
    if (bumpSeq) seq += 1
    updateBadge()
    emitUiState()
    return publishOverlayState()
  }

  function formatTier(rawTier, isSubEvent) {
    if (rawTier === '1000' || rawTier === 1000) return 'Tier 1'
    if (rawTier === '2000' || rawTier === 2000) return 'Tier 2'
    if (rawTier === '3000' || rawTier === 3000) return 'Tier 3'
    if (typeof rawTier === 'string' && rawTier.trim()) {
      const lower = rawTier.trim().toLowerCase()
      if (lower === 'prime') return 'Prime'
      return rawTier.trim()
    }
    return isSubEvent ? 'Tier 1' : ''
  }

  function renderTemplate(template, tokens) {
    if (typeof template !== 'string' || !template) return ''
    return template
      .replace(TEMPLATE_TOKEN_RE, function (match, key) {
        const lower = String(key).toLowerCase()
        if (Object.prototype.hasOwnProperty.call(tokens, lower)) {
          return String(tokens[lower] == null ? '' : tokens[lower])
        }
        return match
      })
      .replace(/\s{2,}/g, ' ')
      .trim()
  }

  function getEventAmount(type, meta) {
    const m = meta && typeof meta === 'object' ? meta : {}
    if (type === 'gift_sub') return Math.max(1, Math.floor(Number(m.giftCount) || 1))
    if (type === 'cheer') return Math.max(0, Math.floor(Number(m.bits) || 0))
    if (type === 'raid') return Math.max(0, Math.floor(Number(m.viewers) || 0))
    if (type === 'resub') return Math.max(1, Math.floor(Number(m.months) || 1))
    if (type === 'redemption') return Math.max(0, Math.floor(Number(m.rewardCost) || 0))
    return 1
  }

  function cleanMessageForDisplay(raw, type) {
    if (typeof raw !== 'string') return ''
    let text = raw.trim()
    if (type === 'cheer') {
      text = text.replace(CHEER_PREFIX_RE, '')
    }
    return text.replace(/\s{2,}/g, ' ').trim().slice(0, 500)
  }

  function buildTtsText(rawMessage, type) {
    if (typeof rawMessage !== 'string') return ''
    let text = rawMessage.trim()
    if (!text) return ''
    text = text.replace(CHEER_PREFIX_RE, '')
    text = text.replace(URL_RE, '')
    text = text.replace(/\s{2,}/g, ' ').trim()
    const maxLen = Math.max(40, Math.min(500, Number(config.global.ttsMaxLength) || 240))
    if (text.length > maxLen) {
      text = text.slice(0, maxLen).trim()
    }
    return text
  }

  function resolveTtsConfig(rule) {
    const g = config.global
    const r = rule || {}
    return {
      ttsVoice: r.ttsVoice != null ? r.ttsVoice : (g.ttsVoice || null),
      ttsRate: r.ttsRate != null ? r.ttsRate : (Number(g.ttsRate) || 1.0),
      ttsPitch: r.ttsPitch != null ? r.ttsPitch : (Number(g.ttsPitch) || 1.0),
      ttsVolume: r.ttsVolume != null ? r.ttsVolume : (g.ttsVolume != null ? Number(g.ttsVolume) : 0.9)
    }
  }

  function computeAlertDurationMs(opts) {
    const baseSec = Math.max(1, Math.min(30, Number(opts.baseDurationSec) || 6))
    let totalSec = baseSec

    if (opts.durationMode === 'match_media' && opts.mediaKind === 'video' && Number(opts.mediaDurationSec) > 0) {
      totalSec = Math.max(totalSec, Number(opts.mediaDurationSec) + 0.35)
    }

    const soundSec = opts.skipSound
      ? 0
      : opts.soundOverlayUrl
        ? (Number(opts.soundDurationSec) > 0 ? Number(opts.soundDurationSec) : 2.0)
        : (SOUND_PRESET_DURATIONS[opts.soundPreset] || 0)

    if (soundSec > 0) {
      totalSec = Math.max(totalSec, soundSec + 0.5)
    }

    if (opts.ttsEnabled && opts.ttsText) {
      const rate = Math.max(0.5, Math.min(2.0, Number(opts.ttsRate) || 1.0))
      const speechSec = opts.ttsText.length / (14 * rate) + 1.25
      totalSec = Math.max(totalSec, soundSec + 0.35 + speechSec)
    }

    const clampedSec = Math.max(1, Math.min(30, totalSec))
    return Math.round(clampedSec * 1000)
  }

  function buildAlertFromRule(type, rule, event, options) {
    const opts = options && typeof options === 'object' ? options : {}
    const meta = event && event.meta && typeof event.meta === 'object' ? event.meta : {}
    const isSubType = type === 'sub' || type === 'resub' || type === 'gift_sub'
    const user =
      (event && (event.userDisplayName || event.userName)) ||
      (meta.isAnonymous ? 'Anonymous' : 'Someone')
    const amount = getEventAmount(type, meta)
    const months = Math.max(1, Math.floor(Number(meta.months || meta.streakMonths) || 1))
    const bits = Math.max(0, Math.floor(Number(meta.bits) || 0))
    const viewers = Math.max(0, Math.floor(Number(meta.viewers) || 0))
    const reward = typeof meta.rewardTitle === 'string' ? meta.rewardTitle : ''
    const rawMessage = typeof (event && event.message) === 'string' ? event.message.trim() : ''
    const message = cleanMessageForDisplay(rawMessage, type)
    const tier = formatTier(meta.tier, isSubType)

    const tokens = {
      user,
      amount: String(amount),
      months: String(months),
      tier,
      bits: String(bits),
      viewers: String(viewers),
      reward,
      message
    }

    const headline =
      renderTemplate(rule.headlineTemplate, tokens) ||
      (event && typeof event.headline === 'string' && event.headline.trim()) ||
      user + ' — ' + rule.label
    const subtext = renderTemplate(rule.subtextTemplate, tokens)

    const ttsMin = Math.max(0, Number(rule.ttsMinAmount) || 0)
    const meetsTtsMin = opts.forceTts || ttsMin === 0 || amount >= ttsMin
    const ttsEnabled = Boolean((opts.forceTts || rule.ttsEnabled) && meetsTtsMin)
    const ttsText = ttsEnabled ? buildTtsText(rawMessage || message, type) : ''
    const ttsCfg = resolveTtsConfig(rule)

    const skipSound = Boolean(opts.ttsOnly)
    const soundPreset = skipSound ? 'none' : (rule.soundPreset || 'none')
    const soundOverlayUrl = skipSound ? null : (rule.soundOverlayUrl || null)
    const durationMs = computeAlertDurationMs({
      baseDurationSec: rule.durationSec,
      durationMode: rule.durationMode,
      mediaKind: rule.mediaKind,
      mediaDurationSec: rule.mediaDurationSec,
      soundOverlayUrl,
      soundDurationSec: rule.soundDurationSec,
      soundPreset,
      skipSound,
      ttsEnabled,
      ttsText,
      ttsRate: ttsCfg.ttsRate
    })

    return {
      alertId: generateAlertId(),
      type,
      label: rule.label || type,
      isTest: Boolean(opts.isTest),
      headline,
      subtext,
      message,
      accentColor: rule.accentColor,
      durationMs,
      startedAt: null,
      soundPreset,
      soundVolume: rule.soundVolume != null ? rule.soundVolume : 1.0,
      soundOverlayUrl,
      soundName: skipSound ? null : (rule.soundName || null),
      mediaOverlayUrl: rule.mediaOverlayUrl || null,
      mediaPanelUrl: rule.mediaPanelUrl || null,
      mediaKind: rule.mediaKind || null,
      mediaName: rule.mediaName || null,
      videoAudioEnabled: Boolean(rule.videoAudioEnabled),
      ttsEnabled: Boolean(ttsEnabled && ttsText),
      ttsText,
      ttsVoice: ttsCfg.ttsVoice,
      ttsRate: ttsCfg.ttsRate,
      ttsPitch: ttsCfg.ttsPitch,
      ttsVolume: ttsCfg.ttsVolume,
      user: String(user),
      timestamp:
        event && typeof event.timestamp === 'number' && Number.isFinite(event.timestamp)
          ? event.timestamp
          : Date.now()
    }
  }

  function createSampleEvent(type) {
    const now = Date.now()
    switch (type) {
      case 'sub':
        return {
          id: 'test_sub_' + now,
          type: 'sub',
          timestamp: now,
          userId: '1001',
          userName: 'starlight_kai',
          userDisplayName: 'Starlight_Kai',
          headline: 'Starlight_Kai subscribed',
          message: 'Hyped for today\'s stream!',
          meta: { tier: '1000' }
        }
      case 'resub':
        return {
          id: 'test_resub_' + now,
          type: 'resub',
          timestamp: now,
          userId: '1002',
          userName: 'pixelwarden',
          userDisplayName: 'PixelWarden',
          headline: 'PixelWarden resubscribed',
          message: '12 months strong, let\'s go!',
          meta: { tier: '2000', months: 12, streakMonths: 12 }
        }
      case 'gift_sub':
        return {
          id: 'test_gift_' + now,
          type: 'gift_sub',
          timestamp: now,
          userId: '1003',
          userName: 'generous_nova',
          userDisplayName: 'Generous_Nova',
          headline: 'Generous_Nova gifted 5 subs',
          message: '',
          meta: { tier: '1000', giftCount: 5 }
        }
      case 'cheer':
        return {
          id: 'test_cheer_' + now,
          type: 'cheer',
          timestamp: now,
          userId: '1004',
          userName: 'bitwizard',
          userDisplayName: 'BitWizard',
          headline: 'BitWizard cheered 500 bits',
          message: 'Take my energy! Cheer500',
          meta: { bits: 500 }
        }
      case 'follow':
        return {
          id: 'test_follow_' + now,
          type: 'follow',
          timestamp: now,
          userId: '1005',
          userName: 'newcomer_sam',
          userDisplayName: 'Newcomer_Sam',
          headline: 'Newcomer_Sam followed',
          message: '',
          meta: {}
        }
      case 'raid':
        return {
          id: 'test_raid_' + now,
          type: 'raid',
          timestamp: now,
          userId: '1006',
          userName: 'commander_vex',
          userDisplayName: 'Commander_Vex',
          headline: 'Commander_Vex raided with 42 viewers',
          message: '',
          meta: { viewers: 42 }
        }
      case 'redemption':
        return {
          id: 'test_redemption_' + now,
          type: 'redemption',
          timestamp: now,
          userId: '1007',
          userName: 'hydrated_hero',
          userDisplayName: 'Hydrated_Hero',
          headline: 'Hydrated_Hero redeemed Hydrate!',
          message: 'Drink some water!',
          meta: { rewardTitle: 'Hydrate!', rewardCost: 500 }
        }
      default:
        return null
    }
  }

  function recordHistory(alert) {
    history.unshift(cloneAlert(alert))
    if (history.length > MAX_HISTORY_SIZE) {
      history.length = MAX_HISTORY_SIZE
    }
  }

  function clearPlaybackTimers() {
    if (playTimer) {
      clearTimeout(playTimer)
      playTimer = null
    }
    if (gapTimer) {
      clearTimeout(gapTimer)
      gapTimer = null
    }
    inGap = false
  }

  function pumpQueue() {
    if (config.global.paused || activeAlert || inGap || queue.length === 0) {
      return false
    }
    const index = queue.findIndex(item => !item.held)
    if (index < 0) return false
    const [next] = queue.splice(index,1)
    next.startedAt = Date.now()
    activeAlert = next
    recordHistory(next)
    syncOverlayAndUi(true)

    const durationMs = Math.max(500, Number(next.durationMs) || 6000)
    playTimer = setTimeout(function () {
      playTimer = null
      finishActiveAlert()
    }, durationMs)
    return true
  }

  function finishActiveAlert() {
    if (!activeAlert) return
    activeAlert = null
    syncOverlayAndUi(true)

    if (queue.length > 0 && !config.global.paused) {
      const gap = Math.max(0, Number(config.global.gapMs) || 0)
      if (gap > 0) {
        inGap = true
        gapTimer = setTimeout(function () {
          gapTimer = null
          inGap = false
          pumpQueue()
        }, gap)
      } else {
        pumpQueue()
      }
    }
  }

  function enqueueAlert(alert) {
    while (queue.length >= MAX_QUEUE_SIZE) {
      queue.shift()
    }
    queue.push(alert)
    const started = pumpQueue()
    if (!started) {
      updateBadge()
      emitUiState()
    }
    return started
  }

  function skipActiveAlert() {
    const hadActive = Boolean(activeAlert)
    const wasInGap = inGap
    clearPlaybackTimers()
    activeAlert = null

    if (!config.global.paused && queue.length > 0) {
      if (pumpQueue()) return
    }
    if (hadActive || wasInGap) {
      syncOverlayAndUi(true)
    } else {
      updateBadge()
      emitUiState()
    }
  }

  async function setPaused(paused) {
    const nextPaused = Boolean(paused)
    if (config.global.paused === nextPaused) {
      return buildState()
    }
    config.global.paused = nextPaused
    if (nextPaused && gapTimer) {
      clearTimeout(gapTimer)
      gapTimer = null
      inGap = false
    }
    await persistConfig()
    if (!nextPaused && !activeAlert && !inGap && queue.length > 0) {
      if (!pumpQueue()) await syncOverlayAndUi(true)
    } else {
      await syncOverlayAndUi(true)
    }
    return buildState()
  }

  async function setMuted(muted) {
    config.global.muted = Boolean(muted)
    await persistConfig()
    await syncOverlayAndUi(true)
    return buildState()
  }

  function clearQueue() {
    queue = []
    if (gapTimer) {
      clearTimeout(gapTimer)
      gapTimer = null
      inGap = false
    }
    updateBadge()
    emitUiState()
  }

  function removeQueuedAlert(alertId) {
    if (typeof alertId !== 'string' || !alertId.trim()) return false
    const id = alertId.trim()
    const idx = queue.findIndex((item) => item.alertId === id)
    if (idx === -1) return false
    queue.splice(idx, 1)
    updateBadge()
    emitUiState()
    return true
  }

  function replayAlert(alertId) {
    let source = null
    if (typeof alertId === 'string' && alertId.trim()) {
      source = history.find((item) => item.alertId === alertId.trim()) || null
    } else if (history.length > 0) {
      source = history[0]
    }
    if (!source) {
      throw new Error('Alert not found in history.')
    }
    const replayed = {
      ...cloneAlert(source),
      alertId: generateAlertId(),
      startedAt: null,
      timestamp: Date.now()
    }
    enqueueAlert(replayed)
    return replayed
  }

  function extractTwitchTotal(info, kind) {
    if (!info || typeof info !== 'object') return null
    if (kind === 'followers') {
      const followers = Number(info.followerCount)
      if (Number.isFinite(followers) && followers > 0) return Math.floor(followers)
    } else if (kind === 'subs') {
      const subs = Number(info.subscriberCount)
      if (Number.isFinite(subs) && subs > 0) return Math.floor(subs)
    }
    return null
  }

  function syncGoalFromStreamInfo(info, force) {
    if (!info || typeof info !== 'object') return false
    lastStreamInfo = info
    if (!config.goal.autoTrack || config.goal.mode !== 'total') return false

    const nextTotal = extractTwitchTotal(info, config.goal.kind)
    if (nextTotal === null) return false

    // In 'total' mode, avoid overwriting manual tweaks unless Twitch's reported count actually changed
    if (!force && lastSyncedTwitchTotal !== null && nextTotal === lastSyncedTwitchTotal) {
      return false
    }
    lastSyncedTwitchTotal = nextTotal
    if (nextTotal !== config.goal.current) {
      config.goal.current = nextTotal
      return true
    }
    return false
  }

  function applyGoalFromTwitchEvent(event) {
    if (!config.goal.autoTrack || !event || typeof event !== 'object') return false
    const meta = event.meta && typeof event.meta === 'object' ? event.meta : {}
    let delta = 0

    if (config.goal.kind === 'subs') {
      if (event.type === 'sub') {
        delta = 1
      } else if (event.type === 'resub') {
        // Resubs count toward session goals, but don't increase total subscriber count
        if (config.goal.mode === 'session') delta = 1
      } else if (event.type === 'gift_sub') {
        delta = Math.max(1, Math.floor(Number(meta.giftCount) || 1))
      }
    } else if (config.goal.kind === 'followers') {
      if (event.type === 'follow') {
        delta = 1
      }
    } else if (config.goal.kind === 'bits') {
      if (event.type === 'cheer') {
        delta = Math.max(0, Math.floor(Number(meta.bits) || 0))
      }
    }

    if (delta > 0) {
      config.goal.current = Math.max(0, config.goal.current + delta)
      return true
    }
    return false
  }

  async function adjustGoalBy(delta) {
    const n = Number(delta)
    if (!Number.isFinite(n)) {
      throw new Error('Goal adjustment delta must be a number.')
    }
    const step = Math.round(n)
    config.goal.current = Math.max(0, config.goal.current + step)
    await persistConfig()
    await syncOverlayAndUi(true)
    return buildState()
  }

  async function setGoalCurrent(value) {
    const next = sanitizeNumber(value, 0, 100000000, true)
    if (next === undefined) {
      throw new Error('Goal value must be a non-negative integer.')
    }
    config.goal.current = next
    await persistConfig()
    await syncOverlayAndUi(true)
    return buildState()
  }

  async function resetGoalToStart() {
    config.goal.current = Math.max(0, Math.floor(Number(config.goal.startValue) || 0))
    await persistConfig()
    await syncOverlayAndUi(true)
    return buildState()
  }

  function isAssetReferenced(assetId) {
    if (!assetId) return false
    for (const type of RULE_TYPES) {
      const rule = config.rules[type]
      if (rule.mediaAssetId === assetId || rule.soundAssetId === assetId) {
        return true
      }
    }
    return false
  }

  async function deleteAssetIfUnreferenced(assetId) {
    if (!assetId || isAssetReferenced(assetId)) return
    if (!api.media || typeof api.media.delete !== 'function') return
    try {
      await api.media.delete(assetId)
    } catch (err) {
      api.log.warn('Failed to delete unused media asset:', getErrorMessage(err))
    }
  }

  function extractPickedAsset(res) {
    if (!res) return null
    if (Array.isArray(res)) return res[0] || null
    if (typeof res === 'object') {
      if (res.canceled === true) return null
      if (Array.isArray(res.assets)) return res.assets[0] || null
      if (Array.isArray(res.data)) return res.data[0] || null
      if (res.data && typeof res.data === 'object' && (res.data.id || res.data.assetId || res.data.overlayUrl || res.data.url)) {
        return res.data
      }
      if (res.id || res.assetId || res.overlayUrl || res.url) return res
    }
    return null
  }

  function inferMediaKind(asset) {
    if (!asset || typeof asset !== 'object') return null
    if (asset.kind === 'image' || asset.kind === 'video' || asset.kind === 'audio') {
      return asset.kind
    }
    const mime = String(asset.mimeType || asset.mime || '').toLowerCase()
    if (mime.startsWith('image/')) return 'image'
    if (mime.startsWith('video/')) return 'video'
    if (mime.startsWith('audio/')) return 'audio'
    const name = String(asset.name || asset.fileName || asset.originalName || asset.overlayUrl || asset.url || '').toLowerCase()
    if (/\.(png|jpe?g|gif|webp|svg|avif|bmp)(\?|$)/i.test(name)) return 'image'
    if (/\.(mp4|webm|mov|m4v|ogv)(\?|$)/i.test(name)) return 'video'
    if (/\.(mp3|wav|ogg|flac|m4a|aac|opus)(\?|$)/i.test(name)) return 'audio'
    return null
  }

  async function handleTwitchEvent(event) {
    await ready
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') return

    const goalChanged = applyGoalFromTwitchEvent(event)
    let startedNow = false

    const type = event.type
    if (RULE_TYPES.indexOf(type) !== -1) {
      const rule = config.rules[type]
      if (rule && rule.enabled) {
        const amount = getEventAmount(type, event.meta)
        const minAmount = Math.max(0, Number(rule.minAmount) || 0)
        if (minAmount === 0 || amount >= minAmount) {
          const alert = buildAlertFromRule(type, rule, event)
          startedNow = enqueueAlert(alert)
        }
      }
    }

    if (goalChanged) {
      await persistConfig()
      if (!startedNow) {
        await syncOverlayAndUi(true)
      }
    }
  }

  async function syncRuleMediaUrls() {
    if (!api.media || typeof api.media.list !== 'function') return false
    try {
      const list = await api.media.list()
      if (!Array.isArray(list) || list.length === 0) return false
      const byId = new Map()
      for (const asset of list) {
        const id = asset && (asset.id || asset.assetId)
        if (id) byId.set(id, asset)
      }
      let changed = false
      for (const type of RULE_TYPES) {
        const rule = config.rules[type]
        if (rule.mediaAssetId && byId.has(rule.mediaAssetId)) {
          const asset = byId.get(rule.mediaAssetId)
          if (typeof asset.overlayUrl === 'string' && asset.overlayUrl && asset.overlayUrl !== rule.mediaOverlayUrl) {
            rule.mediaOverlayUrl = asset.overlayUrl
            changed = true
          }
          if (typeof asset.panelUrl === 'string' && asset.panelUrl && asset.panelUrl !== rule.mediaPanelUrl) {
            rule.mediaPanelUrl = asset.panelUrl
            changed = true
          }
        }
        if (rule.soundAssetId && byId.has(rule.soundAssetId)) {
          const asset = byId.get(rule.soundAssetId)
          if (typeof asset.overlayUrl === 'string' && asset.overlayUrl && asset.overlayUrl !== rule.soundOverlayUrl) {
            rule.soundOverlayUrl = asset.overlayUrl
            changed = true
          }
          if (typeof asset.panelUrl === 'string' && asset.panelUrl && asset.panelUrl !== rule.soundPanelUrl) {
            rule.soundPanelUrl = asset.panelUrl
            changed = true
          }
        }
      }
      return changed
    } catch (err) {
      api.log.warn('Could not refresh saved media URLs:', getErrorMessage(err))
      return false
    }
  }

  async function loadInitial() {
    try {
      const saved = await api.storage.get(STORAGE_KEY)
      config = mergeStoredConfig(saved)
      if (Array.isArray(saved?.extraGoals)) extraGoals = saved.extraGoals.slice(0,8).filter(g=>g && typeof g.id==='string')
    } catch (err) {
      api.log.error('Failed to load saved config:', getErrorMessage(err))
      config = createDefaultConfig()
    }

    try {
      if (api.overlay && typeof api.overlay.getBaseUrl === 'function') {
        const base = await api.overlay.getBaseUrl()
        if (typeof base === 'string' && base) {
          overlayBaseUrl = base
        }
      }
    } catch (err) {
      api.log.warn('Could not fetch overlay base URL:', getErrorMessage(err))
    }

    let dirtyOnBoot = await syncRuleMediaUrls()

    try {
      if (api.twitch && typeof api.twitch.getStreamInfo === 'function') {
        const info = await api.twitch.getStreamInfo()
        if (syncGoalFromStreamInfo(info)) {
          dirtyOnBoot = true
        }
      }
    } catch (err) {
      api.log.warn('Initial stream info sync skipped:', getErrorMessage(err))
    }

    if (dirtyOnBoot) {
      await persistConfig()
    }

    await syncOverlayAndUi(true)

    try {
      if (api.twitch && typeof api.twitch.onEvent === 'function') {
        api.twitch.onEvent((evt) => {
          handleTwitchEvent(evt).catch((err) => {
            api.log.error('Error handling Twitch event:', getErrorMessage(err))
          })
        })
      }
    } catch (err) {
      api.log.warn('Could not subscribe to twitch.onEvent:', getErrorMessage(err))
    }

    try {
      if (api.twitch && typeof api.twitch.onStreamInfoChange === 'function') {
        api.twitch.onStreamInfoChange(async (info) => {
          await ready
          if (syncGoalFromStreamInfo(info)) {
            await persistConfig()
            await syncOverlayAndUi(true)
          }
        })
      }
    } catch (err) {
      api.log.warn('Could not subscribe to twitch.onStreamInfoChange:', getErrorMessage(err))
    }

    try {
      if (api.hotkeys && typeof api.hotkeys.onTrigger === 'function') {
        api.hotkeys.onTrigger('skip-alert', () => {
          ready.then(() => skipActiveAlert()).catch(() => {})
        })
        api.hotkeys.onTrigger('pause-alerts', () => {
          ready.then(() => setPaused(!config.global.paused)).catch(() => {})
        })
      }
    } catch (err) {
      api.log.warn('Could not bind hotkeys:', getErrorMessage(err))
    }

    try {
      if (api.bus && typeof api.bus.expose === 'function') {
        await api.bus.expose(
          'triggerAlert',
          async (payload, meta) => {
            await ready
            const input = payload && typeof payload === 'object' ? payload : {}
            const rawType = typeof input.type === 'string' ? input.type.trim() : 'custom'
            const type = ALERT_TYPES.indexOf(rawType) !== -1 ? rawType : 'custom'
            const baseRule = RULE_TYPES.indexOf(type) !== -1 ? config.rules[type] : null
            const rawMessage = typeof input.message === 'string' ? input.message.trim().slice(0, 500) : ''
            const message = cleanMessageForDisplay(rawMessage, type)
            const busTokens = {
              user: input.user || (meta && meta.fromPluginName) || 'Someone',
              amount: input.amount != null ? input.amount : '1',
              months: input.months != null ? input.months : '1',
              tier: formatTier(input.tier, type === 'sub' || type === 'resub' || type === 'gift_sub'),
              bits: input.bits != null ? input.bits : '0',
              viewers: input.viewers != null ? input.viewers : '0',
              reward: input.reward || '',
              message
            }

            const headline =
              typeof input.headline === 'string' && input.headline.trim()
                ? input.headline.trim().slice(0, 240)
                : baseRule
                  ? renderTemplate(baseRule.headlineTemplate, busTokens) || baseRule.label
                  : 'Custom Alert'

            const subtext =
              typeof input.subtext === 'string'
                ? input.subtext.trim().slice(0, 240)
                : baseRule
                  ? renderTemplate(baseRule.subtextTemplate, busTokens)
                  : ''

            const accentColor =
              sanitizeColor(input.accentColor) ||
              (baseRule ? baseRule.accentColor : '#e53935')
            const baseDurationSec =
              sanitizeNumber(input.durationSec, 1, 30, false) ??
              (baseRule ? baseRule.durationSec : 6)
            const soundPreset =
              typeof input.soundPreset === 'string' && SOUND_PRESETS.indexOf(input.soundPreset) !== -1
                ? input.soundPreset
                : baseRule
                  ? baseRule.soundPreset
                  : 'chime'
            const busSoundUrl = sanitizeOwnMediaUrl(input.soundOverlayUrl)
            if (typeof input.soundOverlayUrl === 'string' && input.soundOverlayUrl.trim() && !busSoundUrl) {
              api.log.warn('Rejected disallowed bus soundOverlayUrl')
            }
            const soundOverlayUrl = busSoundUrl || (baseRule ? baseRule.soundOverlayUrl : null)

            const busMediaUrl = sanitizeOwnMediaUrl(input.mediaOverlayUrl)
            if (typeof input.mediaOverlayUrl === 'string' && input.mediaOverlayUrl.trim() && !busMediaUrl) {
              api.log.warn('Rejected disallowed bus mediaOverlayUrl')
            }
            const mediaOverlayUrl = busMediaUrl || (baseRule ? baseRule.mediaOverlayUrl : null)
            const mediaKind =
              input.mediaKind === 'image' || input.mediaKind === 'video'
                ? input.mediaKind
                : baseRule
                  ? baseRule.mediaKind
                  : null
            const ttsEnabledRaw =
              typeof input.ttsEnabled === 'boolean'
                ? input.ttsEnabled
                : baseRule
                  ? Boolean(baseRule.ttsEnabled)
                  : false
            const ttsText = ttsEnabledRaw ? buildTtsText(rawMessage || message, type) : ''
            const ttsCfg = resolveTtsConfig(baseRule)
            const durationMs = computeAlertDurationMs({
              baseDurationSec,
              durationMode: baseRule ? baseRule.durationMode : 'fixed',
              mediaKind,
              mediaDurationSec: baseRule ? baseRule.mediaDurationSec : null,
              soundOverlayUrl,
              soundDurationSec: baseRule ? baseRule.soundDurationSec : null,
              soundPreset,
              skipSound: false,
              ttsEnabled: Boolean(ttsEnabledRaw && ttsText),
              ttsText,
              ttsRate: ttsCfg.ttsRate
            })

            const alert = {
              alertId: generateAlertId(),
              type,
              label:
                typeof input.label === 'string' && input.label.trim()
                  ? input.label.trim().slice(0, 64)
                  : baseRule
                    ? baseRule.label
                    : 'Alert',
              isTest: false,
              headline,
              subtext,
              message,
              accentColor,
              durationMs,
              startedAt: null,
              soundPreset,
              soundVolume: baseRule && baseRule.soundVolume != null ? baseRule.soundVolume : 1.0,
              soundOverlayUrl,
              soundName: baseRule ? baseRule.soundName : null,
              mediaOverlayUrl,
              mediaPanelUrl: baseRule ? baseRule.mediaPanelUrl : null,
              mediaKind,
              mediaName: baseRule ? baseRule.mediaName : null,
              videoAudioEnabled: baseRule ? Boolean(baseRule.videoAudioEnabled) : false,
              ttsEnabled: Boolean(ttsEnabledRaw && ttsText),
              ttsText,
              ttsVoice: ttsCfg.ttsVoice,
              ttsRate: ttsCfg.ttsRate,
              ttsPitch: ttsCfg.ttsPitch,
              ttsVolume: ttsCfg.ttsVolume,
              user:
                typeof input.user === 'string' && input.user.trim()
                  ? input.user.trim()
                  : (meta && meta.fromPluginName) || 'Stagehand',
              timestamp: Date.now()
            }

            enqueueAlert(alert)
            return {
              alertId: alert.alertId,
              type: alert.type,
              playing: Boolean(activeAlert && activeAlert.alertId === alert.alertId),
              queueLength: queue.length
            }
          },
          'Trigger a custom or typed alert in the Stream Alerts OBS overlay'
        )

        await api.bus.expose(
          'adjustGoal',
          async (payload) => {
            await ready
            const delta =
              typeof payload === 'number'
                ? payload
                : payload && typeof payload === 'object'
                  ? payload.delta
                  : NaN
            await adjustGoalBy(delta)
            return {
              current: config.goal.current,
              target: config.goal.target,
              title: config.goal.title,
              kind: config.goal.kind
            }
          },
          'Adjust the live Stream Alerts goal counter by a numeric delta'
        )
      }
    } catch (err) {
      api.log.warn('Could not expose bus actions:', getErrorMessage(err))
    }

    try {
      if (api.ui && typeof api.ui.registerPaletteCommand === 'function') {
        await api.ui.registerPaletteCommand(
          {
            id: 'skip-alert',
            label: 'Stream Alerts: Skip Current Alert',
            description: 'Immediately dismiss the active alert and advance the queue',
            keywords: 'alert skip dismiss next queue'
          },
          async () => {
            await ready
            skipActiveAlert()
          }
        )

        await api.ui.registerPaletteCommand(
          {
            id: 'toggle-pause',
            label: 'Stream Alerts: Pause / Resume Queue',
            description: 'Pause or resume alert queue playback',
            keywords: 'alert pause resume queue hold'
          },
          async () => {
            await ready
            await setPaused(!config.global.paused)
          }
        )
      }
    } catch (err) {
      api.log.warn('Could not register palette commands:', getErrorMessage(err))
    }

    api.log.info('Stream Alerts & Goals ready — OBS overlays at', getOverlayBase())
  }

  const ready = loadInitial().catch((err) => {
    api.log.error('Stream Alerts initialization failed:', getErrorMessage(err))
  })

  function handle(channel, fn) {
    api.ipc.handle(channel, async (payload) => {
      await ready
      return fn(payload && typeof payload === 'object' ? payload : {})
    })
  }

  // RPC Handlers for panel.html & setup.html
  handle('getState', async () => {
    if (!overlayBaseUrl && api.overlay && typeof api.overlay.getBaseUrl === 'function') {
      try {
        const base = await api.overlay.getBaseUrl()
        if (typeof base === 'string' && base) overlayBaseUrl = base
      } catch {
        // Fallback URL used by buildState()
      }
    }
    return buildState()
  })

  handle('updateGlobal', async (patch) => {
    const clean = sanitizeGlobalPatch(patch)
    const wasPaused = config.global.paused
    config.global = { ...config.global, ...clean }
    if (config.global.paused && gapTimer) {
      clearTimeout(gapTimer)
      gapTimer = null
      inGap = false
    }
    await persistConfig()
    if (wasPaused && !config.global.paused && !activeAlert && !inGap && queue.length > 0) {
      pumpQueue()
    } else {
      await syncOverlayAndUi(true)
    }
    return buildState()
  })

  handle('updateRule', async ({ type, patch }) => {
    const ruleType = requireRuleType(type)
    const clean = sanitizeRulePatch(patch)
    config.rules[ruleType] = { ...config.rules[ruleType], ...clean }
    await persistConfig()
    emitUiState()
    return buildState()
  })

  handle('pickRuleMedia', async ({ type, slot }) => {
    const ruleType = requireRuleType(type)
    const targetSlot = requireMediaSlot(slot)
    if (!api.media || typeof api.media.pick !== 'function') {
      throw new Error('Media library API is not available in this version of Stagehand.')
    }

    const pickedRaw = await api.media.pick({
      accept: targetSlot === 'sound' ? 'audio' : 'all',
      multiple: false
    })
    const asset = extractPickedAsset(pickedRaw)
    if (!asset) {
      return buildState()
    }

    const kind = inferMediaKind(asset)
    const assetId = asset.id || asset.assetId || null

    if (targetSlot === 'media' && kind !== 'image' && kind !== 'video') {
      await deleteAssetIfUnreferenced(assetId)
      throw new Error('Please select an image or video file for alert media.')
    }
    if (targetSlot === 'sound' && kind !== 'audio') {
      await deleteAssetIfUnreferenced(assetId)
      throw new Error('Please select an audio file for alert sound.')
    }

    const overlayUrl = asset.overlayUrl || asset.url || null
    const panelUrl = asset.panelUrl || asset.overlayUrl || asset.url || null
    const name = asset.name || asset.fileName || asset.originalName || assetId || 'Media'
    const rule = config.rules[ruleType]
    const oldAssetId = targetSlot === 'sound' ? rule.soundAssetId : rule.mediaAssetId

    if (targetSlot === 'sound') {
      rule.soundAssetId = assetId
      rule.soundOverlayUrl = overlayUrl
      rule.soundPanelUrl = panelUrl
      rule.soundName = name
      rule.soundDurationSec = null
    } else {
      rule.mediaAssetId = assetId
      rule.mediaOverlayUrl = overlayUrl
      rule.mediaPanelUrl = panelUrl
      rule.mediaKind = kind
      rule.mediaName = name
      rule.mediaDurationSec = null
    }

    await persistConfig()
    emitUiState()

    if (oldAssetId && oldAssetId !== assetId) {
      await deleteAssetIfUnreferenced(oldAssetId)
    }
    return buildState()
  })

  handle('clearRuleMedia', async ({ type, slot }) => {
    const ruleType = requireRuleType(type)
    const targetSlot = requireMediaSlot(slot)
    const rule = config.rules[ruleType]
    const oldAssetId = targetSlot === 'sound' ? rule.soundAssetId : rule.mediaAssetId

    if (targetSlot === 'sound') {
      rule.soundAssetId = null
      rule.soundOverlayUrl = null
      rule.soundPanelUrl = null
      rule.soundName = null
      rule.soundDurationSec = null
    } else {
      rule.mediaAssetId = null
      rule.mediaOverlayUrl = null
      rule.mediaPanelUrl = null
      rule.mediaKind = null
      rule.mediaName = null
      rule.mediaDurationSec = null
    }

    await persistConfig()
    emitUiState()

    if (oldAssetId) {
      await deleteAssetIfUnreferenced(oldAssetId)
    }
    return buildState()
  })

  handle('updateGoal', async (patch) => {
    const clean = sanitizeGoalPatch(patch)
    const kindChanged = clean.kind !== undefined && clean.kind !== config.goal.kind
    const modeChangedToTotal = clean.mode === 'total' && config.goal.mode !== 'total'
    const autoTrackTurnedOn = clean.autoTrack === true && !config.goal.autoTrack
    config.goal = { ...config.goal, ...clean }

    if (
      (kindChanged || modeChangedToTotal || autoTrackTurnedOn) &&
      clean.current === undefined &&
      config.goal.autoTrack &&
      config.goal.mode === 'total' &&
      lastStreamInfo
    ) {
      syncGoalFromStreamInfo(lastStreamInfo, true)
    }

    await persistConfig()
    await syncOverlayAndUi(true)
    return buildState()
  })

  handle('adjustGoal', async ({ delta }) => {
    return adjustGoalBy(delta)
  })

  handle('setGoal', async ({ current }) => {
    return setGoalCurrent(current)
  })

  handle('resetGoal', async () => {
    return resetGoalToStart()
  })

  handle('removeQueuedAlert', async ({ alertId }) => {
    removeQueuedAlert(alertId)
    return buildState()
  })

  handle('testAlert', async ({ type, message, ttsOnly, forceTts }) => {
    const rawType = typeof type === 'string' && type.trim() ? type.trim() : 'sub'
    const alertType = ALERT_TYPES.indexOf(rawType) !== -1 ? rawType : 'custom'
    const customMsg = typeof message === 'string' ? message.trim().slice(0, 500) : null

    let alert
    if (alertType === 'custom') {
      const msg = customMsg || 'Everything looks sharp on stream.'
      const ttsEnabled = Boolean(forceTts || ttsOnly)
      const ttsText = ttsEnabled ? buildTtsText(msg, 'custom') : ''
      const ttsCfg = resolveTtsConfig(null)
      const skipSound = Boolean(ttsOnly)
      const soundPreset = skipSound ? 'none' : 'chime'
      alert = {
        alertId: generateAlertId(),
        type: 'custom',
        label: 'Alert',
        isTest: true,
        headline: 'Custom Alert Test!',
        subtext: 'Triggered from Stream Alerts',
        message: msg,
        accentColor: '#e53935',
        durationMs: computeAlertDurationMs({
          baseDurationSec: 5,
          soundPreset,
          skipSound,
          ttsEnabled: Boolean(ttsEnabled && ttsText),
          ttsText,
          ttsRate: ttsCfg.ttsRate
        }),
        startedAt: null,
        soundPreset,
        soundVolume: 1.0,
        soundOverlayUrl: null,
        soundName: null,
        mediaOverlayUrl: null,
        mediaPanelUrl: null,
        mediaKind: null,
        mediaName: null,
        videoAudioEnabled: false,
        ttsEnabled: Boolean(ttsEnabled && ttsText),
        ttsText,
        ttsVoice: ttsCfg.ttsVoice,
        ttsRate: ttsCfg.ttsRate,
        ttsPitch: ttsCfg.ttsPitch,
        ttsVolume: ttsCfg.ttsVolume,
        user: 'Stagehand',
        timestamp: Date.now()
      }
    } else {
      const rule = config.rules[alertType]
      const sample = createSampleEvent(alertType)
      if (customMsg !== null) {
        sample.message = customMsg
      } else if ((forceTts || ttsOnly) && !sample.message) {
        sample.message = 'Testing text to speech on stream!'
      }
      alert = buildAlertFromRule(alertType, rule, sample, {
        isTest: true,
        ttsOnly: Boolean(ttsOnly),
        forceTts: Boolean(forceTts || ttsOnly)
      })
    }

    enqueueAlert(alert)
    return buildState()
  })

  handle('manualGoal', async ({id,title,target,delta,remove}) => {
    if (id) {
      const goal = extraGoals.find(g=>g.id === id)
      if (!goal) throw new Error('Goal no longer exists')
      if (remove) extraGoals = extraGoals.filter(g=>g.id!==id)
      else if (delta === 1 || delta === -1) goal.current = Math.max(0,goal.current+delta)
    } else {
      if (extraGoals.length >= 8 || !String(title || '').trim() || !Number.isSafeInteger(target) || target < 1) throw new Error('Enter a name and positive target. Maximum 8 manual goals.')
      extraGoals.push({...DEFAULT_GOAL, id:crypto.randomUUID(), kind:'custom', title:String(title).trim().slice(0,60), target, autoTrack:false})
    }
    await persistConfig()
    await syncOverlayAndUi(false)
    return buildState()
  })
  handle('queueAction', async ({ action, alertId, before }) => {
    switch (action) {
      case 'hold':
      case 'move':
      case 'play': {
        const index = queue.findIndex(q=>q.alertId===alertId)
        if (index < 0) throw new Error('Alert already left the queue')
        const item = queue[index]
        if (action === 'hold') item.held = !item.held
        else {
          if (action === 'play' && config.global.paused) throw new Error('Resume alerts first')
          if (action === 'move' && !queue.some(q=>q.alertId===before)) return buildState()
          const destination = action === 'play' ? 0 : queue.findIndex(q=>q.alertId===before)
          queue.splice(index,1)
          queue.splice(destination,0,item)
          if (action === 'play') {
            item.held = false
            skipActiveAlert()
            return buildState()
          }
        }
        if (!pumpQueue()) emitUiState()
        return buildState()
      }
      case 'skip':
        skipActiveAlert()
        return buildState()
      case 'clearQueue':
        clearQueue()
        return buildState()
      case 'remove':
        removeQueuedAlert(alertId)
        return buildState()
      case 'togglePause':
        return setPaused(!config.global.paused)
      case 'toggleMute':
        return setMuted(!config.global.muted)
      case 'replay':
        replayAlert(alertId)
        return buildState()
      default:
        throw new Error('Unknown queue action: ' + String(action))
    }
  })

  await ready
})()
