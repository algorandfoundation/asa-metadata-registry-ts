/**
 * Strict JSON helpers that complement `JSON.parse` / `JSON.stringify` where Python's `json`
 * module (as configured by the Python SDK) is stricter: duplicate object names, lone UTF-16
 * surrogates and numbers that are non-finite or out of the double range are rejected, integer
 * literals are read exactly, and decoded number literals are written back verbatim.
 */

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
// `-0` is not an integer literal: Python decodes it as `float`, since a JSON Uint64 has no sign
const INTEGER_LITERAL_RE = /^(0|-?[1-9][0-9]*)$/

/** True if the string contains an unpaired UTF-16 surrogate (only possible via `\uXXXX` escapes). */
export const hasLoneSurrogate = (s: string): boolean => LONE_SURROGATE_RE.test(s)

export interface JsonTextScan {
  /** First duplicated object name found, if any. */
  duplicateName: string | undefined
  /** Whether any string (object name or value) contains a lone surrogate. */
  loneSurrogate: boolean
  /** Raw (untrimmed of inner whitespace) source text of each top-level object member value. */
  topLevelMembers: Map<string, string>
  /** Source text of the number literals of the top-level object or array, by member name or index. */
  numbers: NumberSources
}

/** Source text of the number literals of an object or array, nested as the document is. */
export type NumberSources = Map<string, string | NumberSources>

interface Frame {
  names: Set<string> | null
  memberName?: string
  valueStart?: number
  /** Name or index of the member being scanned. */
  key: string
  numbers: NumberSources
}

const NUMBER_START_RE = /[-0-9]/
const NUMBER_RE = /-?[0-9]+(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?/y

/**
 * Scan a JSON text that `JSON.parse` already accepted.
 *
 * The scan is iterative, so arbitrarily nested documents cannot overflow the call stack.
 */
export const scanJsonText = (text: string): JsonTextScan => {
  const stack: Frame[] = []
  const topLevelMembers = new Map<string, string>()
  let numbers: NumberSources = new Map()
  let duplicateName: string | undefined
  let loneSurrogate = false
  // Last structural token: '{', '[', ',', ':' or 'v' (end of a value)
  let prev = ''

  const open = (names: Set<string> | null) => {
    const frame: Frame = { names, key: '0', numbers: new Map() }
    const parent = stack[stack.length - 1]
    if (parent === undefined) numbers = frame.numbers
    else parent.numbers.set(parent.key, frame.numbers)
    stack.push(frame)
  }

  const closeTopLevelMember = (end: number) => {
    const frame = stack[0]
    if (stack.length !== 1 || !frame?.names) return
    if (frame.memberName !== undefined && frame.valueStart !== undefined) {
      topLevelMembers.set(frame.memberName, text.slice(frame.valueStart, end).trim())
    }
    frame.memberName = undefined
    frame.valueStart = undefined
  }

  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      const value = JSON.parse(text.slice(i, j + 1)) as string
      if (!loneSurrogate && hasLoneSurrogate(value)) loneSurrogate = true
      const top = stack[stack.length - 1]
      if (top?.names && (prev === '{' || prev === ',')) {
        if (top.names.has(value)) duplicateName ??= value
        top.names.add(value)
        top.key = value
        if (stack.length === 1) top.memberName = value
      }
      prev = 'v'
      i = j + 1
      continue
    }
    if (NUMBER_START_RE.test(c!)) {
      NUMBER_RE.lastIndex = i
      const source = NUMBER_RE.exec(text)![0]
      const top = stack[stack.length - 1]
      top?.numbers.set(top.key, source)
      prev = 'v'
      i += source.length
      continue
    }
    switch (c) {
      case '{':
        open(new Set())
        prev = '{'
        break
      case '[':
        open(null)
        prev = '['
        break
      case '}':
      case ']':
        if (c === '}') closeTopLevelMember(i)
        stack.pop()
        prev = 'v'
        break
      case ',': {
        closeTopLevelMember(i)
        const top = stack[stack.length - 1]
        if (top?.names === null) top.key = String(Number(top.key) + 1)
        prev = ','
        break
      }
      case ':':
        if (stack.length === 1 && stack[0]?.names) stack[0].valueStart = i + 1
        prev = ':'
        break
      case ' ':
      case '\t':
      case '\n':
      case '\r':
        break
      default:
        prev = 'v'
    }
    i++
  }

  return { duplicateName, loneSurrogate, topLevelMembers, numbers }
}

/** Raw source text and value of the number members decoded by `parseJsonStrict`, and their getter if accessors. */
const numberLiterals = new WeakMap<object, Map<string, { source: string; value: number; get?: () => number }>>()

/** `JSON` with `JSON.rawJSON` (source text access, Node >= 21). */
interface JsonWithRawJson {
  rawJSON(text: string): unknown
}

const literalMatters = (source: string, value: number): boolean =>
  JSON.stringify(value) !== source ||
  integerLiteralValue(source) !== (Number.isSafeInteger(value) ? BigInt(value) : undefined)

