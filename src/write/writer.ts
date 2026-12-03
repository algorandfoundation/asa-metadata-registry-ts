/**
 * ARC-89 write helpers.
 *
 * Ported from Python `asa_metadata_registry/write/writer.py`.
 *
 * Notes:
 * - The Python SDK is synchronous; this TypeScript port is async.
 * - The generated AppClient is *not* re-implemented here; it is used as-is.
 */

import { microAlgo } from '@algorandfoundation/algokit-utils'
import type { TransactionSignerAccount } from '@algorandfoundation/algokit-utils/types/account'
import type { AssetInformation } from '@algorandfoundation/algokit-utils/types/asset-manager'
import type { SendParams } from '@algorandfoundation/algokit-utils/types/transaction'
import { TransactionType } from 'algosdk'
import { MAX_GROUP_SIZE } from '../constants.js'
import * as flagConsts from '../flags.js'
import {
  AsaMetadataRegistryError,
  AsaNotFoundError,
  InvalidFlagIndexError,
  InvalidSliceError,
  MetadataHashMismatchError,
  MetadataNotFoundError,
  MissingAppClientError,
} from '../errors.js'
import { AssetMetadata, MbrDelta, RegistryParameters } from '../models.js'
import { asBigInt, toNumber } from '../internal/numbers.js'
import { bytesEqual, concatBytes, toBytes } from '../internal/bytes.js'
import { computeArc3MetadataHash } from '../hashing.js'
import { isNotFoundError } from '../internal/http.js'
import {
  AsaMetadataRegistryClient,
  AsaMetadataRegistryComposer,
  AsaMetadataRegistryComposerResults,
} from '../generated/index.js'
import { AsaMetadataRegistryAvmRead, SimulateOptions } from '../read/avm.js'
import { parseMbrDelta, returnValues } from '../internal/avm.js'
import {
  ARC3_PROPERTIES_FLAG_TO_KEY,
  decodeMetadataJson,
  isArc3Asa,
  validateArc3Properties,
  validateFlagProperties,
  validateArc3Schema,
  validateArc3Values,
} from '../validation.js'
import {
  appendExtraPayload,
  appendExtraResources,
  boxIoExtraResources,
  chunksForSlice,
  parseMetadataBox,
} from '../internal/writer.js'

const FEE_USAGE_SCALE = 1_000_000n // `groupUsage` is in millionths of the min fee
const FEE_PROBE_TXNS = 4 * MAX_GROUP_SIZE // min fees carried by the probing group

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Controls how ARC-89 write groups are built and sent.
 *
 * Notes:
 * - Algorand supports *fee pooling* in groups; this SDK sets fee=0 on most txns
 *   and pools fees on the first app call via `staticFee`.
 * - The fee pool is the fee simulate reports for the group (one simulate per build).
 * - `feePaddingTxns` adds extra min-fee units to the fee pool, for what the unsigned probe
 *   cannot see (signature surcharges, state changed before the send).
 * - `feePool` (microAlgos) sets the fee pool as is and skips the simulate: for groups valid
 *   only inside a larger group, which the caller sizes.
 * - The groups carry no resource references: with `populateAppCallResources: false` the caller
 *   must add them to the composer.
 * - The MBR payment is built with the group: send it within the validity window.
 */
export interface WriteOptions {
  extraResources: number
  feePaddingTxns: number
  feePool?: number
  coverAppCallInnerTransactionFees: boolean
  populateAppCallResources: boolean
}

/** Default write options (frozen, like Python's `WriteOptions`; spread it to override fields). */
export const writeOptionsDefault: Readonly<WriteOptions> = Object.freeze({
  extraResources: 0,
  feePaddingTxns: 0,
  coverAppCallInnerTransactionFees: true, // composer.send() options
  populateAppCallResources: true, // composer.send() options
})

/** The given write options, or the default ones; negative values are rejected. */
const resolveOptions = (options?: WriteOptions): WriteOptions => {
  const opt = options ?? writeOptionsDefault
  if (opt.extraResources < 0 || opt.feePaddingTxns < 0) {
    throw new RangeError('extraResources and feePaddingTxns must be >= 0')
  }
  if (opt.feePool !== undefined && opt.feePool < 0) throw new RangeError('feePool must be >= 0')
  return opt
}

