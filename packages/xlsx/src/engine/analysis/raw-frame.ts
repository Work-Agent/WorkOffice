// ─── B1 Raw Frame Owner / Lease / Raw Utf8 View（opt-in）───────────────
//
// 设计契约见 docs/xlsx/xlsx-utf8-raw-buffer-design.md §0.3：
// - Owner 持有 frame ArrayBuffer 强引用；
// - 一个 Owner 可有多个 Lease；同一 Lease 可被同任务多个 raw view 共享；
// - lease.release() 幂等；release 后禁止创建新 view，但已有 view/Vector 仍可读；
// - release 仅结束逻辑借用，不强制释放底层 ArrayBuffer（GC 决定回收）；
// - raw view 的 data/validity（以及可对齐时 offsets）直接从 frame 视图暴露。

export interface Xrb1RawFrameLease {
  readonly active: boolean
  release(): void
}

export interface Xrb1RawFrameOwner {
  readonly frameBytes: Uint8Array
  readonly frameLength: number
  readonly activeLeaseCount: number
  retain(): Xrb1RawFrameLease
}

export interface Xrb1Utf8RawView {
  readonly kind: 'utf8'
  readonly ordinal: number
  readonly rowCount: number
  readonly offsets: Uint32Array
  readonly data: Uint8Array
  readonly validity: Uint8Array | null
  /** frame-relative 偏移，供诊断/后续复制回退使用 */
  readonly offsetsByteOffset: number
  readonly dataByteOffset: number
  readonly maxOffset: number
  readonly owner: Xrb1RawFrameOwner
  readonly lease: Xrb1RawFrameLease
}

export interface RawUtf8ViewSpec {
  readonly ordinal: number
  readonly rowCount: number
  readonly offsets: Uint32Array
  readonly data: Uint8Array
  readonly validity: Uint8Array | null
  readonly offsetsByteOffset: number
  readonly dataByteOffset: number
  readonly maxOffset: number
  /**
   * offsets 不是 frame 视图时（未对齐/非小端），Decoder 必须显式声明复制回退。
   * 仅 Decoder 内部使用；外部传入非 frame offsets 且未声明会被拒绝。
   */
  readonly offsetsCopyFallback?: boolean
}

function rawFrameError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  error.name = 'RawFrameError'
  return error
}

class RawFrameLeaseImpl implements Xrb1RawFrameLease {
  readonly owner: Xrb1RawFrameOwnerImpl
  private released = false

  constructor(owner: Xrb1RawFrameOwnerImpl) {
    this.owner = owner
  }

  get active(): boolean {
    return !this.released
  }

  release(): void {
    if (this.released) return
    this.released = true
    this.owner.releaseLease(this)
  }
}

export class Xrb1RawFrameOwnerImpl implements Xrb1RawFrameOwner {
  readonly frameBytes: Uint8Array
  private readonly leases = new Set<RawFrameLeaseImpl>()

  constructor(frameBytes: Uint8Array) {
    if (!(frameBytes instanceof Uint8Array)) {
      throw rawFrameError('raw-frame.invalid-frame', 'frameBytes 必须是 Uint8Array')
    }
    this.frameBytes = frameBytes
  }

  get frameLength(): number {
    return this.frameBytes.byteLength
  }

  get activeLeaseCount(): number {
    return this.leases.size
  }

  retain(): Xrb1RawFrameLease {
    const lease = new RawFrameLeaseImpl(this)
    this.leases.add(lease)
    return lease
  }

  /** @internal */
  releaseLease(lease: RawFrameLeaseImpl): void {
    this.leases.delete(lease)
  }

  isLeaseOf(lease: Xrb1RawFrameLease): lease is RawFrameLeaseImpl {
    return lease instanceof RawFrameLeaseImpl && lease.owner === this
  }
}

function viewIsWithinFrame(
  frameBytes: Uint8Array,
  view: Uint8Array | Uint32Array,
): boolean {
  if (view.byteLength === 0) return view.buffer === frameBytes.buffer
  const start = view.byteOffset
  const frameStart = frameBytes.byteOffset
  const frameEnd = frameStart + frameBytes.byteLength
  return (
    view.buffer === frameBytes.buffer &&
    start >= frameStart &&
    start + view.byteLength <= frameEnd
  )
}

