export const FORTNITE_USER_AGENT = 'Fortnite/++Fortnite+Release-44.00-CL-61084164-Windows'

export const FORTNITE_MCP_PRIMARY = 'https://fortnite-public-service-prod11.ol.epicgames.com'
export const FORTNITE_MCP_FALLBACK = 'https://fngw-mcp-gc-livefn.ol.epicgames.com'

// Remember whichever MCP host succeeded most recently to avoid hanging on a degraded edge
let preferredMcpHost = FORTNITE_MCP_PRIMARY

function makeTimeoutError(timeoutMs: number): Error {
  const err: any = new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`)
  err.name = 'AbortError'
  return err
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 10000
): Promise<Response> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  let timer: ReturnType<typeof setTimeout> | undefined

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        controller?.abort()
      } catch {
        // ignore abort errors
      }
      reject(makeTimeoutError(timeoutMs))
    }, timeoutMs)
  })

  try {
    const reqInit: RequestInit = controller ? { ...init, signal: controller.signal } : init
    return await Promise.race([fetch(url, reqInit), timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Fetches with automatic retry on dropped TCP connections, timeouts, or 5xx.
 * Recovers quickly when an ISP/Cloudflare edge drops an initial SYN packet.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  options?: { timeoutMs?: number; retryTimeoutMs?: number; retries?: number }
): Promise<Response> {
  const timeoutMs = options?.timeoutMs ?? 8000
  const retryTimeoutMs = options?.retryTimeoutMs ?? 10000
  const retries = options?.retries ?? 1

  let lastErr: any = null
  let lastRes: Response | null = null

  for (let attempt = 0; attempt <= retries; attempt++) {
    const ms = attempt === 0 ? timeoutMs : retryTimeoutMs
    try {
      const res = await fetchWithTimeout(url, init, ms)
      if (res.status < 500 || attempt === retries) {
        return res
      }
      lastRes = res
    } catch (err) {
      lastErr = err
      if (attempt === retries) {
        if (lastRes) return lastRes
        throw err
      }
    }
  }

  if (lastRes) return lastRes
  throw lastErr || makeTimeoutError(timeoutMs)
}

/**
 * Reads response text with a JS-side timeout guard (protects against ExpoFetchModule
 * hanging on BODY_COMPLETED if a connection stalls after headers arrive).
 */
export async function readTextWithTimeout(res: Response, timeoutMs = 15000): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      res.text(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(makeTimeoutError(timeoutMs)), timeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function readJsonWithTimeout<T = any>(res: Response, timeoutMs = 12000): Promise<T> {
  const text = await readTextWithTimeout(res, timeoutMs)
  return JSON.parse(text) as T
}

/**
 * Calls Fortnite MCP/Storefront/World endpoints using sticky active host
 * (prod11 <-> fngw) with fast failover on timeout, network error, or 5xx.
 */
export async function fetchFortniteMcp(
  path: string,
  init: RequestInit = {},
  timeoutMs = 8000
): Promise<Response> {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  const primary = preferredMcpHost
  const secondary = primary === FORTNITE_MCP_PRIMARY ? FORTNITE_MCP_FALLBACK : FORTNITE_MCP_PRIMARY
  const hosts = [primary, secondary, primary]

  let lastErr: any = null
  let lastRes: Response | null = null

  for (let i = 0; i < hosts.length; i++) {
    const host = hosts[i]
    const attemptTimeout = i < 2 ? timeoutMs : Math.max(timeoutMs, 10000)
    try {
      const res = await fetchWithTimeout(`${host}${normalizedPath}`, init, attemptTimeout)
      if (res.status < 500) {
        preferredMcpHost = host
        return res
      }
      lastRes = res
    } catch (err) {
      lastErr = err
    }
  }

  if (lastRes) return lastRes
  throw lastErr || makeTimeoutError(timeoutMs)
}