/*
 * Helper to build default send params from WriteOptions.
 */
const createSendParams = (options: WriteOptions): SendParams => ({
  coverAppCallInnerTransactionFees: options.coverAppCallInnerTransactionFees,
  populateAppCallResources: options.populateAppCallResources,
})

/** Raise AsaNotFoundError if the ASA does not exist on-chain. */
const getAsaParams = async (client: AsaMetadataRegistryClient, assetId: bigint | number) => {
  try {
    return await client.algorand.asset.getById(BigInt(assetId))
  } catch (ex: unknown) {
    if (isNotFoundError(ex)) {
      throw new AsaNotFoundError(`Asset ${assetId} does not exist.`, { cause: ex })
    }
    throw ex
  }
}

/**
 * Validate the ARC-3 `decimals` against the ASA, returning the ASA params if they were fetched.
 * An ARC-20 Smart ASA has its own `decimals`, which may differ from the ones of its ASA.
 */
const validateArc3Decimals = async (
  client: AsaMetadataRegistryClient,
  metadata: AssetMetadata,
  arc20: boolean,
): Promise<AssetInformation | undefined> => {
  const bodyJson = metadata.body.json
  if (arc20) validateArc3Values(bodyJson, null)
  if (arc20 || !('decimals' in bodyJson)) return undefined
  const asaParams = await getAsaParams(client, metadata.assetId)
  validateArc3Values(bodyJson, asaParams.decimals)
  return asaParams
}

/** Raise unless `metadata` matches a nonzero ASA `am`, which the registry copies unchecked. */
const verifyAsaAm = (asa: AssetInformation, metadata: AssetMetadata): void => {
  const am = asa.metadataHash ?? new Uint8Array()
  if (!am.some((b) => b !== 0)) return
  metadata.computeMetadataHash({ asaAm: am }) // immutable; native non-ARC-3 hash
  const arc3 =
    metadata.isArc3Compliant ||
    isArc3Asa({ name: asa.assetNameAsBytes ?? new Uint8Array(), url: asa.urlAsBytes ?? new Uint8Array() })
  if (arc3 && !bytesEqual(computeArc3MetadataHash(metadata.body.rawBytes), am)) {
    throw new MetadataHashMismatchError(
      `ASA ${metadata.assetId} am does not match the ARC-3 hash of the metadata bytes; ` +
        'pass the original file bytes, or verifyAm: false.',
    )
  }
}

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

/**
 * Write API for ARC-89.
 *
 * This wraps the AlgoKit-generated ARC-56 AppClient to:
 *   - split metadata into payload chunks
 *   - build atomic groups (create/replace/delete + extra payload)
 *   - size the Box I/O resources and pool the fees simulate reports
 */
export class AsaMetadataRegistryWrite {
  public readonly client: AsaMetadataRegistryClient
  public readonly params: RegistryParameters | null

  private paramsCache: RegistryParameters | null = null

  constructor(args: { client: AsaMetadataRegistryClient; params?: RegistryParameters | null }) {
    if (!args.client) throw new MissingAppClientError('Write module requires a generated AsaMetadataRegistryClient')
    this.client = args.client
    this.params = args.params ?? null
  }

  private async getParams(): Promise<RegistryParameters> {
    if (this.params) return this.params
    if (this.paramsCache) return this.paramsCache
    // Prefer on-chain registry parameters (simulate); cached for the life of the writer.
    const p = await new AsaMetadataRegistryAvmRead({ client: this.client }).arc89GetMetadataRegistryParameters()
    this.paramsCache = p
    return p
  }

  private async minFee(): Promise<number> {
    const sp = await this.client.algorand.getSuggestedParams()
    return toNumber(sp.minFee)
  }

  private newGroup(): AsaMetadataRegistryComposer<unknown[]> {
    return this.client.newGroup()
  }

  /** `extraResources` calls to touch the current box of `assetId`. */
  private async boxExtraResources(assetId: bigint | number): Promise<number> {
    const box = await parseMetadataBox(this.client, assetId)
    if (box === null) return 0
    return boxIoExtraResources((await this.getParams()).headerSize + box.body.size)
  }

