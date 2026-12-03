import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { getSiteSettings, updateSiteSettings } from '@/lib/db';

export const dynamic = 'force-dynamic';

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
};

export async function GET() {
  const settings = await getSiteSettings({ forceFresh: true });
  return NextResponse.json(settings, { headers: NO_CACHE_HEADERS });
}

export async function POST(request: Request) {
  try {
    const data = await request.json();
    const updated = await updateSiteSettings(data);
    revalidatePath('/', 'layout');
    return NextResponse.json({ success: true, settings: updated }, { headers: NO_CACHE_HEADERS });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500, headers: NO_CACHE_HEADERS });
  }
}
