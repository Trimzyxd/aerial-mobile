import { ShopItem, GiftBoxTemplate, GrantedItem } from '../types'
import { forceRefreshAccountToken } from './epic-auth'
import {
  FORTNITE_USER_AGENT,
  fetchFortniteMcp,
  fetchWithRetry,
  readJsonWithTimeout
} from './epic-config'

export const GIFT_BOX_TEMPLATES: GiftBoxTemplate[] = [
  { id: 'GiftBox:gb_default', name: 'Standard', previewColor: '#3a3f58' }
]

const SHOP_API_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json'
}

const EPIC_STOREFRONT_HEADERS: Record<string, string> = {
  'User-Agent': FORTNITE_USER_AGENT,
  Accept: 'application/json'
}

function mapTemplatePrefixToType(templateId: string): string {
  const prefix = (templateId.split(':')[0] || '').toLowerCase()
  if (prefix.includes('character')) return 'Outfit'
  if (prefix.includes('backpack')) return 'Back Bling'
  if (prefix.includes('pickaxe')) return 'Pickaxe'
  if (prefix.includes('glider')) return 'Glider'
  if (prefix.includes('dance')) return 'Emote'
  if (prefix.includes('itemwrap')) return 'Wrap'
  if (prefix.includes('musicpack')) return 'Music'
  if (prefix.includes('loadingscreen')) return 'Loading Screen'
  if (prefix.includes('skydivecontrail')) return 'Contrail'
  if (prefix.includes('sparks')) return 'Jam Track'
  return 'Cosmetic'
}

function parseEpicStorefrontCatalog(json: any): { items: ShopItem[]; categories: string[] } {
  const storefronts = Array.isArray(json?.storefronts) ? json.storefronts : []
  const items: ShopItem[] = []
  const seenOfferIds = new Set<string>()
  const categoriesSet = new Set<string>(['All', 'Bundles'])

  for (const sf of storefronts) {
    const sfName = String(sf?.name || '')
    const lowerSf = sfName.toLowerCase()
    if (lowerSf.includes('cardpack') || lowerSf.includes('founder') || lowerSf.includes('stw')) continue
    const catalogEntries = Array.isArray(sf?.catalogEntries) ? sf.catalogEntries : []

    for (const entry of catalogEntries) {
      const offerId = String(entry?.offerId || '')
      if (!offerId || seenOfferIds.has(offerId)) continue

      const priceObj = Array.isArray(entry?.prices) ? entry.prices[0] : null
      if (!priceObj || priceObj.currencyType !== 'MtxCurrency') continue

      const metaMap = new Map<string, string>()
      if (Array.isArray(entry?.metaInfo)) {
        for (const m of entry.metaInfo) {
          if (m?.key) metaMap.set(String(m.key), String(m.value ?? ''))
        }
      }

      const rawSection = metaMap.get('SectionId') || (sfName.includes('Daily') ? 'Daily' : 'Featured')
      const category = rawSection.trim() || 'Featured'
      categoriesSet.add(category)

      const grantsRaw = Array.isArray(entry?.itemGrants) ? entry.itemGrants : []
      const grantedItems: GrantedItem[] = grantsRaw.map((g: any, idx: number) => {
        const templateId = String(g?.templateId || '')
        const idPart = (templateId.split(':')[1] || templateId || `item-${idx}`).trim()
        const lowerId = idPart.toLowerCase()
        const iconUrl = lowerId
          ? `https://fortnite-api.com/images/cosmetics/br/${lowerId}/icon.png`
          : undefined
        return {
          id: idPart,
          name: idx === 0 && entry?.title ? String(entry.title) : idPart,
          description: String(entry?.description || ''),
          type: mapTemplatePrefixToType(templateId),
          rarity: 'Common',
          image: iconUrl
        }
      })

      const devNameClean = String(entry?.devName || '')
        .replace(/^\[VIRTUAL\]\s*\d+\s*x\s*/i, '')
        .replace(/\s+for\s+-?\d+\s+MtxCurrency$/i, '')
        .split(',')[0]
        ?.trim()
      const name = String(entry?.title || devNameClean || grantedItems[0]?.name || 'Shop Item')
      const isBundle = grantedItems.length > 1 || /bundle/i.test(name)
      const firstImg = grantedItems[0]?.image

      seenOfferIds.add(offerId)
      items.push({
        id: offerId,
        name,
        description: String(entry?.shortDescription || entry?.description || ''),
        price: Number(priceObj.finalPrice ?? 0),
        regularPrice: Number(priceObj.regularPrice ?? priceObj.finalPrice ?? 0),
        rarity: 'Common',
        category: isBundle ? 'Bundles' : category,
        isBundle,
        banner: metaMap.get('BannerOverride') || undefined,
        images: {
          icon: firstImg,
          featured: firstImg
        },
        grantedItems,
        giftable: entry?.giftInfo?.bIsEnabled ?? true,
        expires: String(entry?.dailyLimit ? '' : '')
      })
    }
  }

  const otherCats = Array.from(categoriesSet).filter((c) => c !== 'All' && c !== 'Bundles')
  return {
    items,
    categories: ['All', 'Bundles', ...otherCats]
  }
}

