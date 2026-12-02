/**
 * Core domain models for the ASA Metadata Registry SDK.
 *
 * Ported from Python `asa_metadata_registry/models.py`.
 */

import * as bitmasks from './bitmasks.js'
import * as enums from './enums.js'
import * as consts from './constants.js'
import { BoxParseError, InvalidPageIndexError, MetadataArc3Error, MetadataHashMismatchError } from './errors.js'
import { computeArc3MetadataHash, computeHeaderHash, computeMetadataHash, computePageHash } from './hashing.js'
import {
  decodeMetadataJson,
  encodeMetadataJson,
  isPlainObject,
  validateArc3Properties,
  validateArc3Schema,
  validateFlagProperties,
} from './validation.js'
import { asBigInt, asNumber, asUint8, MAX_UINT8 } from './internal/numbers.js'
import { bytesEqual, toBytes, uint64ToBytesBE } from './internal/bytes.js'
import { setBit, isNonzero32, chunkMetadataPayload, readUint64BE } from './internal/models.js'
import { jsonIntegerMember } from './internal/json.js'

const MAX_UINT64 = (1n << 64n) - 1n

/** True for ABI integer values (`bigint`, or an integer `number`), like Python's `isinstance(v, int)`. */
const isAbiInt = (v: unknown): v is bigint | number =>
  typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v))

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * ABI values returned by Algorand ARC-4 / generated clients.
 *
 * The generated client typically returns `bigint` for uint64 and `Uint8Array` for byte arrays.
 *
 * **Warning**: When passing `number` values representing uint64 (asset IDs, app IDs, rounds),
 * ensure they are within Number.MAX_SAFE_INTEGER (2^53-1). Values outside this range will
 * throw RangeError. Use `bigint` for large values.
 */
export type AbiValue = bigint | number | boolean | Uint8Array | readonly number[] | readonly AbiValue[]

// ---------------------------------------------------------------------------
// Default registry params cache
// ---------------------------------------------------------------------------

let _DEFAULT_REGISTRY_PARAMS: RegistryParameters | undefined

