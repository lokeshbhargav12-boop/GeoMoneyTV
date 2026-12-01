import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { generateWeeklyReport, generateDailyReport, generateBriefReport } from '@/lib/newsletter-service'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

// Generates the report synchronously and returns the content directly.
// The previous queue-based implementation returned only a task id while the
// admin page expected { subject, htmlContent }, so the Compose tab preview
// stayed blank; the in-memory queue was also unreliable across requests.
export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions)
    if ((session?.user as any)?.role !== 'admin') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body = await req.json().catch(() => ({}))
    const type: 'daily' | 'weekly' | 'brief' =
      body.type === 'daily' ? 'daily' : body.type === 'brief' ? 'brief' : 'weekly'

    const { subject, htmlContent } =
      type === 'daily' ? await generateDailyReport()
      : type === 'brief' ? await generateBriefReport()
      : await generateWeeklyReport()

    return NextResponse.json({
      success: true,
      reportType: type,
      subject,
      htmlContent,
    })
  } catch (error: any) {
    console.error('Newsletter generation error:', error)
    return NextResponse.json(
      { error: error.message || 'Failed to generate newsletter' },
      { status: 500 },
    )
  }
}
