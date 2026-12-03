import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { getBrandShowcase, updateBrandShowcase } from '@/lib/db';

export const dynamic = 'force-dynamic';

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
};

export async function GET() {
  try {
    const showcase = await getBrandShowcase({ forceFresh: true });
    return NextResponse.json(showcase, { headers: NO_CACHE_HEADERS });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || 'Failed to fetch brand showcase' },
      { status: 500, headers: NO_CACHE_HEADERS }
    );
  }
}

export async function POST(request: Request) {
  try {
    const data = await request.json();

    if (typeof data.is_enabled !== 'undefined' && typeof data.is_enabled !== 'boolean') {
      return NextResponse.json({ error: 'is_enabled must be a boolean' }, { status: 400 });
    }

    if (data.heading && typeof data.heading !== 'string') {
      return NextResponse.json({ error: 'heading must be a string' }, { status: 400 });
    }

    if (data.button_text && typeof data.button_text !== 'string') {
      return NextResponse.json({ error: 'button_text must be a string' }, { status: 400 });
    }

    const updated = await updateBrandShowcase(data);
    revalidatePath('/', 'layout');
    return NextResponse.json(
      { success: true, brand_showcase: updated },
      { headers: NO_CACHE_HEADERS }
    );
  } catch (err: any) {
    console.error('Failed to update brand showcase:', err);
    return NextResponse.json(
      { error: err.message || 'Failed to update brand showcase' },
      { status: 500, headers: NO_CACHE_HEADERS }
    );
  }
}
