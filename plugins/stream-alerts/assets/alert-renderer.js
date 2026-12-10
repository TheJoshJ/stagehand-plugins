/*
 * Stream Alerts & Goals — shared WYSIWYG renderer + audio engine.
 *
 * One renderer, three hosts:
 *   - overlay/alerts.html   OBS Browser Source  (fontUrl: '/p/stream-alerts/assets/figtree-latin.woff2')
 *   - overlay/goal.html     OBS Browser Source  (fontUrl: '/p/stream-alerts/assets/figtree-latin.woff2')
 *   - setup.html            Stagehand preview   (fontUrl: 'assets/figtree-latin.woff2', previewMode: true)
 *
 * Alerts render on an 800×400 logical stage, the goal bar on a 500×90 logical stage. Hosts never
 * size the content themselves: fitStage() scales the logical stage into whatever box it lives in,
 * so the OBS source and the Setup preview are pixel-for-pixel the same layout.
 *
 * Classic script, no eval / Function / inline handlers / remote resources (strict-CSP safe).
 * All classes are `sar-` prefixed. Keep SOUND_PRESETS durations in sync with plugin.js.
 */
;(function (global) {
  'use strict'

  var VERSION = '1.1.0'
  var FONT_FAMILY = 'StagehandAlertsFigtree'
  var STYLE_ID = 'sar-styles'

  var STAGE = {
    alert: { width: 800, height: 400 },
    goal: { width: 500, height: 90 }
  }

  var LAYOUTS = ['card', 'banner', 'minimal']
  var POSITIONS = ['top', 'center', 'bottom']
  var ANIMATIONS = ['slide', 'pop', 'fade']

  // Fixed column widths so alerts never jump between short and long names.
  var LAYOUT_WIDTH = { card: 560, banner: 680, minimal: 620 }
  // Largest media height each stacked layout may use; shrinks further when the text block is tall.
  var LAYOUT_MEDIA_MAX = { card: 132, minimal: 148 }
  var MEDIA_MIN = 56
  var STAGE_PAD_Y = 20
  var STACK_GAP = 14

  var TYPE_LABELS = {
    sub: 'New Sub',
    resub: 'Resub',
    gift_sub: 'Gift Subs',
    cheer: 'Cheer',
    follow: 'New Follower',
    raid: 'Raid',
    redemption: 'Channel Points',
    custom: 'Alert'
  }

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------

  var currentScriptSrc = (function () {
    try {
      var s = document.currentScript
      return s && s.src ? s.src : ''
    } catch (e) {
      return ''
    }
  })()

  function defaultFontUrl() {
    if (!currentScriptSrc) return 'assets/figtree-latin.woff2'
    try {
      return new URL('figtree-latin.woff2', currentScriptSrc).href
    } catch (e) {
      return 'assets/figtree-latin.woff2'
    }
  }

  function pick(list, value, fallback) {
    return list.indexOf(value) !== -1 ? value : fallback
  }

  function clamp(n, min, max, fallback) {
    n = Number(n)
    if (!isFinite(n)) return fallback
    return Math.max(min, Math.min(max, n))
  }

  function clamp01(n, fallback) {
    return clamp(n, 0, 1, fallback == null ? 1 : fallback)
  }

  function safeColor(c, fallback) {
    return typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c) ? c : (fallback || '#e53935')
  }

  function hexToRgb(hex) {
    var h = safeColor(hex).slice(1)
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
  }

  function el(doc, tag, cls, text) {
    var n = doc.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }

  function docOf(node) {
    return (node && node.ownerDocument) || document
  }

  function noop() {}

  // Resolve a media URL for the current host. Overlay media lives at /p/<id>/media/<assetId>; when the
  // page itself is served from the overlay server we keep the request same-origin so it works over
  // 127.0.0.1 and localhost alike. Only local http (127.0.0.1/localhost), stagehand-plugin, and
  // relative /p/... or media/... paths are accepted.
  function resolveMediaUrl(url) {
    if (typeof url !== 'string') return null
    var raw = url.trim()
    if (!raw || raw.indexOf('..') !== -1 || raw.indexOf('\\') !== -1) return null
    var hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw)
    var isRelPath = !hasScheme && (/^\/p\//.test(raw) || /^media\//.test(raw))
    if (!hasScheme && !isRelPath) return null
    try {
      var u = new URL(raw, location.href)
      var scheme = u.protocol
      if (scheme === 'stagehand-plugin:') {
        return u.href
      }
      if (scheme === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
        var pageHttp = location.protocol === 'http:' || location.protocol === 'https:'
        if (pageHttp && /^\/p\/[^/]+\/media\//.test(u.pathname)) {
          return u.pathname + u.search
        }
        return u.href
      }
      if (isRelPath && scheme === location.protocol) {
        return u.href
      }
      return null
    } catch (e) {
      return null
    }
  }

  function pickMediaUrl(alert, previewMode) {
    if (!alert) return null
    var raw = previewMode ? (alert.mediaPanelUrl || alert.mediaOverlayUrl) : alert.mediaOverlayUrl
    return resolveMediaUrl(raw)
  }

  function pickSoundUrl(alert, previewMode) {
    if (!alert) return null
    var raw = previewMode ? (alert.soundPanelUrl || alert.soundOverlayUrl) : alert.soundOverlayUrl
    return resolveMediaUrl(raw)
  }

  // ---------------------------------------------------------------------------
  // Audio: tracked handles so a skip / mute / new alert silences everything at once
  // ---------------------------------------------------------------------------

  var activeHandles = []
  var audioCtx = null

  function track(handle) {
    activeHandles.push(handle)
    handle.promise.then(function () {
      var i = activeHandles.indexOf(handle)
      if (i !== -1) activeHandles.splice(i, 1)
    })
    return handle
  }

  function settledHandle(value) {
    return { promise: Promise.resolve(value), stop: noop }
  }

  // A cancellable wait that participates in cancelAllAudio().
  function wait(ms) {
    var timer = null
    var finish
    var promise = new Promise(function (resolve) {
      finish = resolve
      timer = setTimeout(function () { resolve({ ok: true }) }, Math.max(0, ms))
    })
    return track({
      promise: promise,
      stop: function () {
        clearTimeout(timer)
        finish({ ok: false, reason: 'stopped' })
      }
    })
  }

  function getAudioContext() {
    var AC = global.AudioContext || global.webkitAudioContext
    if (!AC) return null
    if (!audioCtx) {
      try {
        audioCtx = new AC()
      } catch (e) {
        return null
      }
    }
    if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
      audioCtx.resume().catch(noop)
    }
    return audioCtx
  }

  // Durations are the audible length of each synth (kept in sync with SOUND_PRESET_DURATIONS in plugin.js).
  var SOUND_PRESETS = {
    chime: { id: 'chime', label: 'Chime', durationSec: 0.9 },
    fanfare: { id: 'fanfare', label: 'Fanfare', durationSec: 1.4 },
    coins: { id: 'coins', label: 'Coins', durationSec: 1.0 },
    horn: { id: 'horn', label: 'Horn', durationSec: 1.2 },
    soft: { id: 'soft', label: 'Soft', durationSec: 0.8 },
    none: { id: 'none', label: 'None', durationSec: 0 }
  }
  var SOUND_PRESET_ORDER = ['chime', 'fanfare', 'coins', 'horn', 'soft', 'none']

  function schedulePreset(ctx, master, name) {
    var t0 = ctx.currentTime + 0.03
    function tone(freq, start, dur, type, peak, opt) {
      opt = opt || {}
      var o = ctx.createOscillator()
      o.type = type
      o.frequency.setValueAtTime(freq, t0 + start)
      var g = ctx.createGain()
      var atk = opt.attack || 0.006
      g.gain.setValueAtTime(0.0001, t0 + start)
      g.gain.exponentialRampToValueAtTime(peak, t0 + start + atk)
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + start + dur)
      var node = o
      if (opt.lp) {
        var f = ctx.createBiquadFilter()
        f.type = 'lowpass'
        f.frequency.value = opt.lp
        o.connect(f)
        node = f
      }
      node.connect(g)
      g.connect(master)
      o.start(t0 + start)
      o.stop(t0 + start + dur + 0.05)
    }
    switch (name) {
      case 'chime':
        tone(1318.5, 0, 0.8, 'sine', 0.32)
        tone(2637, 0, 0.3, 'sine', 0.05)
        tone(1975.5, 0.12, 0.76, 'sine', 0.26)
        tone(3951, 0.12, 0.35, 'sine', 0.03)
        return true
      case 'fanfare':
        tone(523.25, 0.0, 0.2, 'sawtooth', 0.14, { lp: 2600 })
        tone(659.25, 0.11, 0.2, 'sawtooth', 0.14, { lp: 2600 })
        tone(783.99, 0.22, 0.2, 'sawtooth', 0.14, { lp: 2600 })
        tone(1046.5, 0.34, 0.95, 'sawtooth', 0.16, { lp: 3000, attack: 0.015 })
        tone(783.99, 0.34, 0.95, 'triangle', 0.12, { attack: 0.015 })
        tone(523.25, 0.34, 0.95, 'triangle', 0.1, { attack: 0.015 })
        return true
      case 'coins':
        tone(987.77, 0.0, 0.08, 'square', 0.08)
        tone(1318.5, 0.075, 0.42, 'square', 0.08)
        tone(987.77, 0.3, 0.08, 'square', 0.06)
        tone(1318.5, 0.375, 0.45, 'square', 0.06)
        return true
      case 'horn':
        tone(196, 0, 0.38, 'sawtooth', 0.2, { lp: 1100, attack: 0.03 })
        tone(261.63, 0.36, 0.8, 'sawtooth', 0.22, { lp: 1400, attack: 0.03 })
        tone(392, 0.36, 0.8, 'sawtooth', 0.09, { lp: 1600, attack: 0.03 })
        tone(130.81, 0.36, 0.8, 'triangle', 0.16, { attack: 0.03 })
        return true
      case 'soft':
        tone(880, 0, 0.75, 'sine', 0.18, { attack: 0.05 })
        tone(1108.73, 0.1, 0.68, 'sine', 0.13, { attack: 0.05 })
        tone(1318.5, 0.2, 0.6, 'sine', 0.08, { attack: 0.05 })
        return true
      default:
        return false
    }
  }

  /**
   * playSoundPreset(name, volume) -> { promise, stop, durationSec }
   * promise resolves ({ ok }) when the synth finishes or is stopped. Never rejects.
   */
  function playSoundPreset(name, volume) {
    var meta = SOUND_PRESETS[name]
    var vol = clamp01(volume, 0.75)
    if (!meta || name === 'none' || vol <= 0) return settledHandle({ ok: true, skipped: true })
    var ctx = getAudioContext()
    if (!ctx) return settledHandle({ ok: false, reason: 'no-audio-context' })

    var master
    try {
      master = ctx.createGain()
      master.gain.value = vol
      master.connect(ctx.destination)
      if (!schedulePreset(ctx, master, name)) {
        master.disconnect()
        return settledHandle({ ok: false, reason: 'unknown-preset' })
      }
    } catch (e) {
      return settledHandle({ ok: false, reason: 'synth-error' })
    }

    var done = false
    var timer = null
    var finish
    var promise = new Promise(function (resolve) {
      finish = function (v) {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(v)
      }
      timer = setTimeout(function () { finish({ ok: true }) }, Math.round(meta.durationSec * 1000) + 60)
    })
    var handle = {
      promise: promise,
      durationSec: meta.durationSec,
      stop: function () {
        if (done) return
        try {
          master.gain.cancelScheduledValues(ctx.currentTime)
          master.gain.setTargetAtTime(0, ctx.currentTime, 0.015)
          setTimeout(function () { try { master.disconnect() } catch (e) { /* ignore */ } }, 120)
        } catch (e) { /* ignore */ }
        finish({ ok: false, reason: 'stopped' })
      }
    }
    return track(handle)
  }

  /**
   * playCustomAudio(url, volume) -> { promise, stop }
   * Resolves { ok: true } on natural end, { ok: false, reason } on error / stall / stop. Never rejects.
   * Guards: 6s to start playing, then the file's own duration + 1.5s (hard cap 60s).
   */
  function playCustomAudio(url, volume) {
    var src = resolveMediaUrl(url)
    var vol = clamp01(volume, 0.75)
    if (!src) return settledHandle({ ok: false, reason: 'no-url' })
    if (vol <= 0) return settledHandle({ ok: true, skipped: true })

    var audio
    try {
      audio = new Audio()
    } catch (e) {
      return settledHandle({ ok: false, reason: 'no-audio' })
    }

    var done = false
    var startTimer = null
    var capTimer = null
    var finish
    var promise = new Promise(function (resolve) { finish = resolve })

    function cleanup() {
      clearTimeout(startTimer)
      clearTimeout(capTimer)
      audio.removeEventListener('ended', onEnded)
      audio.removeEventListener('error', onError)
      audio.removeEventListener('playing', onPlaying)
      audio.removeEventListener('loadedmetadata', onMeta)
      try { audio.pause() } catch (e) { /* ignore */ }
      try {
        audio.removeAttribute('src')
        audio.load()
      } catch (e) { /* ignore */ }
    }
    function end(result) {
      if (done) return
      done = true
      cleanup()
      finish(result)
    }
    function armCap() {
      clearTimeout(capTimer)
      var d = Number(audio.duration)
      var ms = isFinite(d) && d > 0 ? d * 1000 + 1500 : 30000
      capTimer = setTimeout(function () { end({ ok: true, reason: 'timeout' }) }, Math.min(60000, ms))
    }
    function onEnded() { end({ ok: true }) }
    function onError() { end({ ok: false, reason: 'error' }) }
    function onPlaying() {
      clearTimeout(startTimer)
      armCap()
    }
    function onMeta() { if (!audio.paused) armCap() }

    audio.addEventListener('ended', onEnded)
    audio.addEventListener('error', onError)
    audio.addEventListener('playing', onPlaying)
    audio.addEventListener('loadedmetadata', onMeta)
    audio.preload = 'auto'
    audio.volume = vol
    audio.src = src
    startTimer = setTimeout(function () { end({ ok: false, reason: 'stalled' }) }, 6000)
    try {
      var p = audio.play()
      if (p && typeof p.catch === 'function') {
        p.catch(function () { end({ ok: false, reason: 'play-rejected' }) })
      }
    } catch (e) {
      end({ ok: false, reason: 'play-error' })
    }

    return track({
      promise: promise,
      stop: function () { end({ ok: false, reason: 'stopped' }) }
    })
  }

  // ---------------------------------------------------------------------------
  // Text-to-speech
  // ---------------------------------------------------------------------------

  var synth = global.speechSynthesis || null
  var hasTts = Boolean(synth && typeof global.SpeechSynthesisUtterance !== 'undefined')
  var voiceListeners = []
  var currentUtterance = null // strong ref: Chromium can GC an utterance and never fire onend

  function rawVoices() {
    if (!hasTts) return []
    try {
      return synth.getVoices() || []
    } catch (e) {
      return []
    }
  }

  function voiceInfo(v) {
    return { name: v.name, lang: v.lang, voiceURI: v.voiceURI, localService: Boolean(v.localService), default: Boolean(v.default) }
  }

  /** getAvailableVoices() -> [{ name, lang, voiceURI, localService, default }] (may be [] until voices load) */
  function getAvailableVoices() {
    return rawVoices().map(voiceInfo)
  }

  function emitVoices() {
    var list = getAvailableVoices()
    voiceListeners.slice().forEach(function (cb) {
      try { cb(list) } catch (e) { /* listener error */ }
    })
  }

  if (hasTts) {
    try {
      if (typeof synth.addEventListener === 'function') {
        synth.addEventListener('voiceschanged', emitVoices)
      } else {
        var prev = synth.onvoiceschanged
        synth.onvoiceschanged = function (e) {
          if (typeof prev === 'function') prev.call(synth, e)
          emitVoices()
        }
      }
    } catch (e) { /* ignore */ }
  }

  /**
   * onVoicesChanged(cb) -> unsubscribe()
   * cb(voices) fires whenever the browser's voice list changes, and once (async) right away
   * if voices are already available.
   */
  function onVoicesChanged(cb) {
    if (typeof cb !== 'function') return noop
    voiceListeners.push(cb)
    if (rawVoices().length) {
      setTimeout(function () {
        if (voiceListeners.indexOf(cb) !== -1) {
          try { cb(getAvailableVoices()) } catch (e) { /* ignore */ }
        }
      }, 0)
    }
    return function () {
      var i = voiceListeners.indexOf(cb)
      if (i !== -1) voiceListeners.splice(i, 1)
    }
  }

  function whenVoicesReady(timeoutMs) {
    if (!hasTts || rawVoices().length) return Promise.resolve()
    return new Promise(function (resolve) {
      var off = onVoicesChanged(function (list) {
        if (list.length) {
          off()
          clearTimeout(t)
          resolve()
        }
      })
      var t = setTimeout(function () { off(); resolve() }, timeoutMs)
    })
  }

  function baseLang(tag) {
    return String(tag || '').toLowerCase().replace('_', '-').split('-')[0]
  }

  /**
   * findVoice(voiceName) -> SpeechSynthesisVoice | null
   * exact name → voiceURI → case-insensitive name → partial name (Edge/OBS name variants) →
   * language (when voiceName is a BCP-47 tag, else the page/navigator language) → browser default.
   */
  function findVoice(voiceName) {
    var voices = rawVoices()
    if (!voices.length) return null
    var want = typeof voiceName === 'string' ? voiceName.trim() : ''
    var i
    if (want) {
      for (i = 0; i < voices.length; i++) if (voices[i].name === want) return voices[i]
      for (i = 0; i < voices.length; i++) if (voices[i].voiceURI === want) return voices[i]
      var lower = want.toLowerCase()
      for (i = 0; i < voices.length; i++) if (String(voices[i].name).toLowerCase() === lower) return voices[i]
      // "Microsoft Aria Online (Natural) - English (United States)" vs "Microsoft Aria" across hosts.
      var core = lower.split(' - ')[0].replace(/\s*\((?:natural|online)[^)]*\)/g, '').replace(/\s+online\b/g, '').trim()
      if (core.length >= 4) {
        for (i = 0; i < voices.length; i++) {
          if (String(voices[i].name).toLowerCase().indexOf(core) !== -1) return voices[i]
        }
      }
    }
    var lang = /^[a-z]{2,3}([-_][a-z0-9]{2,8})*$/i.test(want)
      ? want
      : ((document.documentElement && document.documentElement.lang) || (global.navigator && global.navigator.language) || 'en')
    var exactLang = String(lang).toLowerCase().replace('_', '-')
    var dflt = null
    for (i = 0; i < voices.length; i++) if (voices[i].default) { dflt = voices[i]; break }
    if (dflt && String(dflt.lang).toLowerCase() === exactLang) return dflt
    for (i = 0; i < voices.length; i++) if (String(voices[i].lang).toLowerCase() === exactLang) return voices[i]
    if (dflt && baseLang(dflt.lang) === baseLang(lang)) return dflt
    for (i = 0; i < voices.length; i++) if (baseLang(voices[i].lang) === baseLang(lang)) return voices[i]
    return dflt || voices[0] || null
  }

  /**
   * speakTts({ text, voiceName, rate, pitch, volume }) -> { promise, stop }
   * Cancels any speech already in progress. Resolves { ok } on end / error / stop. Never rejects.
   */
  function speakTts(opts) {
    opts = opts || {}
    var text = typeof opts.text === 'string' ? opts.text.trim().slice(0, 500) : ''
    var vol = clamp01(opts.volume, 0.9)
    if (!hasTts || !text || vol <= 0) return settledHandle({ ok: !text || vol <= 0, skipped: true })
    var rate = clamp(opts.rate, 0.5, 2, 1)
    var pitch = clamp(opts.pitch, 0, 2, 1)

    var done = false
    var stopped = false
    var safety = null
    var poll = null
    var finish
    var promise = new Promise(function (resolve) { finish = resolve })
    var utter = null

    function end(result) {
      if (done) return
      done = true
      clearTimeout(safety)
      clearInterval(poll)
      if (utter && currentUtterance === utter) currentUtterance = null
      finish(result)
    }

    var wasBusy = false
    try {
      wasBusy = synth.speaking || synth.pending
      synth.cancel()
    } catch (e) { /* ignore */ }

    whenVoicesReady(opts.voiceName ? 1200 : 250)
      // Chromium occasionally drops an utterance queued in the same tick as cancel().
      .then(function () { return wasBusy ? new Promise(function (r) { setTimeout(r, 60) }) : null })
      .then(function () {
        if (stopped || done) return
        try {
          utter = new global.SpeechSynthesisUtterance(text)
          utter.rate = rate
          utter.pitch = pitch
          utter.volume = vol
          var voice = findVoice(opts.voiceName)
          if (voice) {
            utter.voice = voice
            utter.lang = voice.lang
          }
          utter.onend = function () { end({ ok: true }) }
          utter.onerror = function (e) {
            var reason = e && e.error ? e.error : 'error'
            end({ ok: reason === 'interrupted' || reason === 'canceled', reason: reason })
          }
          currentUtterance = utter
          synth.speak(utter)
          // Safety net for engines that never fire onend: generous estimate, then poll `speaking`.
          var estimate = (text.length / (12 * rate) + 4) * 1000
          safety = setTimeout(function () {
            var started = Date.now()
            poll = setInterval(function () {
              var busy = false
              try { busy = synth.speaking || synth.pending } catch (e) { /* ignore */ }
              if (!busy || Date.now() - started > 30000) end({ ok: true, reason: 'timeout' })
            }, 400)
          }, Math.min(45000, estimate))
        } catch (e) {
          end({ ok: false, reason: 'speak-error' })
        }
      })

    return track({
      promise: promise,
      stop: function () {
        if (done) return
        stopped = true
        try {
          if (utter && currentUtterance === utter) synth.cancel()
        } catch (e) { /* ignore */ }
        end({ ok: false, reason: 'stopped' })
      }
    })
  }

  var sequenceToken = 0

  /** cancelAllAudio(): stops custom audio, synth presets, pending waits and all speech. */
  function cancelAllAudio() {
    sequenceToken++
    var list = activeHandles.slice()
    activeHandles.length = 0
    list.forEach(function (h) {
      try { h.stop() } catch (e) { /* ignore */ }
    })
    if (hasTts) {
      try { synth.cancel() } catch (e) { /* ignore */ }
    }
    currentUtterance = null
  }

  /**
   * playAlertAudioSequence(alert, globalConfig, options?) -> { promise, stop }
   * Sound first (custom file, falling back to the preset if the file fails), then TTS — never overlapping.
   * Cancels whatever was playing before. options: { previewMode, gapMs (default 250), ignoreMute }
   * promise resolves { ok, phase } where phase is 'done' | 'stopped' | 'muted'.
   */
  function playAlertAudioSequence(alert, globalConfig, options) {
    cancelAllAudio()
    var g = globalConfig || {}
    var o = options || {}
    if (!alert || (g.muted && !o.ignoreMute)) return settledHandle({ ok: true, phase: 'muted' })

    var token = sequenceToken
    var current = null
    function live() { return token === sequenceToken }
    function run(handle) {
      current = handle
      return handle.promise
    }

    var master = clamp01(g.masterVolume, 0.75)
    var soundVol = master * clamp01(alert.soundVolume, 1)
    var ttsVol = master * clamp01(alert.ttsVolume != null ? alert.ttsVolume : g.ttsVolume, 0.9)
    var soundUrl = pickSoundUrl(alert, o.previewMode)
    var preset = typeof alert.soundPreset === 'string' ? alert.soundPreset : 'none'
    var gap = clamp(o.gapMs, 0, 2000, 250)

    var promise = Promise.resolve()
      .then(function () {
        if (!live() || soundVol <= 0) return { ok: true, skipped: true }
        if (soundUrl) {
          return run(playCustomAudio(soundUrl, soundVol)).then(function (res) {
            if (!live() || res.ok || res.reason === 'stopped') return res
            return run(playSoundPreset(preset, soundVol))
          })
        }
        return run(playSoundPreset(preset, soundVol))
      })
      .then(function (res) {
        if (!live()) return
        var played = res && !res.skipped
        var speak = alert.ttsEnabled && typeof alert.ttsText === 'string' && alert.ttsText.trim() && ttsVol > 0
        if (!speak) return
        return (played ? run(wait(gap)).then(function () { return live() }) : Promise.resolve(true))
          .then(function (ok) {
            if (!ok || !live()) return
            return run(speakTts({
              text: alert.ttsText,
              voiceName: alert.ttsVoice || g.ttsVoice || null,
              rate: alert.ttsRate != null ? alert.ttsRate : g.ttsRate,
              pitch: alert.ttsPitch != null ? alert.ttsPitch : g.ttsPitch,
              volume: ttsVol
            }))
          })
      })
      .then(function () {
        return { ok: live(), phase: live() ? 'done' : 'stopped' }
      }, function () {
        return { ok: false, phase: 'stopped' }
      })

    return {
      promise: promise,
      stop: function () {
        if (!live()) return
        sequenceToken++
        if (current) {
          try { current.stop() } catch (e) { /* ignore */ }
        }
        if (hasTts) {
          try { synth.cancel() } catch (e) { /* ignore */ }
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Styles
  // ---------------------------------------------------------------------------

  function buildCss(fontUrl) {
    var f = String(fontUrl).replace(/["\\\n\r]/g, '')
    return [
      '@font-face{font-family:"' + FONT_FAMILY + '";src:url("' + f + '") format("woff2");font-weight:300 900;font-style:normal;font-display:block}',

      '.sar-stage{--sar-font:"' + FONT_FAMILY + '","Segoe UI",system-ui,-apple-system,sans-serif;--sar-ink:#faf9f5;--sar-ink-2:#d6d4cd;--sar-ink-3:#a3a19a;--sar-surface:rgba(17,17,16,0.95);--sar-line:rgba(255,255,255,0.11);',
      'position:absolute;left:0;top:0;box-sizing:border-box;transform-origin:0 0;overflow:hidden;pointer-events:none;',
      'font-family:var(--sar-font);color:var(--sar-ink);-webkit-font-smoothing:antialiased;font-variant-numeric:tabular-nums;font-kerning:normal;text-rendering:optimizeLegibility}',
      '.sar-stage *,.sar-stage *::before,.sar-stage *::after{box-sizing:border-box}',

      /* Alert stage: 800×400, alerts stacked in one grid cell so enter/leave can overlap */
      '.sar-stage--alert{width:800px;height:400px;display:grid;padding:' + STAGE_PAD_Y + 'px 24px;grid-template:minmax(0,1fr)/minmax(0,1fr)}',
      '.sar-alert{grid-area:1/1;justify-self:center;align-self:start;display:flex;flex-direction:column;align-items:center;gap:' + STACK_GAP + 'px;max-height:100%;will-change:transform,opacity;--sar-dy:-28px}',
      '.sar-pos-center .sar-alert{align-self:center;--sar-dy:18px}',
      '.sar-pos-bottom .sar-alert{align-self:end;--sar-dy:28px}',
      '.sar-l-card{width:' + LAYOUT_WIDTH.card + 'px}',
      '.sar-l-banner{width:' + LAYOUT_WIDTH.banner + 'px}',
      '.sar-l-minimal{width:' + LAYOUT_WIDTH.minimal + 'px}',

      /* Media */
      '.sar-media{display:flex;justify-content:center;align-items:flex-end;max-width:100%;flex:0 0 auto;min-height:0}',
      '.sar-media img,.sar-media video{display:block;max-width:100%;max-height:' + LAYOUT_MEDIA_MAX.card + 'px;width:auto;height:auto;object-fit:contain;border-radius:6px}',
      '.sar-l-minimal .sar-media img,.sar-l-minimal .sar-media video{filter:drop-shadow(0 6px 14px rgba(0,0,0,0.45))}',

      /* Card */
      '.sar-card{position:relative;width:100%;min-width:0;background:var(--sar-surface);border:1px solid var(--sar-line);border-radius:10px;',
      'box-shadow:0 18px 40px rgba(0,0,0,0.42),0 2px 8px rgba(0,0,0,0.3);padding:18px 28px 20px;text-align:center}',
      '.sar-body{min-width:0;flex:1 1 auto}',
      '.sar-eyebrow{display:inline-flex;align-items:center;gap:8px;max-width:100%;font-size:11px;font-weight:700;letter-spacing:0.11em;line-height:14px;text-transform:uppercase;color:var(--sar-a);margin-bottom:8px}',
      '.sar-dot{flex:0 0 auto;width:6px;height:6px;border-radius:1.5px;background:var(--sar-a)}',
      '.sar-label{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-top:1px}',
      '.sar-headline{font-size:28px;font-weight:800;line-height:1.14;letter-spacing:-0.015em;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
      '.sar-user{color:var(--sar-a)}',
      '.sar-sub{margin-top:5px;font-size:15px;font-weight:600;line-height:1.3;color:var(--sar-ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.sar-msg{margin-top:12px;padding-top:11px;border-top:1px solid rgba(255,255,255,0.08);font-size:16px;font-weight:500;line-height:1.38;color:var(--sar-ink);overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',

      /* Banner */
      '.sar-l-banner .sar-card{display:flex;align-items:center;gap:18px;text-align:left;padding:16px 26px 16px 18px}',
      '.sar-l-banner .sar-card.sar-no-thumb{padding-left:26px}',
      '.sar-thumb{flex:0 0 72px;width:72px;height:72px;display:flex;align-items:center;justify-content:center}',
      '.sar-thumb img,.sar-thumb video{display:block;max-width:100%;max-height:100%;object-fit:contain;border-radius:6px}',
      '.sar-l-banner .sar-eyebrow{margin-bottom:6px}',
      '.sar-l-banner .sar-headline{font-size:23px;line-height:1.16}',
      '.sar-l-banner .sar-sub{margin-top:3px;font-size:14px}',
      '.sar-l-banner .sar-msg{margin-top:9px;padding-top:9px;font-size:14.5px;line-height:1.36}',

      /* Minimal: no box, layered soft shadows + a feathered scrim for bright footage */
      '.sar-l-minimal .sar-card{background:transparent;border:0;box-shadow:none;padding:14px 32px 16px;isolation:isolate}',
      '.sar-l-minimal .sar-card::before{content:"";position:absolute;inset:-8px -28px;z-index:-1;background:radial-gradient(closest-side,rgba(0,0,0,0.26),rgba(0,0,0,0.14) 55%,rgba(0,0,0,0) 100%)}',
      /* Shadows live on the unclipped parent as filters, so line-clamped children never cut them into boxes */
      '.sar-l-minimal .sar-body{filter:drop-shadow(0 1px 1px rgba(0,0,0,0.85)) drop-shadow(0 2px 5px rgba(0,0,0,0.55)) drop-shadow(0 0 14px rgba(0,0,0,0.4))}',
      '.sar-l-minimal .sar-eyebrow{font-size:12px;margin-bottom:8px}',
      '.sar-l-minimal .sar-headline{font-size:34px;line-height:1.12;padding:0 4px}',
      '.sar-l-minimal .sar-sub{font-size:16px;color:var(--sar-ink)}',
      '.sar-l-minimal .sar-msg{border-top:0;padding-top:0;margin-top:8px;font-size:17px;font-weight:600}',

      /* Enter / leave */
      '.sar-anim-slide.sar-enter{animation:sar-slide-in 560ms cubic-bezier(.16,1,.3,1) both}',
      '.sar-anim-slide.sar-leave{animation:sar-slide-out 380ms cubic-bezier(.5,0,.75,0) both}',
      '@keyframes sar-slide-in{from{opacity:0;transform:translateY(var(--sar-dy))}to{opacity:1;transform:none}}',
      '@keyframes sar-slide-out{from{opacity:1;transform:none}to{opacity:0;transform:translateY(var(--sar-dy))}}',
      '.sar-anim-pop.sar-enter{animation:sar-pop-in 520ms cubic-bezier(.34,1.56,.64,1) both}',
      '.sar-anim-pop.sar-leave{animation:sar-pop-out 300ms cubic-bezier(.5,0,.75,0) both}',
      '@keyframes sar-pop-in{from{opacity:0;transform:scale(.82)}to{opacity:1;transform:scale(1)}}',
      '@keyframes sar-pop-out{from{opacity:1;transform:scale(1)}to{opacity:0;transform:scale(.9)}}',
      '.sar-anim-fade.sar-enter{animation:sar-fade-in 460ms ease-out both}',
      '.sar-anim-fade.sar-leave{animation:sar-fade-out 380ms ease-in both}',
      '@keyframes sar-fade-in{from{opacity:0}to{opacity:1}}',
      '@keyframes sar-fade-out{from{opacity:1}to{opacity:0}}',
      /* Staggered text reveal (slide + pop only) */
      '.sar-anim-slide.sar-enter .sar-reveal,.sar-anim-pop.sar-enter .sar-reveal{animation:sar-rise 520ms cubic-bezier(.16,1,.3,1) both}',
      '.sar-enter .sar-r1{animation-delay:90ms}.sar-enter .sar-r2{animation-delay:150ms}.sar-enter .sar-r3{animation-delay:200ms}.sar-enter .sar-r4{animation-delay:250ms}',
      '@keyframes sar-rise{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}',
      '.sar-anim-slide.sar-enter .sar-dot,.sar-anim-pop.sar-enter .sar-dot{animation:sar-dot-in 420ms 60ms cubic-bezier(.34,1.56,.64,1) both}',
      '@keyframes sar-dot-in{from{transform:scale(0)}to{transform:scale(1)}}',

      /* Goal stage: 500×90 logical, grows to fill the source */
      '.sar-stage--goal{width:500px;height:90px;padding:0}',
      '.sar-goal{--sar-g:#e53935;position:absolute;inset:0;display:flex;flex-direction:column;justify-content:center;gap:10px;padding:0 18px;',
      'background:var(--sar-surface);border:1px solid var(--sar-line);border-radius:10px;box-shadow:0 8px 22px rgba(0,0,0,0.32);',
      'transition:opacity 340ms ease,transform 340ms cubic-bezier(.16,1,.3,1)}',
      '.sar-goal.sar-goal-hidden{opacity:0;transform:translateY(5px)}',
      '.sar-goal-row{display:flex;align-items:baseline;gap:14px;min-width:0}',
      '.sar-goal-title{flex:1 1 auto;min-width:0;font-size:14px;font-weight:800;letter-spacing:0.07em;text-transform:uppercase;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.sar-goal-figs{flex:0 0 auto;display:flex;align-items:baseline;white-space:nowrap;line-height:1}',
      '.sar-goal-cur{display:inline-block;font-size:21px;font-weight:800;letter-spacing:-0.01em;transform-origin:100% 80%}',
      '.sar-goal-tgt{font-size:15px;font-weight:700;color:var(--sar-ink-3);margin-left:4px}',
      '.sar-goal-pct{margin-left:12px;font-size:12px;font-weight:700;letter-spacing:0.04em;color:#85837d}',
      '.sar-goal-done{display:none;align-items:center;gap:5px;margin-left:12px;font-size:11px;font-weight:700;letter-spacing:0.11em;text-transform:uppercase;color:var(--sar-g)}',
      '.sar-goal-done svg{display:block;width:13px;height:13px}',
      '.sar-goal-track{position:relative;height:12px;border-radius:4px;background:#1c1c1a;overflow:hidden}',
      '.sar-goal-fill{position:absolute;left:0;top:0;bottom:0;width:0;border-radius:4px;background:var(--sar-g);overflow:hidden;transition:width 900ms cubic-bezier(.16,1,.3,1),background-color 300ms ease}',
      '.sar-goal-shine{position:absolute;top:0;bottom:0;left:0;width:38%;opacity:0;transform:translateX(-110%) skewX(-18deg);background:linear-gradient(90deg,rgba(255,255,255,0),rgba(255,255,255,0.32),rgba(255,255,255,0))}',
      '.sar-goal.sar-reached .sar-goal-pct{display:none}',
      '.sar-goal.sar-reached .sar-goal-done{display:inline-flex}',
      '.sar-goal.sar-reached .sar-goal-shine{opacity:1;animation:sar-shine 3.2s 400ms cubic-bezier(.45,0,.25,1) infinite}',
      '@keyframes sar-shine{0%{transform:translateX(-110%) skewX(-18deg)}55%,100%{transform:translateX(320%) skewX(-18deg)}}',
      '.sar-goal.sar-bump .sar-goal-cur{animation:sar-bump-num 560ms cubic-bezier(.34,1.56,.64,1)}',
      '.sar-goal.sar-bump .sar-goal-fill{animation:sar-bump-fill 700ms ease-out}',
      '@keyframes sar-bump-num{0%{transform:scale(1)}35%{transform:scale(1.14);color:var(--sar-g)}100%{transform:scale(1)}}',
      '@keyframes sar-bump-fill{0%{filter:brightness(1)}25%{filter:brightness(1.4)}100%{filter:brightness(1)}}',
      '.sar-goal.sar-celebrate{animation:sar-ring 1400ms ease-out}',
      '@keyframes sar-ring{0%{box-shadow:0 8px 22px rgba(0,0,0,0.32),0 0 0 0 var(--sar-g-a)}30%{box-shadow:0 8px 22px rgba(0,0,0,0.32),0 0 0 4px var(--sar-g-a)}100%{box-shadow:0 8px 22px rgba(0,0,0,0.32),0 0 0 10px rgba(0,0,0,0)}}',

      '.sar-alert.sar-static,.sar-alert.sar-static *{animation:none!important;transition:none!important}',
      '.sar-goal.sar-static,.sar-goal.sar-static .sar-goal-fill{transition:none!important}',
      '@media (prefers-reduced-motion:reduce){.sar-alert,.sar-alert *,.sar-goal,.sar-goal *{animation-duration:1ms!important;animation-delay:0ms!important;animation-iteration-count:1!important;transition-duration:1ms!important}}'
    ].join('\n')
  }

  /**
   * injectStyles(doc?, { fontUrl }?) -> <style>
   * Idempotent; a later call with a different fontUrl swaps the font source.
   */
  function injectStyles(doc, opts) {
    if (doc && !doc.createElement && typeof doc === 'object') {
      opts = doc
      doc = null
    }
    doc = doc || document
    var fontUrl = (opts && opts.fontUrl) || defaultFontUrl()
    var style = doc.getElementById(STYLE_ID)
    if (style && style.getAttribute('data-font') === fontUrl) return style
    if (!style) {
      style = doc.createElement('style')
      style.id = STYLE_ID
      ;(doc.head || doc.documentElement).appendChild(style)
    }
    style.setAttribute('data-font', fontUrl)
    style.textContent = buildCss(fontUrl)
    return style
  }

  function ensureStyles(doc) {
    if (!doc.getElementById(STYLE_ID)) injectStyles(doc, {})
  }

  // ---------------------------------------------------------------------------
  // Stage mounting + fitting
  // ---------------------------------------------------------------------------

  /** mountStage(container, 'alert' | 'goal') -> stage element (idempotent per container). */
  function mountStage(container, kind) {
    var doc = docOf(container)
    ensureStyles(doc)
    kind = kind === 'goal' ? 'goal' : 'alert'
    var existing = container.__sarStage
    if (existing && existing.parentNode === container && existing.__sarKind === kind) return existing
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing)
    var stage = el(doc, 'div', 'sar-stage sar-stage--' + kind + (kind === 'alert' ? ' sar-pos-top' : ''))
    stage.__sarKind = kind
    stage.setAttribute('aria-live', 'polite')
    try {
      var view = doc.defaultView
      if (view && view.getComputedStyle(container).position === 'static') container.style.position = 'relative'
    } catch (e) { /* ignore */ }
    container.appendChild(stage)
    container.__sarStage = stage
    return stage
  }

  function getStage(container) {
    return container && container.__sarStage && container.__sarStage.parentNode === container ? container.__sarStage : null
  }

  /**
   * fitStage(container, width?, height?) -> scale (0 if the box has no size yet)
   * Alert stage: 800×400 "contain", aligned to the alert position (top / center / bottom).
   * Goal stage: scaled so the bar fills the box; the logical stage grows past 500×90 in the
   * spare dimension (height capped at 1.6× so tall sources don't produce a slab).
   */
  function fitStage(container, width, height) {
    var stage = getStage(container)
    if (!stage) return 0
    var W = Number(width) > 0 ? Number(width) : container.clientWidth
    var H = Number(height) > 0 ? Number(height) : container.clientHeight
    if (!(W > 0 && H > 0)) return 0
    var base = STAGE[stage.__sarKind]
    var s, x, y
    if (stage.__sarKind === 'goal') {
      s = Math.min(W / base.width, H / base.height)
      var lw = W / s
      var lh = Math.min(H / s, base.height * 1.6)
      stage.style.width = lw + 'px'
      stage.style.height = lh + 'px'
      x = 0
      y = (H - lh * s) / 2
      updateGoalMetrics(stage, lh)
    } else {
      s = Math.min(W / base.width, H / base.height)
      x = (W - base.width * s) / 2
      var spare = H - base.height * s
      var pos = stage.__sarPos || 'top'
      y = pos === 'top' ? 0 : pos === 'bottom' ? spare : spare / 2
    }
    stage.style.transform = 'translate(' + x.toFixed(2) + 'px,' + y.toFixed(2) + 'px) scale(' + s.toFixed(5) + ')'
    stage.__sarScale = s
    return s
  }

  // ---------------------------------------------------------------------------
  // Alert rendering
  // ---------------------------------------------------------------------------

  function buildMediaNode(doc, alert, globalConfig, options) {
    var src = pickMediaUrl(alert, options.previewMode)
    if (!src) return null
    var g = globalConfig || {}
    if (alert.mediaKind === 'video') {
      var v = doc.createElement('video')
      var wantsAudio = Boolean(alert.videoAudioEnabled) &&
        (options.previewMode ? options.previewVideoAudio === true : !g.muted)
      v.muted = !wantsAudio
      v.defaultMuted = !wantsAudio
      if (!wantsAudio) v.setAttribute('muted', '')
      v.volume = clamp01(g.masterVolume, 0.75)
      v.autoplay = true
      v.loop = !wantsAudio
      v.playsInline = true
      v.setAttribute('playsinline', '')
      v.preload = 'auto'
      v.src = src
      var p = v.play()
      if (p && typeof p.catch === 'function') {
        p.catch(function () {
          // Autoplay with sound refused (e.g. Setup before a click): keep the picture moving.
          if (!v.muted) {
            v.muted = true
            v.loop = true
            var p2 = v.play()
            if (p2 && typeof p2.catch === 'function') p2.catch(noop)
          }
        })
      }
      return v
    }
    var img = doc.createElement('img')
    img.alt = ''
    img.decoding = 'async'
    img.draggable = false
    img.src = src
    return img
  }

  function buildHeadline(doc, alert) {
    var node = el(doc, 'div', 'sar-headline sar-reveal sar-r2')
    var text = String(alert.headline || alert.user || '')
    var user = String(alert.user || '')
    var idx = user ? text.indexOf(user) : -1
    if (idx >= 0) {
      if (idx > 0) node.appendChild(doc.createTextNode(text.slice(0, idx)))
      node.appendChild(el(doc, 'span', 'sar-user', user))
      if (idx + user.length < text.length) node.appendChild(doc.createTextNode(text.slice(idx + user.length)))
    } else {
      node.textContent = text
    }
    return node
  }

  function alertLabel(alert) {
    var l = typeof alert.label === 'string' ? alert.label.trim() : ''
    return l || TYPE_LABELS[alert.type] || 'Alert'
  }

  function buildAlertNode(doc, alert, globalConfig, options, layout, anim) {
    var root = el(doc, 'div', 'sar-alert sar-l-' + layout + ' sar-anim-' + anim)
    root.style.setProperty('--sar-a', safeColor(alert.accentColor))
    root.__sarAlertId = alert.alertId
    root.__sarLayout = layout

    var media = buildMediaNode(doc, alert, globalConfig, options)
    var mediaWrap = null

    var card = el(doc, 'div', 'sar-card')
    if (layout === 'banner') {
      if (media) {
        mediaWrap = el(doc, 'div', 'sar-thumb sar-reveal sar-r1')
        mediaWrap.appendChild(media)
        card.appendChild(mediaWrap)
      } else {
        card.classList.add('sar-no-thumb')
      }
    }
    var body = el(doc, 'div', 'sar-body')
    body.appendChild(buildHeadline(doc, alert))
    var sub = typeof alert.subtext === 'string' ? alert.subtext.trim() : ''
    if (sub) body.appendChild(el(doc, 'div', 'sar-sub sar-reveal sar-r3', sub))
    var msg = typeof alert.message === 'string' ? alert.message.trim() : ''
    if (msg) body.appendChild(el(doc, 'div', 'sar-msg sar-reveal sar-r4', msg))
    card.appendChild(body)

    if (media && layout !== 'banner') {
      mediaWrap = el(doc, 'div', 'sar-media')
      mediaWrap.appendChild(media)
      root.appendChild(mediaWrap)
    }
    root.appendChild(card)

    if (media) {
      var drop = function () {
        if (mediaWrap && mediaWrap.parentNode) mediaWrap.parentNode.removeChild(mediaWrap)
        if (layout === 'banner') card.classList.add('sar-no-thumb')
      }
      media.addEventListener('error', drop)
    }
    root.__sarMedia = media
    root.__sarMediaWrap = mediaWrap
    root.__sarCard = card
    return root
  }

  // Give media whatever height the text block leaves, so nothing is ever clipped.
  function sizeMedia(root) {
    var media = root.__sarMedia
    if (!media || root.__sarLayout === 'banner') return
    var card = root.__sarCard
    var avail = STAGE.alert.height - STAGE_PAD_Y * 2 - card.offsetHeight - STACK_GAP
    var max = LAYOUT_MEDIA_MAX[root.__sarLayout] || LAYOUT_MEDIA_MAX.card
    var h = Math.max(MEDIA_MIN, Math.min(max, Math.floor(avail)))
    media.style.maxHeight = h + 'px'
  }

  function muteNodeMedia(node) {
    var vids = node && node.querySelectorAll ? node.querySelectorAll('video') : []
    for (var i = 0; i < vids.length; i++) {
      try { vids[i].muted = true } catch (e) { /* ignore */ }
    }
  }

  function removeNode(node) {
    if (!node) return
    var vids = node.querySelectorAll ? node.querySelectorAll('video') : []
    for (var i = 0; i < vids.length; i++) {
      try {
        vids[i].pause()
        vids[i].removeAttribute('src')
        vids[i].load()
      } catch (e) { /* ignore */ }
    }
    if (node.parentNode) node.parentNode.removeChild(node)
  }

  function leaveNode(node, animate, done) {
    if (!node || node.__sarLeaving) return
    node.__sarLeaving = true
    muteNodeMedia(node)
    var finished = false
    function finish() {
      if (finished) return
      finished = true
      removeNode(node)
      if (typeof done === 'function') done()
    }
    if (!animate) return finish()
    node.classList.remove('sar-enter', 'sar-static')
    node.classList.add('sar-leave')
    node.addEventListener('animationend', function (e) { if (e.target === node) finish() })
    setTimeout(finish, 650)
  }

  /**
   * renderAlert(container, alert, globalConfig, options?) -> { el, alertId, stage } | null
   * options:
   *   previewMode        use mediaPanelUrl / soundPanelUrl (Setup); video stays muted unless previewVideoAudio
   *   previewVideoAudio  true to let a preview video play its own audio
   *   animate            default true; false renders the final frame with no enter/leave motion
   *   replay             re-run the enter animation even if this alertId is already showing
   *   fit                default true; scale the 800×400 stage into the container
   *   width, height      explicit box size for fitting (defaults to the container's client size)
   * Passing alert = null clears the stage (animated unless animate === false).
   * Re-rendering the same alertId (e.g. layout changed) swaps it in place without motion.
   */
  function renderAlert(container, alert, globalConfig, options) {
    var o = options || {}
    var g = globalConfig || {}
    var animate = o.animate !== false
    var stage = mountStage(container, 'alert')
    var doc = docOf(container)

    var pos = pick(POSITIONS, g.position, 'top')
    stage.className = 'sar-stage sar-stage--alert sar-pos-' + pos
    stage.__sarPos = pos

    var prev = stage.__sarCurrent
    if (!alert || typeof alert !== 'object') {
      stage.__sarCurrent = null
      if (prev) leaveNode(prev, animate)
      if (o.fit !== false) fitStage(container, o.width, o.height)
      return null
    }

    var layout = pick(LAYOUTS, g.layout, 'card')
    var anim = pick(ANIMATIONS, g.animation, 'slide')
    var sameAlert = prev && alert.alertId != null && prev.__sarAlertId === alert.alertId
    var node = buildAlertNode(doc, alert, g, o, layout, anim)

    if (sameAlert && !o.replay) {
      node.classList.add('sar-static')
      leaveNode(prev, false)
    } else {
      node.classList.add(animate ? 'sar-enter' : 'sar-static')
      if (prev) leaveNode(prev, animate)
    }
    stage.appendChild(node)
    stage.__sarCurrent = node
    sizeMedia(node)
    try {
      if (doc.fonts && doc.fonts.ready) {
        doc.fonts.ready.then(function () { if (node.parentNode) sizeMedia(node) })
      }
    } catch (e) { /* ignore */ }

    if (o.fit !== false) fitStage(container, o.width, o.height)
    return { el: node, alertId: alert.alertId, stage: stage }
  }

  /** clearAlert(container, { animate }?) — animate the current alert out (or remove it instantly). */
  function clearAlert(container, options) {
    var stage = getStage(container)
    if (!stage) return
    var prev = stage.__sarCurrent
    stage.__sarCurrent = null
    if (prev) leaveNode(prev, !options || options.animate !== false)
  }

  /** muteAlertMedia(container) — silence the current alert's video (global mute flipped on). */
  function muteAlertMedia(container) {
    var stage = getStage(container)
    if (stage && stage.__sarCurrent) muteNodeMedia(stage.__sarCurrent)
  }

  // ---------------------------------------------------------------------------
  // Goal rendering
  // ---------------------------------------------------------------------------

  var SVG_NS = 'http://www.w3.org/2000/svg'

  function checkIcon(doc) {
    var svg = doc.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', '0 0 16 16')
    svg.setAttribute('aria-hidden', 'true')
    var c = doc.createElementNS(SVG_NS, 'circle')
    c.setAttribute('cx', '8')
    c.setAttribute('cy', '8')
    c.setAttribute('r', '7.25')
    c.setAttribute('fill', 'none')
    c.setAttribute('stroke', 'currentColor')
    c.setAttribute('stroke-width', '1.5')
    var p = doc.createElementNS(SVG_NS, 'path')
    p.setAttribute('d', 'M4.9 8.3l2.1 2.1 4.2-4.6')
    p.setAttribute('fill', 'none')
    p.setAttribute('stroke', 'currentColor')
    p.setAttribute('stroke-width', '1.7')
    p.setAttribute('stroke-linecap', 'round')
    p.setAttribute('stroke-linejoin', 'round')
    svg.appendChild(c)
    svg.appendChild(p)
    return svg
  }

  function buildGoalNode(doc) {
    var root = el(doc, 'div', 'sar-goal sar-goal-hidden')
    root.setAttribute('role', 'progressbar')
    root.setAttribute('aria-valuemin', '0')
    var row = el(doc, 'div', 'sar-goal-row')
    var title = el(doc, 'div', 'sar-goal-title')
    var figs = el(doc, 'div', 'sar-goal-figs')
    var cur = el(doc, 'span', 'sar-goal-cur', '0')
    var tgt = el(doc, 'span', 'sar-goal-tgt', '/ 0')
    var pct = el(doc, 'span', 'sar-goal-pct')
    var done = el(doc, 'span', 'sar-goal-done')
    done.appendChild(checkIcon(doc))
    done.appendChild(el(doc, 'span', null, 'Reached'))
    figs.appendChild(cur)
    figs.appendChild(tgt)
    figs.appendChild(pct)
    figs.appendChild(done)
    row.appendChild(title)
    row.appendChild(figs)
    var track = el(doc, 'div', 'sar-goal-track')
    var fill = el(doc, 'div', 'sar-goal-fill')
    fill.appendChild(el(doc, 'div', 'sar-goal-shine'))
    track.appendChild(fill)
    root.appendChild(row)
    root.appendChild(track)
    return { root: root, title: title, cur: cur, tgt: tgt, pct: pct, track: track, fill: fill }
  }

  // Taller sources get a proportionally heavier bar and more breathing room (logical px).
  function updateGoalMetrics(stage, logicalHeight) {
    var st = stage.__sarGoal
    if (!st) return
    var extra = Math.max(0, logicalHeight - STAGE.goal.height)
    st.parts.track.style.height = Math.round(Math.min(22, 12 + extra * 0.3)) + 'px'
    st.parts.root.style.gap = Math.round(Math.min(16, 10 + extra * 0.15)) + 'px'
  }

  function fmtInt(n) {
    return Math.round(n).toLocaleString('en-US')
  }

  /**
   * renderGoal(container, goalConfig, options?) -> { el, reached, percent }
   * goalConfig: { enabled, title, current, target, accentColor, showPercent }
   * options: animate (default true), fit (default true), width, height
   * Updates in place: counts up, bumps on increments, celebrates once when the target is reached.
   */
  function renderGoal(container, goal, options) {
    var o = options || {}
    var animate = o.animate !== false
    var stage = mountStage(container, 'goal')
    var doc = docOf(container)
    var st = stage.__sarGoal
    if (!st) {
      var parts = buildGoalNode(doc)
      stage.appendChild(parts.root)
      st = stage.__sarGoal = { parts: parts, shown: 0, value: null, reached: false, raf: 0, bumpTimer: 0, ringTimer: 0 }
      if (!animate) parts.root.classList.add('sar-static')
    }
    var p = st.parts
    var g = goal && typeof goal === 'object' ? goal : { enabled: false }
    p.root.classList.toggle('sar-static', !animate)

    if (o.fit !== false) fitStage(container, o.width, o.height)

    if (g.enabled === false) {
      p.root.classList.add('sar-goal-hidden')
      return { el: p.root, reached: st.reached, percent: 0 }
    }

    var target = Math.max(1, Math.floor(Number(g.target) || 1))
    var cur = Math.max(0, Math.floor(Number(g.current) || 0))
    var pct = Math.min(100, (cur / target) * 100)
    var reached = cur >= target
    var accent = safeColor(g.accentColor)
    var rgb = hexToRgb(accent)
    var title = typeof g.title === 'string' && g.title.trim() ? g.title.trim() : 'Goal'

    p.root.style.setProperty('--sar-g', accent)
    p.root.style.setProperty('--sar-g-a', 'rgba(' + rgb.join(',') + ',0.45)')
    p.title.textContent = title
    p.tgt.textContent = '/ ' + fmtInt(target)
    p.pct.textContent = Math.floor(pct) + '%'
    p.pct.style.display = g.showPercent === false ? 'none' : ''
    p.root.setAttribute('aria-valuemax', String(target))
    p.root.setAttribute('aria-valuenow', String(cur))
    p.root.setAttribute('aria-label', title + ': ' + cur + ' of ' + target)
    p.fill.style.width = pct.toFixed(2) + '%'

    var first = st.value === null
    var wasHidden = p.root.classList.contains('sar-goal-hidden')
    var increased = !first && cur > st.value

    // Count up / down rather than snapping.
    cancelAnimationFrame(st.raf)
    if (first || !animate || cur === st.value) {
      st.shown = cur
      p.cur.textContent = fmtInt(cur)
    } else {
      var from = st.shown
      var start = performance.now()
      var step = function (now) {
        var t = Math.min(1, (now - start) / 700)
        var e = 1 - Math.pow(1 - t, 3)
        st.shown = from + (cur - from) * e
        p.cur.textContent = fmtInt(st.shown)
        if (t < 1) st.raf = requestAnimationFrame(step)
        else st.shown = cur
      }
      st.raf = requestAnimationFrame(step)
    }

    if (animate && increased && !wasHidden) {
      clearTimeout(st.bumpTimer)
      p.root.classList.remove('sar-bump')
      void p.root.offsetWidth
      p.root.classList.add('sar-bump')
      st.bumpTimer = setTimeout(function () { p.root.classList.remove('sar-bump') }, 760)
    }
    if (animate && reached && !st.reached && !first && !wasHidden) {
      clearTimeout(st.ringTimer)
      p.root.classList.add('sar-celebrate')
      st.ringTimer = setTimeout(function () { p.root.classList.remove('sar-celebrate') }, 1500)
    }

    p.root.classList.toggle('sar-reached', reached)
    p.root.classList.remove('sar-goal-hidden')
    st.value = cur
    st.reached = reached
    return { el: p.root, reached: reached, percent: pct }
  }

  // ---------------------------------------------------------------------------

  global.StagehandAlertRenderer = {
    VERSION: VERSION,
    STAGE: STAGE,
    LAYOUTS: LAYOUTS.slice(),
    POSITIONS: POSITIONS.slice(),
    ANIMATIONS: ANIMATIONS.slice(),
    LAYOUT_WIDTH: LAYOUT_WIDTH,
    TYPE_LABELS: TYPE_LABELS,
    SOUND_PRESETS: SOUND_PRESETS,
    SOUND_PRESET_ORDER: SOUND_PRESET_ORDER,
    FONT_FAMILY: FONT_FAMILY,

    // Audio
    playSoundPreset: playSoundPreset,
    playCustomAudio: playCustomAudio,
    getAvailableVoices: getAvailableVoices,
    onVoicesChanged: onVoicesChanged,
    findVoice: findVoice,
    speakTts: speakTts,
    cancelAllAudio: cancelAllAudio,
    playAlertAudioSequence: playAlertAudioSequence,
    ttsSupported: hasTts,

    // Rendering
    injectStyles: injectStyles,
    mountStage: mountStage,
    fitStage: fitStage,
    renderAlert: renderAlert,
    clearAlert: clearAlert,
    muteAlertMedia: muteAlertMedia,
    renderGoal: renderGoal,
    resolveMediaUrl: resolveMediaUrl
  }
})(window)
