import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { getAllSizesAdmin, saveSize, deleteSize } from '@/lib/db';

export const dynamic = 'force-dynamic';

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
};

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const categoryId = searchParams.get('categoryId') || undefined;
    const sizes = await getAllSizesAdmin(categoryId);
    return NextResponse.json(sizes, { headers: NO_CACHE_HEADERS });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500, headers: NO_CACHE_HEADERS });
  }
}

export async function POST(request: Request) {
  try {
    const data = await request.json();
    if (!data.name || !data.category_id) {
      return NextResponse.json(
        { error: 'Size name and category selection are required' },
        { status: 400 }
      );
    }
    const saved = await saveSize(data);
    revalidatePath('/', 'layout');
    return NextResponse.json({ success: true, size: saved }, { headers: NO_CACHE_HEADERS });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500, headers: NO_CACHE_HEADERS });
  }
}

export async function DELETE(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');
    if (!id) {
      return NextResponse.json({ error: 'Size ID is required' }, { status: 400 });
    }
    await deleteSize(id);
    revalidatePath('/', 'layout');
    return NextResponse.json({ success: true }, { headers: NO_CACHE_HEADERS });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500, headers: NO_CACHE_HEADERS });
  }
}