async function fetchEpicCatalogFallback(
  accessToken: string,
  accountId?: string
): Promise<{ items: ShopItem[]; categories: string[]; error?: string; refreshedAccessToken?: string }> {
  const path = '/fortnite/api/storefront/v2/catalog'
  const doGet = (token: string) =>
    fetchFortniteMcp(
      path,
      {
        method: 'GET',
        headers: {
          ...EPIC_STOREFRONT_HEADERS,
          Authorization: `bearer ${token}`
        }
      },
      8000
    )

  try {
    let refreshedAccessToken: string | undefined
    let res = await doGet(accessToken)
    if ((res.status === 401 || res.status === 403) && accountId) {
      const refreshed = await forceRefreshAccountToken(accountId)
      if (refreshed?.accessToken) {
        refreshedAccessToken = refreshed.accessToken
        res = await doGet(refreshed.accessToken)
      }
    }
    if (!res.ok) {
      return { items: [], categories: ['All'], error: `Epic storefront HTTP ${res.status}`, refreshedAccessToken }
    }
    const json = await readJsonWithTimeout(res, 15000)
    const parsed = parseEpicStorefrontCatalog(json)
    if (parsed.items.length === 0) {
      return { items: [], categories: ['All'], error: 'Epic storefront returned 0 items.', refreshedAccessToken }
    }
    return { ...parsed, refreshedAccessToken }
  } catch (err: any) {
    const msg = err?.name === 'AbortError' ? 'Epic storefront request timed out' : err?.message || 'Network error'
    return { items: [], categories: ['All'], error: msg }
  }
}

