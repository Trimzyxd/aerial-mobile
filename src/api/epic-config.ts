export const FORTNITE_USER_AGENT = 'Fortnite/++Fortnite+Release-44.00-CL-61084164-Windows'

export const FORTNITE_MCP_PRIMARY = 'https://fngw-mcp-gc-livefn.ol.epicgames.com'
export const FORTNITE_MCP_FALLBACK = 'https://fortnite-public-service-prod11.ol.epicgames.com'

export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 20000
): Promise<Response> {
  if (typeof AbortController === 'undefined') {
    return fetch(url, init)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Calls Fortnite MCP/Storefront/World endpoints on primary host,
 * automatically failing over to prod11 on network error, timeout, or 5xx.
 */
export async function fetchFortniteMcp(
  path: string,
  init: RequestInit = {},
  timeoutMs = 18000
): Promise<Response> {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  try {
    const res = await fetchWithTimeout(`${FORTNITE_MCP_PRIMARY}${normalizedPath}`, init, timeoutMs)
    if (res.status < 500) {
      return res
    }
    try {
      return await fetchWithTimeout(`${FORTNITE_MCP_FALLBACK}${normalizedPath}`, init, timeoutMs)
    } catch {
      return res
    }
  } catch (primaryErr) {
    return fetchWithTimeout(`${FORTNITE_MCP_FALLBACK}${normalizedPath}`, init, timeoutMs)
  }
}
