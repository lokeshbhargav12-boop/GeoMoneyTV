import { prisma } from '@/lib/prisma'
import { getAiModel } from '@/lib/get-ai-model'
import { COMPLIANCE_PROMPT, enforceCompliance } from '@/lib/compliance-engine'
import { generatePdfFromHtml } from '@/lib/pdf-generator'
import {
  formatArticlesForPrompt,
  formatMaterialsForPrompt,
  formatTickersForPrompt,
  loadNewsletterData,
  reconcileMaterialHighlights,
  selectMarketSnapshotTickers,
  type NewsletterTicker,
} from '@/lib/newsletter-data-service'
import nodemailer from 'nodemailer'

// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers
// ─────────────────────────────────────────────────────────────────────────────

async function fetchOpenRouterWithRetry(
  body: Record<string, any>,
  apiKey: string,
  maxRetries = 3,
): Promise<any> {
  const headers: Record<string, string> = {
    'Authorization': `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'HTTP-Referer': 'https://geomoneytv.com',
    'X-Title': 'GeoMoney Intelligence Report',
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })

    if (res.ok) {
      const data = await res.json()
      const content: string = data?.choices?.[0]?.message?.content || ''
      if (content.trim()) return data

      // Free/reasoning-routed models occasionally burn the whole completion
      // budget on reasoning tokens and return EMPTY content with a 200. That
      // used to render a blank report — retry instead.
      console.warn(
        `[OpenRouter] empty content on attempt ${attempt + 1}/${maxRetries + 1} (model: ${body?.model})`,
      )
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)))
        continue
      }
      throw new Error(
        `AI returned empty content after ${maxRetries + 1} attempts (model: ${body?.model}). ` +
        'Pin a reliable model in Admin → Settings.',
      )
    }

    const errText = await res.text()

    // Rate-limited (429) or server error (5xx) — retry with backoff
    if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
      const backoff = Math.min(2000 * 2 ** attempt, 15000) // 2s, 4s, 8s, max 15s
      console.warn(`[OpenRouter] ${res.status} on attempt ${attempt + 1}, retrying in ${backoff}ms…`)
      await new Promise((r) => setTimeout(r, backoff))
      continue
    }

    console.error('[OpenRouter] API error:', errText)
    throw new Error(`AI generation failed (HTTP ${res.status}): ${errText.slice(0, 200)}`)
  }

  throw new Error('AI generation failed after retries')
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared editorial standard & tolerant JSON parsing
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Injected into every report prompt. Keeps the generated content at the
 * institutional grade the platform is sold on: signal over summary, every
 * claim anchored to live data, no generic filler.
 */
export const EDITORIAL_STANDARD = `EDITORIAL STANDARD (institutional grade — enforced):
- Audience: fund analysts, mining and energy executives, policy desks. They already know the headlines — deliver signal, not summary.
- Anchor every sentence to a specific from LIVE DATA: a named actor, an exact price or percentage, a policy, a location, a date. If a sentence would still read true on any other day, it is filler — cut it.
- Lead with the fact, not the frame. Write "China's quota for six rare earths fell 12%" — not "There are ongoing concerns about supply".
- Quantify transmission: name the channel, the assets it touches, the direction, and the event or level that would confirm it.
- If a sentence uses "could", "may" or "might", state what would confirm or negate it. Never leave an unsupported hedge.
- Banned as generic — do not use: "ongoing tensions", "remains to be seen", "continues to evolve", "shifting landscape", "marked by", "complex interplay", "it is important to note", "plays a crucial role", "significant implications", "underscores the importance", "highlights the complexities", "in today's world", "markets are reacting", "multipolar world".
- No hedging chains, no restating the task, no meta commentary.

STYLE EXAMPLE (match this register):
- WEAK — generic, do not write like this: "The geopolitical landscape is shifting and this could significantly impact markets, highlighting the complexities of a multipolar world."
- STRONG — write like this: "US tariff escalation against India is the live channel this week: New Delhi's export exposure is re-pricing while neodymium oxide holds at $56.80/kg and REMX trades +1.2%."
- The strong version names the actor, the mechanism, the numbers and the direction — every clause carries information.

FINAL SELF-CHECK before responding: re-read each sentence. If it contains none of {a number, a named actor, a date, a policy}, rewrite it or delete it. Then verify the JSON is complete and self-contained.
- OUTPUT DISCIPLINE: respond with the JSON object ONLY — no markdown fences, no commentary and no disclaimers before or after the JSON. The email template appends its own disclaimers, and extra text breaks downstream parsing.`

/**
 * Parse the AI's JSON payload tolerantly. Models occasionally wrap the object
 * in markdown fences or append trailing text (e.g. a disclaimer sentence after
 * the closing brace); both previously sent reports down the raw-text fallback
 * path. Extract the outer { ... } object before giving up.
 */
export function parseAiJson(raw: string): Record<string, any> {
  const cleaned = raw.replace(/^```json?\s*/i, '').replace(/\s*```$/i, '').trim()
  const candidates = [cleaned]
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(cleaned.slice(start, end + 1))
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate)
      if (value && typeof value === 'object' && !Array.isArray(value)) return value
    } catch {
      // try the next candidate
    }
  }
  return {}
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared prompt builders, formatting helpers & output validation
// Used by BOTH the production generators and the admin Test & Debug flow so a
// test preview is byte-for-byte the same pipeline as what subscribers receive.
// ─────────────────────────────────────────────────────────────────────────────

export interface ReportPromptContext {
  publicationDate: string
  articlesCtx: string
  materialsCtx: string
  tickersCtx: string
  /** Optional per-user profile block (admin Test & Debug personalisation). */
  userCtx?: string
}

export function formatTickerLevel(t: NewsletterTicker): string {
  const chg = t.change != null ? ` (${t.change >= 0 ? '+' : ''}${t.change.toFixed(2)})` : ''
  const pct = t.changePercent != null ? ` / ${t.changePercent >= 0 ? '+' : ''}${t.changePercent.toFixed(2)}%` : ''
  return `$${t.price.toFixed(2)}${chg}${pct}`
}

export function buildWeeklyReportPrompt(p: ReportPromptContext): string {
  const userBlock = p.userCtx?.trim() ? `${p.userCtx.trim()}\n` : ''
  return `You are a senior geopolitical and financial intelligence analyst for GeoMoney, a premium geopolitical intelligence platform. Today is ${p.publicationDate}.

${COMPLIANCE_PROMPT}

${EDITORIAL_STANDARD}

Your task: write the dynamic text sections of the GeoMoney Weekly Intelligence Report in structured JSON. Each field must be concise, analytical, data-grounded, and professional — not generic filler. Draw directly from the live data below.

${userBlock}LIVE DATA
=========
LATEST ARTICLES (geopolitical events, market developments):
${p.articlesCtx}

CRITICAL MATERIALS (rare earths, strategic minerals):
${p.materialsCtx}

MARKET TICKERS:
${p.tickersCtx}

OUTPUT FORMAT — respond ONLY with valid JSON, no markdown fences, no extra keys:
{
  "weeklyThesis": "2-3 sentence paragraph. Identify the primary geopolitical transmission channel active this week WITH the specific evidence for it, which secondary channels are building pressure, and the level or event that would confirm the next leg.",
  "executiveSummaryPara1": "Paragraph describing the week's dominant operating environment and the 3 reinforcing dynamics.",
  "executiveSummaryPara2": "Paragraph focused on the primary geopolitical theater and how energy-linked assets are behaving.",
  "executiveSummaryPara3": "Paragraph on critical materials opacity and any secondary geopolitical layer forming outside the primary theater.",
  "executiveSummaryConclusion": "One sentence central analytical conclusion for the week.",
  "snapshotEnergy": "2-3 sentences. How are energy-linked assets behaving? What does price action tell us about embedded disruption risk vs. resolved market view?",
  "snapshotMaterials": "2-3 sentences. State of rare earth and strategic material pricing — transparency issues, processing concentration, policy sensitivity.",
  "snapshotCurrency": "2-3 sentences. What does currency and capital flow behavior indicate? Selective defensive preference or broad-based risk aversion?",
  "marketSnapshotReadthrough": "2-3 sentences. Based on relative moves this week, which stress channel is leading, which is lagging, and what does currency behavior indicate?",
  "keyDevelopment1Title": "Short title for development 1",
  "keyDevelopment1Body": "2-3 sentences expanding on the primary geopolitical driver and its market transmission mechanism.",
  "keyDevelopment2Title": "Short title for development 2",
  "keyDevelopment2Body": "2-3 sentences on a secondary geopolitical actor benefiting from or shaping the current environment.",
  "keyDevelopment3Title": "Short title for development 3",
  "keyDevelopment3Body": "2-3 sentences on a regional tension or alignment shift that merits strategic attention.",
  "keyDevelopment4Title": "Short title for development 4",
  "keyDevelopment4Body": "2-3 sentences on a cross-cutting risk multiplier (cyber, logistics, sanctions, etc.).",
  "scenarioBaseline": "3 sentences. What is the most likely path — localized persistence without decisive change?",
  "scenarioEscalation": "3 sentences. What triggers escalation and what does it look like across energy, materials, and capital flows?",
  "scenarioDeescalation": "3 sentences. What does a moderation path look like and what structural limits remain on normalization?",
  "scenarioCriticalMaterials": "3 sentences. Independent of military escalation, what policy or supply-chain triggers could reprice strategic materials rapidly?",
  "watchpoints": ["watchpoint 1", "watchpoint 2", "watchpoint 3", "watchpoint 4", "watchpoint 5", "watchpoint 6", "watchpoint 7"]
}`
}

export function buildDailyReportPrompt(p: ReportPromptContext): string {
  const userBlock = p.userCtx?.trim() ? `${p.userCtx.trim()}\n` : ''
  return `You are a senior critical materials and geopolitical intelligence analyst for GeoMoney. Today is ${p.publicationDate}.

${COMPLIANCE_PROMPT}

${EDITORIAL_STANDARD}

Your task: write the GeoMoney Daily Materials Intelligence Report in structured JSON. This report focuses on CRITICAL MATERIALS (rare earths, strategic minerals) and how geopolitical events affect their supply chains, pricing, and strategic importance.

${userBlock}LIVE DATA
=========
CRITICAL MATERIALS (rare earths, strategic minerals — the PRIMARY focus):
${p.materialsCtx}

LATEST ARTICLES (for geopolitical context):
${p.articlesCtx}

MARKET TICKERS (for broader context):
${p.tickersCtx}

OUTPUT FORMAT — respond ONLY with valid JSON, no markdown fences, no extra keys:
{
  "dailyThesis": "2-3 sentence paragraph. What is the primary system dynamic affecting critical materials today, and which specific materials does it touch? Name the supply chain, policy, or geopolitical channel that is most active and the data point that shows it.",
  "executiveSummary": "3-4 sentence paragraph. Overview of today's critical materials environment: price behavior, supply chain signals, policy developments, and geopolitical transmission effects.",
  "materialHighlights": [
    {
      "name": "Material Name (Symbol) — select 4-6 of the most significant materials from the supplied list, citing their supplied price and benchmark change",
      "supplyChainStatus": "1-2 sentences on supply chain conditions, concentration risk, processing bottlenecks",
      "geopoliticalExposure": "1-2 sentences on how current geopolitical dynamics affect this material"
    }
  ],
  "supplyChainAnalysis": "2-3 sentences. What is the current state of global rare earth and strategic material supply chains? Processing concentration, export controls, stockpiling activity.",
  "policyWatch": "2-3 sentences. Any relevant policy developments: export controls, quota changes, trade restrictions, strategic stockpiling announcements, or regulatory shifts.",
  "geopoliticalTransmission": "2-3 sentences. How are current geopolitical events (from articles) transmitting into critical materials markets? Which transmission channel is most active?",
  "scenarioDaily": "2-3 sentences. Under current conditions, what is the most likely near-term path for critical materials? What would change this trajectory?",
  "watchpoints": ["watchpoint 1", "watchpoint 2", "watchpoint 3", "watchpoint 4", "watchpoint 5"]
}`
}

export function buildBriefReportPrompt(p: ReportPromptContext): string {
  const userBlock = p.userCtx?.trim() ? `${p.userCtx.trim()}\n` : ''
  return `You are a senior geopolitical and financial intelligence analyst for GeoMoney. Today is ${p.publicationDate}.

${COMPLIANCE_PROMPT}

${EDITORIAL_STANDARD}

Your task: write THE GEOMONEY BRIEF — the short, sharp briefing published three times a week. It is NOT the full Weekly Intelligence Report and NOT the Critical Materials Intelligence Report: it is a fast situational read of what matters right now. Each field must be concise, analytical and data-grounded. Draw directly from the live data below.

${userBlock}LIVE DATA
=========
LATEST ARTICLES (geopolitical events, market developments):
${p.articlesCtx}

CRITICAL MATERIALS (rare earths, strategic minerals):
${p.materialsCtx}

MARKET TICKERS:
${p.tickersCtx}

OUTPUT FORMAT — respond ONLY with valid JSON, no markdown fences, no extra keys:
{
  "briefThesis": "2 sentences. The dominant dynamic right now, the specific data point that shows it, and what it means for markets and strategic systems.",
  "developments": [
    { "title": "Short title", "body": "1-2 sentences: what happened and its system/market implication." },
    { "title": "Short title", "body": "1-2 sentences." },
    { "title": "Short title", "body": "1-2 sentences." }
  ],
  "marketReadout": "2 sentences. What do current moves in energy, materials and currencies signal?",
  "watchNext": ["watch item 1", "watch item 2", "watch item 3"]
}`
}

/**
 * A report is only allowed to render/send when the AI supplied real content for
 * every section. Rendering a report whose sections are empty (e.g. because the
 * model returned unparseable JSON) would email subscribers blank/dummy data —
 * fail loudly with an actionable message instead.
 */
export function assertReportContentUsable(type: 'weekly' | 'daily' | 'brief', d: Record<string, any>): void {
  const requiredStrings: Record<string, string[]> = {
    weekly: [
      'weeklyThesis',
      'executiveSummaryPara1', 'executiveSummaryPara2', 'executiveSummaryPara3', 'executiveSummaryConclusion',
      'snapshotEnergy', 'snapshotMaterials', 'snapshotCurrency', 'marketSnapshotReadthrough',
      'keyDevelopment1Body', 'keyDevelopment2Body', 'keyDevelopment3Body', 'keyDevelopment4Body',
      'scenarioBaseline', 'scenarioEscalation', 'scenarioDeescalation', 'scenarioCriticalMaterials',
    ],
    daily: [
      'dailyThesis', 'executiveSummary', 'supplyChainAnalysis', 'policyWatch',
      'geopoliticalTransmission', 'scenarioDaily',
    ],
    brief: ['briefThesis', 'marketReadout'],
  }

  const requiredLists: Record<string, string[]> = {
    weekly: ['watchpoints'],
    daily: ['watchpoints'],
    brief: ['developments'],
  }

  const missing = requiredStrings[type].filter(
    (key) => typeof d[key] !== 'string' || !(d[key] as string).trim(),
  )

  for (const key of requiredLists[type]) {
    const list = d[key]
    const usable = Array.isArray(list) && list.some((item) => {
      if (typeof item === 'string') return item.trim().length > 0
      if (item && typeof item === 'object') {
        return Object.values(item).some((v) => typeof v === 'string' && v.trim().length > 0)
      }
      return false
    })
    if (!usable) missing.push(key)
  }

  if (missing.length > 0) {
    throw new Error(
      `AI response is missing required report sections (${missing.join(', ')}) — the report was NOT sent. ` +
      'Retry the generation, or pin a more reliable model in Admin → Settings.',
    )
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// GeoMoney Weekly Intelligence Report
// ─────────────────────────────────────────────────────────────────────────────

export async function generateWeeklyReport(): Promise<{ subject: string; htmlContent: string }> {
  const { articles, materials, tickers } = await loadNewsletterData({ articleLimit: 15 })

  const aiModel = await getAiModel()
  const apiKey = process.env.OPENROUTER_API_KEY
  if (!apiKey) throw new Error('OpenRouter API key not configured')

  const publicationDate = new Date().toLocaleDateString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  })

  // Build context from the same refreshed snapshot used for the rendered prices.
  const articlesCtx = formatArticlesForPrompt(articles)
  const materialsCtx = formatMaterialsForPrompt(materials)
  const tickersCtx = formatTickersForPrompt(tickers)
  const marketSnapshot = selectMarketSnapshotTickers(tickers)

  const prompt = buildWeeklyReportPrompt({ publicationDate, articlesCtx, materialsCtx, tickersCtx })

  const aiData = await fetchOpenRouterWithRetry({
    model: aiModel,
    messages: [{ role: 'user', content: prompt }],
    max_tokens: 5600,
    temperature: 0.4,
  }, apiKey)
  const raw = aiData.choices?.[0]?.message?.content || '{}'
  const d = parseAiJson(raw)
  assertReportContentUsable('weekly', d)

  // Helper for safe string access with compliance enforcement
  const s = (key: string, fallback = '') => {
    const val = typeof d[key] === 'string' ? d[key] : fallback
    return enforceCompliance(val).cleaned
  }
  const watchpoints: string[] = Array.isArray(d.watchpoints)
    ? d.watchpoints.map((w: string) => enforceCompliance(w).cleaned)
    : []

  const subject = `GeoMoney Weekly Intelligence Report — ${publicationDate}`

  const htmlContent = buildWeeklyReportHtml({
    publicationDate,
    weeklyThesis: s('weeklyThesis'),
    executiveSummaryPara1: s('executiveSummaryPara1'),
    executiveSummaryPara2: s('executiveSummaryPara2'),
    executiveSummaryPara3: s('executiveSummaryPara3'),
    executiveSummaryConclusion: s('executiveSummaryConclusion'),
    snapshotEnergy: s('snapshotEnergy'),
    snapshotMaterials: s('snapshotMaterials'),
    snapshotCurrency: s('snapshotCurrency'),
    marketSnapshot: marketSnapshot.map(t => ({ label: `${t.label} (${t.symbol})`, level: formatTickerLevel(t) })),
    marketSnapshotReadthrough: s('marketSnapshotReadthrough'),
    keyDevelopment1Title: s('keyDevelopment1Title', 'Primary Geopolitical Driver'),
    keyDevelopment1Body: s('keyDevelopment1Body'),
    keyDevelopment2Title: s('keyDevelopment2Title', 'Secondary Actor Dynamics'),
    keyDevelopment2Body: s('keyDevelopment2Body'),
    keyDevelopment3Title: s('keyDevelopment3Title', 'Regional Alignment Shift'),
    keyDevelopment3Body: s('keyDevelopment3Body'),
    keyDevelopment4Title: s('keyDevelopment4Title', 'Cross-Cutting Risk Multiplier'),
    keyDevelopment4Body: s('keyDevelopment4Body'),
    scenarioBaseline: s('scenarioBaseline'),
    scenarioEscalation: s('scenarioEscalation'),
    scenarioDeescalation: s('scenarioDeescalation'),
    scenarioCriticalMaterials: s('scenarioCriticalMaterials'),
    watchpoints,
  })

  return { subject, htmlContent }
}

export function buildWeeklyReportHtml(p: {
  publicationDate: string
  weeklyThesis: string
  executiveSummaryPara1: string
  executiveSummaryPara2: string
  executiveSummaryPara3: string
  executiveSummaryConclusion: string
  snapshotEnergy: string
  snapshotMaterials: string
  snapshotCurrency: string
  marketSnapshot: Array<{ label: string; level: string }>
  marketSnapshotReadthrough: string
  keyDevelopment1Title: string
  keyDevelopment1Body: string
  keyDevelopment2Title: string
  keyDevelopment2Body: string
  keyDevelopment3Title: string
  keyDevelopment3Body: string
  keyDevelopment4Title: string
  keyDevelopment4Body: string
  scenarioBaseline: string
  scenarioEscalation: string
  scenarioDeescalation: string
  scenarioCriticalMaterials: string
  watchpoints: string[]
}): string {
  const gold = '#D4AF37'
  const bg = '#0a0a0a'
  const cardBg = '#111111'
  const border = '#222222'
  const text = '#d0d0d0'
  const muted = '#888888'
  const accent = '#1a1a1a'

  const sectionTitle = (title: string) =>
    `<h2 style="color:${gold};font-size:15px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;margin:0 0 12px;padding-bottom:8px;border-bottom:1px solid ${border};">${title}</h2>`

  const card = (content: string) =>
    `<div style="background:${cardBg};border:1px solid ${border};border-radius:8px;padding:20px 24px;margin-bottom:8px;">${content}</div>`

  const subheading = (title: string, color = gold) =>
    `<div style="color:${color};font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:6px;">${title}</div>`

  const para = (text: string) =>
    `<p style="color:${text};font-size:13px;line-height:1.75;margin:0 0 10px;">${text}</p>`

  const layerRow = (num: string, title: string, desc: string) => `
    <div style="display:flex;gap:16px;padding:12px 0;border-bottom:1px solid ${border};">
      <div style="flex-shrink:0;width:28px;height:28px;border-radius:50%;background:${accent};border:1px solid ${border};display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;color:${gold};text-align:center;line-height:28px;">${num}</div>
      <div>
        <div style="color:#ffffff;font-size:12px;font-weight:700;margin-bottom:3px;">${title}</div>
        <div style="color:${muted};font-size:12px;line-height:1.6;">${desc}</div>
      </div>
    </div>`

  const scenarioRow = (label: string, dotColor: string, body: string) => `
    <div style="padding:16px 0;border-bottom:1px solid ${border};">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
        <div style="width:8px;height:8px;border-radius:50%;background:${dotColor};flex-shrink:0;"></div>
        <div style="color:#ffffff;font-size:12px;font-weight:700;letter-spacing:0.5px;">${label}</div>
      </div>
      <div style="color:${text};font-size:12px;line-height:1.7;padding-left:16px;">${body}</div>
    </div>`

  const devItem = (num: string, title: string, body: string) => `
    <div style="padding:16px 0;border-bottom:1px solid ${border};">
      <div style="display:flex;gap:12px;">
        <div style="flex-shrink:0;color:${gold};font-size:11px;font-weight:700;min-width:20px;">${num}.</div>
        <div>
          <div style="color:#ffffff;font-size:13px;font-weight:700;margin-bottom:5px;">${title}</div>
          <div style="color:${text};font-size:12px;line-height:1.7;">${body}</div>
        </div>
      </div>
    </div>`

  const tickerRow = (label: string, level: string) => `
    <tr>
      <td style="padding:8px 12px;color:${muted};font-size:12px;border-bottom:1px solid ${border};">${label}</td>
      <td style="padding:8px 12px;color:#ffffff;font-size:12px;font-family:monospace;border-bottom:1px solid ${border};text-align:right;">${level}</td>
    </tr>`

  const watchpointList = p.watchpoints
    .map(w => `<li style="color:${text};font-size:12px;line-height:1.7;margin-bottom:6px;">${w}</li>`)
    .join('')

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>GeoMoney Intelligence Report</title>
</head>
<body style="margin:0;padding:0;background-color:${bg};color:${text};font-family:'Segoe UI',Tahoma,Geneva,Verdana,sans-serif;">
<div style="max-width:660px;margin:0 auto;padding:32px 20px;">

  <!-- Header -->
  <div style="text-align:center;margin-bottom:32px;padding-bottom:24px;border-bottom:2px solid ${gold};">
    <p style="color:${muted};font-size:10px;letter-spacing:3px;text-transform:uppercase;margin:0 0 8px;">Intelligence Platform</p>
    <h1 style="color:${gold};margin:0 0 4px;font-size:26px;letter-spacing:3px;font-weight:800;">GEOMONEY</h1>
    <h2 style="color:#ffffff;margin:0 0 12px;font-size:14px;font-weight:400;letter-spacing:2px;">WEEKLY INTELLIGENCE REPORT</h2>
    <div style="display:inline-block;background:${accent};border:1px solid ${border};border-radius:4px;padding:6px 16px;">
      <span style="color:${muted};font-size:11px;">Data as of: </span>
      <span style="color:#ffffff;font-size:11px;font-weight:600;">${p.publicationDate}</span>
    </div>
    <div style="margin-top:8px;">
      <span style="color:${muted};font-size:10px;">Time horizon: Weekly intelligence horizon&nbsp;&nbsp;·&nbsp;&nbsp;Use: Informational and analytical only</span>
    </div>
  </div>

  <!-- Weekly Thesis -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Weekly Thesis')}
    ${card(`<p style="color:${text};font-size:13px;line-height:1.8;margin:0;font-style:italic;">${p.weeklyThesis}</p>`)}
  </div>

  <!-- Executive Summary -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Executive Summary')}
    ${card(`
      <p style="color:${text};font-size:13px;line-height:1.8;margin:0 0 12px;">${p.executiveSummaryPara1}</p>
      <p style="color:${text};font-size:13px;line-height:1.8;margin:0 0 12px;">${p.executiveSummaryPara2}</p>
      <p style="color:${text};font-size:13px;line-height:1.8;margin:0 0 12px;">${p.executiveSummaryPara3}</p>
      <div style="background:${accent};border-left:3px solid ${gold};padding:10px 14px;border-radius:0 4px 4px 0;">
        <p style="color:#ffffff;font-size:12px;font-weight:600;line-height:1.7;margin:0;">${p.executiveSummaryConclusion}</p>
      </div>
    `)}
  </div>

  <!-- System Snapshot -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('System Snapshot')}
    <div style="display:grid;gap:8px;">
      ${card(`${subheading('Energy')}<p style="color:${text};font-size:12px;line-height:1.75;margin:0;">${p.snapshotEnergy}</p>`)}
      ${card(`${subheading('Critical Materials')}<p style="color:${text};font-size:12px;line-height:1.75;margin:0;">${p.snapshotMaterials}</p>`)}
      ${card(`${subheading('Currency &amp; Capital Flows')}<p style="color:${text};font-size:12px;line-height:1.75;margin:0;">${p.snapshotCurrency}</p>`)}
    </div>
  </div>

  <!-- Market Snapshot -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Market Snapshot')}
    <p style="color:${muted};font-size:11px;margin:0 0 10px;font-style:italic;">Latest stored market observations. Session change is shown, not weekly change.</p>
    ${card(`
      <table style="width:100%;border-collapse:collapse;">
        <thead>
          <tr style="">
            <th style="padding:8px 12px;color:${muted};font-size:11px;font-weight:600;letter-spacing:1px;text-align:left;border-bottom:1px solid ${border};">INSTRUMENT</th>
            <th style="padding:8px 12px;color:${muted};font-size:11px;font-weight:600;letter-spacing:1px;text-align:right;border-bottom:1px solid ${border};">LEVEL / SESSION CHANGE</th>
          </tr>
        </thead>
        <tbody>
          ${p.marketSnapshot.length > 0
            ? p.marketSnapshot.map(t => tickerRow(t.label, t.level)).join('')
            : `<tr><td colspan="2" style="padding:12px;color:${muted};font-size:12px;">No current market observations available.</td></tr>`}
        </tbody>
      </table>
      <div style="margin-top:14px;padding-top:14px;border-top:1px solid ${border};">
        <div style="color:${gold};font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:6px;">Read-Through</div>
        <p style="color:${text};font-size:12px;line-height:1.75;margin:0;">${p.marketSnapshotReadthrough}</p>
      </div>
    `)}
  </div>

  <!-- Key Developments -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Key Developments')}
    ${card(`
      <div>
        ${devItem('1', p.keyDevelopment1Title, p.keyDevelopment1Body)}
        ${devItem('2', p.keyDevelopment2Title, p.keyDevelopment2Body)}
        ${devItem('3', p.keyDevelopment3Title, p.keyDevelopment3Body)}
        <div style="padding-top:16px;">
          <div style="display:flex;gap:12px;">
            <div style="flex-shrink:0;color:${gold};font-size:11px;font-weight:700;min-width:20px;">4.</div>
            <div>
              <div style="color:#ffffff;font-size:13px;font-weight:700;margin-bottom:5px;">${p.keyDevelopment4Title}</div>
              <div style="color:${text};font-size:12px;line-height:1.7;">${p.keyDevelopment4Body}</div>
            </div>
          </div>
        </div>
      </div>
    `)}
  </div>

  <!-- Transmission Map -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Transmission Map')}
    <p style="color:${muted};font-size:12px;margin:0 0 10px;">This week's transmission pattern read through four layers:</p>
    ${card(`
      ${layerRow('1', 'Conflict', 'Military and diplomatic escalation increases uncertainty around physical supply continuity, sanctions enforcement, and regional stability.')}
      ${layerRow('2', 'Energy', 'Energy markets price the possibility of disruption before disruption is fully realized. This makes energy the fastest transmission channel from geopolitical risk into broader market behavior.')}
      ${layerRow('3', 'Materials &amp; Industry', 'Strategic materials respond less visibly at first, especially when pricing is opaque. But once policy changes, export controls, or production constraints emerge, repricing can occur abruptly.')}
      <div style="display:flex;gap:16px;padding-top:12px;">
        <div style="flex-shrink:0;width:28px;height:28px;border-radius:50%;background:${accent};border:1px solid ${border};display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;color:${gold};text-align:center;line-height:28px;">4</div>
        <div>
          <div style="color:#ffffff;font-size:12px;font-weight:700;margin-bottom:3px;">Currency &amp; Capital Preference</div>
          <div style="color:${muted};font-size:12px;line-height:1.6;">As stress persists, capital behavior shifts selectively toward perceived resilience, liquidity, and hard-asset exposure. The key point is not wholesale flight, but gradual reweighting of attention and preference.</div>
        </div>
      </div>
    `)}
  </div>

  <!-- Scenario Outlook -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Scenario Outlook')}
    ${card(`
      ${scenarioRow('Baseline Scenario', '#51cf66', p.scenarioBaseline)}
      ${scenarioRow('Escalation Scenario', '#ff6b6b', p.scenarioEscalation)}
      ${scenarioRow('De-escalation Scenario', '#4dabf7', p.scenarioDeescalation)}
      <div style="padding-top:16px;">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
          <div style="width:8px;height:8px;border-radius:50%;background:${gold};flex-shrink:0;"></div>
          <div style="color:#ffffff;font-size:12px;font-weight:700;letter-spacing:0.5px;">Critical-Materials Scenario</div>
        </div>
        <div style="color:${text};font-size:12px;line-height:1.7;padding-left:16px;">${p.scenarioCriticalMaterials}</div>
      </div>
    `)}
  </div>

  <!-- Strategic Watchpoints -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Strategic Watchpoints')}
    <p style="color:${muted};font-size:12px;margin:0 0 10px;">The following indicators are most important to monitor over the next reporting window:</p>
    ${card(`<ul style="margin:0;padding-left:20px;">${watchpointList}</ul>
      <div style="margin-top:14px;padding-top:14px;border-top:1px solid ${border};">
        <p style="color:${muted};font-size:11px;font-style:italic;margin:0;">These watchpoints are not trade signals. They are system indicators that help determine whether current geopolitical stress remains contained or begins to propagate more broadly.</p>
      </div>
    `)}
  </div>

  <!-- GeoMoney Note -->
  <div style="margin-bottom:32px;">
    ${card(`
      <div style="color:${gold};font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:8px;">GeoMoney Note</div>
      <p style="color:${muted};font-size:12px;line-height:1.75;margin:0;">GeoMoney analyzes how geopolitical developments transmit through energy systems, strategic materials, capital flows, and market structure. The purpose of this report is to improve understanding of system behavior under stress, not to provide investment, trading, legal, or financial advice.</p>
    `)}
  </div>

  <!-- Footer -->
  <div style="padding-top:20px;border-top:1px solid ${border};text-align:center;">
    <p style="color:${gold};font-size:13px;font-weight:700;letter-spacing:2px;margin:0 0 6px;">GEOMONEY</p>
    <p style="color:${muted};font-size:11px;margin:0 0 12px;">
      <a href="https://geomoneytv.com" style="color:${gold};text-decoration:none;">geomoneytv.com</a>
    </p>
    <p style="color:#555;font-size:10px;margin:0;line-height:1.6;">
      &copy; ${new Date().getFullYear()} GeoMoney Intelligence Platform. All rights reserved.<br/>
      This report is for informational and analytical purposes only and does not constitute financial or investment advice.
    </p>
  </div>

</div>
</body>
</html>`
}

// ─────────────────────────────────────────────────────────────────────────────
// GeoMoney Daily Materials Intelligence Report
// Based on user-tracked critical materials
// ─────────────────────────────────────────────────────────────────────────────

export async function generateDailyReport(): Promise<{ subject: string; htmlContent: string }> {
  const { articles, materials, tickers } = await loadNewsletterData({ articleLimit: 10 })

  const aiModel = await getAiModel()
  const apiKey = process.env.OPENROUTER_API_KEY
  if (!apiKey) throw new Error('OpenRouter API key not configured')

  const publicationDate = new Date().toLocaleDateString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  })

  const materialsCtx = formatMaterialsForPrompt(materials)
  const articlesCtx = formatArticlesForPrompt(articles)
  const tickersCtx = formatTickersForPrompt(tickers)

  const prompt = buildDailyReportPrompt({ publicationDate, articlesCtx, materialsCtx, tickersCtx })

  const aiData = await fetchOpenRouterWithRetry({
    model: aiModel,
    messages: [{ role: 'user', content: prompt }],
    max_tokens: 4800,
    temperature: 0.4,
  }, apiKey)

  const raw = aiData.choices?.[0]?.message?.content || '{}'
  const d = parseAiJson(raw)
  assertReportContentUsable('daily', d)

  const s = (key: string, fallback = '') => {
    const val = typeof d[key] === 'string' ? d[key] : fallback
    return enforceCompliance(val).cleaned
  }
  const materialHighlights = reconcileMaterialHighlights(
    Array.isArray(d.materialHighlights) ? d.materialHighlights : [],
    materials,
  )
  const watchpoints: string[] = Array.isArray(d.watchpoints)
    ? d.watchpoints.map((w: string) => enforceCompliance(w).cleaned)
    : []

  const subject = `GeoMoney Critical Materials Intelligence Report — ${publicationDate}`
  const htmlContent = buildDailyReportHtml({
    publicationDate,
    dailyThesis: s('dailyThesis'),
    executiveSummary: s('executiveSummary'),
    materialHighlights,
    supplyChainAnalysis: s('supplyChainAnalysis'),
    policyWatch: s('policyWatch'),
    geopoliticalTransmission: s('geopoliticalTransmission'),
    scenarioDaily: s('scenarioDaily'),
    watchpoints,
  })

  return { subject, htmlContent }
}

