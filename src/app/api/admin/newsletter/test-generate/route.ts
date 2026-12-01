import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { getAiModel } from '@/lib/get-ai-model'
import { COMPLIANCE_PROMPT, enforceCompliance } from '@/lib/compliance-engine'
import {
  assertReportContentUsable,
  buildBriefHtml,
  buildBriefReportPrompt,
  buildDailyReportHtml,
  buildDailyReportPrompt,
  buildWeeklyReportHtml,
  buildWeeklyReportPrompt,
  EDITORIAL_STANDARD,
  formatTickerLevel,
  parseAiJson,
} from '@/lib/newsletter-service'
import {
  formatArticlesForPrompt,
  formatMaterialsForPrompt,
  formatTickersForPrompt,
  loadNewsletterData,
  reconcileMaterialHighlights,
  selectMarketSnapshotTickers,
} from '@/lib/newsletter-data-service'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

interface RagContextSettings {
  dailyPromptTemplate?: string
  weeklyPromptTemplate?: string
  briefPromptTemplate?: string
  contextWindowSize?: number
  temperature?: number
  maxTokens?: number
  enabledDataSources?: {
    articles: boolean
    materials: boolean
    tickers: boolean
    userPreferences: boolean
  }
}

// Modular helper: fetch data context
async function buildDataContext(
  ragSettings: RagContextSettings = {},
  userId?: string
) {
  const startTime = Date.now()
  const context: any = {
    articles: [],
    materials: [],
    tickers: [],
    userPreferences: null,
    generationTime: 0,
    errors: [],
  }

  const enabledDataSources = ragSettings.enabledDataSources || {
    articles: true,
    materials: true,
    tickers: true,
    userPreferences: true,
  }

  try {
    const data = await loadNewsletterData({
      articleLimit: ragSettings.contextWindowSize || 10,
      enabledDataSources,
    })
    context.articles = data.articles
    context.materials = data.materials
    context.tickers = data.tickers
    context.refreshedAt = data.refreshedAt
    context.sync = data.sync
    context.errors.push(...data.sync.errors)
  } catch (err: any) {
    context.errors.push(`Failed to load report data: ${err.message}`)
  }

  try {
    // Fetch user preferences if userId provided
    if (enabledDataSources.userPreferences && userId) {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        include: {
          trackedMaterials: {
            include: {
              material: true
            }
          }
        }
      })
      
      if (user) {
        context.userPreferences = {
          name: user.name,
          email: user.email,
          trackedMaterials: user.trackedMaterials.map(tm => ({
            name: tm.material.name,
            symbol: tm.material.symbol,
            category: tm.material.category,
          }))
        }
      }

      // Also check if they're a newsletter subscriber
      const subscriber = await prisma.newsletter.findUnique({
        where: { email: user?.email || '' },
      })
      
      if (context.userPreferences && subscriber?.materialPreferences) {
        try {
          context.userPreferences.materialPreferences = JSON.parse(subscriber.materialPreferences)
        } catch {
          context.userPreferences.materialPreferences = subscriber.materialPreferences
        }
      }
    }
  } catch (err: any) {
    context.errors.push(`Failed to fetch user preferences: ${err.message}`)
  }

  context.generationTime = Date.now() - startTime
  return context
}

// Modular helper: build prompt
// The default branches use the SAME prompt builders as the production
// generators, so a test preview is generated under identical instructions
// (compliance + editorial standard + live data) to what subscribers receive.
function buildPrompt(
  type: 'daily' | 'weekly' | 'brief',
  dataContext: any,
  ragSettings: RagContextSettings = {},
  userPreferences?: any
): string {
  const publicationDate = new Date().toLocaleDateString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  })

  // Use exactly the same context formatting as production report generation.
  const articlesCtx = formatArticlesForPrompt(dataContext.articles || [])
  const materialsCtx = formatMaterialsForPrompt(dataContext.materials || [])
  const tickersCtx = formatTickersForPrompt(dataContext.tickers || [])

  const userCtx = userPreferences 
    ? `USER PROFILE:
Name: ${userPreferences.name || 'N/A'}
Email: ${userPreferences.email || 'N/A'}
Tracked Materials: ${userPreferences.trackedMaterials?.map((m: any) => m.name).join(', ') || 'None'}
Material Preferences: ${JSON.stringify(userPreferences.materialPreferences || {})}
`
    : ''

  // Check for custom template
  const customTemplate =
    type === 'daily' ? ragSettings.dailyPromptTemplate
    : type === 'brief' ? ragSettings.briefPromptTemplate
    : ragSettings.weeklyPromptTemplate

  if (customTemplate && customTemplate.trim()) {
    // Use custom template with substitutions
    return customTemplate
      .replace('{{PUBLICATION_DATE}}', publicationDate)
      .replace('{{COMPLIANCE_PROMPT}}', COMPLIANCE_PROMPT)
      .replace('{{EDITORIAL_STANDARD}}', EDITORIAL_STANDARD)
      .replace('{{ARTICLES}}', articlesCtx)
      .replace('{{MATERIALS}}', materialsCtx)
      .replace('{{TICKERS}}', tickersCtx)
      .replace('{{USER_CONTEXT}}', userCtx)
  }

  // Default prompts — identical to the production generators. The selected
  // test user's profile is injected through the shared builder so the JSON
  // output format stays intact.
  const shared = { publicationDate, articlesCtx, materialsCtx, tickersCtx, userCtx }
  return type === 'daily'
    ? buildDailyReportPrompt(shared)
    : type === 'brief'
      ? buildBriefReportPrompt(shared)
      : buildWeeklyReportPrompt(shared)
}