const trackNumberLiteral = (holder: object, key: string, source: string, value: number): void => {
  let get: (() => number) | undefined
  if (Number.isSafeInteger(value) || integerLiteralValue(source) === undefined) {
    get = () => value
    Object.defineProperty(holder, key, {
      get,
      set(this: object, v: unknown) {
        Object.defineProperty(this, key, { value: v, writable: true, enumerable: true, configurable: true })
      },
      enumerable: true,
      configurable: true,
    })
  }
  let literals = numberLiterals.get(holder)
  if (literals === undefined) {
    literals = new Map()
    numberLiterals.set(holder, literals)
  }
  literals.set(key, { source, value, get })
}

const decodedLiteral = (holder: object, key: string, value: number): string | undefined => {
  const literal = numberLiterals.get(holder)?.get(key)
  if (literal === undefined) return undefined
  const unchanged =
    literal.get === undefined
      ? literal.value === value
      : Object.getOwnPropertyDescriptor(holder, key)?.get === literal.get
  return unchanged ? literal.source : undefined
}

/**
 * Parse a JSON text rejecting duplicate object names (RFC 8259 interoperability) and numbers out
 * of the double range.
 *
 * The source text of number literals is recorded, so {@link jsonIntegerMember} can tell integer
 * literals from numbers with a fraction or exponent, and {@link stringifyJsonStrict} can write
 * unchanged numbers back verbatim. Members written as `-0` or with a fraction or exponent that JS
 * writes differently (e.g. `1.0`, `1e3`) become accessors whose text is dropped when a value is
 * assigned to them (even an equal one); integers beyond 2^53, which JS numbers cannot hold
 * exactly, keep their text while their value is unchanged.
 *
 * @throws {SyntaxError} If the text is not valid JSON, has duplicate object names or a number out
 * of the double range.
 * @returns The parsed value and the scan of the source text.
 */
export const parseJsonStrict = (text: string): { value: unknown; scan: JsonTextScan } => {
  const value: unknown = JSON.parse(text)
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new SyntaxError(`JSON number '${text.trim()}' is out of range`)
  }
  // The source texts come from the scan, not from the engine (`JSON.parse` source text access)
  const scan = scanJsonText(text)
  // First: with duplicate names, the scanned sources would not match the parsed members
  if (scan.duplicateName !== undefined) {
    throw new SyntaxError('Duplicate JSON object names are not allowed')
  }
  const literals: [holder: object, key: string, source: string, value: number][] = []
  const pending: [holder: object, numbers: NumberSources][] =
    typeof value === 'object' && value !== null ? [[value, scan.numbers]] : []
  for (let frame = pending.pop(); frame !== undefined; frame = pending.pop()) {
    const [holder, numbers] = frame
    for (const [key, source] of numbers) {
      const v = (holder as Record<string, unknown>)[key]
      if (typeof source !== 'string') pending.push([v as object, source])
      else if (!Number.isFinite(v)) throw new SyntaxError(`JSON number '${source}' is out of range`)
      else if (literalMatters(source, v as number)) literals.push([holder, key, source, v as number])
    }
  }
  for (const [holder, key, source, v] of literals) trackNumberLiteral(holder, key, source, v)
  return { value, scan }
}

const NON_FINITE_LITERAL_OR_STRING_RE = /"(?:[^"\\]|\\.)*"?|-?Infinity|NaN/g

/**
 * `JSON.parse` that, like Python's default `json.loads`, also accepts the `NaN`, `Infinity` and
 * `-Infinity` literals (decoded as `null`: callers only inspect the document structure).
 *
 * @throws {SyntaxError} If the text is not valid JSON (with that extension).
 */
export const parseJsonAllowNonFinite = (text: string): unknown =>
  JSON.parse(text.replace(NON_FINITE_LITERAL_OR_STRING_RE, (match) => (match.startsWith('"') ? match : 'null')))

/**
 * Exact integer value of a raw JSON value text, or `undefined` if it is not an integer literal
 * (e.g. `-0` or a number with a fraction or exponent, which Python decodes as `float`).
 */
export const integerLiteralValue = (raw: string): bigint | undefined =>
  INTEGER_LITERAL_RE.test(raw) ? BigInt(raw) : undefined

/**
 * Exact integer value of `holder[key]` with Python's `int` semantics, or `undefined`.
 *
 * Numbers decoded by {@link parseJsonStrict} must be integer literals (exact beyond 2^53;
 * `1.0` / `1e3` are Python floats). Other (JS-built or changed after decoding) numbers must be
 * safe integers. A `bigint` (how integers beyond 2^53 are written) is an integer as is.
 */
export const jsonIntegerMember = (holder: object, key: string): bigint | undefined => {
  const value = (holder as Record<string, unknown>)[key]
  if (typeof value === 'bigint') return value
  if (typeof value !== 'number') return undefined
  const literal = decodedLiteral(holder, key, value)
  if (literal !== undefined) return integerLiteralValue(literal)
  return Number.isSafeInteger(value) ? BigInt(value) : undefined
}

