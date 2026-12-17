import sharp from 'sharp'

// In-memory whitelist pixel masking renderer (spec §6.3):
// - Zero disk I/O: takes compressed JPEG buffer, renders masked JPEG buffer in memory.
// - Collective approval sheets: paints the entire personnel table region (`tableArea`) solid opaque white with a
//   privacy notice, then pastes back ONLY the table column header (`headerArea`) and the teacher's own verified
//   row bands (`bands: [{ y1, y2, x1?, x2? }]`) from the original image, preserving header title, approval opinions,
//   and official red seals outside `tableArea`.
// - Personal single-person sheets: keeps full page and overlays semi-transparent personal watermark.
// - Concurrency-limited semaphore (default 2) protects small-RAM VPS instances.

export interface RectBox {
  x1: number
  y1: number
  x2: number
  y2: number
}

export interface MaskLayout {
  tableArea: RectBox
  headerArea: RectBox
}

export interface RowBand {
  y1: number
  y2: number
  x1?: number
  x2?: number
}

export interface RenderMaskedImageInput {
  imageBuffer: Buffer
  pageKind: 'collective' | 'personal'
  maskLayout: MaskLayout | null
  bands: readonly RowBand[]
  schoolName: string
  personName: string
}

export class MaskRendererError extends Error {
  constructor(
    readonly code: 'invalid_layout' | 'invalid_image' | 'mask_busy',
    message: string,
  ) {
    super(message)
  }
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function validateRect(rect: RectBox, width: number, height: number, label: string): void {
  const { x1, y1, x2, y2 } = rect
  if (
    !Number.isInteger(x1) || !Number.isInteger(y1) || !Number.isInteger(x2) || !Number.isInteger(y2)
    || x1 < 0 || y1 < 0 || x2 > width || y2 > height || x2 <= x1 || y2 <= y1
  ) {
    throw new MaskRendererError('invalid_layout', `${label} 坐标超出图片范围或无效`)
  }
}

function buildWhiteoutSvg(width: number, height: number): Buffer {
  const fontSize = Math.max(14, Math.min(28, Math.floor(Math.min(width, height) / 14)))
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff" stroke="#e2e8f0" stroke-width="2"/>`,
    `<text x="${Math.floor(width / 2)}" y="${Math.floor(height / 2)}" text-anchor="middle" dominant-baseline="middle"`,
    ` font-family="Noto Sans CJK SC, WenQuanYi Micro Hei, PingFang SC, Microsoft YaHei, sans-serif"`,
    ` font-size="${fontSize}" fill="#94a3b8" letter-spacing="2">其他人员信息已隐藏</text>`,
    `</svg>`,
  ].join('')
  return Buffer.from(svg, 'utf8')
}

