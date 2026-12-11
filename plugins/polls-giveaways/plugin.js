/// <reference path="../../sdk/stagehand-plugin.d.ts" />
;(function () {
  const api = window.stagehandPlugin

  const STORAGE_POLL_PRESETS_KEY = 'pollPresets'
  const STORAGE_PREDICTION_PRESETS_KEY = 'predictionPresets'
  const STORAGE_GIVEAWAY_CONFIG_KEY = 'giveawayConfig'

  const DEFAULT_OVERLAY_BASE = 'http://127.0.0.1:47291/p/polls-giveaways'
  const TRIGGER_RE = /^![a-z0-9_-]{1,32}$/

  const POLL_MIN_CHOICES = 2
  const POLL_MAX_CHOICES = 5
  const POLL_MIN_DURATION = 15
  const POLL_MAX_DURATION = 1800
  const POLL_DEFAULT_DURATION = 60
  const POLL_MAX_CHANNEL_POINTS = 1000000

  const PREDICTION_MIN_OUTCOMES = 2
  const PREDICTION_MAX_OUTCOMES = 10
  const PREDICTION_MIN_DURATION = 30
  const PREDICTION_MAX_DURATION = 1800
  const PREDICTION_DEFAULT_DURATION = 120

  const MIN_MULTIPLIER = 1
  const MAX_MULTIPLIER = 5
  const MAX_PAST_WINNERS = 50
  const MAX_OVERLAY_ENTRANTS = 200
  const TWITCH_CHAT_LIMIT = 500

  const DEFAULT_GIVEAWAY_CONFIG = {
    title: 'Stream Giveaway',
    trigger: '!enter',
    subMultiplier: 2,
    vipMultiplier: 1,
    subscribersOnly: false,
    announceInChat: true
  }

  const STARTER_POLL_PRESETS = [
    {
      id: 'poll_next_activity',
      title: 'Next Activity?',
      choices: ['Keep Grinding', 'Bossing / PvM', 'Viewer Games', 'Just Chatting'],
      durationSeconds: 120,
      channelPointsPerVote: 0
    },
    {
      id: 'poll_rate_play',
      title: 'Rate that play',
      choices: ['10/10 Cinema', 'Clean', 'Scuffed but worked', 'Throw of the century'],
      durationSeconds: 60,
      channelPointsPerVote: 0
    }
  ]

  const STARTER_PREDICTION_PRESETS = [
    {
      id: 'pred_win_run',
      title: 'Win this run?',
      outcomes: ['Believers (Yes)', 'Doubters (No)'],
      durationSeconds: 120
    },
    {
      id: 'pred_first_try',
      title: 'First-try clear?',
      outcomes: ['Easy 1st Try', 'Takes a Few Attempts'],
      durationSeconds: 90
    }
  ]

  const SAMPLE_TEST_USERS = [
    {
      userId: 'test_1001',
      userName: 'starlight_kai',
      userDisplayName: 'Starlight_Kai',
      color: '#a855f7',
      isSubscriber: true,
      isVip: false,
      isMod: false
    },
    {
      userId: 'test_1002',
      userName: 'pixelwarden',
      userDisplayName: 'PixelWarden',
      color: '#38bdf8',
      isSubscriber: true,
      isVip: true,
      isMod: false
    },
    {
      userId: 'test_1003',
      userName: 'generous_nova',
      userDisplayName: 'Generous_Nova',
      color: '#ec4899',
      isSubscriber: false,
      isVip: true,
      isMod: false
    },
    {
      userId: 'test_1004',
      userName: 'bitwizard',
      userDisplayName: 'BitWizard',
      color: '#f59e0b',
      isSubscriber: false,
      isVip: false,
      isMod: false
    },
    {
      userId: 'test_1005',
      userName: 'commander_vex',
      userDisplayName: 'Commander_Vex',
      color: '#22c55e',
      isSubscriber: true,
      isVip: false,
      isMod: true
    }
  ]

  // Persisted state
  let pollPresets = []
  let predictionPresets = []
  let giveawayConfig = { ...DEFAULT_GIVEAWAY_CONFIG }

  // Ephemeral runtime state
  let lastPoll = null
  let lastPrediction = null
  let giveawayStatus = 'idle' // 'idle' | 'open' | 'closed' | 'drawn'
  let entrants = []
  let winner = null
  let pastWinners = []
  let drawSeq = 0

  let overlayBaseUrl = ''
  let registeredTrigger = null
  let commandUnsub = null
  let lastBadge = undefined
  let testBatchCounter = 0
  let idCounter = 0
  let persistChain = Promise.resolve()

  function getErrorMessage(err) {
    if (err instanceof Error && err.message) return err.message
    return String(err || 'Unknown error')
  }

  function generateId(prefix) {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return prefix + '_' + crypto.randomUUID().slice(0, 8)
    }
    idCounter += 1
    return (
      prefix +
      '_' +
      Date.now().toString(36) +
      '_' +
      idCounter.toString(36) +
      '_' +
      Math.random().toString(36).slice(2, 6)
    )
  }

  function clampInt(raw, min, max, fallback) {
    if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') {
      return fallback
    }
    const n = Number(raw)
    if (!Number.isFinite(n)) return fallback
    return Math.max(min, Math.min(max, Math.round(n)))
  }

  function normalizeTrigger(raw) {
    if (typeof raw !== 'string') {
      throw new Error('Giveaway trigger must be a string (e.g. !enter).')
    }
    const trimmed = raw.trim().toLowerCase()
    if (!trimmed || trimmed === '!') {
      throw new Error('Giveaway trigger cannot be empty.')
    }
    const normalized = trimmed.startsWith('!') ? trimmed : '!' + trimmed
    if (!TRIGGER_RE.test(normalized)) {
      throw new Error(
        'Invalid giveaway trigger "' +
          raw +
          '". Use 1-32 letters, numbers, hyphens, or underscores (e.g. !enter).'
      )
    }
    return normalized
  }

  function normalizeStringList(raw, label, minLen, maxLen) {
    if (!Array.isArray(raw)) {
      throw new Error(label + ' must be a list of strings.')
    }
    const cleaned = []
    for (const item of raw) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (trimmed) cleaned.push(trimmed.slice(0, 100))
    }
    if (cleaned.length < minLen || cleaned.length > maxLen) {
      throw new Error(
        label + ' must have between ' + minLen + ' and ' + maxLen + ' non-empty entries.'
      )
    }
    return cleaned
  }

  function normalizePollInput(raw, requireId) {
    const input = raw && typeof raw === 'object' ? raw : {}
    const title = typeof input.title === 'string' ? input.title.trim().slice(0, 120) : ''
    if (!title) {
      throw new Error('Poll title cannot be empty.')
    }
    const choices = normalizeStringList(
      input.choices,
      'Poll choices',
      POLL_MIN_CHOICES,
      POLL_MAX_CHOICES
    )
    const durationSeconds = clampInt(
      input.durationSeconds,
      POLL_MIN_DURATION,
      POLL_MAX_DURATION,
      POLL_DEFAULT_DURATION
    )
    const channelPointsPerVote = clampInt(
      input.channelPointsPerVote,
      0,
      POLL_MAX_CHANNEL_POINTS,
      0
    )

    const result = {
      title,
      choices,
      durationSeconds,
      channelPointsPerVote
    }
    if (requireId) {
      result.id =
        typeof input.id === 'string' && input.id.trim()
          ? input.id.trim()
          : generateId('poll')
    }
    return result
  }

  function normalizePredictionInput(raw, requireId) {
    const input = raw && typeof raw === 'object' ? raw : {}
    const title = typeof input.title === 'string' ? input.title.trim().slice(0, 120) : ''
    if (!title) {
      throw new Error('Prediction title cannot be empty.')
    }
    const outcomes = normalizeStringList(
      input.outcomes,
      'Prediction outcomes',
      PREDICTION_MIN_OUTCOMES,
      PREDICTION_MAX_OUTCOMES
    )
    const durationSeconds = clampInt(
      input.durationSeconds,
      PREDICTION_MIN_DURATION,
      PREDICTION_MAX_DURATION,
      PREDICTION_DEFAULT_DURATION
    )

    const result = {
      title,
      outcomes,
      durationSeconds
    }
    if (requireId) {
      result.id =
        typeof input.id === 'string' && input.id.trim()
          ? input.id.trim()
          : generateId('pred')
    }
    return result
  }

  function sanitizeStoredPollPreset(raw) {
    try {
      return normalizePollInput(raw, true)
    } catch {
      return null
    }
  }

  function sanitizeStoredPredictionPreset(raw) {
    try {
      return normalizePredictionInput(raw, true)
    } catch {
      return null
    }
  }

  function sanitizeGiveawayConfigPatch(patch, strict) {
    const out = {}
    if (!patch || typeof patch !== 'object') return out

    if (Object.prototype.hasOwnProperty.call(patch, 'title')) {
      if (typeof patch.title === 'string') {
        const trimmed = patch.title.trim().slice(0, 100)
        if (trimmed) {
          out.title = trimmed
        } else if (strict) {
          throw new Error('Giveaway title cannot be empty.')
        }
      }
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'trigger')) {
      if (strict) {
        out.trigger = normalizeTrigger(patch.trigger)
      } else {
        try {
          out.trigger = normalizeTrigger(patch.trigger)
        } catch {
          // Ignore invalid stored trigger and keep default
        }
      }
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'subMultiplier')) {
      const val = clampInt(patch.subMultiplier, MIN_MULTIPLIER, MAX_MULTIPLIER, undefined)
      if (val !== undefined) out.subMultiplier = val
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'vipMultiplier')) {
      const val = clampInt(patch.vipMultiplier, MIN_MULTIPLIER, MAX_MULTIPLIER, undefined)
      if (val !== undefined) out.vipMultiplier = val
    }

    if (typeof patch.subscribersOnly === 'boolean') {
      out.subscribersOnly = patch.subscribersOnly
    }

    if (typeof patch.announceInChat === 'boolean') {
      out.announceInChat = patch.announceInChat
    }

    return out
  }

  function clonePollPreset(p) {
    return {
      id: p.id,
      title: p.title,
      choices: p.choices.slice(),
      durationSeconds: p.durationSeconds,
      channelPointsPerVote: p.channelPointsPerVote
    }
  }

  function clonePredictionPreset(p) {
    return {
      id: p.id,
      title: p.title,
      outcomes: p.outcomes.slice(),
      durationSeconds: p.durationSeconds
    }
  }

  function cloneEntrant(e) {
    return {
      userId: e.userId,
      userName: e.userName,
      userDisplayName: e.userDisplayName,
      color: e.color,
      isSubscriber: e.isSubscriber,
      isVip: e.isVip,
      isMod: e.isMod,
      weight: e.weight,
      enteredAt: e.enteredAt
    }
  }

  function cloneWinner(w) {
    return w ? { ...w } : null
  }

  function computeWeight(entrant) {
    const isSub = Boolean(entrant && entrant.isSubscriber)
    const isVip = Boolean(entrant && entrant.isVip)
    return Math.max(
      1,
      isSub ? giveawayConfig.subMultiplier : 1,
      isVip ? giveawayConfig.vipMultiplier : 1
    )
  }

  function recomputeEntrantWeights() {
    for (const entrant of entrants) {
      entrant.weight = computeWeight(entrant)
    }
  }

  function getOverlayBase() {
    const base = overlayBaseUrl || DEFAULT_OVERLAY_BASE
    return base.replace(/\/+$/, '')
  }

  function getOverlayUrl() {
    return getOverlayBase() + '/giveaway'
  }

  function buildState() {
    return {
      pollPresets: pollPresets.map(clonePollPreset),
      predictionPresets: predictionPresets.map(clonePredictionPreset),
      lastPoll: lastPoll ? { ...lastPoll, choices: lastPoll.choices.slice() } : null,
      lastPrediction: lastPrediction
        ? { ...lastPrediction, outcomes: lastPrediction.outcomes.slice() }
        : null,
      giveaway: {
        config: { ...giveawayConfig },
        status: giveawayStatus,
        entrants: entrants.map(cloneEntrant),
        winner: cloneWinner(winner),
        pastWinners: pastWinners.map(cloneWinner),
        overlayUrl: getOverlayUrl()
      }
    }
  }

  function buildOverlayState() {
    let totalTickets = 0
    for (const e of entrants) {
      totalTickets += Math.max(1, Number(e.weight) || 1)
    }
    const overlayEntrants =
      entrants.length > MAX_OVERLAY_ENTRANTS
        ? entrants.slice(-MAX_OVERLAY_ENTRANTS).map(cloneEntrant)
        : entrants.map(cloneEntrant)

    return {
      status: giveawayStatus,
      visible: giveawayStatus !== 'idle',
      title: giveawayConfig.title,
      trigger: giveawayConfig.trigger,
      subscribersOnly: giveawayConfig.subscribersOnly,
      subMultiplier: giveawayConfig.subMultiplier,
      vipMultiplier: giveawayConfig.vipMultiplier,
      config: { ...giveawayConfig },
      entrantCount: entrants.length,
      totalTickets,
      entrants: overlayEntrants,
      recentEntrants: overlayEntrants.slice(-12),
      winner: cloneWinner(winner),
      drawSeq,
      updatedAt: Date.now()
    }
  }

  function persistKey(key, value) {
    persistChain = persistChain
      .then(() => api.storage.set(key, value))
      .catch((err) => {
        api.log.error('Failed to persist "' + key + '":', getErrorMessage(err))
      })
    return persistChain
  }

  function emitUiState() {
    try {
      api.ipc.emit('state', buildState())
    } catch (err) {
      api.log.warn('Failed to emit UI state:', getErrorMessage(err))
    }
  }

  function updateBadge() {
    const next = giveawayStatus === 'open' ? String(entrants.length) : null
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

  async function syncOverlayState() {
    if (!api.overlay || typeof api.overlay.setState !== 'function') return
    try {
      const res = await api.overlay.setState(buildOverlayState())
      if (res && typeof res.url === 'string' && res.url) {
        overlayBaseUrl = res.url
      }
    } catch (err) {
      api.log.warn('Overlay sync error:', getErrorMessage(err))
    }
  }

  function syncGiveawayOutputs() {
    updateBadge()
    emitUiState()
    return syncOverlayState()
  }

  function showToast(level, title, description) {
    try {
      if (api.ui && typeof api.ui.toast === 'function') {
        const res = api.ui.toast({
          level,
          title,
          ...(description ? { description } : {})
        })
        if (res && typeof res.catch === 'function') res.catch(() => {})
      }
    } catch {
      // Ignore if ui.toast is unavailable
    }
  }

  function clampChatMessage(text) {
    const singleLine = String(text == null ? '' : text)
      .replace(/[\r\n]+/g, ' ')
      .trim()
    if (singleLine.length <= TWITCH_CHAT_LIMIT) return singleLine
    return singleLine.slice(0, TWITCH_CHAT_LIMIT - 3).trimEnd() + '...'
  }

  async function trySendChat(message) {
    if (!api.twitch || typeof api.twitch.sendChat !== 'function') return
    const text = clampChatMessage(message)
    if (!text) return
    try {
      const res = await api.twitch.sendChat(text)
      if (res && res.ok === false) {
        api.log.warn('Failed to send chat announcement:', res.error || 'unknown error')
      }
    } catch (err) {
      api.log.warn('Failed to send chat announcement:', getErrorMessage(err))
    }
  }

  async function tryBusEmit(topic, payload) {
    try {
      if (api.bus && typeof api.bus.emit === 'function') {
        await api.bus.emit(topic, payload)
      }
    } catch {
      // Bus unavailable or permission not granted
    }
  }

  function handleGiveawayCommandInvocation(invocation) {
    if (giveawayStatus !== 'open') return
    const msg = invocation && invocation.message
    if (!msg || typeof msg !== 'object') return

    // Defense-in-depth role guard matching Stagehand's commandRegistry hierarchy
    if (
      giveawayConfig.subscribersOnly &&
      !msg.isSubscriber &&
      !msg.isVip &&
      !msg.isMod &&
      !msg.isBroadcaster
    ) {
      return
    }

    const rawId = msg.userId != null && String(msg.userId).trim()
      ? String(msg.userId).trim()
      : String(msg.userName || '').trim().toLowerCase()
    if (!rawId) return

    const idLower = rawId.toLowerCase()
    const alreadyEntered = entrants.some((e) => String(e.userId).toLowerCase() === idLower)
    if (alreadyEntered) return

    const isSubscriber = Boolean(msg.isSubscriber)
    const isVip = Boolean(msg.isVip)
    const isMod = Boolean(msg.isMod)
    const userName =
      typeof msg.userName === 'string' && msg.userName.trim() ? msg.userName.trim() : rawId
    const userDisplayName =
      typeof msg.userDisplayName === 'string' && msg.userDisplayName.trim()
        ? msg.userDisplayName.trim()
        : userName
    const color =
      typeof msg.color === 'string' && msg.color.trim() ? msg.color.trim() : '#9146FF'

    entrants.push({
      userId: rawId,
      userName,
      userDisplayName,
      color,
      isSubscriber,
      isVip,
      isMod,
      weight: computeWeight({ isSubscriber, isVip }),
      enteredAt: Date.now()
    })

    syncGiveawayOutputs()
  }

  async function registerGiveawayCommand(cfg) {
    const targetCfg = cfg || giveawayConfig
    if (!api.commands || typeof api.commands.register !== 'function') {
      registeredTrigger = targetCfg.trigger
      return
    }

    const unsub = await api.commands.register(
      {
        trigger: targetCfg.trigger,
        description: 'Enter giveaway: ' + targetCfg.title,
        minRole: targetCfg.subscribersOnly ? 'subscriber' : 'everyone',
        cooldownSec: 0,
        userCooldownSec: 5,
        enabled: true
      },
      handleGiveawayCommandInvocation
    )
    registeredTrigger = targetCfg.trigger
    commandUnsub = typeof unsub === 'function' ? unsub : null
  }

  async function unregisterGiveawayCommand() {
    const triggerToRemove = registeredTrigger
    const unsub = commandUnsub
    registeredTrigger = null
    commandUnsub = null

    if (typeof unsub === 'function') {
      try {
        unsub()
      } catch {
        // ignore
      }
    }
    if (triggerToRemove && api.commands && typeof api.commands.unregister === 'function') {
      try {
        await api.commands.unregister(triggerToRemove)
      } catch (err) {
        api.log.warn(
          'Failed to unregister giveaway command "' + triggerToRemove + '":',
          getErrorMessage(err)
        )
      }
    }
  }

  function pickWeightedEntrant(pool) {
    if (!pool.length) return null
    let totalWeight = 0
    for (const entrant of pool) {
      totalWeight += Math.max(1, Number(entrant.weight) || 1)
    }
    if (totalWeight <= 0) return pool[0]
    let roll = Math.random() * totalWeight
    for (const entrant of pool) {
      roll -= Math.max(1, Number(entrant.weight) || 1)
      if (roll < 0) return entrant
    }
    return pool[pool.length - 1]
  }

  async function openGiveaway() {
    if (giveawayStatus === 'open' && registeredTrigger === giveawayConfig.trigger) {
      await syncGiveawayOutputs()
      return buildState()
    }

    if (registeredTrigger && registeredTrigger !== giveawayConfig.trigger) {
      await unregisterGiveawayCommand()
    }

    await registerGiveawayCommand(giveawayConfig)

    giveawayStatus = 'open'
    winner = null

    await syncGiveawayOutputs()

    if (giveawayConfig.announceInChat) {
      let msg =
        'Giveaway OPEN: ' +
        giveawayConfig.title +
        ' — Type ' +
        giveawayConfig.trigger +
        ' in chat to enter!'
      if (giveawayConfig.subscribersOnly) {
        msg += ' (Subscribers only)'
      } else if (giveawayConfig.subMultiplier > 1) {
        msg += ' (Subs get ' + giveawayConfig.subMultiplier + 'x luck!)'
      }
      await trySendChat(msg)
    }

    showToast('success', 'Giveaway opened', 'Accepting ' + giveawayConfig.trigger + ' in chat')
    await tryBusEmit('giveaway-opened', {
      title: giveawayConfig.title,
      trigger: giveawayConfig.trigger
    })

    return buildState()
  }

  async function closeGiveaway() {
    await unregisterGiveawayCommand()
    giveawayStatus = 'closed'
    await syncGiveawayOutputs()
    return buildState()
  }

  async function drawWinner(isReroll) {
    if (entrants.length === 0) {
      throw new Error('No entrants to draw from.')
    }

    // Stop accepting new entries once a winner is drawn
    if (registeredTrigger) {
      await unregisterGiveawayCommand()
    }

    // Ensure the current winner is recorded in pastWinners before rerolling
    if (
      isReroll &&
      winner &&
      !pastWinners.some((w) => String(w.userId).toLowerCase() === String(winner.userId).toLowerCase())
    ) {
      pastWinners.push(cloneWinner(winner))
    }

    const excludedIds = new Set(pastWinners.map((w) => String(w.userId).toLowerCase()))
    let pool = entrants.filter((e) => !excludedIds.has(String(e.userId).toLowerCase()))

    // If all entrants have already won, fall back to full list (avoiding immediate repeat when >1 entrant)
    if (pool.length === 0) {
      const currentWinnerId = winner ? String(winner.userId).toLowerCase() : null
      pastWinners = []
      if (currentWinnerId && entrants.length > 1) {
        pool = entrants.filter((e) => String(e.userId).toLowerCase() !== currentWinnerId)
      } else {
        pool = entrants.slice()
      }
    }

    const chosen = pickWeightedEntrant(pool)
    if (!chosen) {
      throw new Error('Unable to select a giveaway winner.')
    }

    drawSeq += 1
    const drawnWinner = {
      userId: chosen.userId,
      userName: chosen.userName,
      userDisplayName: chosen.userDisplayName,
      color: chosen.color,
      isSubscriber: chosen.isSubscriber,
      weight: chosen.weight,
      drawnAt: Date.now(),
      drawSeq
    }

    winner = drawnWinner
    if (
      !pastWinners.some(
        (w) => String(w.userId).toLowerCase() === String(drawnWinner.userId).toLowerCase()
      )
    ) {
      pastWinners.push(cloneWinner(drawnWinner))
      if (pastWinners.length > MAX_PAST_WINNERS) {
        pastWinners = pastWinners.slice(-MAX_PAST_WINNERS)
      }
    }

    giveawayStatus = 'drawn'
    await syncGiveawayOutputs()

    if (giveawayConfig.announceInChat) {
      await trySendChat(
        'Congrats @' + drawnWinner.userDisplayName + '! You won ' + giveawayConfig.title + '!'
      )
    }

    showToast(
      'success',
      isReroll ? 'Rerolled giveaway winner' : 'Giveaway winner drawn',
      drawnWinner.userDisplayName
    )

    await tryBusEmit('giveaway-winner', {
      title: giveawayConfig.title,
      winner: cloneWinner(drawnWinner)
    })

    return buildState()
  }

  async function resetGiveaway() {
    await unregisterGiveawayCommand()
    entrants = []
    winner = null
    pastWinners = []
    giveawayStatus = 'idle'
    await syncGiveawayOutputs()
    return buildState()
  }

  async function removeEntrant(userId) {
    if (userId === undefined || userId === null || String(userId).trim() === '') {
      throw new Error('userId is required to remove an entrant.')
    }
    const targetId = String(userId).trim().toLowerCase()
    entrants = entrants.filter((e) => String(e.userId).toLowerCase() !== targetId)
    await syncGiveawayOutputs()
    return buildState()
  }

  async function addTestEntrants() {
    const existingIds = new Set(entrants.map((e) => String(e.userId).toLowerCase()))
    let added = 0
    const now = Date.now()

    for (let i = 0; i < SAMPLE_TEST_USERS.length; i++) {
      const sample = SAMPLE_TEST_USERS[i]
      let candidateId = sample.userId
      let candidateName = sample.userName
      let candidateDisplay = sample.userDisplayName

      if (existingIds.has(candidateId.toLowerCase())) {
        testBatchCounter += 1
        candidateId = sample.userId + '_' + testBatchCounter
        candidateName = sample.userName + '_' + testBatchCounter
        candidateDisplay = sample.userDisplayName + '_' + testBatchCounter
      }

      existingIds.add(candidateId.toLowerCase())
      entrants.push({
        userId: candidateId,
        userName: candidateName,
        userDisplayName: candidateDisplay,
        color: sample.color,
        isSubscriber: sample.isSubscriber,
        isVip: sample.isVip,
        isMod: sample.isMod,
        weight: computeWeight(sample),
        enteredAt: now + i
      })
      added += 1
    }

    await syncGiveawayOutputs()
    showToast('info', 'Added ' + added + ' test entrants', entrants.length + ' total entrants')
    return buildState()
  }

  api.twitch?.onChat?.((msg) => {
    if (winner && giveawayStatus === 'drawn' && !winner.acknowledgedAt && msg.userId && msg.userId === winner.userId) {
      winner.acknowledgedAt = Date.now()
      emitUiState()
    }
  })

  function watchResults(kind, vote) {
    if (!api.twitch?.getVotingResults || !vote.id) return
    const current = () => (kind === 'poll' ? lastPoll : lastPrediction) === vote
    const end = vote.launchedAt + vote.durationSeconds * 1000
    async function refresh() {
      if (!current()) return
      try {
        const res = await api.twitch.getVotingResults(kind, vote.id)
        if (!current()) return
        if (res.ok) {
          vote.results = res.data
          vote.stale = false
          emitUiState()
          if (res.data.status !== 'ACTIVE') return
        } else throw new Error(res.error)
      } catch {
        vote.stale = true
        emitUiState()
      }
      if (Date.now() < end + 30000) setTimeout(refresh, vote.stale ? 15000 : 5000)
    }
    setTimeout(refresh, 1500)
  }

  async function launchPoll(payload) {
    const input = payload && typeof payload === 'object' ? payload : {}
    let source = input
    if (!input.title && typeof input.id === 'string' && input.id.trim()) {
      const preset = pollPresets.find((p) => p.id === input.id.trim())
      if (!preset) {
        throw new Error('Poll preset not found.')
      }
      source = preset
    }

    const normalized = normalizePollInput(source, false)
    const apiInput = {
      title: normalized.title,
      choices: normalized.choices,
      durationSeconds: normalized.durationSeconds,
      ...(normalized.channelPointsPerVote > 0
        ? { channelPointsPerVote: normalized.channelPointsPerVote }
        : {})
    }

    let result
    try {
      if (!api.twitch || typeof api.twitch.createPoll !== 'function') {
        result = { ok: false, error: 'Twitch Poll API is not available in this Stagehand build.' }
      } else {
        result = await api.twitch.createPoll(apiInput)
      }
    } catch (err) {
      result = { ok: false, error: getErrorMessage(err) }
    }

    if (result && result.ok) {
      lastPoll = {
        id: (result.data && result.data.id) || null,
        title: (result.data && result.data.title) || normalized.title,
        choices: normalized.choices.slice(),
        durationSeconds: normalized.durationSeconds,
        channelPointsPerVote: normalized.channelPointsPerVote,
        launchedAt: Date.now()
      }
      watchResults('poll', lastPoll)
      showToast('success', 'Poll launched', lastPoll.title)
      emitUiState()
      await tryBusEmit('poll-launched', { ...lastPoll, choices: lastPoll.choices.slice() })
    } else {
      showToast('error', 'Failed to launch poll', (result && result.error) || 'Unknown error')
    }

    return {
      state: buildState(),
      result: result || { ok: false, error: 'Unknown error' }
    }
  }

  async function launchPrediction(payload) {
    const input = payload && typeof payload === 'object' ? payload : {}
    let source = input
    if (!input.title && typeof input.id === 'string' && input.id.trim()) {
      const preset = predictionPresets.find((p) => p.id === input.id.trim())
      if (!preset) {
        throw new Error('Prediction preset not found.')
      }
      source = preset
    }

    const normalized = normalizePredictionInput(source, false)
    let result
    try {
      if (!api.twitch || typeof api.twitch.createPrediction !== 'function') {
        result = {
          ok: false,
          error: 'Twitch Prediction API is not available in this Stagehand build.'
        }
      } else {
        result = await api.twitch.createPrediction({
          title: normalized.title,
          outcomes: normalized.outcomes,
          durationSeconds: normalized.durationSeconds
        })
      }
    } catch (err) {
      result = { ok: false, error: getErrorMessage(err) }
    }

    if (result && result.ok) {
      lastPrediction = {
        id: (result.data && result.data.id) || null,
        title: (result.data && result.data.title) || normalized.title,
        outcomes: normalized.outcomes.slice(),
        durationSeconds: normalized.durationSeconds,
        launchedAt: Date.now()
      }
      watchResults('prediction', lastPrediction)
      showToast('success', 'Prediction launched', lastPrediction.title)
      emitUiState()
      await tryBusEmit('prediction-launched', {
        ...lastPrediction,
        outcomes: lastPrediction.outcomes.slice()
      })
    } else {
      showToast('error', 'Failed to launch prediction', (result && result.error) || 'Unknown error')
    }

    return {
      state: buildState(),
      result: result || { ok: false, error: 'Unknown error' }
    }
  }

  async function updateGiveawayConfig(patch) {
    const clean = sanitizeGiveawayConfigPatch(patch, true)
    const prevConfig = { ...giveawayConfig }
    const nextConfig = { ...giveawayConfig, ...clean }

    const triggerChanged = nextConfig.trigger !== prevConfig.trigger
    const roleChanged = nextConfig.subscribersOnly !== prevConfig.subscribersOnly
    const titleChanged = nextConfig.title !== prevConfig.title
    const multiplierChanged =
      nextConfig.subMultiplier !== prevConfig.subMultiplier ||
      nextConfig.vipMultiplier !== prevConfig.vipMultiplier

    if (giveawayStatus === 'open' && (triggerChanged || roleChanged || titleChanged)) {
      if (triggerChanged) {
        await unregisterGiveawayCommand()
        try {
          await registerGiveawayCommand(nextConfig)
        } catch (err) {
          // Roll back old trigger registration if new trigger collides
          await registerGiveawayCommand(prevConfig).catch(() => {})
          throw err
        }
      } else {
        await registerGiveawayCommand(nextConfig)
      }
    }

    giveawayConfig = nextConfig
    if (multiplierChanged) {
      recomputeEntrantWeights()
    }

    await persistKey(STORAGE_GIVEAWAY_CONFIG_KEY, { ...giveawayConfig })
    await syncGiveawayOutputs()
    return buildState()
  }

  async function loadInitial() {
    try {
      const [savedPolls, savedPredictions, savedGiveawayConfig] = await Promise.all([
        api.storage.get(STORAGE_POLL_PRESETS_KEY),
        api.storage.get(STORAGE_PREDICTION_PRESETS_KEY),
        api.storage.get(STORAGE_GIVEAWAY_CONFIG_KEY)
      ])

      if (savedPolls === undefined) {
        pollPresets = STARTER_POLL_PRESETS.map(clonePollPreset)
        await persistKey(STORAGE_POLL_PRESETS_KEY, pollPresets.map(clonePollPreset))
      } else if (Array.isArray(savedPolls)) {
        pollPresets = savedPolls.map(sanitizeStoredPollPreset).filter(Boolean)
      } else {
        pollPresets = []
      }

      if (savedPredictions === undefined) {
        predictionPresets = STARTER_PREDICTION_PRESETS.map(clonePredictionPreset)
        await persistKey(
          STORAGE_PREDICTION_PRESETS_KEY,
          predictionPresets.map(clonePredictionPreset)
        )
      } else if (Array.isArray(savedPredictions)) {
        predictionPresets = savedPredictions.map(sanitizeStoredPredictionPreset).filter(Boolean)
      } else {
        predictionPresets = []
      }

      if (savedGiveawayConfig && typeof savedGiveawayConfig === 'object') {
        giveawayConfig = {
          ...DEFAULT_GIVEAWAY_CONFIG,
          ...sanitizeGiveawayConfigPatch(savedGiveawayConfig, false)
        }
      } else {
        giveawayConfig = { ...DEFAULT_GIVEAWAY_CONFIG }
        await persistKey(STORAGE_GIVEAWAY_CONFIG_KEY, { ...giveawayConfig })
      }
    } catch (err) {
      api.log.error('Failed to load saved state:', getErrorMessage(err))
      if (pollPresets.length === 0) pollPresets = STARTER_POLL_PRESETS.map(clonePollPreset)
      if (predictionPresets.length === 0) {
        predictionPresets = STARTER_PREDICTION_PRESETS.map(clonePredictionPreset)
      }
    }

    try {
      if (api.overlay && typeof api.overlay.getBaseUrl === 'function') {
        const base = await api.overlay.getBaseUrl()
        if (typeof base === 'string' && base) overlayBaseUrl = base
      }
    } catch {
      // Fallback URL used until overlay server responds
    }

    await syncOverlayState()
    updateBadge()

    // Expose cross-plugin bus actions
    try {
      if (api.bus && typeof api.bus.expose === 'function') {
        await api.bus.expose(
          'openGiveaway',
          async (payload) => {
            await ready
            if (payload && typeof payload === 'object' && Object.keys(payload).length > 0) {
              await updateGiveawayConfig(payload)
            }
            const state = await openGiveaway()
            return state.giveaway
          },
          'Open the chat giveaway and start accepting entries'
        )

        await api.bus.expose(
          'drawGiveaway',
          async (payload) => {
            await ready
            const isReroll = Boolean(payload && typeof payload === 'object' && payload.reroll)
            const state = await drawWinner(isReroll)
            return { winner: state.giveaway.winner, giveaway: state.giveaway }
          },
          'Draw a weighted random winner from current giveaway entrants'
        )

        await api.bus.expose(
          'launchPollPreset',
          async (payload) => {
            await ready
            const id =
              typeof payload === 'string'
                ? payload.trim()
                : payload && typeof payload === 'object' && typeof payload.id === 'string'
                  ? payload.id.trim()
                  : ''
            if (!id) {
              throw new Error('Poll preset id is required.')
            }
            const preset = pollPresets.find((p) => p.id === id)
            if (!preset) {
              throw new Error('Poll preset "' + id + '" not found.')
            }
            return launchPoll(preset)
          },
          'Launch a saved Twitch Poll preset by ID'
        )

        await api.bus.expose(
          'launchPredictionPreset',
          async (payload) => {
            await ready
            const id =
              typeof payload === 'string'
                ? payload.trim()
                : payload && typeof payload === 'object' && typeof payload.id === 'string'
                  ? payload.id.trim()
                  : ''
            if (!id) {
              throw new Error('Prediction preset id is required.')
            }
            const preset = predictionPresets.find((p) => p.id === id)
            if (!preset) {
              throw new Error('Prediction preset "' + id + '" not found.')
            }
            return launchPrediction(preset)
          },
          'Launch a saved Twitch Prediction preset by ID'
        )
      }
    } catch (err) {
      api.log.warn('Could not expose bus actions:', getErrorMessage(err))
    }

    // Optional Command Palette shortcuts
    try {
      if (api.ui && typeof api.ui.registerPaletteCommand === 'function') {
        await api.ui.registerPaletteCommand(
          {
            id: 'open-giveaway',
            label: 'Polls & Giveaways: Open Giveaway',
            keywords: 'giveaway raffle open start enter'
          },
          async () => {
            await ready
            await openGiveaway()
          }
        )
        await api.ui.registerPaletteCommand(
          {
            id: 'draw-giveaway',
            label: 'Polls & Giveaways: Draw Giveaway Winner',
            keywords: 'giveaway raffle draw winner pick'
          },
          async () => {
            await ready
            try {
              await drawWinner(false)
            } catch (err) {
              showToast('warn', 'Cannot draw winner', getErrorMessage(err))
            }
          }
        )
      }
    } catch (err) {
      api.log.warn('Could not register palette commands:', getErrorMessage(err))
    }

    emitUiState()
    api.log.info(
      'Polls & Giveaways ready (' +
        pollPresets.length +
        ' poll presets, ' +
        predictionPresets.length +
        ' prediction presets) — overlay at ' +
        getOverlayUrl()
    )
  }

  const ready = loadInitial().catch((err) => {
    api.log.error('Polls & Giveaways initialization failed:', getErrorMessage(err))
  })

  function handle(channel, fn) {
    api.ipc.handle(channel, async (payload) => {
      await ready
      return fn(payload && typeof payload === 'object' ? payload : {})
    })
  }

  // RPC Handlers for panel.html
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

  handle('savePollPreset', async (preset) => {
    const normalized = normalizePollInput(preset, true)
    const idx = pollPresets.findIndex((p) => p.id === normalized.id)
    if (idx !== -1) {
      pollPresets[idx] = normalized
    } else {
      pollPresets.push(normalized)
    }
    await persistKey(STORAGE_POLL_PRESETS_KEY, pollPresets.map(clonePollPreset))
    emitUiState()
    return buildState()
  })

  handle('deletePollPreset', async ({ id }) => {
    const targetId = typeof id === 'string' ? id.trim() : ''
    const idx = pollPresets.findIndex((p) => p.id === targetId)
    if (idx === -1) {
      throw new Error('Poll preset not found.')
    }
    pollPresets.splice(idx, 1)
    await persistKey(STORAGE_POLL_PRESETS_KEY, pollPresets.map(clonePollPreset))
    emitUiState()
    return buildState()
  })

  handle('launchPoll', async (payload) => {
    return launchPoll(payload)
  })

  handle('savePredictionPreset', async (preset) => {
    const normalized = normalizePredictionInput(preset, true)
    const idx = predictionPresets.findIndex((p) => p.id === normalized.id)
    if (idx !== -1) {
      predictionPresets[idx] = normalized
    } else {
      predictionPresets.push(normalized)
    }
    await persistKey(
      STORAGE_PREDICTION_PRESETS_KEY,
      predictionPresets.map(clonePredictionPreset)
    )
    emitUiState()
    return buildState()
  })

  handle('deletePredictionPreset', async ({ id }) => {
    const targetId = typeof id === 'string' ? id.trim() : ''
    const idx = predictionPresets.findIndex((p) => p.id === targetId)
    if (idx === -1) {
      throw new Error('Prediction preset not found.')
    }
    predictionPresets.splice(idx, 1)
    await persistKey(
      STORAGE_PREDICTION_PRESETS_KEY,
      predictionPresets.map(clonePredictionPreset)
    )
    emitUiState()
    return buildState()
  })

  handle('launchPrediction', async (payload) => {
    return launchPrediction(payload)
  })

  handle('updateGiveawayConfig', async (patch) => {
    return updateGiveawayConfig(patch)
  })

  handle('giveawayAction', async ({ action, userId }) => {
    switch (action) {
      case 'open':
        return openGiveaway()
      case 'close':
        return closeGiveaway()
      case 'draw':
        return drawWinner(false)
      case 'reroll':
        return drawWinner(true)
      case 'reset':
        return resetGiveaway()
      case 'removeEntrant':
        return removeEntrant(userId)
      case 'addTestEntrants':
        return addTestEntrants()
      default:
        throw new Error('Unknown giveaway action: ' + String(action))
    }
  })
})()