const notSerializable = (value: unknown): string | undefined => {
  if (typeof value === 'function' || typeof value === 'symbol') return typeof value
  if (
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    value instanceof Map ||
    value instanceof Set ||
    value instanceof WeakMap ||
    value instanceof WeakSet
  ) {
    return (value as object).constructor.name
  }
  return undefined
}

/** True if `v` has the internal slot that `valueOf` reads (a brand check that also works across realms). */
const hasPrimitiveSlot = (valueOf: (this: unknown) => unknown, v: object): boolean => {
  try {
    valueOf.call(v)
    return true
  } catch {
    return false
  }
}

/**
 * The primitive `JSON.stringify` writes for a Number, String, Boolean or BigInt wrapper object
 * (SerializeJSONProperty): `ToNumber` / `ToString` for the first two, so their `Symbol.toPrimitive`,
 * `valueOf` and `toString` overrides apply, and the wrapped value for the last two. Other values are
 * returned unchanged.
 */
const unboxLikeJson = (v: unknown): unknown => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return v
  if (hasPrimitiveSlot(Number.prototype.valueOf, v)) return +v // ToNumber
  if (hasPrimitiveSlot(String.prototype.valueOf, v)) return String(v) // ToString
  if (hasPrimitiveSlot(Boolean.prototype.valueOf, v)) return Boolean.prototype.valueOf.call(v)
  if (hasPrimitiveSlot(BigInt.prototype.valueOf, v)) return BigInt.prototype.valueOf.call(v)
  return v
}

/** True for an integer `number` outside the safe range (beyond 2^53 - 1) that `JSON.stringify` writes as plain digits (below 1e21). */
const isInexactIntegerNumber = (v: number): boolean =>
  Number.isInteger(v) && !Number.isSafeInteger(v) && !String(v).includes('e')

/**
 * `JSON.stringify` that fails (like Python's `json.dumps(..., allow_nan=False)` followed by a
 * UTF-8 encode) instead of silently dropping or mangling values: non-finite numbers, lone
 * surrogates, functions, symbols, binary data, maps and sets are rejected. Values with an explicit
 * JSON representation (`toJSON`, e.g. `Date`) are serialized; `undefined` members are omitted.
 * Numbers decoded by {@link parseJsonStrict} are written back verbatim while unchanged.
 *
 * Like Python's `int`, a `bigint` is written as its exact digits. An integer beyond 2^53 held in a
 * `number` (whose digits may not be the intended value) is rejected unless its decoded source text
 * is kept: pass it as a `bigint`.
 *
 * @throws {TypeError} If the value is not JSON-serializable.
 */
export const stringifyJsonStrict = (value: unknown): string | undefined => {
  // Without `JSON.rawJSON`, a raw text is written as a tagged string, untagged in the result
  const json = JSON as Partial<JsonWithRawJson>
  const tag = json.rawJSON === undefined ? `raw:${Math.random().toString(36).slice(2)}:` : undefined
  const raw = (text: string): unknown => (tag === undefined ? json.rawJSON!(text) : tag + text)
  const result = JSON.stringify(value, function (this: unknown, name: string, v: unknown) {
    // JSON.stringify unboxes wrapper objects only after the replacer runs: unbox them here, the same
    // way, so the checks below apply to the value it would write.
    v = unboxLikeJson(v)
    const original = (this as Record<string, unknown>)[name]
    const kind = notSerializable(original)
    if (kind !== undefined) throw new TypeError(`Object of type ${kind} is not JSON serializable`)
    if (hasLoneSurrogate(name)) throw new TypeError('Object names MUST NOT contain lone surrogates')
    if (typeof v === 'number' && !Number.isFinite(v)) {
      throw new TypeError(`Non-finite JSON value ${String(v)} is not allowed by RFC 8259`)
    }
    if (typeof v === 'number') {
      const literal = decodedLiteral(this as object, name, v)
      if (literal !== undefined) return raw(literal)
      if (isInexactIntegerNumber(v)) {
        throw new TypeError(
          `Integer ${String(v)} is outside the safe integer range, so a number may not hold it exactly: use a bigint`,
        )
      }
    }
    if (typeof v === 'bigint') return raw(v.toString())
    if (typeof v === 'string') {
      if (hasLoneSurrogate(v)) throw new TypeError('Strings MUST NOT contain lone surrogates')
      if (tag !== undefined && v.startsWith(tag)) return raw(JSON.stringify(v))
    }
    return v
  })
  if (tag === undefined || result === undefined) return result
  // Match whole string tokens (including escapes), and never replace object keys.
  return result.replace(/"(?:\\.|[^"\\])*"?/g, (token: string, offset: number) => {
    if (result[offset + token.length] === ':') return token
    const text = JSON.parse(token) as string
    return text.startsWith(tag) ? text.slice(tag.length) : token
  })
}