// Modular helper: call AI with retry
async function callAI(
  prompt: string,
  temperature: number = 0.4,
  maxTokens: number = 3500
): Promise<{ response: Record<string, any>; rawContent: string; errors: string[] }> {
  const apiKey = process.env.OPENROUTER_API_KEY
  if (!apiKey) {
    throw new Error('OpenRouter API key not configured')
  }

  const aiModel = await getAiModel()
  const errors: string[] = []

  const maxRetries = 3
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://geomoneytv.com',
          'X-Title': 'GeoMoney Intelligence Report',
        },
        body: JSON.stringify({
          model: aiModel,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: maxTokens,
          temperature: temperature,
        }),
      })

      if (!res.ok) {
        const errText = await res.text()
        if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
          const backoff = Math.min(2000 * 2 ** attempt, 15000)
          console.warn(`[OpenRouter] ${res.status} on attempt ${attempt + 1}, retrying in ${backoff}ms…`)
          await new Promise((r) => setTimeout(r, backoff))
          continue
        }
        throw new Error(`AI generation failed (HTTP ${res.status}): ${errText.slice(0, 200)}`)
      }

      const data = await res.json()
      const rawContent = data.choices?.[0]?.message?.content || ''

      if (!rawContent.trim()) {
        // Some routed models (reasoning models in particular) return empty
        // content. Retry instead of rendering a blank report.
        errors.push(`Attempt ${attempt + 1}: AI returned an empty response (model: ${aiModel}).`)
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)))
          continue
        }
        return { response: {}, rawContent, errors }
      }

      // Tolerant parse — same parser as production (strips fences, extracts the
      // outer JSON object, survives trailing text).
      const parsed = parseAiJson(rawContent)
      if (Object.keys(parsed).length === 0) {
        errors.push(
          `Attempt ${attempt + 1}: AI response could not be parsed as JSON. Raw response is available in the debug panel.`,
        )
      }

      return { response: parsed, rawContent, errors }
    } catch (err: any) {
      errors.push(`Attempt ${attempt + 1} failed: ${err.message}`)
      if (attempt === maxRetries) {
        throw err
      }
    }
  }

  throw new Error('AI generation failed after all retries')
}

