import type { LiveAgentCard } from '../protocol'
import type { UiMessages } from './i18n'

export type MascotSpecies =
  | 'shiba'
  | 'cat'
  | 'penguin'
  | 'frog'
  | 'bunny'
  | 'bear'
  | 'fox'
  | 'duck'

export type MascotAccessory = 'none' | 'headband' | 'goggles' | 'leaf' | 'bow' | 'headphones'

export interface MascotPalette {
  id: string
  main: string
  dark: string
  light: string
  tint: string
}

export interface SessionMascot {
  species: MascotSpecies
  palette: MascotPalette
  accessory: MascotAccessory
  signature: string
}

export const MASCOT_SPECIES: readonly MascotSpecies[] = [
  'shiba',
  'cat',
  'penguin',
  'frog',
  'bunny',
  'bear',
  'fox',
  'duck'
]

export const MASCOT_PALETTES: readonly MascotPalette[] = [
  { id: 'amber', main: '#fbbf24', dark: '#d97706', light: '#fef3c7', tint: 'rgba(245, 158, 11, 0.16)' },
  { id: 'orange', main: '#fb923c', dark: '#ea580c', light: '#ffedd5', tint: 'rgba(249, 115, 22, 0.16)' },
  { id: 'mint', main: '#34d399', dark: '#059669', light: '#d1fae5', tint: 'rgba(16, 185, 129, 0.16)' },
  { id: 'sky', main: '#38bdf8', dark: '#0284c7', light: '#e0f2fe', tint: 'rgba(56, 189, 248, 0.16)' },
  { id: 'violet', main: '#c084fc', dark: '#9333ea', light: '#f3e8ff', tint: 'rgba(168, 85, 247, 0.16)' },
  { id: 'pink', main: '#f472b6', dark: '#db2777', light: '#fce7f3', tint: 'rgba(236, 72, 153, 0.16)' },
  { id: 'coral', main: '#fb7185', dark: '#e11d48', light: '#ffe4e6', tint: 'rgba(244, 63, 94, 0.16)' },
  { id: 'lime', main: '#a3e635', dark: '#65a30d', light: '#ecfccb', tint: 'rgba(132, 204, 22, 0.16)' }
]

export const MASCOT_ACCESSORIES: readonly MascotAccessory[] = [
  'none',
  'headband',
  'goggles',
  'leaf',
  'bow',
  'headphones'
]

export const BOT_TONE_COUNT = 6

