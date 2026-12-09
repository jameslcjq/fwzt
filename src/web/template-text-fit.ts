/**
 * Fits text inside a positioned template box by shrinking font-size (in pt) when overflowing.
 * - wrap = false (default): single line; shrinks when scrollWidth > clientWidth.
 * - wrap = true: wraps along box width first; shrinks when scrollHeight > clientHeight or scrollWidth > clientWidth.
 */
export function fitElementTextToBox(
  el: HTMLElement,
  baseFontPt: number,
  options: { wrap: boolean; minPt?: number } = { wrap: false },
): void {
  if (!Number.isFinite(baseFontPt) || baseFontPt <= 0) return
  const minPt = options.minPt ?? 5
  el.style.fontSize = `${baseFontPt}pt`
  const boxW = el.clientWidth
  const boxH = el.clientHeight
  if (boxW <= 0) return

  if (!options.wrap) {
    if (el.scrollWidth <= boxW + 1) return
    let pt = Math.max(minPt, Math.floor(baseFontPt * (boxW / el.scrollWidth) * 4) / 4)
    el.style.fontSize = `${pt}pt`
    let guard = 0
    while (el.scrollWidth > boxW + 1 && pt > minPt && guard < 40) {
      pt = Math.max(minPt, Math.round((pt - 0.25) * 100) / 100)
      el.style.fontSize = `${pt}pt`
      guard += 1
    }
    return
  }

  if (boxH <= 0) return
  if (el.scrollHeight <= boxH + 1 && el.scrollWidth <= boxW + 1) return
  let pt = baseFontPt
  let guard = 0
  while ((el.scrollHeight > boxH + 1 || el.scrollWidth > boxW + 1) && pt > minPt && guard < 60) {
    pt = Math.max(minPt, Math.round((pt - 0.5) * 100) / 100)
    el.style.fontSize = `${pt}pt`
    guard += 1
  }
}
