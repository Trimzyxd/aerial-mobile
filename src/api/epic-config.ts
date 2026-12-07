export const FORTNITE_USER_AGENT = 'Fortnite/++Fortnite+Release-44.00-CL-61084164-Windows'

export const FORTNITE_MCP_PRIMARY = 'https://fortnite-public-service-prod11.ol.epicgames.com'
export const FORTNITE_MCP_FALLBACK = 'https://fngw-mcp-gc-livefn.ol.epicgames.com'

// Remember whichever MCP host won most recently to keep subsequent calls sub-second
let preferredMcpHost = FORTNITE_MCP_PRIMARY

function makeTimeoutError(timeoutMs: number): Error {
  const err: any = new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`)
  err.name = 'AbortError'
  return err
}

function isIdempotentMethod(method?: string): boolean {
  const m = String(method || 'GET').toUpperCase()
  return m === 'GET' || m === 'HEAD'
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
 * Hedged request runner: fires attempt #1 immediately; if it hasn't responded
 * within `staggerMs` (e.g. ISP dropped SYN), launches attempt #2 in parallel and
 * returns whichever settles with a non-5xx HTTP response first, aborting the loser.
 */
async function raceHedgedUrls(
  urls: string[],
  init: RequestInit,
  staggerMs: number,
  timeoutMs: number
): Promise<{ res: Response; url: string }> {
  return new Promise((resolve, reject) => {
    const controllers: Array<AbortController | null> = []
    const timers: Array<ReturnType<typeof setTimeout>> = []
    let settled = false
    let completedCount = 0
    let launchedCount = 0
    let lastErr: any = null
    let lastFallbackRes: { res: Response; url: string } | null = null

    const cleanup = (winnerIdx?: number) => {
      for (const t of timers) clearTimeout(t)
      timers.length = 0
      controllers.forEach((c, idx) => {
        if (idx !== winnerIdx) {
          try {
            c?.abort()
          } catch {
            // ignore
          }
        }
      })
    }

    const finishWithError = () => {
      if (settled) return
      if (completedCount >= urls.length) {
        settled = true
        cleanup()
        if (lastFallbackRes) {
          resolve(lastFallbackRes)
        } else {
          reject(lastErr || makeTimeoutError(timeoutMs))
        }
      }
    }

    const launch = (idx: number) => {
      if (settled || idx >= urls.length || idx < launchedCount) return
      launchedCount = idx + 1
      const url = urls[idx]
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
      controllers[idx] = controller

      const attemptTimer = setTimeout(() => {
        try {
          controller?.abort()
        } catch {
          // ignore
        }
      }, timeoutMs)
      timers.push(attemptTimer)

      // Schedule next hedged attempt if this one is still pending after staggerMs
      if (idx + 1 < urls.length) {
        const hedgeTimer = setTimeout(() => {
          launch(idx + 1)
        }, staggerMs)
        timers.push(hedgeTimer)
      }

      const reqInit: RequestInit = controller ? { ...init, signal: controller.signal } : init
      fetch(url, reqInit)
        .then((res) => {
          clearTimeout(attemptTimer)
          if (settled) return
          if (res.status < 500) {
            settled = true
            cleanup(idx)
            resolve({ res, url })
            return
          }
          lastFallbackRes = { res, url }
          completedCount++
          if (idx + 1 < urls.length) launch(idx + 1)
          finishWithError()
        })
        .catch((err) => {
          clearTimeout(attemptTimer)
          if (settled) return
          lastErr = err
          completedCount++
          if (idx + 1 < urls.length) launch(idx + 1)
          finishWithError()
        })
    }

    launch(0)
  })
}

/**
 * Fetches with fast recovery on dropped TCP connections, timeouts, or 5xx.
 * - GET/HEAD: uses hedged stagger retry (launches backup at 2.8s if stalled) so dropped SYNs recover fast.
 * - POST/DELETE/PUT: uses sequential retry to avoid ever duplicating mutations.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  options?: { timeoutMs?: number; retryTimeoutMs?: number; retries?: number; staggerMs?: number }
): Promise<Response> {
  const timeoutMs = options?.timeoutMs ?? 8000
  const retryTimeoutMs = options?.retryTimeoutMs ?? 9000
  const retries = options?.retries ?? 1

  if (retries > 0 && isIdempotentMethod(init.method)) {
    const urls = Array.from({ length: retries + 1 }, () => url)
    const { res } = await raceHedgedUrls(urls, init, options?.staggerMs ?? 2800, Math.max(timeoutMs, retryTimeoutMs))
    return res
  }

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

function isReadOnlyMcpPath(path: string, method?: string): boolean {
  if (isIdempotentMethod(method)) return true
  return path.includes('/client/QueryProfile') || path.includes('/client/ClientQuestLogin')
}

/**
 * Calls Fortnite MCP/Storefront/World endpoints using sticky active host
 * (prod11 <-> fngw). Read-only calls (GET, QueryProfile) hedge to the
 * backup host after 2.5s so a dropped SYN never stalls for 8-15 seconds.
 * Mutations (Purchase, Gift, Reroll) fail over sequentially to prevent duplicates.
 */
export async function fetchFortniteMcp(
  path: string,
  init: RequestInit = {},
  timeoutMs = 8000
): Promise<Response> {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  const primary = preferredMcpHost
  const secondary = primary === FORTNITE_MCP_PRIMARY ? FORTNITE_MCP_FALLBACK : FORTNITE_MCP_PRIMARY

  if (isReadOnlyMcpPath(normalizedPath, init.method)) {
    const urls = [`${primary}${normalizedPath}`, `${secondary}${normalizedPath}`]
    const { res, url } = await raceHedgedUrls(urls, init, 2500, Math.max(timeoutMs, 9000))
    preferredMcpHost = url.startsWith(FORTNITE_MCP_PRIMARY) ? FORTNITE_MCP_PRIMARY : FORTNITE_MCP_FALLBACK
    return res
  }

  const hosts = [primary, secondary]
  let lastErr: any = null
  let lastRes: Response | null = null

  for (let i = 0; i < hosts.length; i++) {
    const host = hosts[i]
    try {
      const res = await fetchWithTimeout(`${host}${normalizedPath}`, init, timeoutMs)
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