export function buildDailyReportHtml(p: {
  publicationDate: string
  dailyThesis: string
  executiveSummary: string
  materialHighlights: Array<{ name: string; priceNote: string; supplyChainStatus: string; geopoliticalExposure: string }>
  supplyChainAnalysis: string
  policyWatch: string
  geopoliticalTransmission: string
  scenarioDaily: string
  watchpoints: string[]
}): string {
  const gold = '#D4AF37'
  const bg = '#0a0a0a'
  const cardBg = '#111111'
  const border = '#222222'
  const text = '#d0d0d0'
  const muted = '#888888'

  const sectionTitle = (title: string) =>
    `<h2 style="color:${gold};font-size:15px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;margin:0 0 12px;padding-bottom:8px;border-bottom:1px solid ${border};">${title}</h2>`

  const card = (content: string) =>
    `<div style="background:${cardBg};border:1px solid ${border};border-radius:8px;padding:20px 24px;margin-bottom:8px;">${content}</div>`

  const materialsHtml = p.materialHighlights.map((m, i) => `
    <div style="padding:14px 0;${i < p.materialHighlights.length - 1 ? `border-bottom:1px solid ${border};` : ''}">
      <div style="color:${gold};font-size:13px;font-weight:700;margin-bottom:6px;">${enforceCompliance(m.name).cleaned}</div>
      <div style="color:${text};font-size:12px;line-height:1.7;margin-bottom:4px;"><strong style="color:#fff;">Price:</strong> ${enforceCompliance(m.priceNote).cleaned}</div>
      <div style="color:${text};font-size:12px;line-height:1.7;margin-bottom:4px;"><strong style="color:#fff;">Supply Chain:</strong> ${enforceCompliance(m.supplyChainStatus).cleaned}</div>
      <div style="color:${text};font-size:12px;line-height:1.7;"><strong style="color:#fff;">Geopolitical Exposure:</strong> ${enforceCompliance(m.geopoliticalExposure).cleaned}</div>
    </div>
  `).join('')

  const watchpointHtml = p.watchpoints
    .map(w => `<li style="color:${text};font-size:12px;line-height:1.7;margin-bottom:6px;">${w}</li>`)
    .join('')

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>GeoMoney Critical Materials Intelligence Report</title>
</head>
<body style="margin:0;padding:0;background-color:${bg};color:${text};font-family:'Segoe UI',Tahoma,Geneva,Verdana,sans-serif;">
<div style="max-width:660px;margin:0 auto;padding:32px 20px;">

  <!-- Header -->
  <div style="text-align:center;margin-bottom:32px;padding-bottom:24px;border-bottom:2px solid ${gold};">
    <p style="color:${muted};font-size:10px;letter-spacing:3px;text-transform:uppercase;margin:0 0 8px;">Intelligence Platform</p>
    <h1 style="color:${gold};margin:0 0 4px;font-size:26px;letter-spacing:3px;font-weight:800;">GEOMONEY</h1>
    <h2 style="color:#ffffff;margin:0 0 12px;font-size:14px;font-weight:400;letter-spacing:2px;">CRITICAL MATERIALS INTELLIGENCE REPORT</h2>
    <div style="display:inline-block;background:#1a1a1a;border:1px solid ${border};border-radius:4px;padding:6px 16px;">
      <span style="color:${muted};font-size:11px;">Data as of: </span>
      <span style="color:#ffffff;font-size:11px;font-weight:600;">${p.publicationDate}</span>
    </div>
    <div style="margin-top:8px;">
      <span style="color:${muted};font-size:10px;">Focus: Critical Materials &amp; Strategic Minerals&nbsp;&nbsp;&middot;&nbsp;&nbsp;Use: Informational and analytical only</span>
    </div>
  </div>

  <!-- Daily Thesis -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Daily Thesis')}
    ${card(`<p style="color:${text};font-size:13px;line-height:1.8;margin:0;font-style:italic;">${p.dailyThesis}</p>`)}
  </div>

  <!-- Executive Summary -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Executive Summary')}
    ${card(`<p style="color:${text};font-size:13px;line-height:1.8;margin:0;">${p.executiveSummary}</p>`)}
  </div>

  <!-- Material Highlights -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Material Highlights')}
    ${card(materialsHtml || `<p style="color:${muted};font-size:12px;">No material highlights available.</p>`)}
  </div>

  <!-- Supply Chain Analysis -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Supply Chain Analysis')}
    ${card(`<p style="color:${text};font-size:12px;line-height:1.75;margin:0;">${p.supplyChainAnalysis}</p>`)}
  </div>

  <!-- Policy Watch -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Policy Watch')}
    ${card(`<p style="color:${text};font-size:12px;line-height:1.75;margin:0;">${p.policyWatch}</p>`)}
  </div>

  <!-- Geopolitical Transmission -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Geopolitical Transmission')}
    ${card(`<p style="color:${text};font-size:12px;line-height:1.75;margin:0;">${p.geopoliticalTransmission}</p>`)}
  </div>

  <!-- Scenario Outlook -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Daily Scenario Outlook')}
    ${card(`<p style="color:${text};font-size:12px;line-height:1.75;margin:0;">${p.scenarioDaily}</p>`)}
  </div>

  <!-- Watchpoints -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Watchpoints')}
    ${card(`
      <ul style="margin:0;padding-left:20px;">${watchpointHtml}</ul>
      <div style="margin-top:14px;padding-top:14px;border-top:1px solid ${border};">
        <p style="color:${muted};font-size:11px;font-style:italic;margin:0;">These watchpoints are system indicators, not trade signals.</p>
      </div>
    `)}
  </div>

  <!-- Disclaimer -->
  <div style="margin-bottom:32px;">
    ${card(`
      <div style="color:${gold};font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:8px;">Disclaimer</div>
      <p style="color:${muted};font-size:12px;line-height:1.75;margin:0;">This report is for informational and analytical purposes only and does not constitute financial or investment advice. GeoMoney analyzes how geopolitical developments transmit through critical materials, energy systems, and market structure.</p>
    `)}
  </div>

  <!-- Footer -->
  <div style="padding-top:20px;border-top:1px solid ${border};text-align:center;">
    <p style="color:${gold};font-size:13px;font-weight:700;letter-spacing:2px;margin:0 0 6px;">GEOMONEY</p>
    <p style="color:${muted};font-size:11px;margin:0 0 12px;">
      <a href="https://geomoneytv.com" style="color:${gold};text-decoration:none;">geomoneytv.com</a>
    </p>
    <p style="color:#555;font-size:10px;margin:0;line-height:1.6;">
      &copy; ${new Date().getFullYear()} GeoMoney Intelligence Platform. All rights reserved.<br/>
      This report is for informational and analytical purposes only and does not constitute financial or investment advice.
    </p>
  </div>

</div>
</body>
</html>`
}

// ─────────────────────────────────────────────────────────────────────────────
// The GeoMoney Brief — sent three times a week (Mon / Wed / Fri)
// A short, sharp situational briefing, distinct from the full Weekly
// Intelligence Report and from the Critical Materials Intelligence Report.
// ─────────────────────────────────────────────────────────────────────────────

export async function generateBriefReport(): Promise<{ subject: string; htmlContent: string }> {
  const { articles, materials, tickers } = await loadNewsletterData({ articleLimit: 8 })

  const aiModel = await getAiModel()
  const apiKey = process.env.OPENROUTER_API_KEY
  if (!apiKey) throw new Error('OpenRouter API key not configured')

  const publicationDate = new Date().toLocaleDateString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  })

  const articlesCtx = formatArticlesForPrompt(articles)
  const materialsCtx = formatMaterialsForPrompt(materials)
  const tickersCtx = formatTickersForPrompt(tickers)
  const marketSnapshot = selectMarketSnapshotTickers(tickers)

  const prompt = buildBriefReportPrompt({ publicationDate, articlesCtx, materialsCtx, tickersCtx })

  const aiData = await fetchOpenRouterWithRetry({
    model: aiModel,
    messages: [{ role: 'user', content: prompt }],
    max_tokens: 2400,
    temperature: 0.45,
  }, apiKey)

  const raw = aiData.choices?.[0]?.message?.content || '{}'
  const d = parseAiJson(raw)
  assertReportContentUsable('brief', d)

  const s = (key: string, fallback = '') => {
    const val = typeof d[key] === 'string' ? d[key] : fallback
    return enforceCompliance(val).cleaned
  }

  const developments = Array.isArray(d.developments)
    ? d.developments
        .filter((item: any) => item && typeof item === 'object')
        .slice(0, 3)
        .map((item: any) => ({
          title: enforceCompliance(typeof item.title === 'string' ? item.title : 'Development').cleaned,
          body: enforceCompliance(typeof item.body === 'string' ? item.body : '').cleaned,
        }))
    : []

  const watchNext: string[] = Array.isArray(d.watchNext)
    ? d.watchNext.map((w: string) => enforceCompliance(w).cleaned)
    : []

  const subject = `The GeoMoney Brief — ${publicationDate}`

  const htmlContent = buildBriefHtml({
    publicationDate,
    briefThesis: s('briefThesis'),
    developments,
    marketSnapshot: marketSnapshot.map(t => ({ label: `${t.label} (${t.symbol})`, level: formatTickerLevel(t) })),
    marketReadout: s('marketReadout'),
    watchNext,
  })

  return { subject, htmlContent }
}

export function buildBriefHtml(p: {
  publicationDate: string
  briefThesis: string
  developments: Array<{ title: string; body: string }>
  marketSnapshot: Array<{ label: string; level: string }>
  marketReadout: string
  watchNext: string[]
}): string {
  const gold = '#D4AF37'
  const bg = '#0a0a0a'
  const cardBg = '#111111'
  const border = '#222222'
  const text = '#d0d0d0'
  const muted = '#888888'
  const accent = '#1a1a1a'

  const sectionTitle = (title: string) =>
    `<h2 style="color:${gold};font-size:15px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;margin:0 0 12px;padding-bottom:8px;border-bottom:1px solid ${border};">${title}</h2>`

  const card = (content: string) =>
    `<div style="background:${cardBg};border:1px solid ${border};border-radius:8px;padding:20px 24px;margin-bottom:8px;">${content}</div>`

  const devHtml = p.developments.map((dev, i) => `
    <div style="padding:14px 0;${i < p.developments.length - 1 ? `border-bottom:1px solid ${border};` : ''}">
      <div style="color:${gold};font-size:12px;font-weight:700;letter-spacing:0.5px;margin-bottom:5px;">${dev.title}</div>
      <div style="color:${text};font-size:12px;line-height:1.7;">${dev.body}</div>
    </div>
  `).join('')

  const tickerRow = (label: string, level: string) => `
    <tr>
      <td style="padding:8px 12px;color:${muted};font-size:12px;border-bottom:1px solid ${border};">${label}</td>
      <td style="padding:8px 12px;color:#ffffff;font-size:12px;font-family:monospace;border-bottom:1px solid ${border};text-align:right;">${level}</td>
    </tr>`

  const watchList = p.watchNext
    .map(w => `<li style="color:${text};font-size:12px;line-height:1.7;margin-bottom:6px;">${w}</li>`)
    .join('')

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>The GeoMoney Brief</title>
</head>
<body style="margin:0;padding:0;background-color:${bg};color:${text};font-family:'Segoe UI',Tahoma,Geneva,Verdana,sans-serif;">
<div style="max-width:660px;margin:0 auto;padding:32px 20px;">

  <!-- Header -->
  <div style="text-align:center;margin-bottom:32px;padding-bottom:24px;border-bottom:2px solid ${gold};">
    <p style="color:${muted};font-size:10px;letter-spacing:3px;text-transform:uppercase;margin:0 0 8px;">Intelligence Platform</p>
    <h1 style="color:${gold};margin:0 0 4px;font-size:26px;letter-spacing:3px;font-weight:800;">GEOMONEY</h1>
    <h2 style="color:#ffffff;margin:0 0 12px;font-size:14px;font-weight:400;letter-spacing:2px;">THE BRIEF</h2>
    <div style="display:inline-block;background:${accent};border:1px solid ${border};border-radius:4px;padding:6px 16px;">
      <span style="color:${muted};font-size:11px;">Edition: </span>
      <span style="color:#ffffff;font-size:11px;font-weight:600;">${p.publicationDate}</span>
    </div>
    <div style="margin-top:8px;">
      <span style="color:${muted};font-size:10px;">Published three times a week&nbsp;&nbsp;&middot;&nbsp;&nbsp;Use: Informational and analytical only</span>
    </div>
  </div>

  <!-- Brief Thesis -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('The Read')}
    ${card(`<p style="color:${text};font-size:13px;line-height:1.8;margin:0;font-style:italic;">${p.briefThesis}</p>`)}
  </div>

  <!-- Developments -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('What Matters Now')}
    ${card(devHtml || `<p style="color:${muted};font-size:12px;">No developments available.</p>`)}
  </div>

  <!-- Market Snapshot -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Market Snapshot')}
    ${card(`
      <table style="width:100%;border-collapse:collapse;">${p.marketSnapshot.map(t => tickerRow(t.label, t.level)).join('')}</table>
      <p style="color:${text};font-size:12px;line-height:1.75;margin:14px 0 0;">${p.marketReadout}</p>
    `)}
  </div>

  <!-- Watch Next -->
  <div style="margin-bottom:28px;">
    ${sectionTitle('Watch Next')}
    ${card(`
      <ul style="margin:0;padding-left:20px;">${watchList}</ul>
      <div style="margin-top:14px;padding-top:14px;border-top:1px solid ${border};">
        <p style="color:${muted};font-size:11px;font-style:italic;margin:0;">Watch items are system indicators, not trade signals.</p>
      </div>
    `)}
  </div>

  <!-- Footer -->
  <div style="padding-top:20px;border-top:1px solid ${border};text-align:center;">
    <p style="color:${gold};font-size:13px;font-weight:700;letter-spacing:2px;margin:0 0 6px;">GEOMONEY</p>
    <p style="color:${muted};font-size:11px;margin:0 0 12px;">
      <a href="https://geomoneytv.com" style="color:${gold};text-decoration:none;">geomoneytv.com</a>
    </p>
    <p style="color:#555;font-size:10px;margin:0;line-height:1.6;">
      &copy; ${new Date().getFullYear()} GeoMoney Intelligence Platform. All rights reserved.<br/>
      This brief is for informational and analytical purposes only and does not constitute financial or investment advice.
    </p>
  </div>

</div>
</body>
</html>`
}