  /** MicroAlgos the fee payer of `group` can spend on fees, after the payments it makes in the group. */
  private async affordableFee(group: AsaMetadataRegistryComposer<unknown[]>): Promise<number> {
    const { transactions } = await (await group.composer()).buildTransactions()
    const payer = transactions.find((txn) => txn.type === TransactionType.appl)!.sender
    const account = await this.client.algorand.account.getInformation(payer)
    const paid = transactions
      .filter((txn) => txn.payment !== undefined && txn.sender.equals(payer))
      .reduce((sum, txn) => sum + txn.payment!.amount, 0n)
    return Number(account.balance.microAlgo - account.minBalance.microAlgo - paid)
  }

  /** Build the group with the fee simulate reports for it (`groupUsage`). */
  private async sized(
    build: (feePool: number) => Promise<AsaMetadataRegistryComposer<unknown[]>>,
    options: WriteOptions,
  ): Promise<AsaMetadataRegistryComposer<unknown[]>> {
    if (options.feePool !== undefined) return await build(options.feePool)
    const minFee = await this.minFee()
    const probeFee = FEE_PROBE_TXNS * minFee
    const simulate = async (feePool: number) =>
      await (await build(feePool)).simulate({ allowUnnamedResources: true, skipSignatures: true })
    const { simulateResponse } = await simulate(probeFee).catch(async (ex: unknown) => {
      // Simulate checks the balances: a sender that cannot spend the probe fee gets what it can spend
      const affordable = await this.affordableFee(await build(0))
      if (affordable <= 0 || affordable >= probeFee) throw ex
      return await simulate(affordable).catch(() => {
        throw ex
      })
    })
    const usage = simulateResponse.txnGroups[0]?.groupUsage
    if (usage === undefined) throw new AsaMetadataRegistryError('simulate did not report the group usage')
    const fee = (BigInt(minFee) * BigInt(usage) + FEE_USAGE_SCALE - 1n) / FEE_USAGE_SCALE
    return await build(Number(fee) + options.feePaddingTxns * minFee)
  }

  /** MBR Delta to pay for `metadata`, via the on-chain getter (simulate). */
  private async mbrDeltaAmount(metadata: AssetMetadata): Promise<bigint> {
    const mbrDelta = await new AsaMetadataRegistryAvmRead({ client: this.client }).arc89GetMetadataMbrDelta({
      assetId: metadata.assetId,
      newSize: metadata.body.size,
    })
    return mbrDelta.isPositive ? BigInt(mbrDelta.amount) : 0n
  }

  /** Build the payment txn for the MBR Delta (fee pooled). */
  private async mbrDeltaPayment(assetManager: TransactionSignerAccount, amount: bigint) {
    return await this.client.algorand.createTransaction.payment({
      sender: assetManager.addr,
      receiver: this.client.appAddress,
      amount: microAlgo(asBigInt(amount, 'amountMicroAlgos')),
      staticFee: microAlgo(0),
    })
  }

  // ------------------------------------------------------------------
  // Group builders
  // ------------------------------------------------------------------

  /**
   * Build (but do not send) an ARC-89 create metadata group.
   *
   * @returns The generated client's composer, so callers can `.simulate()` or `.send()`.
   */
  async buildCreateMetadataGroup(args: {
    assetManager: TransactionSignerAccount
    metadata: AssetMetadata
    options?: WriteOptions
  }): Promise<AsaMetadataRegistryComposer<unknown[]>> {
    const opt = resolveOptions(args.options)
    const { metadata } = args
    const params = await this.getParams()

    metadata.body.validateSize(params)
    const chunks = metadata.body.chunkedPayload(params)
    const ioExtra = boxIoExtraResources(params.headerSize + metadata.body.size, chunks.length - 1)

    const payAmount = await this.mbrDeltaAmount(metadata)

    const build = async (feePool: number) => {
      const mbrPayment = await this.mbrDeltaPayment(args.assetManager, payAmount)
      const composer = this.newGroup()
      composer.arc89CreateMetadata({
        args: {
          assetId: metadata.assetId,
          reversibleFlags: metadata.flags.reversibleByte,
          irreversibleFlags: metadata.flags.irreversibleByte,
          metadataSize: metadata.body.size,
          payload: chunks[0]!,
          mbrDeltaPayment: mbrPayment,
        },
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
        staticFee: microAlgo(feePool),
      })

      appendExtraPayload(composer, {
        assetId: metadata.assetId,
        chunks,
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
      })

      appendExtraResources(composer, {
        count: ioExtra + opt.extraResources,
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
      })
      return composer
    }

    return await this.sized(build, opt)
  }

