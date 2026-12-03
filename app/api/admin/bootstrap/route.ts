import { NextRequest, NextResponse } from 'next/server';
import { getAdminBootstrapData } from '@/lib/db';
import { getStorageBackendStatus } from '@/lib/cloud-store';

export const dynamic = 'force-dynamic';

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
};

export async function GET(req: NextRequest) {
  try {
    const adminCookie = req.cookies.get('notions_admin_auth');
    if (adminCookie?.value !== 'authenticated') {
      return NextResponse.json(
        { error: 'Unauthorized: Admin authentication required' },
        { status: 401, headers: NO_CACHE_HEADERS }
      );
    }

    const data = await getAdminBootstrapData({ forceFresh: true });
    return NextResponse.json(
      { ...data, storage: getStorageBackendStatus() },
      { headers: NO_CACHE_HEADERS }
    );
  } catch (err: any) {
    console.error('Admin bootstrap error:', err);
    return NextResponse.json(
      { error: err?.message || 'Failed to load admin data' },
      { status: 500, headers: NO_CACHE_HEADERS }
    );
  }
}