export async function fetchItemShop(options?: {
  accessToken?: string
  accountId?: string
}): Promise<{ items: ShopItem[]; categories: string[]; error?: string; refreshedAccessToken?: string }> {
  let lastError = 'Unable to reach item shop.'

  try {
    let json: any = null
    try {
      const res = await fetchWithRetry(
        'https://fortnite-api.com/v2/shop',
        { headers: SHOP_API_HEADERS },
        {
          timeoutMs: options?.accessToken ? 5500 : 8000,
          retryTimeoutMs: 8000,
          retries: 1,
          staggerMs: 2500
        }
      )
      if (!res.ok) {
        lastError = `Shop API HTTP ${res.status}`
      } else {
        const parsedJson = await readJsonWithTimeout(res, 15000)
        const entries = parsedJson?.data?.entries || []
        if (Array.isArray(entries) && entries.length > 0) {
          json = parsedJson
        } else {
          lastError = 'Shop API returned empty catalog.'
        }
      }
    } catch (innerErr: any) {
      lastError =
        innerErr?.name === 'AbortError'
          ? 'Shop request timed out'
          : innerErr?.message || 'Network request failed'
    }

    const entries = json?.data?.entries || []
    if (!Array.isArray(entries) || entries.length === 0) {
      if (options?.accessToken) {
        const fallback = await fetchEpicCatalogFallback(options.accessToken, options.accountId)
        if (fallback.items.length > 0) {
          return fallback
        }
        lastError = fallback.error ? `${lastError} (${fallback.error})` : lastError
        return {
          items: [],
          categories: ['All'],
          error: lastError,
          refreshedAccessToken: fallback.refreshedAccessToken
        }
      }
      console.warn('Shop endpoints failed:', lastError)
      return { items: [], categories: ['All'], error: lastError }
    }

    const items: ShopItem[] = []
    const categoriesSet = new Set<string>()

    for (const entry of entries) {
      // Find primary item across all possible cosmetic arrays
      const brItem = entry.brItems?.[0]
      const track = entry.tracks?.[0]
      const car = entry.cars?.[0]
      const instrument = entry.instruments?.[0]
      const primaryItem = brItem || track || car || instrument || {}

      // Lightweight thumbnail for fast 2-column grid scrolling; keep hi-res render for detail modal
      const displayAssetImg = entry.newDisplayAsset?.renderImages?.[0]?.image
      const bundleImg = entry.bundle?.image
      const itemIcon =
        brItem?.images?.smallIcon ||
        brItem?.images?.icon ||
        track?.albumArt ||
        car?.images?.small ||
        car?.images?.large ||
        instrument?.images?.small ||
        instrument?.images?.large

      const gridThumb = itemIcon || bundleImg || displayAssetImg || brItem?.images?.featured
      const featuredImage =
        displayAssetImg ||
        bundleImg ||
        entry.newDisplayAsset?.renderImages?.[1]?.image ||
        brItem?.images?.featured ||
        itemIcon

      const name =
        entry.bundle?.name ||
        brItem?.name ||
        track?.title ||
        car?.name ||
        instrument?.name ||
        entry.devName?.replace(/^\[VIRTUAL\]\d+\s*x\s*/i, '')?.replace(/\s*for\s*-?\d+\s*MtxCurrency/i, '')?.trim() ||
        'Fortnite Item'

      // Identify Actual Bundles:
      // An item is ONLY an actual bundle if:
      // 1. Epic API returns an entry.bundle object, OR
      // 2. The item name or devName explicitly contains "bundle", OR
      // 3. The cosmetic type is explicitly "bundle".
      // A regular skin with a backbling (brItems.length === 2) is NOT a bundle!
      const isBundle = Boolean(
        Boolean(entry.bundle) ||
        Boolean(entry.bundle?.name) ||
        (primaryItem.type?.value === 'bundle') ||
        (entry.devName && entry.devName.toLowerCase().includes('bundle')) ||
        (name.toLowerCase().includes('bundle'))
      )

      // Category grouping
      const cat = entry.layout?.name || entry.layout?.category || entry.section?.name || 'Featured'
      categoriesSet.add(cat)
      if (isBundle) {
        categoriesSet.add('Bundles')
      }

      const rarity =
        brItem?.rarity?.displayValue ||
        brItem?.series?.displayValue ||
        'Rare'

      // Extract all included cosmetics (outfits, backblings, pickaxes, etc.)
      const grantedItems: GrantedItem[] = []

      if (Array.isArray(entry.brItems)) {
        for (const br of entry.brItems) {
          if (!br) continue
          grantedItems.push({
            id: br.id || `grant-${Math.random()}`,
            name: br.name || 'Cosmetic Item',
            description: br.description || '',
            type: br.type?.displayValue || br.type?.value || 'Cosmetic',
            rarity: br.rarity?.displayValue || br.rarity?.value || 'Rare',
            image: br.images?.icon || br.images?.smallIcon || br.images?.featured
          })
        }
      }

      if (Array.isArray(entry.tracks)) {
        for (const t of entry.tracks) {
          if (!t) continue
          grantedItems.push({
            id: t.id || `track-${Math.random()}`,
            name: t.title ? `${t.title} - ${t.artist || ''}`.trim() : 'Jam Track',
            description: t.album || '',
            type: 'Jam Track',
            rarity: 'Rare',
            image: t.albumArt
          })
        }
      }

      if (Array.isArray(entry.cars)) {
        for (const c of entry.cars) {
          if (!c) continue
          grantedItems.push({
            id: c.id || `car-${Math.random()}`,
            name: c.name || 'Vehicle',
            description: c.description || '',
            type: c.type?.displayValue || 'Vehicle',
            rarity: c.rarity?.displayValue || 'Rare',
            image: c.images?.large || c.images?.small || c.images?.icon
          })
        }
      }

      if (Array.isArray(entry.instruments)) {
        for (const inst of entry.instruments) {
          if (!inst) continue
          grantedItems.push({
            id: inst.id || `inst-${Math.random()}`,
            name: inst.name || 'Instrument',
            description: inst.description || '',
            type: inst.type?.displayValue || 'Instrument',
            rarity: inst.rarity?.displayValue || 'Rare',
            image: inst.images?.large || inst.images?.small || inst.images?.icon
          })
        }
      }

      if (grantedItems.length === 0) {
        grantedItems.push({
          id: entry.offerId || primaryItem.id || `grant-${Math.random()}`,
          name,
          description: primaryItem.description || '',
          type: primaryItem.type?.displayValue || primaryItem.type?.value || (isBundle ? 'Bundle' : 'Cosmetic'),
          rarity,
          image: gridThumb
        })
      }

      items.push({
        id: entry.offerId || primaryItem.id || `offer-${Math.random()}`,
        name,
        description: entry.bundle?.info || primaryItem.description || '',
        price: Number(entry.finalPrice ?? entry.regularPrice ?? 0),
        regularPrice: Number(entry.regularPrice ?? entry.finalPrice ?? 0),
        rarity,
        category: cat,
        isBundle,
        banner: entry.banner?.value,
        images: {
          icon: gridThumb,
          featured: featuredImage
        },
        grantedItems,
        giftable: entry.giftable ?? true,
        expires: json?.data?.date || new Date().toISOString()
      })
    }

    const seenOfferIds = new Set<string>()
    const normalizedItems: ShopItem[] = []
    const normalizedCategories = new Set<string>(['All', 'Bundles'])

    for (const item of items) {
      if (!item?.id || seenOfferIds.has(item.id)) continue
      seenOfferIds.add(item.id)
      const trimmedCategory = (item.category || 'Featured').trim() || 'Featured'
      normalizedCategories.add(trimmedCategory)
      normalizedItems.push(
        trimmedCategory === item.category ? item : { ...item, category: trimmedCategory }
      )
    }

    const otherCats = Array.from(normalizedCategories).filter((c) => c !== 'All' && c !== 'Bundles')
    const sortedCategories = ['All', 'Bundles', ...otherCats]

    return { items: normalizedItems, categories: sortedCategories }
  } catch (err: any) {
    if (options?.accessToken) {
      const fallback = await fetchEpicCatalogFallback(options.accessToken, options.accountId)
      if (fallback.items.length > 0) {
        return fallback
      }
    }
    console.warn('Error fetching shop', err)
    return { items: [], categories: ['All'], error: err?.message || lastError }
  }
}

