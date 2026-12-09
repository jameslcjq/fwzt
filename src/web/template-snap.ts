export interface BoxMm {
  id: string
  left: number
  top: number
  width: number
  height: number
}

export interface SnapGuide {
  axis: 'x' | 'y'
  posMm: number
}

/**
 * Computes smart alignment snap offsets (in mm) and visual guide lines for a moving box
 * against all other boxes on the sheet within thresholdMm (default 1.0mm).
 */
export function computeSnap(
  moving: BoxMm,
  others: readonly BoxMm[],
  thresholdMm = 1.0,
): { dx: number; dy: number; guides: SnapGuide[] } {
  let bestDx = 0
  let bestXDist = thresholdMm + 0.001
  let bestXGuide: number | null = null

  let bestDy = 0
  let bestYDist = thresholdMm + 0.001
  let bestYGuide: number | null = null

  const mLeft = moving.left
  const mRight = moving.left + moving.width
  const mCx = moving.left + moving.width / 2
  const mTop = moving.top
  const mBottom = moving.top + moving.height
  const mCy = moving.top + moving.height / 2

  for (const o of others) {
    if (o.id === moving.id) continue
    const oLeft = o.left
    const oRight = o.left + o.width
    const oCx = o.left + o.width / 2
    const xPairs: Array<[number, number]> = [
      [mLeft, oLeft],
      [mRight, oRight],
      [mCx, oCx],
      [mLeft, oRight],
      [mRight, oLeft],
    ]
    for (const [mVal, oVal] of xPairs) {
      const dist = Math.abs(oVal - mVal)
      if (dist < bestXDist) {
        bestXDist = dist
        bestDx = oVal - mVal
        bestXGuide = oVal
      }
    }

    const oTop = o.top
    const oBottom = o.top + o.height
    const oCy = o.top + o.height / 2
    const yPairs: Array<[number, number]> = [
      [mTop, oTop],
      [mBottom, oBottom],
      [mCy, oCy],
      [mTop, oBottom],
      [mBottom, oTop],
    ]
    for (const [mVal, oVal] of yPairs) {
      const dist = Math.abs(oVal - mVal)
      if (dist < bestYDist) {
        bestYDist = dist
        bestDy = oVal - mVal
        bestYGuide = oVal
      }
    }
  }

  const guides: SnapGuide[] = []
  if (bestXGuide !== null) guides.push({ axis: 'x', posMm: bestXGuide })
  if (bestYGuide !== null) guides.push({ axis: 'y', posMm: bestYGuide })
  return { dx: bestDx, dy: bestDy, guides }
}