function hashString(input: string): number {
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

export function normalizeBotName(botName: string | null | undefined): string | null {
  if (typeof botName !== 'string') return null
  const trimmed = botName.trim()
  return trimmed ? trimmed : null
}

export function getBotToneIndex(botName: string): number {
  return hashString(botName.trim()) % BOT_TONE_COUNT
}

function escapeRaceHtml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function renderBotPillHtml(botName: string | null | undefined, extraClass = ''): string {
  const clean = normalizeBotName(botName)
  if (!clean) return ''
  const tone = getBotToneIndex(clean)
  const cls = extraClass
    ? `tp-bot-pill tp-bot-tone-${tone} ${extraClass}`
    : `tp-bot-pill tp-bot-tone-${tone}`
  return `<span class="${cls}" title="${escapeRaceHtml(clean)}"><i class="tp-bot-dot" aria-hidden="true"></i><span class="tp-bot-name">${escapeRaceHtml(clean)}</span></span>`
}

const RACE_FLAG_ICON_SVG =
  '<svg class="tp-race-chrome-ico tp-race-flag-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 2.5v11"/><path d="M3 3h9.5l-1.8 3.25L12.5 9.5H3"/></svg>'

const RACE_CROWN_ICON_SVG =
  '<svg class="tp-race-chrome-ico tp-race-crown-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 11.5L3.8 5l3 2.6L8 4l1.2 3.6 3-2.6 1.3 6.5H2.5z"/><path d="M3 13.5h10"/></svg>'

const RACE_RUNNER_CROWN_SVG =
  '<svg class="tp-race-crown-svg" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M2.2 11.6L3.4 5l3.1 2.7L8 3.8l1.5 3.9L12.6 5l1.2 6.6H2.2zM2.8 13h10.4a.7.7 0 0 1 0 1.4H2.8a.7.7 0 0 1 0-1.4z"/></svg>'

const RACE_THINKING_ICON_SVG =
  '<svg class="tp-race-chrome-ico tp-race-think-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5a5 5 0 0 1 0 10H5.2l-2.2 1.5.5-2.4A5 5 0 0 1 8 2.5z"/><circle cx="6" cy="7.5" r="0.65" fill="currentColor" stroke="none"/><circle cx="8" cy="7.5" r="0.65" fill="currentColor" stroke="none"/><circle cx="10" cy="7.5" r="0.65" fill="currentColor" stroke="none"/></svg>'

const RACE_WAITING_ICON_SVG =
  '<svg class="tp-race-chrome-ico tp-race-wait-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M6.4 6v4"/><path d="M9.6 6v4"/></svg>'

const RACE_BLOCKED_ICON_SVG =
  '<svg class="tp-race-chrome-ico tp-race-block-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.4L14 13H2L8 2.4z"/><path d="M8 6.4v3"/><circle cx="8" cy="11.2" r="0.65" fill="currentColor" stroke="none"/></svg>'

/**
 * Deterministically assigns a visually distinct cute mascot to each active
 * runtime session key:
 * - <= 8 concurrent sessions: unique species (never two of the same animal)
 * - 9..64 concurrent sessions: unique (species, palette)
 * - 65..384 concurrent sessions: unique (species, palette, accessory)
 */
export function assignSessionMascots(sessionKeys: string[]): Map<string, SessionMascot> {
  const uniqueSorted = Array.from(new Set(sessionKeys)).sort()
  const assigned = new Map<string, SessionMascot>()
  const usedSpecies = new Set<MascotSpecies>()
  const usedSpeciesPalette = new Set<string>()
  const usedFull = new Set<string>()

  const sLen = MASCOT_SPECIES.length
  const pLen = MASCOT_PALETTES.length
  const aLen = MASCOT_ACCESSORIES.length

  for (const key of uniqueSorted) {
    const h = hashString(key)
    const baseS = h % sLen
    const baseP = (h >>> 3) % pLen
    const baseA = (h >>> 6) % aLen

    let chosenSpecies = MASCOT_SPECIES[baseS]
    let chosenPalette = MASCOT_PALETTES[baseP]
    let chosenAccessory = MASCOT_ACCESSORIES[baseA]
    let placed = false

    // Tier 1: unique animal species
    if (usedSpecies.size < sLen) {
      for (let i = 0; i < sLen; i++) {
        const sp = MASCOT_SPECIES[(baseS + i) % sLen]
        if (!usedSpecies.has(sp)) {
          chosenSpecies = sp
          chosenPalette = MASCOT_PALETTES[(baseP + i) % pLen]
          chosenAccessory = MASCOT_ACCESSORIES[baseA]
          placed = true
          break
        }
      }
    }

    // Tier 2: unique (species, palette)
    if (!placed && usedSpeciesPalette.size < sLen * pLen) {
      outer2: for (let si = 0; si < sLen; si++) {
        const sp = MASCOT_SPECIES[(baseS + si) % sLen]
        for (let pi = 0; pi < pLen; pi++) {
          const pal = MASCOT_PALETTES[(baseP + pi) % pLen]
          const spKey = `${sp}:${pal.id}`
          if (!usedSpeciesPalette.has(spKey)) {
            chosenSpecies = sp
            chosenPalette = pal
            chosenAccessory = MASCOT_ACCESSORIES[(baseA + pi) % aLen]
            placed = true
            break outer2
          }
        }
      }
    }

    // Tier 3: unique (species, palette, accessory)
    if (!placed) {
      outer3: for (let ai = 0; ai < aLen; ai++) {
        const acc = MASCOT_ACCESSORIES[(baseA + ai) % aLen]
        for (let si = 0; si < sLen; si++) {
          const sp = MASCOT_SPECIES[(baseS + si) % sLen]
          for (let pi = 0; pi < pLen; pi++) {
            const pal = MASCOT_PALETTES[(baseP + pi) % pLen]
            const fullKey = `${sp}:${pal.id}:${acc}`
            if (!usedFull.has(fullKey)) {
              chosenSpecies = sp
              chosenPalette = pal
              chosenAccessory = acc
              placed = true
              break outer3
            }
          }
        }
      }
    }

    const signature = `${chosenSpecies}:${chosenPalette.id}:${chosenAccessory}`
    usedSpecies.add(chosenSpecies)
    usedSpeciesPalette.add(`${chosenSpecies}:${chosenPalette.id}`)
    usedFull.add(signature)
    assigned.set(key, {
      species: chosenSpecies,
      palette: chosenPalette,
      accessory: chosenAccessory,
      signature
    })
  }

  return assigned
}

function renderAccessorySvg(accessory: MascotAccessory, dark: string): string {
  switch (accessory) {
    case 'headband':
      return `<rect x="9.5" y="12.2" width="17" height="2.4" rx="1.2" fill="#ef4444"/><path d="M26 13.4L29.5 11.8L29.2 14.6Z" fill="#ef4444"/>`
    case 'goggles':
      return `<rect x="11.2" y="14.4" width="5.8" height="4.2" rx="2" fill="#e0f2fe" stroke="#0f172a" stroke-width="1.1"/><rect x="19" y="14.4" width="5.8" height="4.2" rx="2" fill="#e0f2fe" stroke="#0f172a" stroke-width="1.1"/><line x1="17" y1="16.5" x2="19" y2="16.5" stroke="#0f172a" stroke-width="1.2"/>`
    case 'leaf':
      return `<path d="M18 10.2C18 7 20.8 4.8 23.6 5.5C23.2 8.2 20.8 10.2 18 10.2Z" fill="#22c55e"/><line x1="18" y1="10.5" x2="17.5" y2="8.2" stroke="#15803d" stroke-width="1.2" stroke-linecap="round"/>`
    case 'bow':
      return `<path d="M18 10.8L14 8.5V13.1Z" fill="#f43f5e"/><path d="M18 10.8L22 8.5V13.1Z" fill="#f43f5e"/><circle cx="18" cy="10.8" r="1.4" fill="#ffe4e6"/>`
    case 'headphones':
      return `<path d="M8.5 19C8.5 12.2 12.6 8.2 18 8.2C23.4 8.2 27.5 12.2 27.5 19" stroke="${dark}" stroke-width="2" fill="none"/><rect x="6.5" y="17.2" width="3.2" height="5.6" rx="1.6" fill="#0f172a"/><rect x="26.3" y="17.2" width="3.2" height="5.6" rx="1.6" fill="#0f172a"/>`
    default:
      return ''
  }
}

export function renderMascotSvg(mascot: SessionMascot, className = 'tp-race-mascot'): string {
  const { main, dark, light } = mascot.palette
  let body = ''

  switch (mascot.species) {
    case 'shiba':
      body = `
        <path d="M10 14L8 7L15 10Z" fill="${dark}"/><path d="M26 14L28 7L21 10Z" fill="${dark}"/>
        <rect x="8.5" y="10" width="19" height="19" rx="9" fill="${main}"/>
        <ellipse cx="18" cy="22.5" rx="7" ry="5.2" fill="${light}"/>
        <circle cx="14.2" cy="17.5" r="1.6" fill="#1e293b"/><circle cx="21.8" cy="17.5" r="1.6" fill="#1e293b"/>
        <circle cx="14.7" cy="17" r="0.55" fill="#fff"/><circle cx="22.3" cy="17" r="0.55" fill="#fff"/>
        <ellipse cx="18" cy="20.4" rx="1.5" ry="1" fill="#1e293b"/>
        <path d="M16.5 22.4Q18 23.6 19.5 22.4" stroke="#1e293b" stroke-width="1.2" stroke-linecap="round"/>
        <circle cx="13.5" cy="29.3" r="2" fill="${dark}"/><circle cx="22.5" cy="29.3" r="2" fill="${dark}"/>`
      break
    case 'cat':
      body = `
        <path d="M10 14L8.5 7.2L15 10.4Z" fill="${dark}"/><path d="M26 14L27.5 7.2L21 10.4Z" fill="${dark}"/>
        <path d="M10.8 12.6L9.9 9.2L13.5 10.8Z" fill="${light}"/><path d="M25.2 12.6L26.1 9.2L22.5 10.8Z" fill="${light}"/>
        <rect x="8.5" y="10.5" width="19" height="18.5" rx="9" fill="${main}"/>
        <circle cx="14.5" cy="18" r="1.6" fill="#1e293b"/><circle cx="21.8" cy="18" r="1.6" fill="#1e293b"/>
        <circle cx="15" cy="17.4" r="0.55" fill="#fff"/><circle cx="22.3" cy="17.4" r="0.55" fill="#fff"/>
        <ellipse cx="11.6" cy="20.2" rx="1.5" ry="0.9" fill="#f43f5e" opacity="0.45"/>
        <ellipse cx="24.4" cy="20.2" rx="1.5" ry="0.9" fill="#f43f5e" opacity="0.45"/>
        <path d="M16.9 20.2Q18.1 21.6 19.3 20.2" stroke="#1e293b" stroke-width="1.2" stroke-linecap="round"/>
        <circle cx="13.5" cy="29.3" r="2" fill="${dark}"/><circle cx="22.5" cy="29.3" r="2" fill="${dark}"/>`
      break
    case 'penguin':
      body = `
        <rect x="9" y="9" width="18" height="20" rx="9" fill="${dark}"/>
        <ellipse cx="18" cy="21" rx="6.4" ry="7.2" fill="${light}"/>
        <circle cx="14.4" cy="15.8" r="1.5" fill="#0f172a"/><circle cx="21.6" cy="15.8" r="1.5" fill="#0f172a"/>
        <circle cx="14.9" cy="15.3" r="0.55" fill="#fff"/><circle cx="22.1" cy="15.3" r="0.55" fill="#fff"/>
        <path d="M16 18.2L18 20.4L20 18.2Z" fill="#fb923c"/>
        <ellipse cx="13.5" cy="29.5" rx="2.6" ry="1.4" fill="#fb923c"/><ellipse cx="22.5" cy="29.5" rx="2.6" ry="1.4" fill="#fb923c"/>`
      break
    case 'frog':
      body = `
        <circle cx="12.5" cy="11.5" r="4" fill="${main}"/><circle cx="23.5" cy="11.5" r="4" fill="${main}"/>
        <circle cx="12.5" cy="11.5" r="2.1" fill="#fff"/><circle cx="23.5" cy="11.5" r="2.1" fill="#fff"/>
        <circle cx="12.9" cy="11.5" r="1.15" fill="#0f172a"/><circle cx="23.9" cy="11.5" r="1.15" fill="#0f172a"/>
        <rect x="8.5" y="12.5" width="19" height="16.5" rx="8.2" fill="${main}"/>
        <ellipse cx="18" cy="23.2" rx="6" ry="4" fill="${light}"/>
        <path d="M15.2 19.2Q18 21.4 20.8 19.2" stroke="${dark}" stroke-width="1.3" stroke-linecap="round"/>
        <circle cx="13.5" cy="29.3" r="2" fill="${dark}"/><circle cx="22.5" cy="29.3" r="2" fill="${dark}"/>`
      break
    case 'bunny':
      body = `
        <rect x="11" y="4.5" width="4.2" height="10" rx="2.1" fill="${main}"/><rect x="20.8" y="4.5" width="4.2" height="10" rx="2.1" fill="${main}"/>
        <rect x="12.2" y="6.2" width="1.8" height="6.2" rx="0.9" fill="${light}"/><rect x="22" y="6.2" width="1.8" height="6.2" rx="0.9" fill="${light}"/>
        <rect x="9" y="12" width="18" height="17" rx="8.5" fill="${main}"/>
        <circle cx="14.5" cy="19.2" r="1.5" fill="#1e293b"/><circle cx="21.5" cy="19.2" r="1.5" fill="#1e293b"/>
        <circle cx="15" cy="18.7" r="0.5" fill="#fff"/><circle cx="22" cy="18.7" r="0.5" fill="#fff"/>
        <path d="M16.9 21.5Q18 22.6 19.1 21.5" stroke="#1e293b" stroke-width="1.2" stroke-linecap="round"/>
        <circle cx="13.5" cy="29.3" r="2" fill="${dark}"/><circle cx="22.5" cy="29.3" r="2" fill="${dark}"/>`
      break
    case 'bear':
      body = `
        <circle cx="11" cy="11.5" r="3.5" fill="${dark}"/><circle cx="25" cy="11.5" r="3.5" fill="${dark}"/>
        <circle cx="11" cy="11.5" r="1.6" fill="${light}"/><circle cx="25" cy="11.5" r="1.6" fill="${light}"/>
        <rect x="8.5" y="10.5" width="19" height="18.5" rx="9" fill="${main}"/>
        <ellipse cx="18" cy="21.5" rx="4.6" ry="3.4" fill="${light}"/>
        <circle cx="14.3" cy="17.8" r="1.5" fill="#1e293b"/><circle cx="21.7" cy="17.8" r="1.5" fill="#1e293b"/>
        <ellipse cx="18" cy="20.4" rx="1.4" ry="0.95" fill="#1e293b"/>
        <circle cx="13.5" cy="29.3" r="2" fill="${dark}"/><circle cx="22.5" cy="29.3" r="2" fill="${dark}"/>`
      break
    case 'fox':
      body = `
        <path d="M9.5 14L7.5 6.5L15.5 10.2Z" fill="${main}"/><path d="M26.5 14L28.5 6.5L20.5 10.2Z" fill="${main}"/>
        <path d="M9 9.5L8.2 7.2L11.2 8.6Z" fill="#1e293b"/><path d="M27 9.5L27.8 7.2L24.8 8.6Z" fill="#1e293b"/>
        <rect x="8.5" y="10.5" width="19" height="18.5" rx="9" fill="${main}"/>
        <path d="M9.5 21.5Q18 28.5 26.5 21.5Q26.5 29 18 29Q9.5 29 9.5 21.5Z" fill="${light}"/>
        <circle cx="14.3" cy="17.8" r="1.5" fill="#1e293b"/><circle cx="21.7" cy="17.8" r="1.5" fill="#1e293b"/>
        <ellipse cx="18" cy="21" rx="1.5" ry="1" fill="#1e293b"/>
        <circle cx="13.5" cy="29.3" r="2" fill="${dark}"/><circle cx="22.5" cy="29.3" r="2" fill="${dark}"/>`
      break
    case 'duck':
      body = `
        <path d="M16.5 9.2Q18 6 20 8.8" stroke="${dark}" stroke-width="1.8" stroke-linecap="round"/>
        <rect x="8.5" y="10" width="19" height="19" rx="9" fill="${main}"/>
        <circle cx="14.4" cy="17.2" r="1.5" fill="#0f172a"/><circle cx="21.6" cy="17.2" r="1.5" fill="#0f172a"/>
        <circle cx="14.9" cy="16.7" r="0.5" fill="#fff"/><circle cx="22.1" cy="16.7" r="0.5" fill="#fff"/>
        <ellipse cx="18" cy="20.6" rx="3.5" ry="1.8" fill="#fb923c"/>
        <ellipse cx="13.5" cy="29.4" rx="2.5" ry="1.4" fill="#fb923c"/><ellipse cx="22.5" cy="29.4" rx="2.5" ry="1.4" fill="#fb923c"/>`
      break
  }

  const acc = renderAccessorySvg(mascot.accessory, dark)
  return `<svg class="${escapeRaceHtml(className)}" viewBox="0 0 36 36" fill="none" aria-hidden="true">${body}${acc}</svg>`
}

function truncateRaceLabel(title: string, maxLen = 18): string {
  const clean = title.trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

export interface RaceSquad {
  lead: LiveAgentCard
  subagents: LiveAgentCard[]
  totalRate: number
  isOrphan: boolean
}

export function buildActiveRaceSquads(
  agents: LiveAgentCard[],
  subagents: LiveAgentCard[]
): {
  squads: RaceSquad[]
  mascotByKey: Map<string, SessionMascot>
  totalActiveCount: number
} {
  const byKey = new Map<string, LiveAgentCard>()
  for (const card of [...agents, ...subagents]) {
    if (!byKey.has(card.sessionKey)) {
      byKey.set(card.sessionKey, card)
    }
  }

  // Safe parent map (cycle-free)
  const parentByChild = new Map<string, string>()
  for (const child of subagents) {
    const parent = child.parentSessionKey
    if (!parent || !byKey.has(parent) || parent === child.sessionKey) continue
    let ancestor: string | undefined = parent
    while (ancestor && ancestor !== child.sessionKey) {
      ancestor = parentByChild.get(ancestor)
    }
    if (ancestor !== child.sessionKey) {
      parentByChild.set(child.sessionKey, parent)
    }
  }

  const findActiveRootKey = (key: string): string | null => {
    let cur: string | undefined = parentByChild.get(key)
    let highestActive: string | null = null
    while (cur) {
      const card = byKey.get(cur)
      if (card && card.state !== 'done') {
        highestActive = cur
      }
      cur = parentByChild.get(cur)
    }
    return highestActive
  }

  const activeCards = Array.from(byKey.values()).filter((card) => card.state !== 'done')
  if (activeCards.length === 0) {
    return { squads: [], mascotByKey: new Map(), totalActiveCount: 0 }
  }

  const squadMap = new Map<string, { lead: LiveAgentCard; subagents: LiveAgentCard[]; isOrphan: boolean }>()

  // First pass: register every active root / top-most orphan as a squad lead
  for (const card of activeCards) {
    const rootKey = findActiveRootKey(card.sessionKey)
    if (!rootKey) {
      const isOrphan = Boolean(card.parentSessionKey)
      squadMap.set(card.sessionKey, { lead: card, subagents: [], isOrphan })
    }
  }

  // Second pass: attach active descendants to their active root squad lead
  for (const card of activeCards) {
    const rootKey = findActiveRootKey(card.sessionKey)
    if (rootKey) {
      const squad = squadMap.get(rootKey)
      if (squad) {
        squad.subagents.push(card)
      }
    }
  }

  const squads: RaceSquad[] = Array.from(squadMap.values()).map((entry) => {
    const sortedSubs = [...entry.subagents].sort(
      (a, b) => b.liveOutRate - a.liveOutRate || a.sessionKey.localeCompare(b.sessionKey)
    )
    const totalRate =
      entry.lead.liveOutRate + sortedSubs.reduce((sum, child) => sum + child.liveOutRate, 0)
    return {
      lead: entry.lead,
      subagents: sortedSubs,
      totalRate,
      isOrphan: entry.isOrphan
    }
  })

  // Assign unique species/palette to each squad lead
  const mascotByKey = assignSessionMascots(squads.map((sq) => sq.lead.sessionKey))

  // Children inherit their lead's species & palette and receive distinct accessories
  for (const sq of squads) {
    const leadMascot = mascotByKey.get(sq.lead.sessionKey)
    if (!leadMascot || sq.subagents.length === 0) continue
    const childAccessories = MASCOT_ACCESSORIES.filter((acc) => acc !== leadMascot.accessory)
    const stableChildren = [...sq.subagents].sort((a, b) => a.sessionKey.localeCompare(b.sessionKey))
    stableChildren.forEach((child, idx) => {
      const acc = childAccessories[idx % childAccessories.length] ?? leadMascot.accessory
      mascotByKey.set(child.sessionKey, {
        species: leadMascot.species,
        palette: leadMascot.palette,
        accessory: acc,
        signature: `${leadMascot.species}:${leadMascot.palette.id}:${acc}`
      })
    })
  }

  return { squads, mascotByKey, totalActiveCount: activeCards.length }
}

export type LiveBotFilter =
  | { kind: 'all' }
  | { kind: 'bot'; botName: string }
  | { kind: 'manual' }

export interface BotGroupSummary {
  botName: string
  count: number
  tone: number
}

export function summarizeSquadBots(squads: RaceSquad[]): {
  botGroups: BotGroupSummary[]
  manualCount: number
  totalCount: number
} {
  const counts = new Map<string, number>()
  let manualCount = 0
  for (const sq of squads) {
    const bot = normalizeBotName(sq.lead.botName)
    if (bot) {
      counts.set(bot, (counts.get(bot) ?? 0) + 1)
    } else {
      manualCount++
    }
  }
  const botGroups: BotGroupSummary[] = Array.from(counts.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([botName, count]) => ({
      botName,
      count,
      tone: getBotToneIndex(botName)
    }))
  return { botGroups, manualCount, totalCount: squads.length }
}

export function resolveEffectiveLiveBotFilter(
  squads: RaceSquad[],
  filter?: LiveBotFilter
): LiveBotFilter {
  if (!filter || filter.kind === 'all') return { kind: 'all' }
  const { botGroups, manualCount } = summarizeSquadBots(squads)
  if (botGroups.length === 0) return { kind: 'all' }
  if (filter.kind === 'bot') {
    return botGroups.some((g) => g.botName === filter.botName) ? filter : { kind: 'all' }
  }
  return manualCount > 0 ? filter : { kind: 'all' }
}

export function matchesLiveBotFilter(
  botName: string | null | undefined,
  filter: LiveBotFilter
): boolean {
  if (filter.kind === 'all') return true
  const clean = normalizeBotName(botName)
  if (filter.kind === 'manual') return clean === null
  return clean === filter.botName
}

function formatRaceWorkspaceLabel(card: LiveAgentCard): string {
  const project = card.projectName?.trim() || ''
  const workspace = card.workspaceName?.trim() || ''
  if (project && workspace && project !== workspace) {
    return `${project} / ${workspace}`
  }
  return workspace || project || ''
}

export function renderSessionRaceTrackHtml(
  squads: RaceSquad[],
  mascotByKey: Map<string, SessionMascot>,
  formatRate: (rate: number) => string,
  msg: UiMessages,
  activeFilter: LiveBotFilter = { kind: 'all' },
  pinnedTipSessionKey: string | null = null
): string {
  if (squads.length === 0) return ''

  const effectiveFilter = resolveEffectiveLiveBotFilter(squads, activeFilter)
  const { botGroups, manualCount, totalCount } = summarizeSquadBots(squads)

  const totalActiveCount = squads.reduce((sum, sq) => sum + 1 + sq.subagents.length, 0)
  const hasAnySubagents = squads.some((sq) => sq.subagents.length > 0)
  const maxRate = Math.max(...squads.map((sq) => sq.totalRate), 60)

  const workingSquads = squads.filter(
    (sq) => sq.lead.state === 'working' || sq.subagents.some((c) => c.state === 'working')
  )
  const sprintingSquads = squads.filter((sq) => sq.totalRate > 0)
  const leader =
    sprintingSquads.length > 0
      ? [...sprintingSquads].sort(
          (a, b) =>
            b.totalRate - a.totalRate ||
            b.lead.tokens.total - a.lead.tokens.total
        )[0]
      : null
  const anyMoving = sprintingSquads.length > 0

  const leaderSuffix = leader && leader.subagents.length > 0 ? ` (+${leader.subagents.length})` : ''
  const leaderBotName = leader ? normalizeBotName(leader.lead.botName) : null
  const leaderBotPill = leaderBotName ? renderBotPillHtml(leaderBotName, 'tp-bot-pill-xs') : ''
  const leaderTitleAttr = leader
    ? leaderBotName
      ? `${leaderBotName} · ${leader.lead.title}`
      : leader.lead.title
    : ''
  const leaderHtml = leader
    ? `<span class="tp-race-leader" title="${escapeRaceHtml(leaderTitleAttr)}">${RACE_CROWN_ICON_SVG}${leaderBotPill}<span class="tp-race-leader-text">${escapeRaceHtml(truncateRaceLabel(leader.lead.title, 15))}${leaderSuffix} · ${escapeRaceHtml(formatRate(leader.totalRate))}</span></span>`
    : workingSquads.length > 0
      ? `<span class="tp-race-leader tp-race-leader-idle">${RACE_THINKING_ICON_SVG}<span class="tp-race-leader-text">${escapeRaceHtml(msg.raceThinking(workingSquads.length))}</span></span>`
      : `<span class="tp-race-leader tp-race-leader-idle">${RACE_WAITING_ICON_SVG}<span class="tp-race-leader-text">${escapeRaceHtml(msg.raceWaiting(squads.length))}</span></span>`

  const trackTitle = hasAnySubagents
    ? `${RACE_FLAG_ICON_SVG}<span>${escapeRaceHtml(msg.liveRaceLabel)} · ${squads.length} (${totalActiveCount})</span>`
    : `${RACE_FLAG_ICON_SVG}<span>${escapeRaceHtml(msg.liveRaceLabel)} · ${squads.length}</span>`

  const runnersHtml = squads
    .map((sq, idx) => {
      const leadMascot = mascotByKey.get(sq.lead.sessionKey)
      if (!leadMascot) return ''

      const botName = normalizeBotName(sq.lead.botName)
      const botTone = botName ? getBotToneIndex(botName) : null
      const isFilterDim =
        effectiveFilter.kind !== 'all' && !matchesLiveBotFilter(botName, effectiveFilter)

      const isWorking =
        sq.lead.state === 'working' || sq.subagents.some((c) => c.state === 'working')
      const isSprinting = sq.totalRate > 0
      const isLeader = Boolean(leader && leader.lead.sessionKey === sq.lead.sessionKey)

      let pct: number
      if (isSprinting) {
        pct = Math.round(24 + Math.min(1, sq.totalRate / maxRate) * 60)
      } else if (isWorking) {
        pct = 20 + ((idx * 6) % 14)
      } else {
        pct = 10 + ((idx * 5) % 12)
      }
      const bottomPx = 4 + (idx % 2) * 3
      const stateCls = isSprinting
        ? 'tp-race-sprinting'
        : isWorking
          ? 'tp-race-thinking'
          : 'tp-race-waiting'
      const emoteHtml = isSprinting
        ? ''
        : isWorking
          ? `<span class="tp-race-emote tp-race-emote-thinking" aria-hidden="true">${RACE_THINKING_ICON_SVG}</span>`
          : sq.lead.state === 'blocked'
            ? `<span class="tp-race-emote tp-race-emote-blocked" aria-hidden="true">${RACE_BLOCKED_ICON_SVG}</span>`
            : `<span class="tp-race-emote tp-race-emote-waiting" aria-hidden="true">${RACE_WAITING_ICON_SVG}</span>`

      const subSummary =
        sq.subagents.length > 0
          ? ` (${msg.raceSubagentsShort(sq.subagents.length)}: ${sq.subagents
              .slice(0, 2)
              .map((c) => `${truncateRaceLabel(c.title, 12)} ${formatRate(c.liveOutRate)}`)
              .join(', ')}${sq.subagents.length > 2 ? ', …' : ''})`
          : ''
      const ratePart = isWorking ? formatRate(sq.totalRate) : msg.states[sq.lead.state]
      const workspaceLabel = formatRaceWorkspaceLabel(sq.lead)
      const ariaParts = [
        botName ?? msg.raceManualWorkspace,
        truncateRaceLabel(sq.lead.title, 24),
        ratePart,
        workspaceLabel,
        subSummary.trim()
      ].filter(Boolean)
      const ariaLabel = ariaParts.join(' · ')
      const tipAlignCls = pct <= 36 ? ' tp-race-tip-left' : pct >= 64 ? ' tp-race-tip-right' : ''
      const tipInstantCls =
        pinnedTipSessionKey && pinnedTipSessionKey === sq.lead.sessionKey
          ? ' tp-race-tip-instant'
          : ''

      const tipHeaderOwner = botName
        ? renderBotPillHtml(botName, 'tp-bot-pill-tip')
        : `<span class="tp-race-tip-manual">${escapeRaceHtml(msg.raceManualWorkspace)}</span>`
      const tipMetaParts = [
        workspaceLabel,
        sq.subagents.length > 0 ? msg.raceSubagentsShort(sq.subagents.length) : ''
      ].filter(Boolean)
      const tipHtml = `
        <span class="tp-race-tip${tipAlignCls}${tipInstantCls}" role="tooltip">
          <span class="tp-race-tip-hdr">${tipHeaderOwner}<span class="tp-race-tip-rate">${escapeRaceHtml(ratePart)}</span></span>
          <span class="tp-race-tip-title">${escapeRaceHtml(truncateRaceLabel(sq.lead.title, 28))}</span>
          ${tipMetaParts.length > 0 ? `<span class="tp-race-tip-meta">${escapeRaceHtml(tipMetaParts.join(' · '))}</span>` : ''}
        </span>
      `

      const visibleSubs = sq.subagents.slice(0, 3)
      const overflowCount = sq.subagents.length - visibleSubs.length
      const ducklingsHtml =
        visibleSubs.length > 0
          ? `<span class="tp-race-ducklings" aria-hidden="true">${
              overflowCount > 0
                ? `<span class="tp-race-more" style="background:${leadMascot.palette.dark}">+${overflowCount}</span>`
                : ''
            }${visibleSubs
              .map((child) => {
                const cm = mascotByKey.get(child.sessionKey) ?? leadMascot
                return `<span class="tp-race-duckling">${renderMascotSvg(cm, 'tp-race-duckling-svg')}</span>`
              })
              .join('')}</span>`
          : ''

      const wakeHtml = isWorking
        ? `<span class="tp-race-wake${isSprinting ? ' tp-race-wake-fast' : ''}${botTone !== null ? ` tp-bot-tone-${botTone}` : ''}" aria-hidden="true"></span>`
        : ''
      const botPinHtml =
        botTone !== null
          ? `<span class="tp-race-bot-pin tp-bot-tone-${botTone}" aria-hidden="true"></span>`
          : ''

      return `
        <div
          class="tp-race-runner tp-race-train ${stateCls}${botTone !== null ? ` tp-bot-tone-${botTone}` : ''}${isFilterDim ? ' tp-filter-dim' : ''}"
          role="button"
          tabindex="0"
          data-race-agent-key="${escapeRaceHtml(sq.lead.sessionKey)}"
          data-bot-kind="${botName ? 'bot' : 'manual'}"
          data-bot="${escapeRaceHtml(botName ?? '')}"
          aria-label="${escapeRaceHtml(ariaLabel)}"
          style="left:${pct}%;bottom:${bottomPx}px"
        >
          ${tipHtml}
          ${wakeHtml}
          ${ducklingsHtml}
          <span class="tp-race-train-lead">
            ${isLeader ? `<span class="tp-race-crown" aria-hidden="true">${RACE_RUNNER_CROWN_SVG}</span>` : ''}
            ${emoteHtml}
            ${renderMascotSvg(leadMascot, sq.isOrphan ? 'tp-race-mascot tp-race-mascot-orphan' : 'tp-race-mascot')}
            ${botPinHtml}
          </span>
        </div>
      `
    })
    .join('')

  const filterStripHtml =
    botGroups.length > 0
      ? `
        <div class="tp-bot-filter-strip" role="group" aria-label="${escapeRaceHtml(msg.raceFilterAriaLabel)}">
          <button
            type="button"
            class="tp-bot-chip${effectiveFilter.kind === 'all' ? ' active' : ''}"
            data-bot-filter-kind="all"
            data-bot-filter=""
            aria-pressed="${effectiveFilter.kind === 'all' ? 'true' : 'false'}"
          >
            <span>${escapeRaceHtml(msg.raceFilterAll)}</span>
            <span class="tp-bot-chip-count">${totalCount}</span>
          </button>
          ${botGroups
            .map((group) => {
              const isSelected =
                effectiveFilter.kind === 'bot' && effectiveFilter.botName === group.botName
              return `<button type="button" class="tp-bot-chip tp-bot-tone-${group.tone}${isSelected ? ' active' : ''}" data-bot-filter-kind="bot" data-bot-filter="${escapeRaceHtml(group.botName)}" aria-pressed="${isSelected ? 'true' : 'false'}" title="${escapeRaceHtml(group.botName)}"><i class="tp-bot-dot" aria-hidden="true"></i><span class="tp-bot-chip-name">${escapeRaceHtml(group.botName)}</span><span class="tp-bot-chip-count">${group.count}</span></button>`
            })
            .join('')}
          ${
            manualCount > 0
              ? `<button type="button" class="tp-bot-chip tp-bot-chip-manual${effectiveFilter.kind === 'manual' ? ' active' : ''}" data-bot-filter-kind="manual" data-bot-filter="" aria-pressed="${effectiveFilter.kind === 'manual' ? 'true' : 'false'}"><i class="tp-bot-dot tp-bot-dot-manual" aria-hidden="true"></i><span>${escapeRaceHtml(msg.raceFilterManual)}</span><span class="tp-bot-chip-count">${manualCount}</span></button>`
              : ''
          }
        </div>
      `
      : ''

  return `
    <div class="tp-race-card">
      <div class="tp-race-top">
        <span class="tp-race-label">${trackTitle}</span>
        ${leaderHtml}
      </div>
      <div class="tp-race-stage">
        <div class="tp-race-ticks" aria-hidden="true">
          <span class="tp-race-tick" style="left:25%"></span>
          <span class="tp-race-tick" style="left:50%"></span>
          <span class="tp-race-tick" style="left:75%"></span>
        </div>
        <div class="tp-race-road${anyMoving ? '' : ' tp-race-road-paused'}"></div>
        <div class="tp-race-finish" aria-hidden="true"></div>
        ${runnersHtml}
      </div>
      ${filterStripHtml}
    </div>
  `
}