  /**
   * Build a replace group, automatically choosing `replaceMetadata` or `replaceMetadataLarger`.
   *
   * If you already know the current on-chain metadata size, pass `assumeCurrentSize` to avoid
   * an extra simulate read.
   *
   * @returns The generated client's composer, so callers can `.simulate()` or `.send()`.
   */
  async buildReplaceMetadataGroup(args: {
    assetManager: TransactionSignerAccount
    metadata: AssetMetadata
    options?: WriteOptions
    assumeCurrentSize?: number | null
  }): Promise<AsaMetadataRegistryComposer<unknown[]>> {
    const opt = resolveOptions(args.options)
    const avm = new AsaMetadataRegistryAvmRead({ client: this.client })

    let currentSize = args.assumeCurrentSize ?? null
    if (currentSize === null || currentSize === undefined) {
      const pagination = await avm.arc89GetMetadataPagination({ assetId: args.metadata.assetId })
      currentSize = pagination.metadataSize
    }

    if (args.metadata.body.size <= currentSize) {
      return await this.buildReplaceSmallerOrEqual({
        assetManager: args.assetManager,
        metadata: args.metadata,
        options: opt,
        currentSize,
      })
    }

    return await this.buildReplaceLarger({ assetManager: args.assetManager, metadata: args.metadata, options: opt })
  }

  private async buildReplaceSmallerOrEqual(args: {
    assetManager: TransactionSignerAccount
    metadata: AssetMetadata
    options: WriteOptions
    currentSize: number
  }): Promise<AsaMetadataRegistryComposer<unknown[]>> {
    const { metadata, options } = args
    const params = await this.getParams()
    metadata.body.validateSize(params)
    const chunks = metadata.body.chunkedPayload(params)
    // The whole existing box is touched (resize), size the I/O budget on it.
    const ioExtra = boxIoExtraResources(params.headerSize + args.currentSize, chunks.length - 1)

    const build = async (feePool: number) => {
      const composer = this.newGroup()
      composer.arc89ReplaceMetadata({
        args: {
          assetId: metadata.assetId,
          metadataSize: metadata.body.size,
          payload: chunks[0]!,
        },
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
        staticFee: microAlgo(feePool),
      })

      appendExtraPayload(composer, {
        assetId: metadata.assetId,
        chunks,
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
      })

      appendExtraResources(composer, {
        count: ioExtra + options.extraResources,
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
      })
      return composer
    }

    return await this.sized(build, options)
  }

  private async buildReplaceLarger(args: {
    assetManager: TransactionSignerAccount
    metadata: AssetMetadata
    options: WriteOptions
  }): Promise<AsaMetadataRegistryComposer<unknown[]>> {
    const { metadata, options } = args
    const params = await this.getParams()
    metadata.body.validateSize(params)
    const chunks = metadata.body.chunkedPayload(params)
    const ioExtra = boxIoExtraResources(params.headerSize + metadata.body.size, chunks.length - 1)

    const payAmount = await this.mbrDeltaAmount(metadata)

    const build = async (feePool: number) => {
      const mbrPayment = await this.mbrDeltaPayment(args.assetManager, payAmount)
      const composer = this.newGroup()
      composer.arc89ReplaceMetadataLarger({
        args: {
          assetId: metadata.assetId,
          metadataSize: metadata.body.size,
          payload: chunks[0]!,
          mbrDeltaPayment: mbrPayment,
        },
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
        staticFee: microAlgo(feePool),
      })

      appendExtraPayload(composer, {
        assetId: metadata.assetId,
        chunks,
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
      })

      appendExtraResources(composer, {
        count: ioExtra + options.extraResources,
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
      })
      return composer
    }

    return await this.sized(build, options)
  }

