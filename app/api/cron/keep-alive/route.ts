import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * Lightweight daily keep-alive endpoint invoked by Vercel Cron (vercel.json)
 * to execute a tiny SELECT against Supabase PostgreSQL so Free Tier never auto-pauses.
 */
export async function GET() {
  const startedAt = Date.now();
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    ''
  ).trim();

  if (!url || !key) {
    return NextResponse.json(
      { ok: false, error: 'Supabase URL or API key not configured' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);

  try {
    const res = await fetch(
      `${url}/rest/v1/site_settings?key=eq.store:_meta&select=key,updated_at`,
      {
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
        },
        cache: 'no-store',
        signal: controller.signal,
      }
    );

    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      return NextResponse.json(
        { ok: false, status: res.status, latency_ms: latencyMs },
        { status: 502, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const rows = await res.json();
    return NextResponse.json(
      {
        ok: true,
        supabase: 'healthy',
        mode: process.env.SUPABASE_SERVICE_ROLE_KEY ? 'primary_read_write' : 'read_only_key',
        meta: Array.isArray(rows) ? rows[0] || null : null,
        latency_ms: latencyMs,
        checked_at: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err: any) {
    return NextResponse.json(
      {
        ok: false,
        error: err?.message || 'Supabase ping failed',
        latency_ms: Date.now() - startedAt,
      },
      { status: 502, headers: { 'Cache-Control': 'no-store' } }
    );
  } finally {
    clearTimeout(timeout);
  }
}
