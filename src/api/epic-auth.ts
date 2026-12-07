import { EpicAccountSession, SavedAccount, VBucksDetail } from '../types'
import { saveSecureItem, getSecureItem, deleteSecureItem } from '../utils/storage'
import {
  FORTNITE_USER_AGENT,
  fetchFortniteMcp,
  fetchWithRetry,
  readJsonWithTimeout
} from './epic-config'

// Verified Active Epic Games OAuth Client Credentials (checked Dec 2026)
// Fortnite Android Game Client — supports authorization_code, exchange_code, AND device_auth
export const ANDROID_CLIENT_ID = '3f69e56c7649492c8cc29f1af08a8a12'
export const ANDROID_AUTH = 'M2Y2OWU1NmM3NjQ5NDkyYzhjYzI5ZjFhZjA4YThhMTI6YjUxZWU5Y2IxMjIzNGY1MGE2OWVmYTY3ZWY1MzgxMmU='

// Fortnite PC Game Client — fallback login (exchanged to Android token for permanent device_auth)
export const FORTNITE_PC_CLIENT_ID = 'ec684b8c687f479fadea3cb2ad83f5c6'
export const FORTNITE_PC_AUTH = 'ZWM2ODRiOGM2ODdmNDc5ZmFkZWEzY2IyYWQ4M2Y1YzY6ZTFmMzFjMjExZjI4NDEzMTg2MjYyZDM3YTEzZmM4NGQ='

// Epic Games Launcher PC Client — secondary fallback
export const PC_LAUNCHER_CLIENT_ID = '34a02cf8f4414e29b15921876da36f9a'
export const PC_LAUNCHER_AUTH = 'MzRhMDJjZjhmNDQxNGUyOWIxNTkyMTg3NmRhMzZmOWE6ZGFhZmJjY2M3Mzc3NDUwMzlkZmZlNTNkOTRmYzc2Y2Y='

const KNOWN_CLIENT_IDS = new Set([
  ANDROID_CLIENT_ID.toLowerCase(),
  FORTNITE_PC_CLIENT_ID.toLowerCase(),
  PC_LAUNCHER_CLIENT_ID.toLowerCase(),
  '3446cd72694c4a4485d81b77adbb2141',
  '3446270ad57743c681c780b184e49e94',
  '98f7e42c2e3a4f86a74eb43fbb41ed39'
])

// Login-first redirect URLs so users sign in on Epic first instead of getting authorizationCode: null
const ANDROID_REDIRECT_TARGET = `https://www.epicgames.com/id/api/redirect?clientId=${ANDROID_CLIENT_ID}&responseType=code`
const PC_REDIRECT_TARGET = `https://www.epicgames.com/id/api/redirect?clientId=${FORTNITE_PC_CLIENT_ID}&responseType=code`

export const EPIC_LOGIN_AUTH_URL = `https://www.epicgames.com/id/login?redirectUrl=${encodeURIComponent(ANDROID_REDIRECT_TARGET)}`
export const EPIC_LOGIN_FALLBACK_URL = `https://www.epicgames.com/id/login?redirectUrl=${encodeURIComponent(PC_REDIRECT_TARGET)}`

const SAVED_ACCOUNTS_KEY = 'aerial_saved_accounts'
const ACTIVE_ACCOUNT_KEY = 'epic_session'

/**
 * Extracts a 32-character hex authorization/exchange code from any user input:
 * - JSON response: '{"redirectUrl":"...","authorizationCode":"..."}'
 * - Full redirect URL: "https://accounts.epicgames.com/fnauth?code=..."
 * - Bare 32-character code: "1234567890abcdef1234567890abcdef"
 */