  /**
   * Build a group that replaces a slice of the on-chain metadata.
   *
   * If `payload` exceeds the registry's replace payload limit, this builds multiple
   * `arc89ReplaceMetadataSlice` calls in one group, adjusting the offset for each chunk.
   *
   * @returns The generated client's composer, so callers can `.simulate()` or `.send()`.
   */
  async buildReplaceMetadataSliceGroup(args: {
    assetManager: TransactionSignerAccount
    assetId: bigint | number
    offset: number
    payload: Uint8Array | ArrayBuffer | number[]
    options?: WriteOptions
  }): Promise<AsaMetadataRegistryComposer<unknown[]>> {
    if (!Number.isInteger(args.offset)) throw new TypeError('offset must be an integer')
    const opt = resolveOptions(args.options)
    const params = await this.getParams()
    const payloadBytes = toBytes(args.payload, 'payload')

    const chunks = chunksForSlice(payloadBytes, params.replacePayloadMaxSize)
    const ioExtra = Math.max(0, (await this.boxExtraResources(args.assetId)) - (chunks.length - 1))

    const build = async (feePool: number) => {
      const composer = this.newGroup()

      // First call pays pooled fees.
      composer.arc89ReplaceMetadataSlice({
        args: { assetId: args.assetId, offset: args.offset, payload: chunks[0]! },
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
        staticFee: microAlgo(feePool),
      })

      // Subsequent calls have 0 fee.
      for (let i = 1; i < chunks.length; i++) {
        composer.arc89ReplaceMetadataSlice({
          args: {
            assetId: args.assetId,
            offset: args.offset + i * params.replacePayloadMaxSize,
            payload: chunks[i]!,
          },
          sender: args.assetManager.addr,
          signer: args.assetManager.signer,
          staticFee: microAlgo(0),
        })
      }

      appendExtraResources(composer, {
        count: ioExtra + opt.extraResources,
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
      })
      return composer
    }

    return await this.sized(build, opt)
  }

  /** Build (but do not send) an ARC-89 delete metadata group. */
  async buildDeleteMetadataGroup(args: {
    assetManager: TransactionSignerAccount
    assetId: bigint | number
    options?: WriteOptions
  }): Promise<AsaMetadataRegistryComposer<unknown[]>> {
    const opt = resolveOptions(args.options)
    const ioExtra = await this.boxExtraResources(args.assetId)

    const build = async (feePool: number) => {
      const composer = this.newGroup()
      composer.arc89DeleteMetadata({
        args: { assetId: args.assetId },
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
        staticFee: microAlgo(feePool),
      })
      appendExtraResources(composer, {
        count: ioExtra + opt.extraResources,
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
      })
      return composer
    }

    return await this.sized(build, opt)
  }

  // ------------------------------------------------------------------
  // High-level send helpers
  // ------------------------------------------------------------------

  /**
   * Send or simulate a transaction group.
   * If `simulate` is provided, simulate instead of sending.
   */
  static async sendGroup(args: {
    composer: AsaMetadataRegistryComposer<unknown[]>
    sendParams?: SendParams | null
    options?: WriteOptions | null
    simulate?: SimulateOptions | null
  }): Promise<AsaMetadataRegistryComposerResults<unknown[]>> {
    if (args.simulate) {
      return await args.composer.simulate(args.simulate)
    }

    const sendParams = args.sendParams ?? createSendParams(args.options ?? writeOptionsDefault)
    return await args.composer.send(sendParams)
  }

  async createMetadata(args: {
    assetManager: TransactionSignerAccount
    metadata: AssetMetadata
    options?: WriteOptions
    sendParams?: SendParams | null
    validateArc3?: boolean
    verifyAm?: boolean
  }): Promise<MbrDelta> {
    let asaParams: AssetInformation | undefined
    if (args.validateArc3 ?? true) {
      asaParams = await validateArc3Decimals(this.client, args.metadata, args.metadata.isArc20SmartAsa)
    }
    if (args.verifyAm ?? true) {
      verifyAsaAm(asaParams ?? (await getAsaParams(this.client, args.metadata.assetId)), args.metadata)
    }

    const composer = await this.buildCreateMetadataGroup({
      assetManager: args.assetManager,
      metadata: args.metadata,
      options: args.options,
    })
    const result = await AsaMetadataRegistryWrite.sendGroup({
      composer: composer,
      sendParams: args.sendParams,
      options: args.options,
    })

    const [ret] = returnValues(result)
    return parseMbrDelta(ret)
  }