// ─────────────────────────────────────────────────────────────────────────────
// Backward-compatible alias
// ─────────────────────────────────────────────────────────────────────────────
export const generateIntelligenceReport = generateWeeklyReport
export const generateNewsletterContent = generateBriefReport

export async function sendNewsletter(
  subject: string,
  htmlContent: string,
  recipients: string[] | 'all' | string,
  options?: { reportType?: 'daily' | 'weekly' | 'brief'; attachPdf?: boolean },
) {
  // Get SMTP settings
  const smtpSettings = await prisma.siteSettings.findMany({
    where: {
      key: { in: ['smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'smtp_from_name', 'smtp_from_email'] },
    },
  })

  const smtp: Record<string, string> = {}
  smtpSettings.forEach((s) => (smtp[s.key] = s.value))

  if (!smtp.smtp_user || !smtp.smtp_pass) {
    throw new Error('SMTP not configured. Go to Settings → Email/SMTP to configure.')
  }

  // Create transporter
  const smtpPort = parseInt(smtp.smtp_port || '587')
  const smtpSecure = smtpPort === 465
  const transporter = nodemailer.createTransport({
    host: smtp.smtp_host || 'smtp.gmail.com',
    port: smtpPort,
    secure: smtpSecure,           // true for port 465 (SSL), false for 587 (STARTTLS)
    requireTLS: !smtpSecure,      // enforce STARTTLS upgrade on port 587
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
    auth: {
      user: smtp.smtp_user,
      pass: smtp.smtp_pass,
    },
    tls: {
      rejectUnauthorized: false,  // allow self-signed certs on shared hosting
    },
  })

  // Determine recipients
  let emailList: string[] = []

  if (recipients === 'all') {
    // Send to all active subscribers
    const subscribers = await prisma.newsletter.findMany({
      where: { active: true },
      select: { email: true },
    })
    emailList = subscribers.map((s) => s.email)
  } else if (Array.isArray(recipients)) {
    emailList = recipients
  } else if (typeof recipients === 'string') {
    emailList = [recipients]
  }

  if (emailList.length === 0) {
    throw new Error('No recipients specified')
  }

  const fromAddress = `${smtp.smtp_from_name || 'GeoMoney TV'} <${smtp.smtp_from_email || smtp.smtp_user}>`

  // Generate PDF attachment if requested
  let pdfBuffer: Buffer | null = null
  let pdfFilename = 'GeoMoney-Report.pdf'
  if (options?.attachPdf) {
    try {
      const dateStr = new Date().toISOString().split('T')[0]
      const typeLabel = options.reportType === 'daily' ? 'Critical-Materials' : options.reportType === 'brief' ? 'Brief' : 'Weekly-Intelligence'
      pdfFilename = `GeoMoney-${typeLabel}-Report-${dateStr}.pdf`
      pdfBuffer = await generatePdfFromHtml(htmlContent)
      console.log(`[sendNewsletter] PDF generated: ${pdfFilename} (${pdfBuffer.length} bytes)`)
    } catch (pdfErr: any) {
      console.error('[sendNewsletter] PDF generation failed (sending without attachment):', pdfErr.message)
    }
  }

  // Send emails (in batches for large lists)
  let sentCount = 0
  const batchSize = 10
  const errors: string[] = []

  for (let i = 0; i < emailList.length; i += batchSize) {
    const batch = emailList.slice(i, i + batchSize)

    const promises = batch.map(async (email) => {
      try {
        const mailOpts: any = {
          from: fromAddress,
          to: email,
          subject,
          html: htmlContent,
        }
        if (pdfBuffer) {
          mailOpts.attachments = [
            { filename: pdfFilename, content: pdfBuffer, contentType: 'application/pdf' },
          ]
        }
        await transporter.sendMail(mailOpts)
        sentCount++
      } catch (err: any) {
        console.error(`Failed to send to ${email}:`, err.message)
        errors.push(`${email}: ${err.message}`)
      }
    })

    await Promise.all(promises)
  }

  // Record in database
  await prisma.newsletterReport.create({
    data: {
      subject,
      reportType: options?.reportType || 'weekly',
      htmlContent,
      sentTo: JSON.stringify(emailList),
      sentCount,
    },
  })

  return { sentCount, totalRecipients: emailList.length, errors }
}
