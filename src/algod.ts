/**
 * Algod helpers (ARC-89 box reads).
 *
 * Ported from `asa_metadata_registry/algod.py`.
 * Uses the minimal algosdk Algod client subset for box reads, ASA params and network identity.
 */

import type { Algodv2, modelsv2 } from 'algosdk'
import { Arc90Uri, assetIdToBoxName, b64Encode, completePartialAssetUrl } from './codec.js'
import { isNotFoundError } from './internal/http.js'
import { toBigInt } from './internal/numbers.js'
import { AsaNotFoundError, BoxNotFoundError, InvalidArc90UriError } from './errors.js'
import { AssetMetadataBox, AssetMetadataRecord, RegistryParameters, getDefaultRegistryParams } from './models.js'

/** The algosdk `Algodv2` methods required by {@link AlgodBoxReader}. */
export type AlgodClientSubset = Pick<Algodv2, 'getApplicationBoxByName' | 'getAssetByID' | 'getTransactionParams'>

/**
 * Read ARC-89 metadata by directly reading the registry application box via Algod.
 *
 * This avoids transactions entirely and is usually the fastest read path.
 *
 * Required Algod methods:
 * - `getApplicationBoxByName` (box reads)
 * - `getAssetByID` (ASA existence and params)
 * - `getTransactionParams` (network genesis hash)
 */
export class AlgodBoxReader {
  public readonly algod: AlgodClientSubset

  private genesisHashB64: string | null = null

  constructor(algod: AlgodClientSubset) {
    this.algod = algod
  }

  /**
   * Fetch a raw box value.
   * @throws {BoxNotFoundError} If the box does not exist.
   */
  async getBoxValue(args: { appId: bigint | number; boxName: Uint8Array }): Promise<Uint8Array> {
    const appId = toBigInt(args.appId)

    try {
      const box = await this.algod.getApplicationBoxByName(appId, args.boxName).do()
      return box.value
    } catch (e) {
      if (isNotFoundError(e)) throw new BoxNotFoundError('Box not found', { cause: e })
      throw e
    }
  }

  /**
   * Return the parsed metadata box, or null if the box doesn't exist.
   */
  async tryGetMetadataBox(args: {
    appId: bigint | number
    assetId: bigint | number
    params?: RegistryParameters
  }): Promise<AssetMetadataBox | null> {
    let value: Uint8Array
    try {
      value = await this.getBoxValue({ appId: args.appId, boxName: assetIdToBoxName(args.assetId) })
    } catch (e) {
      if (e instanceof BoxNotFoundError) return null
      throw e
    }

    const p = args.params ?? getDefaultRegistryParams()
    return AssetMetadataBox.parse({
      assetId: args.assetId,
      value,
      headerSize: p.headerSize,
      maxMetadataSize: p.maxMetadataSize,
    })
  }

  /**
   * Return the parsed metadata box, or throw if missing.
   * @throws {BoxNotFoundError} If the box does not exist.
   */
  async getMetadataBox(args: {
    appId: bigint | number
    assetId: bigint | number
    params?: RegistryParameters
  }): Promise<AssetMetadataBox> {
    const box = await this.tryGetMetadataBox(args)
    if (!box) throw new BoxNotFoundError('Metadata box not found')
    return box
  }

  /**
   * Retrieve the ARC-89 asset metadata box and return it as an AssetMetadataRecord.
   * @param args - { appId, assetId, params }.
   * @returns An AssetMetadataRecord containing the parsed header and body of the asset's metadata box.
   * @throws {BoxNotFoundError} If the box does not exist.
   */
  async getAssetMetadataRecord(args: {
    appId: bigint | number
    assetId: bigint | number
    params?: RegistryParameters
  }): Promise<AssetMetadataRecord> {
    const box = await this.getMetadataBox(args)
    return new AssetMetadataRecord({
      appId: args.appId,
      assetId: args.assetId,
      header: box.header,
      body: box.body,
    })
  }

  // ---------------------------------------------------------------------
  // ASA lookups (optional)
  // ---------------------------------------------------------------------

  /** Genesis hash (base64) of the connected network, or null if unavailable. */
  async getGenesisHashB64(): Promise<string | null> {
    if (this.genesisHashB64 === null) {
      const gh = (await this.algod.getTransactionParams().do()).genesisHash
      this.genesisHashB64 = gh instanceof Uint8Array && gh.length > 0 ? b64Encode(gh) : null
    }
    return this.genesisHashB64
  }

  /**
   * Fetch ASA info from Algod.
   * @throws {AsaNotFoundError} If the ASA does not exist.
   */
  async getAssetInfo(assetId: bigint | number): Promise<modelsv2.Asset> {
    const id = toBigInt(assetId)

    try {
      return await this.algod.getAssetByID(id).do()
    } catch (e) {
      if (isNotFoundError(e)) throw new AsaNotFoundError(`ASA ${id} not found`, { cause: e })
      throw e
    }
  }

  /**
   * Return the ASA's URL as a string, or null if missing.
   * @param assetId - The ASA ID whose URL field should be retrieved.
   * @returns The URL string from `info.params.url`, or null if missing.
   * @throws {AsaNotFoundError} If the ASA does not exist.
   */
  async getAssetUrl(assetId: bigint | number): Promise<string | null> {
    const info = await this.getAssetInfo(assetId)
    const url = info?.params?.url ?? null
    return url == null ? null : String(url)
  }

  /**
   * Resolve an ARC-89 Asset Metadata URI from the ASA's URL.
   * @param args - { assetId }.
   * @returns Parsed ARC-90 URI.
   * @throws {InvalidArc90UriError} If the ASA has no URL or if the URL is not an ARC-89-compatible ARC-90 partial URI.
   */
  async resolveMetadataUriFromAsset(args: { assetId: bigint | number }): Promise<Arc90Uri> {
    const url = await this.getAssetUrl(args.assetId)
    if (!url) {
      throw new InvalidArc90UriError('ASA has no url field; cannot resolve ARC-89 metadata URI')
    }

    try {
      const full = completePartialAssetUrl(url, args.assetId)
      return Arc90Uri.parse(full)
    } catch (e) {
      throw new InvalidArc90UriError('Failed to resolve ARC-89 URI from ASA url', { cause: e })
    }
  }
}
