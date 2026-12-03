import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { getAllColorsAdmin, saveColor, deleteColor } from '@/lib/db';

export const dynamic = 'force-dynamic';

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
};

export async function GET() {
  try {
    const colors = await getAllColorsAdmin();
    return NextResponse.json(colors, { headers: NO_CACHE_HEADERS });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500, headers: NO_CACHE_HEADERS });
  }
}

export async function POST(request: Request) {
  try {
    const data = await request.json();
    if (!data.name || !data.hex) {
      return NextResponse.json({ error: 'Color name and HEX value are required' }, { status: 400 });
    }
    const saved = await saveColor(data);
    revalidatePath('/', 'layout');
    return NextResponse.json({ success: true, color: saved }, { headers: NO_CACHE_HEADERS });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500, headers: NO_CACHE_HEADERS });
  }
}

export async function DELETE(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');
    if (!id) {
      return NextResponse.json({ error: 'Color ID is required' }, { status: 400 });
    }
    await deleteColor(id);
    revalidatePath('/', 'layout');
    return NextResponse.json({ success: true }, { headers: NO_CACHE_HEADERS });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500, headers: NO_CACHE_HEADERS });
  }
}
