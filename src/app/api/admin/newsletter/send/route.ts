import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { sendNewsletter } from '@/lib/newsletter-service'

export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions)
    if ((session?.user as any)?.role !== 'admin') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { subject, htmlContent, recipients, testEmail, reportType } = await req.json()

    if (!subject || !htmlContent) {
      return NextResponse.json({ error: 'Subject and content are required' }, { status: 400 })
    }
    
    // Determine recipients for service
    const targetRecipients = testEmail ? testEmail : recipients;

    // Manual sends from the admin panel mirror the scheduled reports:
    // same report type recorded; PDF attachment for the Critical Materials and
    // Weekly reports (the GeoMoney Brief is an email-only product).
    const normalizedReportType = reportType === 'daily' ? 'daily' : reportType === 'brief' ? 'brief' : 'weekly'
    const result = await sendNewsletter(subject, htmlContent, targetRecipients, {
      reportType: normalizedReportType,
      attachPdf: normalizedReportType !== 'brief',
    })

    return NextResponse.json({
      success: true,
      ...result
    })
  } catch (error: any) {
    console.error('Newsletter send error:', error)
    return NextResponse.json({ error: error.message || 'Failed to send newsletter' }, { status: 500 })
  }
}

// GET sent reports
export async function GET() {
  try {
    const reports = await prisma.newsletterReport.findMany({
      orderBy: { sentAt: 'desc' },
      take: 20,
    })

    return NextResponse.json({ reports })
  } catch (error) {
    return NextResponse.json({ error: 'Failed to fetch reports' }, { status: 500 })
  }
}