export async function fetchOwnedCosmeticIds(
  accessToken?: string,
  accountId?: string
): Promise<Set<string>> {
  const owned = new Set<string>()
  if (!accessToken || !accountId) return owned

  const path = `/fortnite/api/game/v2/profile/${accountId}/client/QueryProfile?profileId=athena&rvn=-1`
  const doPost = (token: string) =>
    fetchFortniteMcp(
      path,
      {
        method: 'POST',
        headers: {
          Authorization: `bearer ${token}`,
          'Content-Type': 'application/json',
          ...EPIC_STOREFRONT_HEADERS
        },
        body: JSON.stringify({})
      },
      15000
    )

  try {
    let res = await doPost(accessToken)
    if (res.status === 401 || res.status === 403) {
      const refreshed = await forceRefreshAccountToken(accountId)
      if (refreshed?.accessToken) {
        res = await doPost(refreshed.accessToken)
      }
    }
    if (!res.ok) return owned

    const data = await readJsonWithTimeout(res, 15000)
    const items =
      data?.profileChanges?.find((c: any) => c?.profile)?.profile?.items ||
      data?.profileChanges?.[0]?.profile?.items ||
      {}
    for (const item of Object.values<any>(items)) {
      const tid = String(item?.templateId || '')
      const colonIdx = tid.indexOf(':')
      if (colonIdx !== -1) {
        const idPart = tid.slice(colonIdx + 1).trim().toLowerCase()
        if (idPart) owned.add(idPart)
      }
    }
  } catch (err) {
    console.warn('Error fetching owned cosmetics', err)
  }
  return owned
}