/** 创建 raw view 的统一入口（仅 Decoder 内部或测试使用）。 */
export function createRawUtf8View(
  owner: Xrb1RawFrameOwner,
  lease: Xrb1RawFrameLease,
  spec: RawUtf8ViewSpec,
): Xrb1Utf8RawView {
  if (!(owner instanceof Xrb1RawFrameOwnerImpl)) {
    throw rawFrameError('raw-frame.invalid-owner', 'raw view 需要由 Xrb1RawFrameOwnerImpl 创建的 owner')
  }
  if (!owner.isLeaseOf(lease)) {
    throw rawFrameError('raw-frame.invalid-lease', 'lease 不属于该 owner')
  }
  if (!lease.active) {
    throw rawFrameError('raw-frame.lease-released', 'lease 已释放，禁止创建新的 raw view')
  }
  if (
    !Number.isInteger(spec.ordinal) ||
    spec.ordinal < 0 ||
    !Number.isInteger(spec.rowCount) ||
    spec.rowCount < 0
  ) {
    throw rawFrameError('raw-frame.invalid-view', 'ordinal/rowCount 非法')
  }
  if (!(spec.data instanceof Uint8Array)) {
    throw rawFrameError('raw-frame.invalid-view', 'data 必须是 Uint8Array')
  }
  if (!(spec.validity === null || spec.validity instanceof Uint8Array)) {
    throw rawFrameError('raw-frame.invalid-view', 'validity 必须是 Uint8Array 或 null')
  }
  if (
    !Number.isInteger(spec.offsetsByteOffset) ||
    spec.offsetsByteOffset < 0 ||
    spec.offsetsByteOffset > owner.frameLength ||
    !Number.isInteger(spec.dataByteOffset) ||
    spec.dataByteOffset < 0 ||
    spec.dataByteOffset > owner.frameLength
  ) {
    throw rawFrameError('raw-frame.invalid-view', 'offsetsByteOffset/dataByteOffset 非法')
  }
  if (!(spec.offsets instanceof Uint32Array) || spec.offsets.length !== spec.rowCount + 1) {
    throw rawFrameError('raw-frame.invalid-view', 'offsets 长度必须为 rowCount+1')
  }
  if (
    typeof spec.maxOffset !== 'number' ||
    !Number.isInteger(spec.maxOffset) ||
    spec.maxOffset < 0 ||
    spec.maxOffset !== spec.offsets[spec.rowCount]
  ) {
    throw rawFrameError('raw-frame.invalid-view', 'maxOffset 必须等于 offsets 末端')
  }
  if (spec.offsets[spec.rowCount] !== spec.data.byteLength) {
    throw rawFrameError('raw-frame.invalid-view', 'offsets 末端必须等于 data 字节长度')
  }
  let previous = spec.offsets[0]!
  if (previous !== 0) throw rawFrameError('raw-frame.invalid-view', 'offsets[0] 必须为 0')
  for (let i = 1; i <= spec.rowCount; i += 1) {
    const value = spec.offsets[i]!
    if (value < previous) throw rawFrameError('raw-frame.invalid-view', 'offsets 必须单调不减')
    previous = value
  }
  if (spec.data.byteLength > 0 && !viewIsWithinFrame(owner.frameBytes, spec.data)) {
    throw rawFrameError('raw-frame.invalid-view', 'data 必须是 frameBytes 的子视图')
  }
  if (
    spec.validity &&
    spec.validity.byteLength > 0 &&
    !viewIsWithinFrame(owner.frameBytes, spec.validity)
  ) {
    throw rawFrameError('raw-frame.invalid-view', 'validity 必须是 frameBytes 的子视图')
  }
  // offsets 对齐/端序不满足时允许 Decoder 传入复制后的 Uint32Array（offset 仍记录原始位置）；
  // 对齐时必须是 frameBytes 的视图。复制回退必须显式声明，避免任意外部 TypedArray 混入。
  if (spec.offsets.buffer !== owner.frameBytes.buffer) {
    if (spec.offsetsCopyFallback !== true) {
      throw rawFrameError(
        'raw-frame.invalid-view',
        'offsets 非 frame 视图必须显式声明 offsetsCopyFallback=true',
      )
    }
  } else if (spec.offsets.byteLength > 0 && !viewIsWithinFrame(owner.frameBytes, spec.offsets)) {
    throw rawFrameError('raw-frame.invalid-view', 'offsets 必须是 frameBytes 的子视图')
  }
  const view: Xrb1Utf8RawView = Object.freeze({
    kind: 'utf8' as const,
    ordinal: spec.ordinal,
    rowCount: spec.rowCount,
    offsets: spec.offsets,
    data: spec.data,
    validity: spec.validity,
    offsetsByteOffset: spec.offsetsByteOffset,
    dataByteOffset: spec.dataByteOffset,
    maxOffset: spec.maxOffset,
    owner,
    lease,
  })
  return view
}