  async replaceMetadata(args: {
    assetManager: TransactionSignerAccount
    metadata: AssetMetadata
    options?: WriteOptions
    sendParams?: SendParams | null
    assumeCurrentSize?: number | null
    validateArc3?: boolean
  }): Promise<MbrDelta> {
    if (args.validateArc3 ?? true) {
      // The Flags of the record stay: the new body must still honour them
      const box = await parseMetadataBox(this.client, args.metadata.assetId)
      await validateArc3Decimals(this.client, args.metadata, box?.header.flags.reversible.arc20 ?? false)
      if (box !== null) {
        const bodyJson = args.metadata.body.json
        validateFlagProperties(bodyJson, box.header.flags)
        if (box.header.flags.irreversible.arc3) validateArc3Schema(bodyJson)
      }
    }

    const composer = await this.buildReplaceMetadataGroup({
      assetManager: args.assetManager,
      metadata: args.metadata,
      options: args.options,
      assumeCurrentSize: args.assumeCurrentSize,
    })
    const result = await AsaMetadataRegistryWrite.sendGroup({
      composer: composer,
      sendParams: args.sendParams,
      options: args.options,
    })
    const [ret] = returnValues(result)
    return parseMbrDelta(ret)
  }

  /**
   * Replace a slice of the on-chain metadata.
   *
   * With `validate` (default), the complete post-replacement Metadata is validated client side,
   * as ARC-89 requires: it must decode to a JSON object, keep the `properties` of the ARC-20/ARC-62
   * flags of the record, and match the ARC-3 schema if flagged.
   *
   * @throws {TypeError} If `offset` is not an integer.
   * @throws {MetadataNotFoundError} If the Asset has no metadata (with `validate`).
   * @throws {InvalidSliceError} If the slice exceeds the Metadata size (with `validate`).
   */
  async replaceMetadataSlice(args: {
    assetManager: TransactionSignerAccount
    assetId: bigint | number
    offset: number
    payload: Uint8Array | ArrayBuffer | number[]
    options?: WriteOptions
    sendParams?: SendParams | null
    validate?: boolean
  }): Promise<void> {
    if (!Number.isInteger(args.offset)) throw new TypeError('offset must be an integer')
    if (args.validate ?? true) {
      // ARC-89: clients MUST validate the complete post-replacement Metadata.
      const box = await parseMetadataBox(this.client, args.assetId)
      if (box === null) throw new MetadataNotFoundError(`No metadata box for asset ${args.assetId}`)
      const payload = toBytes(args.payload, 'payload')
      const body = box.body.rawBytes
      if (args.offset < 0 || args.offset + payload.length > body.length) {
        throw new InvalidSliceError('Slice exceeds the Metadata size')
      }
      const newBody = concatBytes([body.slice(0, args.offset), payload, body.slice(args.offset + payload.length)])
      const obj = decodeMetadataJson(newBody)
      validateFlagProperties(obj, box.header.flags)
      if (box.header.flags.irreversible.arc3) validateArc3Schema(obj)
    }

    const composer = await this.buildReplaceMetadataSliceGroup({
      assetManager: args.assetManager,
      assetId: args.assetId,
      offset: args.offset,
      payload: args.payload,
      options: args.options,
    })
    await AsaMetadataRegistryWrite.sendGroup({
      composer: composer,
      sendParams: args.sendParams,
      options: args.options,
    })
  }

  async deleteMetadata(args: {
    assetManager: TransactionSignerAccount
    assetId: bigint | number
    options?: WriteOptions
    sendParams?: SendParams | null
  }): Promise<MbrDelta> {
    const composer = await this.buildDeleteMetadataGroup({
      assetManager: args.assetManager,
      assetId: args.assetId,
      options: args.options,
    })
    const result = await AsaMetadataRegistryWrite.sendGroup({
      composer: composer,
      sendParams: args.sendParams,
      options: args.options,
    })
    const [ret] = returnValues(result)
    return parseMbrDelta(ret)
  }

  // ------------------------------------------------------------------
  // Flag & migration
  // ------------------------------------------------------------------