/** Get a cached singleton of default registry parameters. */
export const getDefaultRegistryParams = (): RegistryParameters => {
  if (_DEFAULT_REGISTRY_PARAMS === undefined) {
    _DEFAULT_REGISTRY_PARAMS = RegistryParameters.defaults()
  }
  return _DEFAULT_REGISTRY_PARAMS
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

export enum MbrDeltaSign {
  NULL = enums.MBR_DELTA_NULL,
  POS = enums.MBR_DELTA_POS,
  NEG = enums.MBR_DELTA_NEG,
}

export class MbrDelta {
  public readonly sign: MbrDeltaSign
  /** microALGO */
  public readonly amount: number

  constructor(args: { sign: MbrDeltaSign; amount: number }) {
    this.sign = args.sign
    this.amount = args.amount
  }

  get isPositive(): boolean {
    return this.sign === MbrDeltaSign.POS && this.amount > 0
  }

  get isNegative(): boolean {
    return this.sign === MbrDeltaSign.NEG && this.amount > 0
  }

  get isZero(): boolean {
    return this.sign === MbrDeltaSign.NULL || this.amount === 0
  }

  get signedAmount(): number {
    if (this.isPositive) return this.amount
    if (this.isNegative) return -this.amount
    return 0
  }

  static fromTuple(value: readonly (number | bigint)[]): MbrDelta {
    if (value.length !== 2) throw new Error('Expected (sign, amount)')
    const sign = asNumber(value[0], 'sign')
    const validSigns: number[] = [enums.MBR_DELTA_NULL, enums.MBR_DELTA_POS, enums.MBR_DELTA_NEG]
    if (!validSigns.includes(sign)) {
      throw new Error(`Invalid MBR delta sign: ${sign}`)
    }
    const amount = asNumber(value[1], 'amount')
    if (amount < 0) throw new Error('MBR delta amount must be non-negative')
    return new MbrDelta({ sign: sign as MbrDeltaSign, amount })
  }
}

export class RegistryParameters {
  public readonly keySize: number
  public readonly headerSize: number
  public readonly maxMetadataSize: number
  public readonly shortMetadataSize: number
  public readonly pageSize: number
  public readonly firstPayloadMaxSize: number
  public readonly extraPayloadMaxSize: number
  public readonly replacePayloadMaxSize: number
  public readonly flatMbr: number
  public readonly byteMbr: number

  constructor(args: {
    keySize: number
    headerSize: number
    maxMetadataSize: number
    shortMetadataSize: number
    pageSize: number
    firstPayloadMaxSize: number
    extraPayloadMaxSize: number
    replacePayloadMaxSize: number
    flatMbr: number
    byteMbr: number
  }) {
    this.keySize = args.keySize
    this.headerSize = args.headerSize
    this.maxMetadataSize = args.maxMetadataSize
    this.shortMetadataSize = args.shortMetadataSize
    this.pageSize = args.pageSize
    this.firstPayloadMaxSize = args.firstPayloadMaxSize
    this.extraPayloadMaxSize = args.extraPayloadMaxSize
    this.replacePayloadMaxSize = args.replacePayloadMaxSize
    this.flatMbr = args.flatMbr
    this.byteMbr = args.byteMbr
  }

  static defaults(): RegistryParameters {
    return new RegistryParameters({
      keySize: consts.ASSET_METADATA_BOX_KEY_SIZE,
      headerSize: consts.HEADER_SIZE,
      maxMetadataSize: consts.MAX_METADATA_SIZE,
      shortMetadataSize: consts.SHORT_METADATA_SIZE,
      pageSize: consts.PAGE_SIZE,
      firstPayloadMaxSize: consts.FIRST_PAYLOAD_MAX_SIZE,
      extraPayloadMaxSize: consts.EXTRA_PAYLOAD_MAX_SIZE,
      replacePayloadMaxSize: consts.REPLACE_PAYLOAD_MAX_SIZE,
      flatMbr: consts.FLAT_MBR,
      byteMbr: consts.BYTE_MBR,
    })
  }

  static fromTuple(value: readonly (number | bigint)[]): RegistryParameters {
    if (value.length !== 10) throw new Error('Expected 10-tuple of registry parameters')
    return new RegistryParameters({
      keySize: asNumber(value[0], 'keySize'),
      headerSize: asNumber(value[1], 'headerSize'),
      maxMetadataSize: asNumber(value[2], 'maxMetadataSize'),
      shortMetadataSize: asNumber(value[3], 'shortMetadataSize'),
      pageSize: asNumber(value[4], 'pageSize'),
      firstPayloadMaxSize: asNumber(value[5], 'firstPayloadMaxSize'),
      extraPayloadMaxSize: asNumber(value[6], 'extraPayloadMaxSize'),
      replacePayloadMaxSize: asNumber(value[7], 'replacePayloadMaxSize'),
      flatMbr: asNumber(value[8], 'flatMbr'),
      byteMbr: asNumber(value[9], 'byteMbr'),
    })
  }

  /** Compute the minimum balance requirement for a metadata box holding `metadataSize` bytes. */
  mbrForBox(metadataSize: number): number {
    if (!Number.isInteger(metadataSize) || metadataSize < 0) throw new RangeError('metadataSize must be non-negative')
    return this.flatMbr + this.byteMbr * (this.keySize + this.headerSize + metadataSize)
  }

  /** Compute MBR delta from old->new box size using the registry MBR parameters. */
  mbrDelta(args: { oldMetadataSize: number | null; newMetadataSize: number; delete?: boolean }): MbrDelta {
    const { oldMetadataSize, newMetadataSize, delete: del } = args
    if (!Number.isInteger(newMetadataSize) || newMetadataSize < 0)
      throw new RangeError('newMetadataSize must be non-negative')

    const oldMbr = oldMetadataSize === null ? 0 : this.mbrForBox(oldMetadataSize)
    const newMbr = this.mbrForBox(newMetadataSize)
    let delta = newMbr - oldMbr

    if (del) {
      if (oldMetadataSize === null) throw new Error('oldMetadataSize must be provided when delete=true')
      if (newMetadataSize !== 0) throw new Error('newMetadataSize must be 0 when delete=true')
      delta = -this.mbrForBox(oldMetadataSize)
    }

    if (delta === 0) return new MbrDelta({ sign: MbrDeltaSign.NULL, amount: 0 })
    if (delta > 0) return new MbrDelta({ sign: MbrDeltaSign.POS, amount: delta })
    return new MbrDelta({ sign: MbrDeltaSign.NEG, amount: Math.abs(delta) })
  }
}

export class MetadataExistence {
  public readonly asaExists: boolean
  public readonly metadataExists: boolean

  constructor(args: { asaExists: boolean; metadataExists: boolean }) {
    this.asaExists = args.asaExists
    this.metadataExists = args.metadataExists
  }

  static fromTuple(value: readonly boolean[]): MetadataExistence {
    if (value.length !== 2) throw new Error('Expected (asaExists, metadataExists)')
    return new MetadataExistence({ asaExists: Boolean(value[0]), metadataExists: Boolean(value[1]) })
  }
}

export class ReversibleFlags {
  public readonly arc20: boolean
  public readonly arc62: boolean
  public readonly ntt: boolean
  public readonly reserved3: boolean
  public readonly reserved4: boolean
  public readonly reserved5: boolean
  public readonly reserved6: boolean
  public readonly reserved7: boolean

  constructor(
    args: {
      arc20?: boolean
      arc62?: boolean
      ntt?: boolean
      reserved3?: boolean
      reserved4?: boolean
      reserved5?: boolean
      reserved6?: boolean
      reserved7?: boolean
    } = {},
  ) {
    this.arc20 = Boolean(args.arc20)
    this.arc62 = Boolean(args.arc62)
    this.ntt = Boolean(args.ntt)
    this.reserved3 = Boolean(args.reserved3)
    this.reserved4 = Boolean(args.reserved4)
    this.reserved5 = Boolean(args.reserved5)
    this.reserved6 = Boolean(args.reserved6)
    this.reserved7 = Boolean(args.reserved7)
  }

  get byteValue(): number {
    let value = 0
    if (this.arc20) value |= bitmasks.MASK_REV_ARC20
    if (this.arc62) value |= bitmasks.MASK_REV_ARC62
    if (this.ntt) value |= bitmasks.MASK_REV_NTT
    if (this.reserved3) value |= bitmasks.MASK_REV_RESERVED_3
    if (this.reserved4) value |= bitmasks.MASK_REV_RESERVED_4
    if (this.reserved5) value |= bitmasks.MASK_REV_RESERVED_5
    if (this.reserved6) value |= bitmasks.MASK_REV_RESERVED_6
    if (this.reserved7) value |= bitmasks.MASK_REV_RESERVED_7
    return value
  }

  static fromByte(value: number): ReversibleFlags {
    if (!Number.isInteger(value) || value < 0 || value > MAX_UINT8)
      throw new RangeError(`Byte value must be 0-255, got ${value}`)
    return new ReversibleFlags({
      arc20: Boolean(value & bitmasks.MASK_REV_ARC20),
      arc62: Boolean(value & bitmasks.MASK_REV_ARC62),
      ntt: Boolean(value & bitmasks.MASK_REV_NTT),
      reserved3: Boolean(value & bitmasks.MASK_REV_RESERVED_3),
      reserved4: Boolean(value & bitmasks.MASK_REV_RESERVED_4),
      reserved5: Boolean(value & bitmasks.MASK_REV_RESERVED_5),
      reserved6: Boolean(value & bitmasks.MASK_REV_RESERVED_6),
      reserved7: Boolean(value & bitmasks.MASK_REV_RESERVED_7),
    })
  }

  static empty(): ReversibleFlags {
    return new ReversibleFlags()
  }
}

export class IrreversibleFlags {
  public readonly arc3: boolean
  public readonly arc89Native: boolean
  public readonly burnable: boolean
  public readonly reserved3: boolean
  public readonly reserved4: boolean
  public readonly reserved5: boolean
  public readonly reserved6: boolean
  public readonly immutable: boolean

  constructor(
    args: {
      arc3?: boolean
      arc89Native?: boolean
      burnable?: boolean
      reserved3?: boolean
      reserved4?: boolean
      reserved5?: boolean
      reserved6?: boolean
      immutable?: boolean
    } = {},
  ) {
    this.arc3 = Boolean(args.arc3)
    this.arc89Native = Boolean(args.arc89Native)
    this.burnable = Boolean(args.burnable)
    this.reserved3 = Boolean(args.reserved3)
    this.reserved4 = Boolean(args.reserved4)
    this.reserved5 = Boolean(args.reserved5)
    this.reserved6 = Boolean(args.reserved6)
    this.immutable = Boolean(args.immutable)
  }

  get byteValue(): number {
    let value = 0
    if (this.arc3) value |= bitmasks.MASK_IRR_ARC3
    if (this.arc89Native) value |= bitmasks.MASK_IRR_ARC89
    if (this.burnable) value |= bitmasks.MASK_IRR_ARC54
    if (this.reserved3) value |= bitmasks.MASK_IRR_RESERVED_3
    if (this.reserved4) value |= bitmasks.MASK_IRR_RESERVED_4
    if (this.reserved5) value |= bitmasks.MASK_IRR_RESERVED_5
    if (this.reserved6) value |= bitmasks.MASK_IRR_RESERVED_6
    if (this.immutable) value |= bitmasks.MASK_IRR_IMMUTABLE
    return value
  }

  static fromByte(value: number): IrreversibleFlags {
    if (!Number.isInteger(value) || value < 0 || value > MAX_UINT8)
      throw new RangeError(`Byte value must be 0-255, got ${value}`)
    return new IrreversibleFlags({
      arc3: Boolean(value & bitmasks.MASK_IRR_ARC3),
      arc89Native: Boolean(value & bitmasks.MASK_IRR_ARC89),
      burnable: Boolean(value & bitmasks.MASK_IRR_ARC54),
      reserved3: Boolean(value & bitmasks.MASK_IRR_RESERVED_3),
      reserved4: Boolean(value & bitmasks.MASK_IRR_RESERVED_4),
      reserved5: Boolean(value & bitmasks.MASK_IRR_RESERVED_5),
      reserved6: Boolean(value & bitmasks.MASK_IRR_RESERVED_6),
      immutable: Boolean(value & bitmasks.MASK_IRR_IMMUTABLE),
    })
  }

  static empty(): IrreversibleFlags {
    return new IrreversibleFlags()
  }
}

export class MetadataFlags {
  public readonly reversible: ReversibleFlags
  public readonly irreversible: IrreversibleFlags

  constructor(args: { reversible: ReversibleFlags; irreversible: IrreversibleFlags }) {
    this.reversible = args.reversible
    this.irreversible = args.irreversible
  }

  get reversibleByte(): number {
    return this.reversible.byteValue
  }

  get irreversibleByte(): number {
    return this.irreversible.byteValue
  }

  static fromBytes(reversible: number, irreversible: number): MetadataFlags {
    return new MetadataFlags({
      reversible: ReversibleFlags.fromByte(reversible),
      irreversible: IrreversibleFlags.fromByte(irreversible),
    })
  }

  static empty(): MetadataFlags {
    return new MetadataFlags({ reversible: ReversibleFlags.empty(), irreversible: IrreversibleFlags.empty() })
  }
}

export class MetadataHeader {
  public readonly identifiers: number
  public readonly flags: MetadataFlags
  /** 32 bytes */
  public readonly metadataHash: Uint8Array
  public readonly revision: bigint
  public readonly deprecatedBy: bigint

  constructor(args: {
    identifiers: number
    flags: MetadataFlags
    metadataHash: Uint8Array
    revision: bigint | number
    deprecatedBy: bigint | number
  }) {
    this.identifiers = args.identifiers
    this.flags = args.flags
    this.metadataHash = args.metadataHash
    this.revision = asBigInt(args.revision, 'revision')
    this.deprecatedBy = asBigInt(args.deprecatedBy, 'deprecated_by')
    if (this.metadataHash.length !== 32) throw new RangeError('metadata_hash must be 32 bytes')
    if (!Number.isInteger(this.identifiers) || this.identifiers < 0 || this.identifiers > MAX_UINT8)
      throw new RangeError('identifiers must fit in uint8')
  }

  get isShort(): boolean {
    return Boolean(this.identifiers & bitmasks.MASK_ID_SHORT)
  }

  get isImmutable(): boolean {
    return this.flags.irreversible.immutable
  }

  get isArc3Compliant(): boolean {
    return this.flags.irreversible.arc3
  }

  get isArc89Native(): boolean {
    return this.flags.irreversible.arc89Native
  }

  get isArc20SmartAsa(): boolean {
    return this.flags.reversible.arc20
  }

  get isArc62CirculatingSupply(): boolean {
    return this.flags.reversible.arc62
  }

  get isDeprecated(): boolean {
    return this.deprecatedBy !== 0n
  }

  get isArc54Burnable(): boolean {
    return this.flags.irreversible.burnable
  }

  get isNttCrossChain(): boolean {
    return this.flags.reversible.ntt
  }

  get serialized(): Uint8Array {
    const out = new Uint8Array(consts.HEADER_SIZE)
    out[0] = this.identifiers & 0xff
    out[1] = this.flags.reversibleByte & 0xff
    out[2] = this.flags.irreversibleByte & 0xff
    out.set(this.metadataHash, consts.IDX_METADATA_HASH)
    out.set(uint64ToBytesBE(this.revision), consts.IDX_REVISION)
    out.set(uint64ToBytesBE(this.deprecatedBy), consts.IDX_DEPRECATED_BY)
    return out
  }

  /** Return identifiers whose shortness bit is consistent with `body` (reserved bits preserved). */
  expectedIdentifiers(args: { body: MetadataBody; params?: RegistryParameters }): number {
    const p = args.params ?? getDefaultRegistryParams()
    const isShort = args.body.size <= p.shortMetadataSize
    return setBit({ bits: this.identifiers & 0xff, mask: bitmasks.MASK_ID_SHORT, value: isShort })
  }

  /** Parse from ABI tuple (identifiers, revFlags, irrFlags, hash, revision, deprecatedBy). */
  static fromTuple(value: readonly AbiValue[]): MetadataHeader {
    if (value.length !== 6) throw new Error('Expected 6-tuple for metadata header')
    const [v0, v1, v2, v3, v4, v5] = value

    const identifiers = asUint8(v0, 'identifiers')
    const rev = asUint8(v1, 'reversibleFlags')
    const irr = asUint8(v2, 'irreversibleFlags')
    const metadataHash = toBytes(v3, 'metadataHash')
    if (metadataHash.length !== 32) throw new Error('metadataHash must be 32 bytes')

    if (!isAbiInt(v4)) throw new TypeError('revision must be int')
    if (!isAbiInt(v5)) throw new TypeError('deprecatedBy must be int')
    const revision = asBigInt(v4, 'revision')
    const deprecatedBy = asBigInt(v5, 'deprecatedBy')

    return new MetadataHeader({
      identifiers,
      flags: MetadataFlags.fromBytes(rev, irr),
      metadataHash,
      revision,
      deprecatedBy,
    })
  }
}

export class MetadataBody {
  public readonly rawBytes: Uint8Array

  constructor(rawBytes: Uint8Array) {
    this.rawBytes = rawBytes
  }

  get size(): number {
    return this.rawBytes.length
  }

  get isShort(): boolean {
    const p = getDefaultRegistryParams()
    return this.size <= p.shortMetadataSize
  }

  get isEmpty(): boolean {
    return this.size === 0
  }

  get json(): Record<string, unknown> {
    return decodeMetadataJson(this.rawBytes)
  }

  totalPages(params?: RegistryParameters): number {
    if (this.size === 0) return 0
    const p = params ?? getDefaultRegistryParams()
    return Math.floor((this.size + p.pageSize - 1) / p.pageSize)
  }

  getPage(pageIndex: number, params?: RegistryParameters): Uint8Array {
    if (!Number.isInteger(pageIndex) || pageIndex < 0) throw new InvalidPageIndexError('pageIndex must be non-negative')
    const total = this.totalPages(params)
    if (pageIndex >= total) {
      throw new InvalidPageIndexError(`Page index ${pageIndex} out of range (total pages: ${total})`)
    }
    const p = params ?? getDefaultRegistryParams()
    const start = pageIndex * p.pageSize
    const end = Math.min(start + p.pageSize, this.size)
    return this.rawBytes.slice(start, end)
  }

  /** Split the metadata bytes into head + extra payload chunks. */
  chunkedPayload(params?: RegistryParameters): Uint8Array[] {
    const p = params ?? getDefaultRegistryParams()
    return chunkMetadataPayload({
      data: this.rawBytes,
      headMaxSize: p.firstPayloadMaxSize,
      extraMaxSize: p.extraPayloadMaxSize,
    })
  }

  /** Raise RangeError if metadata exceeds max size. */
  validateSize(params?: RegistryParameters): void {
    const p = params ?? getDefaultRegistryParams()
    if (this.size > p.maxMetadataSize) {
      throw new RangeError(`Metadata size ${this.size} exceeds max ${p.maxMetadataSize}`)
    }
  }

  /** Create a metadata body from a JSON object. JSON encoding validation only; semantic validation in AssetMetadata. */
  static fromJson(obj: Record<string, unknown>): MetadataBody {
    return new MetadataBody(encodeMetadataJson(obj))
  }

  /** Create an empty metadata body (represents `{}`). */
  static empty(): MetadataBody {
    return new MetadataBody(new Uint8Array())
  }
}

export class Pagination {
  public readonly metadataSize: number
  public readonly pageSize: number
  public readonly totalPages: number
  public readonly revision: bigint
  public readonly deprecatedBy: bigint

  constructor(args: {
    metadataSize: number
    pageSize: number
    totalPages: number
    revision: bigint | number
    deprecatedBy: bigint | number
  }) {
    this.metadataSize = args.metadataSize
    this.pageSize = args.pageSize
    this.totalPages = args.totalPages
    this.revision = asBigInt(args.revision, 'revision')
    this.deprecatedBy = asBigInt(args.deprecatedBy, 'deprecatedBy')
  }

  static fromTuple(value: readonly (number | bigint)[]): Pagination {
    if (value.length !== 5) throw new Error('Expected (metadataSize, pageSize, totalPages, revision, deprecatedBy)')
    return new Pagination({
      metadataSize: asNumber(value[0], 'metadataSize'),
      pageSize: asNumber(value[1], 'pageSize'),
      totalPages: asNumber(value[2], 'totalPages'),
      revision: asBigInt(value[3]!, 'revision'),
      deprecatedBy: asBigInt(value[4]!, 'deprecatedBy'),
    })
  }
}

export class PaginatedMetadata {
  public readonly hasNextPage: boolean
  public readonly revision: bigint
  public readonly pageContent: Uint8Array

  constructor(args: { hasNextPage: boolean; revision: bigint | number; pageContent: Uint8Array }) {
    this.hasNextPage = args.hasNextPage
    this.revision = asBigInt(args.revision, 'revision')
    this.pageContent = args.pageContent
  }

  static fromTuple(value: readonly AbiValue[]): PaginatedMetadata {
    if (value.length !== 3) throw new Error('Expected (hasNextPage, revision, pageContent)')
    const [v0, v1, v2] = value
    if (typeof v0 !== 'boolean') throw new TypeError('hasNextPage must be bool')
    if (!isAbiInt(v1)) throw new TypeError('revision must be int')
    const revision = asBigInt(v1, 'revision')
    const pageContent = toBytes(v2, 'pageContent')
    return new PaginatedMetadata({ hasNextPage: v0, revision, pageContent })
  }
}

export class MetadataSlice {
  public readonly revision: bigint
  public readonly content: Uint8Array

  constructor(args: { revision: bigint | number; content: Uint8Array }) {
    this.revision = asBigInt(args.revision, 'revision')
    this.content = args.content
  }

  static fromTuple(value: readonly AbiValue[]): MetadataSlice {
    if (value.length !== 2) throw new Error('Expected (revision, content)')
    const [v0, v1] = value
    if (!isAbiInt(v0)) throw new TypeError('revision must be int')
    return new MetadataSlice({ revision: asBigInt(v0, 'revision'), content: toBytes(v1, 'content') })
  }
}

export class AssetMetadataBox {
  public readonly assetId: bigint
  public readonly header: MetadataHeader
  public readonly body: MetadataBody

  constructor(args: { assetId: bigint | number; header: MetadataHeader; body: MetadataBody }) {
    this.assetId = asBigInt(args.assetId, 'assetId')
    this.header = args.header
    this.body = args.body
  }

  /**
   * Parse an ARC-89 box value into (header, body).
   */
  static parse(args: {
    assetId: bigint | number
    value: Uint8Array
    headerSize?: number
    maxMetadataSize?: number
    params?: RegistryParameters
  }): AssetMetadataBox {
    const p = args.params ?? getDefaultRegistryParams()
    const headerSize = args.headerSize ?? p.headerSize
    const maxMetadataSize = args.maxMetadataSize ?? p.maxMetadataSize

    if (args.value.length < headerSize) {
      throw new BoxParseError(`Box value too small: ${args.value.length} < ${headerSize}`)
    }

    let identifiers: number
    let revFlags: number
    let irrFlags: number
    let metadataHash: Uint8Array
    let revision: bigint
    let deprecatedBy: bigint

    try {
      identifiers = args.value[consts.IDX_METADATA_IDENTIFIERS]!
      revFlags = args.value[consts.IDX_REVERSIBLE_FLAGS]!
      irrFlags = args.value[consts.IDX_IRREVERSIBLE_FLAGS]!
      metadataHash = args.value.slice(consts.IDX_METADATA_HASH, consts.IDX_REVISION)
      revision = readUint64BE(args.value, consts.IDX_REVISION)
      deprecatedBy = readUint64BE(args.value, consts.IDX_DEPRECATED_BY)
    } catch (e) {
      throw new BoxParseError('Failed to parse ARC-89 metadata header', { cause: e })
    }

    if (metadataHash.length !== 32) throw new BoxParseError('Invalid metadataHash length')

    const bodyBytes = args.value.slice(headerSize)
    if (bodyBytes.length > maxMetadataSize) throw new BoxParseError('Metadata exceeds maxMetadataSize')

    const header = new MetadataHeader({
      identifiers,
      flags: MetadataFlags.fromBytes(revFlags, irrFlags),
      metadataHash,
      revision,
      deprecatedBy,
    })
    const body = new MetadataBody(bodyBytes)
    return new AssetMetadataBox({ assetId: args.assetId, header, body })
  }

  /**
   * Compute the *effective* metadata hash for this record.
   */
  expectedMetadataHash(args?: {
    params?: RegistryParameters
    asaAm?: Uint8Array | null
    enforceImmutableOnOverride?: boolean
    enforceArc89NativeHashMatch?: boolean
  }): Uint8Array {
    const p = args?.params ?? getDefaultRegistryParams()
    const identifiers = this.header.expectedIdentifiers({ body: this.body, params: p })

    const computed = computeMetadataHash({
      metadataIdentifiers: identifiers,
      reversibleFlags: this.header.flags.reversibleByte,
      irreversibleFlags: this.header.flags.irreversibleByte,
      metadata: this.body.rawBytes,
      pageSize: p.pageSize,
    })

    const asaAm = args?.asaAm ?? null
    if (asaAm && isNonzero32(asaAm)) {
      const enforceImmutable = args?.enforceImmutableOnOverride ?? true
      const enforceHashMatch = args?.enforceArc89NativeHashMatch ?? true

      if (enforceImmutable && !this.header.flags.irreversible.immutable) {
        throw new Error('ASA `am` override requires immutable metadata')
      }
      if (
        enforceHashMatch &&
        this.header.isArc89Native &&
        !this.header.isArc3Compliant &&
        !bytesEqual(asaAm, computed)
      ) {
        throw new MetadataHashMismatchError(
          'ASA Metadata Hash (am) does not match the computed hash; ARC89 native metadata without ARC3 requires matching hashes',
        )
      }
      return asaAm
    }

    return computed
  }

  /**
   * Compare observed on-chain hash to the locally computed effective hash.
   *
   * With a nonzero `asaAm`, ARC-3 Metadata must also hash to it under ARC-3, since the
   * registry copies `am` without checking it; `skipValidationOnOverride=true` skips
   * the `am` checks. Pass `asaArc3=true` when the ASA follows the ARC-3 conventions
   * (`isArc3Asa`): the ARC-3 flag of the record is set by the ASA Manager.
   */
  hashMatches(args?: {
    params?: RegistryParameters
    asaAm?: Uint8Array | null
    skipValidationOnOverride?: boolean
    asaArc3?: boolean
  }): boolean {
    const asaAm = args?.asaAm ?? null
    if (asaAm && isNonzero32(asaAm)) {
      if (args?.skipValidationOnOverride ?? false) return true
      if (this.header.isArc3Compliant || args?.asaArc3) {
        try {
          if (!bytesEqual(computeArc3MetadataHash(this.body.rawBytes), asaAm)) return false
        } catch {
          return false
        }
      }
    }
    let expected: Uint8Array
    try {
      expected = this.expectedMetadataHash({ params: args?.params, asaAm })
    } catch {
      return false
    }
    return bytesEqual(expected, this.header.metadataHash)
  }

  get json(): Record<string, unknown> {
    return decodeMetadataJson(this.body.rawBytes)
  }

  asAssetMetadata(): AssetMetadata {
    return new AssetMetadata({
      assetId: this.assetId,
      body: this.body,
      flags: this.header.flags,
      deprecatedBy: this.header.deprecatedBy,
    })
  }
}

export class AssetMetadataRecord {
  public readonly appId: bigint
  public readonly assetId: bigint
  public readonly header: MetadataHeader
  public readonly body: MetadataBody

  constructor(args: { appId: bigint | number; assetId: bigint | number; header: MetadataHeader; body: MetadataBody }) {
    this.appId = asBigInt(args.appId, 'appId')
    this.assetId = asBigInt(args.assetId, 'assetId')
    this.header = args.header
    this.body = args.body
  }

  get json(): Record<string, unknown> {
    return decodeMetadataJson(this.body.rawBytes)
  }

  /** ARC-20 Smart ASA application ID extracted from metadata JSON, or `undefined`. */
  get arc20AppId(): bigint | undefined {
    if (!this.header.isArc20SmartAsa) return undefined
    return getArc20AppId(this.body.json)
  }

  /** ARC-62 Circulating Supply application ID extracted from metadata JSON, or `undefined`. */
  get arc62AppId(): bigint | undefined {
    if (!this.header.isArc62CirculatingSupply) return undefined
    return getArc62AppId(this.body.json)
  }

  asAssetMetadata(): AssetMetadata {
    return new AssetMetadata({
      assetId: this.assetId,
      body: this.body,
      flags: this.header.flags,
      deprecatedBy: this.header.deprecatedBy,
    })
  }

  expectedMetadataHash(args?: {
    params?: RegistryParameters
    asaAm?: Uint8Array | null
    enforceImmutableOnOverride?: boolean
    enforceArc89NativeHashMatch?: boolean
  }): Uint8Array {
    return new AssetMetadataBox({ assetId: this.assetId, header: this.header, body: this.body }).expectedMetadataHash(
      args,
    )
  }

  hashMatches(args?: { params?: RegistryParameters; asaAm?: Uint8Array | null; asaArc3?: boolean }): boolean {
    return new AssetMetadataBox({ assetId: this.assetId, header: this.header, body: this.body }).hashMatches({
      params: args?.params,
      asaAm: args?.asaAm ?? null,
      asaArc3: args?.asaArc3,
    })
  }
}

export class AssetMetadata {
  public readonly assetId: bigint
  public readonly body: MetadataBody
  public readonly flags: MetadataFlags
  public readonly deprecatedBy: bigint

  constructor(args: {
    assetId: bigint | number
    body: MetadataBody
    flags: MetadataFlags
    deprecatedBy?: bigint | number
  }) {
    this.assetId = asBigInt(args.assetId, 'assetId')
    this.body = args.body
    this.flags = args.flags
    this.deprecatedBy = args.deprecatedBy === undefined ? 0n : asBigInt(args.deprecatedBy, 'deprecatedBy')
  }

  get isEmpty(): boolean {
    return this.body.isEmpty
  }

  get isShort(): boolean {
    return this.body.isShort
  }

  get size(): number {
    return this.body.size
  }

  get isImmutable(): boolean {
    return this.flags.irreversible.immutable
  }

  get isArc3Compliant(): boolean {
    return this.flags.irreversible.arc3
  }

  get isArc89Native(): boolean {
    return this.flags.irreversible.arc89Native
  }

  get isArc20SmartAsa(): boolean {
    return this.flags.reversible.arc20
  }

  get isArc62CirculatingSupply(): boolean {
    return this.flags.reversible.arc62
  }

  get isDeprecated(): boolean {
    return this.deprecatedBy !== 0n
  }

  get isArc54Burnable(): boolean {
    return this.flags.irreversible.burnable
  }

  get isNttCrossChain(): boolean {
    return this.flags.reversible.ntt
  }

  /** Compute the identifiers byte for hashing/writes (reserved bits default to 0). */
  get identifiersByte(): number {
    let value = 0
    if (this.isShort) value |= bitmasks.MASK_ID_SHORT
    return value
  }

  computeHeaderHash(): Uint8Array {
    return computeHeaderHash({
      metadataIdentifiers: this.identifiersByte,
      reversibleFlags: this.flags.reversibleByte,
      irreversibleFlags: this.flags.irreversibleByte,
      metadataSize: this.body.size,
    })
  }

  computePageHash(args: { pageIndex: number }): Uint8Array {
    return computePageHash({
      pageIndex: args.pageIndex,
      pageContent: this.body.getPage(args.pageIndex),
    })
  }

  /** Compute ARC-89 hash from (identifiers, flags, pages) ignoring ASA `am` override. */
  computeArc89MetadataHash(): Uint8Array {
    const p = getDefaultRegistryParams()
    return computeMetadataHash({
      metadataIdentifiers: this.identifiersByte,
      reversibleFlags: this.flags.reversibleByte,
      irreversibleFlags: this.flags.irreversibleByte,
      metadata: this.body.rawBytes,
      pageSize: p.pageSize,
    })
  }

  /** Compute the effective on-chain metadata hash (supports ASA `am` override). */
  computeMetadataHash(args?: {
    asaAm?: Uint8Array | null
    enforceImmutableOnOverride?: boolean
    enforceArc89NativeHashMatch?: boolean
  }): Uint8Array {
    const computed = this.computeArc89MetadataHash()
    const asaAm = args?.asaAm ?? null
    if (asaAm) {
      if (asaAm.length !== 32) throw new RangeError('ASA `am` override must be exactly 32 bytes')
      if (isNonzero32(asaAm)) {
        const enforceImmutable = args?.enforceImmutableOnOverride ?? true
        const enforceHashMatch = args?.enforceArc89NativeHashMatch ?? true

        if (enforceImmutable && !this.flags.irreversible.immutable) {
          throw new Error('ASA `am` override requires immutable metadata')
        }
        if (enforceHashMatch && this.isArc89Native && !this.isArc3Compliant && !bytesEqual(asaAm, computed)) {
          throw new MetadataHashMismatchError(
            'ASA Metadata Hash (am) does not match the computed hash; ARC89 native metadata without ARC3 requires matching hashes',
          )
        }
        return asaAm
      }
    }
    return computed
  }

  getMbrDelta(args?: { oldSize?: number | null }): MbrDelta {
    const p = getDefaultRegistryParams()
    return p.mbrDelta({ oldMetadataSize: args?.oldSize ?? null, newMetadataSize: this.body.size })
  }

  getDeleteMbrDelta(): MbrDelta {
    const p = getDefaultRegistryParams()
    return p.mbrDelta({ oldMetadataSize: this.body.size, newMetadataSize: 0, delete: true })
  }

  /**
   * If `flags` is null, auto-set irreversible ARC-3 and auto-detect reversible
   * ARC-20/ARC-62 based on `properties`.
   * If `flags` is provided, enforce flag consistency and validate the declared
   * ARC-20/62 properties structure.
   */
  private static deriveAndValidateFlagsFromArc3Json(args: {
    jsonObj: Record<string, unknown>
    flags?: MetadataFlags | null
  }): MetadataFlags {
    if (!args.flags) {
      const irr = new IrreversibleFlags({ arc3: true })

      let revArc20 = false
      let revArc62 = false
      const props = args.jsonObj['properties']
      if (isPlainObject(props)) {
        if (consts.ARC3_PROPERTIES_KEY_ARC20 in props) {
          validateArc3Properties(args.jsonObj, 'arc-20')
          revArc20 = true
        }
        if (consts.ARC3_PROPERTIES_KEY_ARC62 in props) {
          validateArc3Properties(args.jsonObj, 'arc-62')
          revArc62 = true
        }
      }

      const rev = new ReversibleFlags({ arc20: revArc20, arc62: revArc62 })
      return new MetadataFlags({ reversible: rev, irreversible: irr })
    }

    // Flags provided: validate consistency
    if (!args.flags.irreversible.arc3) {
      throw new MetadataArc3Error('ARC3 metadata flag is not set')
    }
    validateFlagProperties(args.jsonObj, args.flags)
    return args.flags
  }

  /**
   * Create a new AssetMetadata object from a JSON object.
   *
   * ARC-3 compliance validation (arc3Compliant=true) validates ARC-3 JSON schema
   * and flags (if provided) or derives them (if not provided).
   */
  static fromJson(args: {
    assetId: bigint | number
    jsonObj: Record<string, unknown>
    flags?: MetadataFlags | null
    deprecatedBy?: bigint | number
    arc3Compliant?: boolean
  }): AssetMetadata {
    const raw = encodeMetadataJson(args.jsonObj)
    // Validate round-trip and schema constraints (object)
    decodeMetadataJson(raw)

    const body = new MetadataBody(raw)
    body.validateSize()

    let finalFlags: MetadataFlags
    if (args.arc3Compliant) {
      validateArc3Schema(args.jsonObj)
      finalFlags = AssetMetadata.deriveAndValidateFlagsFromArc3Json({
        jsonObj: args.jsonObj,
        flags: args.flags,
      })
    } else {
      finalFlags = args.flags ?? MetadataFlags.empty()
      validateFlagProperties(args.jsonObj, finalFlags)
    }

    return new AssetMetadata({
      assetId: args.assetId,
      body,
      flags: finalFlags,
      deprecatedBy: args.deprecatedBy ?? 0n,
    })
  }

  /**
   * Create a new AssetMetadata object from raw metadata bytes.
   *
   * If validateJsonObject=true (default), bytes must decode to a JSON object per ARC-89
   * (empty bytes are allowed and treated as `{}`).
   *
   * ARC-3 compliance validation (arc3Compliant=true) requires JSON object validation,
   * it validates ARC-3 JSON schema and flags (if provided) or derives them (if not provided).
   *
   * Important:
   * - Empty metadata bytes (new Uint8Array()) decode to an empty object ({}). This is valid
   *   for ARC-89, but it is not valid ARC-3; arc3Compliant=true will raise during ARC-3
   *   schema validation.
   */
  static fromBytes(args: {
    assetId: bigint | number
    metadataBytes: Uint8Array
    flags?: MetadataFlags | null
    deprecatedBy?: bigint | number
    validateJsonObject?: boolean
    arc3Compliant?: boolean
  }): AssetMetadata {
    const validateJson = args.validateJsonObject ?? true
    const arc3 = Boolean(args.arc3Compliant)

    if (arc3 && !validateJson) {
      throw new Error('arc3Compliant=true requires validateJsonObject=true')
    }

    if (!(args.metadataBytes instanceof Uint8Array)) {
      throw new TypeError('metadataBytes must be Uint8Array')
    }

    const body = new MetadataBody(new Uint8Array(args.metadataBytes)) // a copy: the caller may reuse its buffer
    body.validateSize()

    let finalFlags = args.flags ?? MetadataFlags.empty()
    if (validateJson) {
      const obj = decodeMetadataJson(args.metadataBytes)
      if (arc3) {
        validateArc3Schema(obj)
        finalFlags = AssetMetadata.deriveAndValidateFlagsFromArc3Json({
          jsonObj: obj,
          flags: args.flags ?? null,
        })
      } else {
        validateFlagProperties(obj, finalFlags)
      }
    }

    return new AssetMetadata({
      assetId: args.assetId,
      body,
      flags: finalFlags,
      deprecatedBy: args.deprecatedBy ?? 0n,
    })
  }
}

const getArc3PropertyAppId = (metadataJson: Record<string, unknown>, key: string): bigint | undefined => {
  const properties = metadataJson['properties']
  if (!isPlainObject(properties)) return undefined

  const entry = properties[key]
  if (!isPlainObject(entry)) return undefined

  const appId = jsonIntegerMember(entry, 'application-id')
  if (appId === undefined || appId <= 0n || appId > MAX_UINT64) return undefined
  return appId
}

const getArc20AppId = (metadataJson: Record<string, unknown>): bigint | undefined => {
  return getArc3PropertyAppId(metadataJson, consts.ARC3_PROPERTIES_KEY_ARC20)
}

const getArc62AppId = (metadataJson: Record<string, unknown>): bigint | undefined => {
  return getArc3PropertyAppId(metadataJson, consts.ARC3_PROPERTIES_KEY_ARC62)
}