export async function purchaseItem({
  offerId,
  price,
  accessToken,
  accountId
}: {
  offerId: string
  price: number
  accessToken?: string
  accountId?: string
}): Promise<{ success: boolean; message: string }> {
  if (!accessToken || !accountId) {
    return { success: false, message: 'Please sign in to an Epic Games account to purchase items.' }
  }

  try {
    const path = `/fortnite/api/game/v2/profile/${accountId}/client/PurchaseCatalogEntry?profileId=common_core&rvn=-1`
    const doPost = (token: string) =>
      fetchFortniteMcp(
        path,
        {
          method: 'POST',
          headers: {
            Authorization: `bearer ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': FORTNITE_USER_AGENT
          },
          body: JSON.stringify({
            offerId,
            purchaseQuantity: 1,
            currency: 'MtxCurrency',
            currencySubType: '',
            expectedTotalPrice: price,
            gameContext: 'FrontEnd.Store'
          })
        },
        20000
      )

    let res = await doPost(accessToken)
    if (res.status === 401 || res.status === 403) {
      const refreshed = await forceRefreshAccountToken(accountId)
      if (refreshed) {
        res = await doPost(refreshed.accessToken)
      }
    }

    if (res.ok) {
      return { success: true, message: 'Item purchased successfully!' }
    }

    const responseData = await res.json().catch(() => ({}))
    const numericErrorCode = Number(responseData?.numericErrorCode)
    const rawError = responseData?.errorMessage || responseData?.errorCode || 'Item purchase failed'
    const rawCombined = `${rawError} ${responseData?.errorCode || ''}`.toLowerCase()

    if (
      numericErrorCode === 28004 ||
      rawCombined.includes('purchase_not_allowed') ||
      rawCombined.includes('already_owned') ||
      rawCombined.includes('already own') ||
      rawCombined.includes('item_already_owned')
    ) {
      return { success: false, message: 'Your account already owns this item.' }
    } else if (
      numericErrorCode === 28001 ||
      rawCombined.includes('insufficient_funds') ||
      rawCombined.includes('not_enough_funds') ||
      rawCombined.includes('not_enough_mtx') ||
      rawCombined.includes('insufficient_balance')
    ) {
      return { success: false, message: 'Insufficient V-Bucks balance to purchase this item.' }
    }

    return { success: false, message: rawError }
  } catch (err: any) {
    return { success: false, message: err.message || 'Network error during purchase' }
  }
}

export interface SendGiftParams {
  offerId: string
  receiverId: string
  receiverDisplayName?: string
  itemName?: string
  price: number
  accessToken?: string
  accountId?: string
}

export async function sendGift({
  offerId,
  receiverId,
  receiverDisplayName,
  itemName = 'this item',
  price,
  accessToken,
  accountId
}: SendGiftParams): Promise<{ success: boolean; message: string; code?: string }> {
  const recipientName = receiverDisplayName || 'Friend'

  // 1. Authentication check
  if (!accessToken || !accountId) {
    return { success: false, message: 'Please sign in to an Epic Games account to send gifts.' }
  }

  // 2. Prevent self-gifting
  if (accountId === receiverId) {
    return {
      success: false,
      message: `Cannot send a gift to yourself (${recipientName}). Use the "Buy" button to purchase cosmetics directly for this account.`,
      code: 'SELF_GIFT'
    }
  }

  try {
    let activeToken = accessToken

    // Pre-check recipient eligibility & dynamic bundle pricing via Epic storefront endpoint
    let resolvedPrice = price
    try {
      const eligPath = `/fortnite/api/storefront/v2/gift/check_eligibility/recipient/${encodeURIComponent(receiverId)}/offer/${encodeURIComponent(offerId)}`
      const doElig = (token: string) =>
        fetchFortniteMcp(
          eligPath,
          {
            method: 'GET',
            headers: {
              Authorization: `bearer ${token}`,
              ...EPIC_STOREFRONT_HEADERS
            }
          },
          12000
        )

      let eligRes = await doElig(activeToken)
      if (eligRes.status === 401 || eligRes.status === 403) {
        const refreshed = await forceRefreshAccountToken(accountId)
        if (refreshed?.accessToken) {
          activeToken = refreshed.accessToken
          eligRes = await doElig(activeToken)
        }
      }

      if (eligRes.ok) {
        const eligJson = await eligRes.json().catch(() => null)
        const dynamicPrice = Number(eligJson?.price?.finalPrice)
        if (!Number.isNaN(dynamicPrice) && dynamicPrice >= 0) {
          resolvedPrice = dynamicPrice
        }
      } else if (eligRes.status >= 400 && eligRes.status < 500 && eligRes.status !== 404) {
        const eligErr = await eligRes.json().catch(() => ({}))
        const codeStr = String(eligErr?.errorCode || '').toLowerCase()
        const msgStr = String(eligErr?.errorMessage || '').toLowerCase()
        if (
          codeStr.includes('already_owned') ||
          msgStr.includes('already owns') ||
          msgStr.includes('already own') ||
          Number(eligErr?.numericErrorCode) === 28004
        ) {
          return {
            success: false,
            message: `${recipientName} already owns "${itemName}". Epic Games does not allow duplicate gifting.`,
            code: eligErr?.errorCode || 'ALREADY_OWNED'
          }
        }
        if (codeStr.includes('not_eligible') || msgStr.includes('not eligible') || msgStr.includes('friendship')) {
          return {
            success: false,
            message: `${recipientName} is not eligible to receive gifts yet (48h friendship rule or recipient disabled gifts).`,
            code: eligErr?.errorCode || 'NOT_ELIGIBLE'
          }
        }
      }
    } catch {
      // Proceed to GiftCatalogEntry if eligibility check fails transiently
    }

    const path = `/fortnite/api/game/v2/profile/${accountId}/client/GiftCatalogEntry?profileId=common_core&rvn=-1`

    // Exact Epic Games MCP GiftCatalogEntry payload (with purchaseQuantity & valid wrap template)
    const doGift = (token: string) =>
      fetchFortniteMcp(
        path,
        {
          method: 'POST',
          headers: {
            Authorization: `bearer ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': FORTNITE_USER_AGENT
          },
          body: JSON.stringify({
            offerId,
            purchaseQuantity: 1,
            currency: 'MtxCurrency',
            currencySubType: '',
            expectedTotalPrice: resolvedPrice,
            gameContext: 'FrontEnd.Store',
            receiverAccountIds: [receiverId],
            giftWrapTemplateId: 'GiftBox:gb_default',
            personalMessage: ''
          })
        },
        20000
      )

    let res = await doGift(activeToken)
    if (res.status === 401 || res.status === 403) {
      const refreshed = await forceRefreshAccountToken(accountId)
      if (refreshed?.accessToken) {
        activeToken = refreshed.accessToken
        res = await doGift(activeToken)
      }
    }

    if (res.ok) {
      return { success: true, message: `Gift delivered successfully to ${recipientName}!` }
    }

    // Parse Epic Games error response
    const responseData = await res.json().catch(() => ({}))
    const numericErrorCode = Number(responseData?.numericErrorCode)
    const rawError =
      responseData?.errorMessage ||
      responseData?.errorCode ||
      responseData?.message ||
      `HTTP Error ${res.status}`

    const errorCode = String(responseData?.errorCode || '').toLowerCase()
    const errorMessage = String(responseData?.errorMessage || '').toLowerCase()
    const rawCombined = `${rawError} ${errorCode} ${errorMessage}`.toLowerCase()

    let friendlyMessage = String(rawError)

    if (
      numericErrorCode === 28004 ||
      rawCombined.includes('purchase_not_allowed') ||
      rawCombined.includes('already_owned') ||
      rawCombined.includes('already own') ||
      rawCombined.includes('owns') ||
      rawCombined.includes('item_already_owned') ||
      rawCombined.includes('origination_item_already_owned')
    ) {
      friendlyMessage = `${recipientName} already owns "${itemName}". Epic Games does not allow duplicate gifting.`
    } else if (
      numericErrorCode === 28001 ||
      rawCombined.includes('insufficient_funds') ||
      rawCombined.includes('not_enough_funds') ||
      rawCombined.includes('not_enough_mtx') ||
      rawCombined.includes('insufficient_balance')
    ) {
      friendlyMessage = `Insufficient V-Bucks balance to gift "${itemName}". You need ${price} V-Bucks.`
    } else if (
      numericErrorCode === 28015 ||
      rawCombined.includes('daily_limit') ||
      rawCombined.includes('daily_gift_limit') ||
      rawCombined.includes('max_gifts')
    ) {
      friendlyMessage = `Daily gifting limit reached (5/5 gifts sent today). You can send more gifts after tomorrow's daily shop reset.`
    } else if (
      numericErrorCode === 28014 ||
      rawCombined.includes('not_eligible') ||
      rawCombined.includes('recipient_not_eligible') ||
      rawCombined.includes('friendship')
    ) {
      friendlyMessage = `${recipientName} is not eligible to receive gifts yet (Epic Games requires accounts to be friends for at least 48 hours).`
    } else if (
      rawCombined.includes('two_factor') ||
      rawCombined.includes('2fa') ||
      rawCombined.includes('mfa')
    ) {
      friendlyMessage = `Two-Factor Authentication (2FA) must be enabled on your Epic Games account to send gifts.`
    } else if (rawCombined.includes('allowed_to_send_gifts') || rawCombined.includes('gifting_disabled')) {
      friendlyMessage = `Gifting is currently disabled for this Epic account or region.`
    } else if (res.status === 401 || res.status === 403) {
      friendlyMessage = `Epic Games session expired (401/403). Please re-login to your account.`
    }

    return {
      success: false,
      message: friendlyMessage,
      code: responseData?.errorCode || String(res.status)
    }
  } catch (err: any) {
    return {
      success: false,
      message: err.message ? `Network connection error: ${err.message}` : 'Failed to reach Epic Games gifting servers.',
      code: 'NETWORK_ERROR'
    }
  }
}
