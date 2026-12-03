import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminPassword } from '@/lib/db';

export const dynamic = 'force-dynamic';

const COOKIE_NAME = 'notions_admin_auth';
const NO_CACHE = { 'Cache-Control': 'no-store, no-cache, must-revalidate' };

export async function POST(req: NextRequest) {
  try {
    const { username, password } = await req.json();

    const expectedUser = process.env.ADMIN_USERNAME || 'admin';
    const isPasswordValid = await verifyAdminPassword(password);

    if (username === expectedUser && isPasswordValid) {
      const response = NextResponse.json({ success: true, message: 'Authenticated successfully' });

      // Set secure HTTP-only cookie valid for 7 days
      response.cookies.set({
        name: COOKIE_NAME,
        value: 'authenticated',
        httpOnly: true,
        path: '/',
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        maxAge: 60 * 60 * 24 * 7,
      });

      return response;
    }

    return NextResponse.json({ success: false, error: 'Invalid username or password' }, { status: 401 });
  } catch (error: any) {
    return NextResponse.json({ success: false, error: error.message || 'Authentication error' }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  const authCookie = req.cookies.get(COOKIE_NAME);
  const isAuthenticated = authCookie?.value === 'authenticated';

  return NextResponse.json({ authenticated: isAuthenticated }, { headers: NO_CACHE });
}

export async function DELETE() {
  const response = NextResponse.json({ success: true, message: 'Logged out successfully' });
  response.cookies.delete(COOKIE_NAME);
  return response;
}