function buildWatermarkSvg(width: number, height: number, label: string): Buffer {
  const safe = escapeXml(label)
  const fontSize = Math.max(14, Math.min(24, Math.floor(width / 42)))
  const stepX = Math.max(260, Math.floor(width / 3))
  const stepY = Math.max(200, Math.floor(height / 4))
  const items: string[] = []
  for (let y = Math.floor(stepY / 2); y < height + stepY; y += stepY) {
    for (let x = Math.floor(stepX / 2); x < width + stepX; x += stepX) {
      items.push(
        `<text x="${x}" y="${y}" transform="rotate(-26 ${x} ${y})" text-anchor="middle"` +
        ` font-family="Noto Sans CJK SC, WenQuanYi Micro Hei, PingFang SC, Microsoft YaHei, sans-serif"` +
        ` font-size="${fontSize}" fill="#334155" fill-opacity="0.16">${safe}</text>`,
      )
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${items.join('')}</svg>`
  return Buffer.from(svg, 'utf8')
}

export interface MaskRenderer {
  render(input: RenderMaskedImageInput): Promise<Buffer>
  readonly activeCount: number
}

export function createMaskRenderer(options: { maxConcurrency?: number; maxQueue?: number } = {}): MaskRenderer {
  const maxConcurrency = Math.max(1, Math.min(options.maxConcurrency ?? 2, 4))
  const maxQueue = Math.max(0, options.maxQueue ?? 8)
  let active = 0
  const waiters: (() => void)[] = []

  async function acquire(): Promise<void> {
    if (active < maxConcurrency) {
      active += 1
      return
    }
    if (waiters.length >= maxQueue) {
      throw new MaskRendererError('mask_busy', '当前查档人数较多，请稍后再试')
    }
    await new Promise<void>(resolve => {
      waiters.push(resolve)
    })
    active += 1
  }

  function release(): void {
    active = Math.max(0, active - 1)
    const next = waiters.shift()
    if (next) next()
  }

  async function renderInternal(input: RenderMaskedImageInput): Promise<Buffer> {
    let meta: sharp.Metadata
    try {
      meta = await sharp(input.imageBuffer, { limitInputPixels: 100_000_000 }).metadata()
    } catch {
      throw new MaskRendererError('invalid_image', '无法解析档案查验图片')
    }
    const swapped = typeof meta.orientation === 'number' && meta.orientation >= 5 && meta.orientation <= 8
    const width = (swapped ? meta.height : meta.width) ?? 0
    const height = (swapped ? meta.width : meta.height) ?? 0
    if (width <= 0 || height <= 0 || width > 10_000 || height > 10_000) {
      throw new MaskRendererError('invalid_image', '档案查验图片尺寸异常')
    }

    const composites: sharp.OverlayOptions[] = []

    if (input.pageKind === 'collective') {
      if (!input.maskLayout) {
        throw new MaskRendererError('invalid_layout', '集体审批表缺少有效的遮罩区域坐标')
      }
      if (!input.bands.length) {
        throw new MaskRendererError('invalid_layout', '该页面未配置本人所在行坐标，暂不可查看')
      }
      const { tableArea, headerArea } = input.maskLayout
      validateRect(tableArea, width, height, '人员明细区')
      validateRect(headerArea, width, height, '表头区')

      const resolvedBands: RectBox[] = input.bands.map((band, idx) => {
        const box: RectBox = {
          x1: band.x1 ?? tableArea.x1,
          y1: band.y1,
          x2: band.x2 ?? tableArea.x2,
          y2: band.y2,
        }
        validateRect(box, width, height, `本人行第 ${idx + 1} 段`)
        return box
      })

      // Step 1: Whiteout the entire personnel data region (`tableArea`).
      composites.push({
        input: buildWhiteoutSvg(tableArea.x2 - tableArea.x1, tableArea.y2 - tableArea.y1),
        left: tableArea.x1,
        top: tableArea.y1,
      })

      // Step 2: Restore ONLY the table header (`headerArea`) from the EXIF-oriented image.
      const headerStrip = await sharp(input.imageBuffer, { limitInputPixels: 100_000_000 })
        .rotate()
        .extract({
          left: headerArea.x1,
          top: headerArea.y1,
          width: headerArea.x2 - headerArea.x1,
          height: headerArea.y2 - headerArea.y1,
        })
        .png()
        .toBuffer()
      composites.push({
        input: headerStrip,
        left: headerArea.x1,
        top: headerArea.y1,
      })

      // Step 3: Restore ONLY the teacher's own verified row bands (`[y1, y2]`) from the EXIF-oriented image.
      for (const box of resolvedBands) {
        const rowStrip = await sharp(input.imageBuffer, { limitInputPixels: 100_000_000 })
          .rotate()
          .extract({
            left: box.x1,
            top: box.y1,
            width: box.x2 - box.x1,
            height: box.y2 - box.y1,
          })
          .png()
          .toBuffer()
        composites.push({
          input: rowStrip,
          left: box.x1,
          top: box.y1,
        })
      }
    }

    // Step 4: Overlay translucent personal watermark (never includes ID numbers).
    const watermarkText = `${input.schoolName} · ${input.personName} · 仅供个人核对`
    composites.push({
      input: buildWatermarkSvg(width, height, watermarkText),
      left: 0,
      top: 0,
    })

    // Render final JPEG strictly in memory (auto-oriented and metadata stripped by default in sharp).
    return sharp(input.imageBuffer, { limitInputPixels: 100_000_000 })
      .rotate()
      .composite(composites)
      .jpeg({ quality: 80 })
      .toBuffer()
  }

  return {
    get activeCount() {
      return active
    },
    async render(input) {
      await acquire()
      try {
        return await renderInternal(input)
      } finally {
        release()
      }
    },
  }
}