export function extractCodeFromInput(input: string): string | null {
  if (!input) return null
  const trimmed = input.trim()

  // 1. JSON payload from Epic's /id/api/redirect page (avoid matching "sid" or "clientId")
  if (trimmed.startsWith('{') || trimmed.includes('authorizationCode') || trimmed.includes('exchangeCode')) {
    try {
      const parsed = JSON.parse(trimmed)
      const jsonCode = parsed?.authorizationCode || parsed?.exchangeCode
      if (typeof jsonCode === 'string' && jsonCode.trim().length >= 20) {
        return jsonCode.trim()
      }
    } catch {
      const jsonRegex = /"(?:authorizationCode|exchangeCode)"\s*:\s*"([a-f0-9]{20,64})"/i
      const jm = trimmed.match(jsonRegex)
      if (jm) return jm[1]
    }
  }

  // 2. Query parameter ?code=... or &code=... (explicitly ignores clientId=...)
  const urlMatch = trimmed.match(/[?&](?:code|authorizationCode|exchangeCode)=([a-f0-9]{20,64})/i)
  if (urlMatch && !KNOWN_CLIENT_IDS.has(urlMatch[1].toLowerCase())) {
    return urlMatch[1]
  }

  // 3. Bare 32-character hex code (reject known Epic OAuth clientIds accidentally pasted from login URL)
  const hexMatches = trimmed.match(/[a-f0-9]{32}/gi) || []
  for (const candidate of hexMatches) {
    if (!KNOWN_CLIENT_IDS.has(candidate.toLowerCase())) {
      return candidate
    }
  }

  return null
}