// Modular helper: render the report HTML.
// Uses the SAME builders as the production generators, with the same field
// mapping, fallbacks and compliance enforcement — so the preview/PDF/email is
// exactly what a subscriber would receive.
function renderReportHtml(type: 'daily' | 'weekly' | 'brief', parsed: Record<string, any>, dataContext: any): string {
  const publicationDate = new Date().toLocaleDateString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  })

  const s = (key: string, fallback = '') => {
    const val = typeof parsed[key] === 'string' ? parsed[key] : fallback
    return enforceCompliance(val).cleaned
  }

  if (type === 'brief') {
    const developments = Array.isArray(parsed.developments)
      ? parsed.developments
          .filter((item: any) => item && typeof item === 'object')
          .slice(0, 3)
          .map((item: any) => ({
            title: enforceCompliance(typeof item.title === 'string' ? item.title : 'Development').cleaned,
            body: enforceCompliance(typeof item.body === 'string' ? item.body : '').cleaned,
          }))
      : []
    const watchNext: string[] = Array.isArray(parsed.watchNext)
      ? parsed.watchNext.map((w: string) => enforceCompliance(w).cleaned)
      : []
    const marketSnapshot = selectMarketSnapshotTickers(dataContext.tickers || [])

    return buildBriefHtml({
      publicationDate,
      briefThesis: s('briefThesis'),
      developments,
      marketSnapshot: marketSnapshot.map((t) => ({ label: `${t.label} (${t.symbol})`, level: formatTickerLevel(t) })),
      marketReadout: s('marketReadout'),
      watchNext,
    })
  }

  if (type === 'daily') {
    const materialHighlights = reconcileMaterialHighlights(
      Array.isArray(parsed.materialHighlights) ? parsed.materialHighlights : [],
      dataContext.materials || [],
    )
    const watchpoints: string[] = Array.isArray(parsed.watchpoints)
      ? parsed.watchpoints.map((w: string) => enforceCompliance(w).cleaned)
      : []

    return buildDailyReportHtml({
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
  }

  const marketSnapshot = selectMarketSnapshotTickers(dataContext.tickers || [])
  const watchpoints: string[] = Array.isArray(parsed.watchpoints)
    ? parsed.watchpoints.map((w: string) => enforceCompliance(w).cleaned)
    : []

  return buildWeeklyReportHtml({
    publicationDate,
    weeklyThesis: s('weeklyThesis'),
    executiveSummaryPara1: s('executiveSummaryPara1'),
    executiveSummaryPara2: s('executiveSummaryPara2'),
    executiveSummaryPara3: s('executiveSummaryPara3'),
    executiveSummaryConclusion: s('executiveSummaryConclusion'),
    snapshotEnergy: s('snapshotEnergy'),
    snapshotMaterials: s('snapshotMaterials'),
    snapshotCurrency: s('snapshotCurrency'),
    marketSnapshot: marketSnapshot.map((t) => ({ label: `${t.label} (${t.symbol})`, level: formatTickerLevel(t) })),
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
}

export async function POST(req: Request) {
  const startTime = Date.now()
  
  try {
    const session = await getServerSession(authOptions)
    if ((session?.user as any)?.role !== 'admin') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body = await req.json().catch(() => ({}))
    const { type = 'weekly', userId, debug = true, ragSettings = {} } = body

    // Step 1: Build Data Context
    const dataContext = await buildDataContext(ragSettings, userId)

    // Step 2: Build Prompt
    const prompt = buildPrompt(type, dataContext, ragSettings, dataContext.userPreferences)

    // Step 3: Call AI
    const aiResult = await callAI(
      prompt,
      ragSettings.temperature ?? 0.4,
      ragSettings.maxTokens ?? 4800
    )

    const buildDebugPayload = () => ({
      dataContext: {
        articlesCount: dataContext.articles?.length || 0,
        materialsCount: dataContext.materials?.length || 0,
        tickersCount: dataContext.tickers?.length || 0,
        refreshedAt: dataContext.refreshedAt,
        sync: dataContext.sync,
        userPreferences: dataContext.userPreferences,
      },
      prompt,
      rawResponse: aiResult.rawContent,
      parsedData: aiResult.response,
      errors: [...dataContext.errors, ...aiResult.errors],
      generationTime: Date.now() - startTime,
    })

    // Step 4: Validate the AI output before rendering. A report with empty
    // sections must never look "ready to send" — surface the failure with the
    // full debug payload instead.
    try {
      assertReportContentUsable(type, aiResult.response)
    } catch (validationError: any) {
      return NextResponse.json(
        {
          error: validationError.message,
          debug: buildDebugPayload(),
        },
        { status: 422 },
      )
    }

    // Step 5: Render HTML with the production template
    const htmlContent = renderReportHtml(type, aiResult.response, dataContext)

    const publicationDate = new Date().toLocaleDateString('en-US', {
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    })

    // Production-identical subjects, so a test send matches the real thing.
    const response: any = {
      subject: type === 'daily'
        ? `GeoMoney Critical Materials Intelligence Report — ${publicationDate}`
        : type === 'brief'
          ? `The GeoMoney Brief — ${publicationDate}`
          : `GeoMoney Weekly Intelligence Report — ${publicationDate}`,
      htmlContent,
      reportType: type,
    }

    // Include debug info if requested
    if (debug) {
      response.debug = buildDebugPayload()
    }

    return NextResponse.json(response)

  } catch (error: any) {
    console.error('Test generation error:', error)
    return NextResponse.json({ 
      error: error.message || 'Test generation failed',
      debug: {
        errors: [error.message],
        generationTime: Date.now() - startTime,
      }
    }, { status: 500 })
  }
}
