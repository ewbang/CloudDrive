import { ref, reactive, computed, onMounted, onUnmounted } from 'vue'

/**
 * 与本地资源管理器一致的选择模型：
 * 单击单选 / Ctrl 追加 / Shift 范围 / Ctrl+A 全选 / Esc 清空 / 空白拖拽框选 / 方向键导航。
 */
export function useSelection({ getItems, containerRef }) {
  const selected = ref(new Set())
  const anchorIndex = ref(null)
  const focusIndex = ref(null)
  const box = reactive({ visible: false, left: 0, top: 0, width: 0, height: 0 })
  let startX = 0, startY = 0, base = new Set(), dragging = false, moved = false

  const selectedPaths = computed(() => [...selected.value])
  const selectedCount = computed(() => selected.value.size)
  const isSelected = path => selected.value.has(path)

  function setSelection(paths) { selected.value = new Set(paths) }
  function clear() { selected.value = new Set(); anchorIndex.value = null; focusIndex.value = null }
  /** 列表重排后（排序变化）锚点索引会指向别的条目，重置掉避免 Shift 范围选错 */
  function resetAnchor() { anchorIndex.value = null; focusIndex.value = null }
  function toggle(path) {
    const next = new Set(selected.value)
    if (next.has(path)) next.delete(path); else next.add(path)
    selected.value = next
  }

  function onItemClick(event, item, index, additive = false) {
    const items = getItems() || []
    if (event.ctrlKey || event.metaKey) {
      toggle(item.path)
      anchorIndex.value = index
      focusIndex.value = index
      return
    }
    if (event.shiftKey && anchorIndex.value != null) {
      const from = Math.min(anchorIndex.value, index)
      const to = Math.max(anchorIndex.value, index)
      const next = new Set(selected.value)
      for (let i = from; i <= to && i < items.length; i++) next.add(items[i].path)
      selected.value = next
      focusIndex.value = index
      return
    }
    if (additive) toggle(item.path)
    else setSelection([item.path])
    anchorIndex.value = index
    focusIndex.value = index
  }

  function rectOfBox() {
    return {
      left: Math.min(box.left, box.left + box.width),
      right: Math.max(box.left, box.left + box.width),
      top: Math.min(box.top, box.top + box.height),
      bottom: Math.max(box.top, box.top + box.height)
    }
  }

  function hits() {
    const container = containerRef?.value
    if (!container) return []
    const r = rectOfBox()
    const found = []
    for (const el of container.querySelectorAll('[data-file-item]')) {
      const b = el.getBoundingClientRect()
      const intersect = b.left < r.right && b.right > r.left && b.top < r.bottom && b.bottom > r.top
      if (intersect && el.dataset.path) found.push(el.dataset.path)
    }
    return found
  }

  function startBox(event) {
    if (event.button !== 0) return
    if (event.target.closest?.('[data-file-item]')) return
    if (event.target.closest?.('[data-no-select]')) return
    startX = event.clientX
    startY = event.clientY
    dragging = true
    moved = false
    base = event.ctrlKey || event.metaKey || event.shiftKey ? new Set(selected.value) : new Set()
    box.left = startX; box.top = startY; box.width = 0; box.height = 0
    box.visible = false
  }

  function onMouseMove(event) {
    if (!dragging) return
    const dx = event.clientX - startX
    const dy = event.clientY - startY
    if (!moved && Math.abs(dx) + Math.abs(dy) < 5) return
    moved = true
    box.visible = true
    box.left = Math.min(startX, event.clientX)
    box.top = Math.min(startY, event.clientY)
    box.width = Math.abs(dx)
    box.height = Math.abs(dy)
    // 拖动过程中实时高亮命中项
    selected.value = new Set([...base, ...hits()])
  }

  function onMouseUp(event) {
    if (!dragging) return
    dragging = false
    const wasMoved = moved
    box.visible = false
    if (!wasMoved) {
      // 空白区域单击：清空选择
      if (!(event.ctrlKey || event.metaKey || event.shiftKey)) clear()
      return
    }
    selected.value = new Set([...base, ...hits()])
    const items = getItems() || []
    const first = items.findIndex(i => selected.value.has(i.path))
    if (first >= 0) focusIndex.value = first
  }

  function isTypingTarget(target) {
    const tag = target?.tagName?.toLowerCase()
    return tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable
  }

  function onKeyDown(event) {
    if (isTypingTarget(event.target)) return
    const items = getItems() || []
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault()
      setSelection(items.map(i => i.path))
      return
    }
    if (event.key === 'Escape') { clear(); return }
    if (['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(event.key) && items.length) {
      event.preventDefault()
      let i = focusIndex.value ?? (anchorIndex.value ?? -1)
      i = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? Math.max(0, i - 1) : Math.min(items.length - 1, i + 1)
      focusIndex.value = i
      anchorIndex.value = i
      setSelection([items[i].path])
      const el = [...(containerRef?.value?.querySelectorAll('[data-file-item]') || [])]
        .find(node => node.dataset.path === items[i].path)
      el?.scrollIntoView({ block: 'nearest' })
    }
  }

  onMounted(() => {
    document.addEventListener('mousemove', onMouseMove)
    document.addEventListener('mouseup', onMouseUp)
    document.addEventListener('keydown', onKeyDown)
  })
  onUnmounted(() => {
    document.removeEventListener('mousemove', onMouseMove)
    document.removeEventListener('mouseup', onMouseUp)
    document.removeEventListener('keydown', onKeyDown)
  })

  return {
    selected, selectedPaths, selectedCount, isSelected, box,
    onItemClick, startBox, clear, setSelection, toggle, resetAnchor
  }
}
