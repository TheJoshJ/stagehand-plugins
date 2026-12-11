(() => {
  class StagehandIcon extends HTMLElement {
    static observedAttributes = ['name']
    connectedCallback() {
      this.setAttribute('aria-hidden', 'true')
      this.attributeChangedCallback()
    }
    attributeChangedCallback() {
      const name = this.getAttribute('name')
      this.innerHTML = Object.hasOwn(stagehandIcons, name) ? stagehandIcons[name] : ''
    }
  }

  function action(name, label) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'sh-btn'
    button.dataset.variant = 'ghost'
    button.dataset.size = 'icon'
    button.title = label
    button.setAttribute('aria-label', label)
    const icon = document.createElement('sh-icon')
    icon.setAttribute('name', name)
    button.append(icon)
    return button
  }

  class ConfirmDelete extends HTMLElement {
    connectedCallback() {
      this.timer = null
      const subject = this.getAttribute('label') || 'item'
      const button = action('Trash', 'Delete ' + subject)
      this.replaceChildren(button)
      const icon = button.firstChild
      const reset = () => {
        clearTimeout(this.timer)
        this.timer = null
        button.replaceChildren(icon)
        button.dataset.variant = 'ghost'
        button.dataset.size = 'icon'
        button.title = 'Delete ' + subject
        button.setAttribute('aria-label', button.title)
      }
      button.onclick = () => {
        if (this.timer) {
          reset()
          this.dispatchEvent(new CustomEvent('confirm', { bubbles: true }))
          return
        }
        button.replaceChildren('Delete?')
        button.dataset.variant = 'danger'
        button.dataset.size = 'sm'
        button.title = 'Confirm delete ' + subject
        button.setAttribute('aria-label', button.title)
        this.timer = setTimeout(reset, 4000)
      }
      button.onkeydown = e => { if (e.key === 'Escape') reset() }
      button.onblur = reset
    }
    disconnectedCallback() { clearTimeout(this.timer) }
  }

  class SecretField extends HTMLElement {
    connectedCallback() {
      queueMicrotask(() => this.setup())
    }
    setup() {
      const input = this.querySelector('input')
      if (!input) return
      const toggle = action('Eye', 'Show value')
      this.classList.add('sh-actions')
      this.replaceChildren(input, toggle)
      input.type = 'password'
      toggle.onclick = () => {
        const show = input.type === 'password'
        input.type = show ? 'text' : 'password'
        toggle.title = show ? 'Hide value' : 'Show value'
        toggle.setAttribute('aria-label', toggle.title)
        toggle.firstChild.setAttribute('name', show ? 'EyeOff' : 'Eye')
      }
    }
  }

  customElements.define('sh-icon', StagehandIcon)
  customElements.define('sh-confirm-delete', ConfirmDelete)
  customElements.define('sh-secret', SecretField)
})()

/** Plugin-local preferences and controls shared by official panels. */
window.StagehandUI = (() => {
  const memory = new Map()
  function get(key, fallback) {
    try { return JSON.parse(localStorage.getItem('ui.' + key)) ?? memory.get(key) ?? fallback }
    catch { return memory.get(key) ?? fallback }
  }
  function set(key, value) {
    memory.set(key, value)
    try { localStorage.setItem('ui.' + key, JSON.stringify(value)) } catch {}
  }
  function node(tag, text, cls) {
    const el = document.createElement(tag)
    if (text != null) el.textContent = text
    if (cls) el.className = cls
    return el
  }
  function button(label, click, cls = 'sh-btn') {
    const el = node('button', label, cls)
    el.type = 'button'
    el.dataset.variant = 'outline'
    el.dataset.size = 'sm'
    el.addEventListener('click', click)
    return el
  }
  function fold(label, elements, key, initial = false) {
    const box = node('details', null, 'sh-fold')
    box.open = get(key, initial)
    box.ontoggle = () => set(key, box.open)
    elements[0].before(box)
    box.append(node('summary', label), ...elements)
    return box
  }
  function overflow(label, controls) {
    const menu = node('div', null, 'sh-overflow')
    menu.popover = 'auto'
    const trigger = button('•••', () => {
      if (menu.matches(':popover-open')) return menu.hidePopover()
      menu.showPopover()
      const rect = trigger.getBoundingClientRect()
      menu.style.left = Math.max(4, rect.right - menu.offsetWidth) + 'px'
      menu.style.top = Math.max(4, Math.min(rect.bottom + 3, innerHeight - menu.offsetHeight - 5)) + 'px'
      menu.querySelector('button:enabled')?.focus()
    })
    trigger.setAttribute('aria-label', label)
    trigger.dataset.variant = 'ghost'
    menu.ontoggle = () => trigger.setAttribute('aria-expanded', String(menu.matches(':popover-open')))
    menu.append(...controls)
    menu.addEventListener('click', e => {
      if (e.target.closest('button') && menu.matches(':popover-open')) menu.hidePopover()
    })
    menu.addEventListener('keydown', e => {
      if (e.key === 'Escape') { menu.hidePopover(); trigger.focus() }
    })
    return [trigger, menu]
  }
  function ordered(items, key, identify = x => x) {
    const order = get(key, [])
    const rank = x => { const i = order.indexOf(identify(x)); return i < 0 ? Infinity : i }
    return [...items].sort((a,b) => rank(a) - rank(b))
  }
  function reorder(container, selector, key, identify, refresh) {
    let source
    for (const item of container.querySelectorAll(selector)) item.draggable = true
    container.ondragstart = e => {
      source = e.target.closest(selector)
      if (source) e.dataTransfer.setData('text/plain', identify(source))
    }
    container.ondragover = e => { if (source) e.preventDefault() }
    container.ondragend = () => { source = null }
    container.ondrop = e => {
      const target = e.target.closest(selector)
      if (!source || !target || source === target) return
      e.preventDefault()
      const ids = Array.from(container.querySelectorAll(selector), identify)
      const to = ids.indexOf(identify(target))
      ids.splice(ids.indexOf(identify(source)), 1)
      ids.splice(to, 0, identify(source))
      set(key, ids)
      source = null
      refresh()
    }
  }
  return {get, set, node, button, fold, overflow, ordered, reorder}
})()