  async setReversibleFlag(args: {
    assetManager: TransactionSignerAccount
    assetId: bigint | number
    flagIndex: number
    value: boolean
    options?: WriteOptions
    sendParams?: SendParams | null
  }): Promise<void> {
    if (!(flagConsts.REV_FLG_ARC20 <= args.flagIndex && args.flagIndex <= flagConsts.REV_FLG_RESERVED_7)) {
      throw new InvalidFlagIndexError(`Invalid reversible flag index: ${args.flagIndex}, must be in [0, 7]`)
    }

    if (args.value && args.flagIndex in ARC3_PROPERTIES_FLAG_TO_KEY) {
      const box = await parseMetadataBox(this.client, args.assetId)
      if (box !== null) {
        validateArc3Properties(box.body.json, ARC3_PROPERTIES_FLAG_TO_KEY[args.flagIndex]!)
      }
    }

    const opt = resolveOptions(args.options)
    const ioExtra = await this.boxExtraResources(args.assetId)

    const build = async (feePool: number) => {
      const composer = this.newGroup()
      composer.arc89SetReversibleFlag({
        args: { assetId: args.assetId, flag: args.flagIndex, value: args.value },
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
        staticFee: microAlgo(feePool),
      })
      appendExtraResources(composer, {
        count: ioExtra + opt.extraResources,
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
      })
      return composer
    }
    const composer = await this.sized(build, opt)

    const sendParams = args.sendParams ?? createSendParams(opt)
    await composer.send(sendParams)
  }

  async setIrreversibleFlag(args: {
    assetManager: TransactionSignerAccount
    assetId: bigint | number
    flagIndex: number
    options?: WriteOptions
    sendParams?: SendParams | null
  }): Promise<void> {
    if (!(flagConsts.IRR_FLG_ARC54 <= args.flagIndex && args.flagIndex <= flagConsts.IRR_FLG_RESERVED_6)) {
      throw new InvalidFlagIndexError(
        `Invalid irreversible flag index: ${args.flagIndex}, must be in [2, 6]. Flags 0, 1 are creation only. Flag 7 is reserved to set_immutable.`,
      )
    }
    const opt = resolveOptions(args.options)
    const ioExtra = await this.boxExtraResources(args.assetId)

    const build = async (feePool: number) => {
      const composer = this.newGroup()
      composer.arc89SetIrreversibleFlag({
        args: { assetId: args.assetId, flag: args.flagIndex },
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
        staticFee: microAlgo(feePool),
      })
      appendExtraResources(composer, {
        count: ioExtra + opt.extraResources,
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
      })
      return composer
    }
    const composer = await this.sized(build, opt)

    const sendParams = args.sendParams ?? createSendParams(opt)
    await composer.send(sendParams)
  }

  async setImmutable(args: {
    assetManager: TransactionSignerAccount
    assetId: bigint | number
    options?: WriteOptions
    sendParams?: SendParams | null
  }): Promise<void> {
    const opt = resolveOptions(args.options)
    const ioExtra = await this.boxExtraResources(args.assetId)

    const build = async (feePool: number) => {
      const composer = this.newGroup()
      composer.arc89SetImmutable({
        args: { assetId: args.assetId },
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
        staticFee: microAlgo(feePool),
      })
      appendExtraResources(composer, {
        count: ioExtra + opt.extraResources,
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
      })
      return composer
    }
    const composer = await this.sized(build, opt)
    const sendParams = args.sendParams ?? createSendParams(opt)
    await composer.send(sendParams)
  }

  async migrateMetadata(args: {
    assetManager: TransactionSignerAccount
    assetId: bigint | number
    newRegistryId: bigint | number
    options?: WriteOptions
    sendParams?: SendParams | null
  }): Promise<void> {
    const opt = resolveOptions(args.options)
    const ioExtra = await this.boxExtraResources(args.assetId)

    const build = async (feePool: number) => {
      const composer = this.newGroup()
      composer.arc89MigrateMetadata({
        args: { assetId: args.assetId, newRegistryId: args.newRegistryId },
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
        staticFee: microAlgo(feePool),
      })
      appendExtraResources(composer, {
        count: ioExtra + opt.extraResources,
        sender: args.assetManager.addr,
        signer: args.assetManager.signer,
      })
      return composer
    }
    const composer = await this.sized(build, opt)
    const sendParams = args.sendParams ?? createSendParams(opt)
    await composer.send(sendParams)
  }
}
