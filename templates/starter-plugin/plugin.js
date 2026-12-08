/// <reference path="../../sdk/stagehand-plugin.d.ts" />
(async function () {
  const api = window.stagehandPlugin

  let count = Number((await api.storage.get('count')) || 0)
  let settings = await api.settings.getAll()

  function emitState() {
    api.ipc.emit('state', {
      count,
      greeting: String(settings.greeting || 'Hello from Stagehand!')
    })
  }

  api.settings.onChange((next) => {
    settings = next
    emitState()
  })

  api.twitch.onEvent((event) => {
    api.log.info('Received Twitch event:', event.type, event.user || '')
  })

  api.ipc.handle('get-state', () => ({
    count,
    greeting: String(settings.greeting || 'Hello from Stagehand!')
  }))

  api.ipc.handle('increment', async () => {
    count += 1
    await api.storage.set('count', count)
    emitState()
    return { count }
  })

  api.log.info('Starter plugin ready')
})()
