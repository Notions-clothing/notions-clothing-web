import { NextRequest, NextResponse } from 'next/server';
import { sendTestEmail } from '@/lib/email';

export const dynamic = 'force-dynamic';

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
};

export async function POST(req: NextRequest) {
  const adminCookie = req.cookies.get('notions_admin_auth');
  if (adminCookie?.value !== 'authenticated') {
    return NextResponse.json(
      { error: 'Unauthorized: Admin authentication required' },
      { status: 401, headers: NO_CACHE_HEADERS }
    );
  }

  try {
    const body = await req.json();
    const email = String(body?.email || process.env.BREVO_SENDER_EMAIL || 'aadithenterprises441@gmail.com').trim();
    const template = (['order', 'shipping', 'welcome', 'otp'].includes(body?.template)
      ? body.template
      : 'order') as 'order' | 'shipping' | 'welcome' | 'otp';

    const result = await sendTestEmail({ email, template });

    if (!result.success) {
      return NextResponse.json(
        { success: false, error: result.message },
        { status: 502, headers: NO_CACHE_HEADERS }
      );
    }

    return NextResponse.json(
      { success: true, message: result.message, messageId: result.messageId },
      { headers: NO_CACHE_HEADERS }
    );
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to send test email' },
      { status: 500, headers: NO_CACHE_HEADERS }
    );
  }
}