export async function fetchAccountVbucksStatus(
  accessToken: string,
  accountId: string
): Promise<{ ok: boolean; vbucks: VBucksDetail }> {
  const emptyVbucks: VBucksDetail = { total: 0, complimentary: 0, purchased: 0 }
  if (!accessToken || !accountId) {
    return { ok: false, vbucks: emptyVbucks }
  }

  try {
    const res = await fetchFortniteMcp(
      `/fortnite/api/game/v2/profile/${accountId}/client/QueryProfile?profileId=common_core&rvn=-1`,
      {
        method: 'POST',
        headers: {
          Authorization: `bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'User-Agent': FORTNITE_USER_AGENT
        },
        body: JSON.stringify({})
      },
      8000
    )

    if (!res.ok) {
      console.warn(`Failed to query common_core profile for V-Bucks (HTTP ${res.status})`)
      return { ok: false, vbucks: emptyVbucks }
    }

    const data = await readJsonWithTimeout(res)
    const items =
      data?.profileChanges?.find((c: any) => c?.profile)?.profile?.items ||
      data?.profileChanges?.[0]?.profile?.items ||
      {}

    let total = 0
    let complimentary = 0
    let purchased = 0

    for (const item of Object.values<any>(items)) {
      if (item?.templateId?.startsWith('Currency:Mtx')) {
        const qty = item?.quantity || 0
        total += qty
        if (item.templateId.includes('Complimentary')) {
          complimentary += qty
        } else if (item.templateId.includes('Purchased')) {
          purchased += qty
        }
      }
    }

    return { ok: true, vbucks: { total, complimentary, purchased } }
  } catch (err) {
    console.warn('Error fetching V-Bucks balance', err)
    return { ok: false, vbucks: emptyVbucks }
  }
}

export async function fetchAccountVbucks(accessToken: string, accountId: string): Promise<VBucksDetail> {
  const res = await fetchAccountVbucksStatus(accessToken, accountId)
  return res.vbucks
}

/**
 * Creates persistent Device Auth credentials for an account.
 * Allows silent, permanent token refreshes without re-prompting the user.
 */
export async function createDeviceAuth(
  accessToken: string,
  accountId: string
): Promise<{ deviceId: string; secret: string } | null> {
  try {
    const url = `https://account-public-service-prod.ol.epicgames.com/account/api/public/account/${accountId}/deviceAuth`
    const res = await fetchWithRetry(
      url,
      {
        method: 'POST',
        headers: {
          Authorization: `bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'User-Agent': FORTNITE_USER_AGENT
        },
        body: JSON.stringify({})
      },
      { timeoutMs: 8000, retryTimeoutMs: 10000, retries: 1 }
    )

    if (!res.ok) {
      console.warn(`Failed to create device auth credentials (HTTP ${res.status})`)
      return null
    }

    const data = await readJsonWithTimeout(res)
    if (data?.deviceId && data?.secret) {
      return { deviceId: data.deviceId, secret: data.secret }
    }
    return null
  } catch (err) {
    console.warn('Error creating device auth', err)
    return null
  }
}

/**
 * Refreshes an account's access token using its saved Device Auth credentials.
 * Uses verified active Fortnite Android Game Client.
 */
export async function refreshAccountWithDeviceAuth(
  account: SavedAccount,
  options?: { fetchVbucks?: boolean }
): Promise<SavedAccount | null> {
  if (!account.deviceId || !account.secret || !account.accountId) {
    return null
  }

  try {
    const res = await fetchWithRetry(
      'https://account-public-service-prod.ol.epicgames.com/account/api/oauth/token',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${ANDROID_AUTH}`,
          'User-Agent': FORTNITE_USER_AGENT
        },
        body: new URLSearchParams({
          grant_type: 'device_auth',
          account_id: account.accountId,
          device_id: account.deviceId,
          secret: account.secret
        }).toString()
      },
      { timeoutMs: 8000, retryTimeoutMs: 10000, retries: 1 }
    )

    if (res.ok) {
      const data = await readJsonWithTimeout(res)
      const newAccessToken = data.access_token
      const newExpiresAt = new Date(Date.now() + (data.expires_in || 28800) * 1000).toISOString()
      let vbucks = account.vbucks || { total: 0, complimentary: 0, purchased: 0 }
      if (options?.fetchVbucks) {
        const vbucksRes = await fetchAccountVbucksStatus(newAccessToken, account.accountId)
        if (vbucksRes.ok) {
          vbucks = vbucksRes.vbucks
        }
      }

      return {
        ...account,
        displayName: data.displayName || account.displayName,
        accessToken: newAccessToken,
        expiresAt: newExpiresAt,
        vbucks
      }
    }
  } catch (err) {
    console.warn('Failed device auth refresh', err)
  }

  return null
}

function isTokenExpiredOrNear(expiresAt?: string, accessToken?: string): boolean {
  if (!accessToken || !expiresAt) return true
  const ms = new Date(expiresAt).getTime()
  return isNaN(ms) || ms < Date.now() + 300000
}

const refreshInFlight = new Map<string, Promise<SavedAccount | null>>()

/**
 * Forces a token refresh for a specific accountId using its stored Device Auth
 * and persists the fresh token across both saved accounts list and active session.
 * Coalesces concurrent refreshes for the same accountId to prevent SecureStore races.
 */
export function forceRefreshAccountToken(accountId: string): Promise<SavedAccount | null> {
  const existing = refreshInFlight.get(accountId)
  if (existing) {
    return existing
  }

  const run = (async (): Promise<SavedAccount | null> => {
    const accounts = await loadAllAccounts()
    let target = accounts.find((a) => a.accountId === accountId) || null

    // Fallback to ACTIVE_ACCOUNT_KEY if deviceId/secret only lived there
    let activeSession: EpicAccountSession | null = null
    try {
      const rawSession = await getSecureItem(ACTIVE_ACCOUNT_KEY)
      if (rawSession) {
        activeSession = JSON.parse(rawSession) as EpicAccountSession
      }
    } catch {
      activeSession = null
    }

    if (!target && activeSession?.accountId === accountId) {
      target = {
        accountId: activeSession.accountId,
        displayName: activeSession.displayName,
        accessToken: activeSession.accessToken,
        expiresAt: activeSession.expiresAt,
        deviceId: activeSession.deviceId,
        secret: activeSession.secret,
        vbucks: activeSession.vbucksDetail || { total: activeSession.vbucksBalance || 0, complimentary: 0, purchased: 0 },
        isActive: true
      }
    }

    if (!target) return null
    if ((!target.deviceId || !target.secret) && activeSession?.accountId === accountId) {
      target = {
        ...target,
        deviceId: target.deviceId || activeSession.deviceId,
        secret: target.secret || activeSession.secret
      }
    }

    const refreshed = await refreshAccountWithDeviceAuth(target)
    if (!refreshed) return null

    const latestAccounts = await loadAllAccounts()
    const updatedAccounts = latestAccounts.some((a) => a.accountId === accountId)
      ? latestAccounts.map((a) => (a.accountId === accountId ? { ...refreshed, isActive: a.isActive } : a))
      : [{ ...refreshed, isActive: true }, ...latestAccounts]

    await saveAllAccounts(updatedAccounts)

    if (refreshed.isActive || activeSession?.accountId === accountId) {
      const vbucks = refreshed.vbucks || { total: 0, complimentary: 0, purchased: 0 }
      await saveSecureItem(
        ACTIVE_ACCOUNT_KEY,
        JSON.stringify({
          accountId: refreshed.accountId,
          displayName: refreshed.displayName,
          accessToken: refreshed.accessToken,
          expiresAt: refreshed.expiresAt,
          deviceId: refreshed.deviceId,
          secret: refreshed.secret,
          vbucksBalance: vbucks.total,
          vbucksDetail: vbucks
        } as EpicAccountSession)
      )
    }

    return refreshed
  })()

  refreshInFlight.set(accountId, run)
  run.finally(() => {
    refreshInFlight.delete(accountId)
  })
  return run
}

export async function refreshAllAccountsVbucks(currentAccounts?: SavedAccount[]): Promise<SavedAccount[]> {
  const baseList = currentAccounts && currentAccounts.length > 0 ? currentAccounts : await loadAllAccounts()
  if (baseList.length === 0) return []

  const results = await Promise.allSettled(
    baseList.map(async (acc): Promise<SavedAccount> => {
      const { accessToken, account } = await ensureValidToken(acc)
      const vb = await fetchAccountVbucksStatus(accessToken, account.accountId)
      return vb.ok ? { ...account, vbucks: vb.vbucks } : account
    })
  )

  const updated = results.map((r, i) => (r.status === 'fulfilled' ? r.value : baseList[i]))
  await saveAllAccounts(updated)

  const active = updated.find((a) => a.isActive)
  if (active) {
    await saveSecureItem(
      ACTIVE_ACCOUNT_KEY,
      JSON.stringify({
        accountId: active.accountId,
        displayName: active.displayName,
        accessToken: active.accessToken,
        expiresAt: active.expiresAt,
        deviceId: active.deviceId,
        secret: active.secret,
        vbucksBalance: active.vbucks?.total || 0,
        vbucksDetail: active.vbucks
      } as EpicAccountSession)
    )
  }

  return updated
}

export async function ensureValidToken(account: SavedAccount): Promise<{ accessToken: string; account: SavedAccount }> {
  if (isTokenExpiredOrNear(account.expiresAt, account.accessToken) && account.deviceId && account.secret) {
    const refreshed = await forceRefreshAccountToken(account.accountId)
    if (refreshed) {
      return { accessToken: refreshed.accessToken, account: refreshed }
    }
  }
  return { accessToken: account.accessToken, account }
}

export async function loadAllAccounts(): Promise<SavedAccount[]> {
  try {
    const raw = await getSecureItem(SAVED_ACCOUNTS_KEY)
    if (!raw) return []
    const accounts: SavedAccount[] = JSON.parse(raw)
    // Filter out any legacy demo accounts
    const realAccounts = accounts.filter(
      (a) => a.accountId && !a.accountId.startsWith('demo-') && a.displayName !== 'Commander Main'
    )
    if (realAccounts.length !== accounts.length) {
      await saveAllAccounts(realAccounts)
    }
    return realAccounts
  } catch {
    return []
  }
}

export async function saveAllAccounts(accounts: SavedAccount[]): Promise<void> {
  await saveSecureItem(SAVED_ACCOUNTS_KEY, JSON.stringify(accounts))
}

export async function addOrUpdateAccount(
  session: EpicAccountSession,
  vbucks: VBucksDetail
): Promise<SavedAccount[]> {
  const current = await loadAllAccounts()
  const cleanCurrent = current.filter(
    (a) => a.accountId && !a.accountId.startsWith('demo-') && a.displayName !== 'Commander Main'
  )
  const existingIndex = cleanCurrent.findIndex((a) => a.accountId === session.accountId)

  const newAccount: SavedAccount = {
    accountId: session.accountId,
    displayName: session.displayName,
    accessToken: session.accessToken,
    expiresAt: session.expiresAt,
    deviceId: session.deviceId,
    secret: session.secret,
    vbucks,
    isActive: true
  }

  // Deactivate other accounts while preserving existing account order
  const updated = cleanCurrent.map((a) => ({ ...a, isActive: false }))
  if (existingIndex !== -1) {
    updated[existingIndex] = {
      ...updated[existingIndex],
      ...newAccount,
      deviceId: newAccount.deviceId || updated[existingIndex].deviceId,
      secret: newAccount.secret || updated[existingIndex].secret
    }
  } else {
    updated.unshift(newAccount)
  }

  await saveAllAccounts(updated)
  await saveSecureItem(
    ACTIVE_ACCOUNT_KEY,
    JSON.stringify({
      ...session,
      vbucksBalance: vbucks.total,
      vbucksDetail: vbucks
    })
  )

  return updated
}

export async function reorderAccounts(
  fromIndex: number,
  toIndex: number,
  currentAccounts?: SavedAccount[]
): Promise<SavedAccount[]> {
  const list = [...(currentAccounts || (await loadAllAccounts()))]
  if (
    fromIndex < 0 ||
    fromIndex >= list.length ||
    toIndex < 0 ||
    toIndex >= list.length ||
    fromIndex === toIndex
  ) {
    return list
  }

  const [moved] = list.splice(fromIndex, 1)
  list.splice(toIndex, 0, moved)
  await saveAllAccounts(list)
  return list
}

export async function switchActiveAccount(accountId: string): Promise<SavedAccount | null> {
  const accounts = await loadAllAccounts()
  let selected = accounts.find((a) => a.accountId === accountId) || null
  if (!selected) return null

  // Ensure fresh token when switching
  if (selected.deviceId && selected.secret && isTokenExpiredOrNear(selected.expiresAt, selected.accessToken)) {
    const refreshed = await refreshAccountWithDeviceAuth(selected)
    if (refreshed) {
      selected = refreshed
    }
  }

  const vbucks = selected.vbucks || { total: 0, complimentary: 0, purchased: 0 }
  const updated = accounts.map((acc) => ({
    ...acc,
    ...(acc.accountId === accountId ? selected : {}),
    isActive: acc.accountId === accountId
  }))

  await saveAllAccounts(updated)

  const session: EpicAccountSession = {
    accountId: selected.accountId,
    displayName: selected.displayName,
    accessToken: selected.accessToken,
    expiresAt: selected.expiresAt,
    deviceId: selected.deviceId,
    secret: selected.secret,
    vbucksBalance: vbucks.total,
    vbucksDetail: vbucks
  }

  await saveSecureItem(ACTIVE_ACCOUNT_KEY, JSON.stringify(session))
  return selected
}

export async function removeAccount(accountId: string): Promise<SavedAccount[]> {
  const accounts = await loadAllAccounts()
  const updated = accounts.filter((a) => a.accountId !== accountId)
  await saveAllAccounts(updated)

  const active = updated.find((a) => a.isActive) || updated[0] || null
  if (active) {
    await switchActiveAccount(active.accountId)
  } else {
    await deleteSecureItem(ACTIVE_ACCOUNT_KEY)
  }

  return updated
}

export function calculateGrandTotalVBucks(accounts: SavedAccount[]): {
  total: number
  complimentary: number
  purchased: number
} {
  return accounts.reduce(
    (acc, curr) => ({
      total: acc.total + (curr.vbucks?.total || 0),
      complimentary: acc.complimentary + (curr.vbucks?.complimentary || 0),
      purchased: acc.purchased + (curr.vbucks?.purchased || 0)
    }),
    { total: 0, complimentary: 0, purchased: 0 }
  )
}

async function exchangeTokenToAndroidClient(accessToken: string): Promise<any | null> {
  try {
    const exRes = await fetchWithRetry(
      'https://account-public-service-prod.ol.epicgames.com/account/api/oauth/exchange',
      {
        method: 'GET',
        headers: {
          Authorization: `bearer ${accessToken}`,
          'User-Agent': FORTNITE_USER_AGENT
        }
      },
      { timeoutMs: 8000, retryTimeoutMs: 10000, retries: 1 }
    )
    if (!exRes.ok) return null
    const exData = await readJsonWithTimeout(exRes)
    if (!exData?.code) return null

    const tokRes = await fetchWithRetry(
      'https://account-public-service-prod.ol.epicgames.com/account/api/oauth/token',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${ANDROID_AUTH}`,
          'User-Agent': FORTNITE_USER_AGENT
        },
        body: new URLSearchParams({
          grant_type: 'exchange_code',
          exchange_code: exData.code
        }).toString()
      },
      { timeoutMs: 8000, retryTimeoutMs: 10000, retries: 1 }
    )
    if (!tokRes.ok) return null
    return await readJsonWithTimeout(tokRes)
  } catch {
    return null
  }
}

/**
 * Universal Login Handler:
 * Accepts an authorization code, redirect URL, JSON response, or exchange code.
 * Exchanges for an Android-client access token, generates permanent device auth, and persists account.
 */
export async function loginWithCode(rawInput: string): Promise<{
  success: boolean
  session?: EpicAccountSession
  error?: string
}> {
  if (rawInput && /"authorizationCode"\s*:\s*null/i.test(rawInput) && !/"exchangeCode"\s*:\s*"[a-f0-9]+/i.test(rawInput)) {
    return {
      success: false,
      error:
        'Epic returned authorizationCode: null because you were not signed in inside your browser. Tap "1. Open Epic Games Login", sign in to Epic Games, then copy the new code.'
    }
  }

  const code = extractCodeFromInput(rawInput)
  if (!code) {
    return {
      success: false,
      error:
        'No valid login code found. Copy the 32-character authorizationCode (not the login link itself) after signing in on Epic Games.'
    }
  }

  const tokenUrl = 'https://account-public-service-prod.ol.epicgames.com/account/api/oauth/token'
  const attempts: Array<{
    name: string
    auth: string
    grantType: 'authorization_code' | 'exchange_code'
    needsAndroidUpgrade: boolean
  }> = [
    { name: 'Android auth_code', auth: ANDROID_AUTH, grantType: 'authorization_code', needsAndroidUpgrade: false },
    { name: 'Fortnite PC auth_code', auth: FORTNITE_PC_AUTH, grantType: 'authorization_code', needsAndroidUpgrade: true },
    { name: 'Launcher PC auth_code', auth: PC_LAUNCHER_AUTH, grantType: 'authorization_code', needsAndroidUpgrade: true },
    { name: 'Android exchange_code', auth: ANDROID_AUTH, grantType: 'exchange_code', needsAndroidUpgrade: false },
    { name: 'Fortnite PC exchange_code', auth: FORTNITE_PC_AUTH, grantType: 'exchange_code', needsAndroidUpgrade: true }
  ]

  let tokenData: any = null
  let needsAndroidUpgrade = false
  let lastEpicError = ''

  for (const attempt of attempts) {
    try {
      const bodyParams =
        attempt.grantType === 'authorization_code'
          ? new URLSearchParams({ grant_type: 'authorization_code', code })
          : new URLSearchParams({ grant_type: 'exchange_code', exchange_code: code })

      const res = await fetchWithRetry(
        tokenUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: `Basic ${attempt.auth}`,
            'User-Agent': FORTNITE_USER_AGENT
          },
          body: bodyParams.toString()
        },
        { timeoutMs: 8000, retryTimeoutMs: 10000, retries: 1 }
      )

      if (res.ok) {
        tokenData = await readJsonWithTimeout(res)
        needsAndroidUpgrade = attempt.needsAndroidUpgrade
        break
      }

      const errJson = await readJsonWithTimeout(res).catch(() => ({}))
      if (errJson?.errorMessage && !lastEpicError) {
        lastEpicError = `${errJson.errorMessage}${errJson.errorCode ? ` (${errJson.errorCode})` : ''}`
      }
    } catch (err: any) {
      if (!lastEpicError) {
        lastEpicError = err?.name === 'AbortError' ? 'Epic login request timed out' : err?.message || ''
      }
    }
  }

  if (!tokenData || !tokenData.access_token || !tokenData.account_id) {
    return {
      success: false,
      error: lastEpicError
        ? `Authentication failed: ${lastEpicError}. Tap "1. Open Epic Games Login" to generate a fresh code.`
        : 'Authentication failed. The code may be expired or already used. Tap "1. Open Epic Games Login" and paste a fresh code.'
    }
  }

  // Upgrade PC/Launcher token to Android client token so permanent device_auth works
  if (needsAndroidUpgrade) {
    const upgraded = await exchangeTokenToAndroidClient(tokenData.access_token)
    if (upgraded?.access_token && upgraded?.account_id) {
      tokenData = upgraded
    }
  }

  const accountId = tokenData.account_id
  const accessToken = tokenData.access_token
  const displayName = tokenData.displayName || 'Commander'
  const expiresAt = new Date(Date.now() + (tokenData.expires_in || 28800) * 1000).toISOString()

  // Generate permanent Device Auth credentials
  const deviceAuth = await createDeviceAuth(accessToken, accountId)

  // Fetch live V-Bucks
  const vbucks = await fetchAccountVbucks(accessToken, accountId)

  const session: EpicAccountSession = {
    accountId,
    displayName,
    accessToken,
    expiresAt,
    deviceId: deviceAuth?.deviceId,
    secret: deviceAuth?.secret,
    vbucksBalance: vbucks.total,
    vbucksDetail: vbucks
  }

  await addOrUpdateAccount(session, vbucks)
  return { success: true, session }
}

// Backward compatibility alias for existing callers
export async function loginWithExchangeCode(code: string): Promise<EpicAccountSession | null> {
  const result = await loginWithCode(code)
  return result.success ? (result.session || null) : null
}

export async function loadSavedSession(): Promise<EpicAccountSession | null> {
  try {
    const accounts = await loadAllAccounts()
    const raw = await getSecureItem(ACTIVE_ACCOUNT_KEY)

    let session: EpicAccountSession | null = null
    if (raw) {
      const parsed = JSON.parse(raw) as EpicAccountSession
      if (parsed.accountId && parsed.accountId.startsWith('demo-')) {
        await deleteSecureItem(ACTIVE_ACCOUNT_KEY)
      } else {
        // Prefer latest saved account data if it exists (keeps credentials/order synced)
        const matchingAcc = accounts.find((a) => a.accountId === parsed.accountId)
        session = matchingAcc
          ? {
              accountId: matchingAcc.accountId,
              displayName: matchingAcc.displayName,
              accessToken: matchingAcc.accessToken,
              expiresAt: matchingAcc.expiresAt,
              deviceId: matchingAcc.deviceId || parsed.deviceId,
              secret: matchingAcc.secret || parsed.secret,
              vbucksBalance: matchingAcc.vbucks?.total ?? parsed.vbucksBalance ?? 0,
              vbucksDetail: matchingAcc.vbucks || parsed.vbucksDetail
            }
          : parsed
      }
    }

    if (!session && accounts.length > 0) {
      const active = accounts.find((a) => a.isActive) || accounts[0]
      session = {
        accountId: active.accountId,
        displayName: active.displayName,
        accessToken: active.accessToken,
        expiresAt: active.expiresAt,
        deviceId: active.deviceId,
        secret: active.secret,
        vbucksBalance: active.vbucks?.total || 0,
        vbucksDetail: active.vbucks
      }
    }

    if (!session) return null

    if (isTokenExpiredOrNear(session.expiresAt, session.accessToken) && session.deviceId && session.secret) {
      const refreshed = await forceRefreshAccountToken(session.accountId)
      if (refreshed) {
        const vbucks = refreshed.vbucks || { total: 0, complimentary: 0, purchased: 0 }
        return {
          accountId: refreshed.accountId,
          displayName: refreshed.displayName,
          accessToken: refreshed.accessToken,
          expiresAt: refreshed.expiresAt,
          deviceId: refreshed.deviceId,
          secret: refreshed.secret,
          vbucksBalance: vbucks.total,
          vbucksDetail: vbucks
        }
      }
    }

    return session
  } catch {
    return null
  }
}

export async function logoutSession(): Promise<void> {
  await deleteSecureItem(ACTIVE_ACCOUNT_KEY)
}
