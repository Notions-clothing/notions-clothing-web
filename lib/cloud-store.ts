import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import { v2 as cloudinary } from 'cloudinary';

const CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME || process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME || 'fb7zpbif';
const CLOUD_KEY = process.env.CLOUDINARY_API_KEY || '439829747216486';
const CLOUD_SECRET = process.env.CLOUDINARY_API_SECRET || '9sLPFPMON6UV2vYvPsEtvpaj1Mg';

const CLOUD_STORE_PUBLIC_ID = 'notions/db/store.enc';
const STORE_CACHE_TTL_MS = 2_000; // 2s in-memory cache for fast storefront loads & rapid cross-instance sync
const SUPABASE_TIMEOUT_MS = 4_000;
const CLOUD_FETCH_TIMEOUT_MS = 4_500;

cloudinary.config({
  cloud_name: CLOUD_NAME,
  api_key: CLOUD_KEY,
  api_secret: CLOUD_SECRET,
  secure: true,
});

const storeFilePath = path.join(process.cwd(), 'data', 'store.json');

// Collections stored as individual rows in Supabase public.site_settings (key = "store:<name>")
const PUBLIC_COLLECTIONS = [
  'categories',
  'sizes',
  'products',
  'brands',
  'banners',
  'colors',
  'settings',
  'brand_showcase',
] as const;

// Sensitive PII collections encrypted with AES-256-GCM before storing in Supabase JSONB
const PRIVATE_COLLECTIONS = [
  'orders',
  'stock_reservations',
  'customers',
  'customer_addresses',
  'password_reset_otps',
] as const;

const ALL_COLLECTIONS = [...PUBLIC_COLLECTIONS, ...PRIVATE_COLLECTIONS] as const;
const PRIVATE_COLLECTION_SET = new Set<string>(PRIVATE_COLLECTIONS);

function getSupabaseConfig(): { url: string; serviceKey: string; projectRef: string } {
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const serviceKey = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    ''
  ).trim();
  const match = url.match(/^https?:\/\/([a-z0-9-]+)\.supabase\.co/i);
  const projectRef = match ? match[1] : '';
  return { url, serviceKey, projectRef };
}

export function isSupabasePrimaryEnabled(): boolean {
  const { url, serviceKey } = getSupabaseConfig();
  return Boolean(url && serviceKey);
}

export function getStorageBackendStatus(): {
  provider: 'supabase' | 'cloudinary_backup';
  supabaseConfigured: boolean;
  supabaseProjectRef: string;
} {
  const { url, serviceKey, projectRef } = getSupabaseConfig();
  const enabled = Boolean(url && serviceKey);
  return {
    provider: enabled ? 'supabase' : 'cloudinary_backup',
    supabaseConfigured: enabled,
    supabaseProjectRef: projectRef || 'vvwizaunsdtnkocwjgwi',
  };
}

// Derived 32-byte AES-256 key consistent across local dev and Vercel serverless instances
function getEncryptionKey(): Buffer {
  const secret = process.env.STORE_ENCRYPTION_KEY || CLOUD_SECRET;
  return crypto.createHash('sha256').update(`notions-store-v1:${secret}`).digest();
}

function encryptPayload(jsonString: string): Buffer {
  const compressed = zlib.gzipSync(Buffer.from(jsonString, 'utf8'));
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const authTag = cipher.getAuthTag();
  // Format: [4-byte magic "NTS1"][12-byte IV][16-byte AuthTag][Ciphertext]
  return Buffer.concat([Buffer.from('NTS1', 'ascii'), iv, authTag, encrypted]);
}

function decryptPayload(buf: Buffer): any {
  if (!buf || buf.length < 32) {
    throw new Error('Invalid encrypted store payload');
  }
  const magic = buf.subarray(0, 4).toString('ascii');
  if (magic !== 'NTS1') {
    return JSON.parse(buf.toString('utf8'));
  }
  const iv = buf.subarray(4, 16);
  const authTag = buf.subarray(16, 32);
  const ciphertext = buf.subarray(32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), iv);
  decipher.setAuthTag(authTag);
  const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const jsonString = zlib.gunzipSync(compressed).toString('utf8');
  return JSON.parse(jsonString);
}

function encodeSupabaseCollectionValue(collectionName: string, value: any): any {
  if (!PRIVATE_COLLECTION_SET.has(collectionName)) {
    return value ?? (collectionName === 'settings' || collectionName === 'brand_showcase' ? {} : []);
  }
  const encryptedBase64 = encryptPayload(JSON.stringify(value ?? [])).toString('base64');
  return {
    __encrypted: 'NTS1',
    payload: encryptedBase64,
  };
}

function decodeSupabaseCollectionValue(value: any): any {
  if (value && typeof value === 'object' && value.__encrypted === 'NTS1' && typeof value.payload === 'string') {
    return decryptPayload(Buffer.from(value.payload, 'base64'));
  }
  return value;
}

// ====================================================
// SUPABASE POSTGRESQL PRIMARY STORE (public.site_settings)
// ====================================================
async function fetchFromSupabase(): Promise<{ found: boolean; data: any | null }> {
  const { url, serviceKey } = getSupabaseConfig();
  if (!url || !serviceKey) {
    return { found: false, data: null };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SUPABASE_TIMEOUT_MS);

  try {
    const res = await fetch(
      `${url}/rest/v1/site_settings?key=like.store:*&select=key,value`,
      {
        method: 'GET',
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          Accept: 'application/json',
        },
        cache: 'no-store',
        signal: controller.signal,
      }
    );

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Supabase read HTTP ${res.status}: ${txt.slice(0, 160)}`);
    }

    const rows: Array<{ key: string; value: any }> = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) {
      return { found: false, data: null };
    }

    const assembled: Record<string, any> = {};
    let hasCatalogRow = false;

    for (const row of rows) {
      if (!row?.key || !row.key.startsWith('store:')) continue;
      const colName = row.key.slice('store:'.length);
      if (colName === '_meta') continue;
      assembled[colName] = decodeSupabaseCollectionValue(row.value);
      if (colName === 'products' || colName === 'categories') {
        hasCatalogRow = true;
      }
    }

    if (!hasCatalogRow) {
      return { found: false, data: null };
    }

    return { found: true, data: assembled };
  } catch (err: any) {
    if (err?.name !== 'AbortError') {
      console.error('Supabase store fetch warning:', err?.message || err);
    }
    return { found: false, data: null };
  } finally {
    clearTimeout(timeout);
  }
}

async function writeToSupabase(data: any): Promise<boolean> {
  const { url, serviceKey } = getSupabaseConfig();
  if (!url || !serviceKey) {
    return false;
  }

  const now = new Date().toISOString();
  const rows: Array<{ key: string; value: any; updated_at: string }> = ALL_COLLECTIONS.map((col) => ({
    key: `store:${col}`,
    value: encodeSupabaseCollectionValue(col, data?.[col]),
    updated_at: now,
  }));

  rows.push({
    key: 'store:_meta',
    value: {
      updated_at: now,
      version: 1,
      counts: {
        products: Array.isArray(data?.products) ? data.products.length : 0,
        categories: Array.isArray(data?.categories) ? data.categories.length : 0,
        banners: Array.isArray(data?.banners) ? data.banners.length : 0,
        brands: Array.isArray(data?.brands) ? data.brands.length : 0,
        orders: Array.isArray(data?.orders) ? data.orders.length : 0,
      },
    },
    updated_at: now,
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SUPABASE_TIMEOUT_MS + 2_000);

  try {
    const res = await fetch(`${url}/rest/v1/site_settings`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates',
      },
      body: JSON.stringify(rows),
      cache: 'no-store',
      signal: controller.signal,
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Supabase write HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }

    return true;
  } finally {
    clearTimeout(timeout);
  }
}

// ====================================================
// MODULE-LEVEL MEMORY CACHE & LOCAL DISK HELPERS
// ====================================================
let memoryCache: any | null = null;
let memoryCacheAt = 0;
let writeEpoch = 0;
let inFlightCloudRead: Promise<any | null> | null = null;
let hasSeededPrimary = false;

export function readSeedFromDisk(): any | null {
  try {
    if (fs.existsSync(storeFilePath)) {
      const content = fs.readFileSync(storeFilePath, 'utf8');
      if (content && content.trim().length > 2) {
        return JSON.parse(content);
      }
    }
  } catch (err) {
    console.error('Error reading local store.json:', err);
  }
  return null;
}

function tryWriteToDisk(data: any): boolean {
  try {
    const serialized = JSON.stringify(data, null, 2);
    const tmpPath = `${storeFilePath}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, storeFilePath);
    return true;
  } catch {
    try {
      fs.writeFileSync(storeFilePath, JSON.stringify(data, null, 2), 'utf8');
      return true;
    } catch {
      // Expected EROFS on Vercel Serverless read-only filesystem
      return false;
    }
  }
}

// ====================================================
// CLOUDINARY ENCRYPTED BACKUP STORE (RESILIENT FALLBACK)
// ====================================================
async function fetchFromCloudinary(): Promise<{ found: boolean; data: any | null }> {
  if (!CLOUD_NAME || !CLOUD_KEY || !CLOUD_SECRET) {
    return { found: false, data: null };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CLOUD_FETCH_TIMEOUT_MS);

  try {
    const url = `https://res.cloudinary.com/${CLOUD_NAME}/raw/upload/v${Date.now()}/${CLOUD_STORE_PUBLIC_ID}`;
    const res = await fetch(url, {
      cache: 'no-store',
      signal: controller.signal,
    });

    if (res.status === 404) {
      return { found: false, data: null };
    }

    if (!res.ok) {
      throw new Error(`Cloud backup HTTP ${res.status}`);
    }

    const arrBuf = await res.arrayBuffer();
    const parsed = decryptPayload(Buffer.from(arrBuf));
    return { found: true, data: parsed };
  } catch (err: any) {
    if (err?.name !== 'AbortError') {
      console.error('Cloud backup fetch warning:', err?.message || err);
    }
    return { found: false, data: null };
  } finally {
    clearTimeout(timeout);
  }
}

async function uploadToCloudinary(data: any): Promise<boolean> {
  if (!CLOUD_NAME || !CLOUD_KEY || !CLOUD_SECRET) {
    return false;
  }

  const encryptedBuffer = encryptPayload(JSON.stringify(data));

  await new Promise<void>((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        public_id: CLOUD_STORE_PUBLIC_ID,
        resource_type: 'raw',
        overwrite: true,
        invalidate: true,
      },
      (error) => {
        if (error) reject(error);
        else resolve();
      }
    );
    stream.end(encryptedBuffer);
  });

  return true;
}

/**
 * Loads the authoritative store with fast in-memory caching, concurrent request coalescing,
 * Supabase PostgreSQL primary persistence, encrypted Cloudinary backup fallback, and local seed.
 */
export async function loadRawStore(options?: { forceFresh?: boolean }): Promise<any> {
  const now = Date.now();
  const isVercel = Boolean(process.env.VERCEL);
  const useSupabasePrimary = isSupabasePrimaryEnabled();

  // 1. Serve warm in-memory cache immediately if within TTL and not forceFresh
  if (!options?.forceFresh && memoryCache && now - memoryCacheAt < STORE_CACHE_TTL_MS) {
    return memoryCache;
  }

  // 2. Coalesce simultaneous reads into one request (unless forceFresh bypasses stale in-flight)
  const doRead = async () => {
    const startEpoch = writeEpoch;

    // 2A. Try Supabase PostgreSQL primary when SUPABASE_SERVICE_ROLE_KEY is configured
    if (useSupabasePrimary) {
      const sbRes = await fetchFromSupabase();
      if (writeEpoch !== startEpoch && memoryCache) {
        return memoryCache;
      }
      if (sbRes.found && sbRes.data) {
        memoryCache = sbRes.data;
        memoryCacheAt = Date.now();
        if (!isVercel) {
          tryWriteToDisk(sbRes.data);
        }
        return sbRes.data;
      }
    }

    // 2B. Fallback to Cloudinary encrypted snapshot
    const cloudRes = await fetchFromCloudinary();
    if (writeEpoch !== startEpoch && memoryCache) {
      return memoryCache;
    }

    if (cloudRes.found && cloudRes.data) {
      memoryCache = cloudRes.data;
      memoryCacheAt = Date.now();
      if (!isVercel) {
        tryWriteToDisk(cloudRes.data);
      }

      // If Supabase primary is configured but empty, auto-seed it once from Cloudinary snapshot
      if (useSupabasePrimary && !hasSeededPrimary) {
        hasSeededPrimary = true;
        writeToSupabase(cloudRes.data).catch((e) => {
          hasSeededPrimary = false;
          console.error('Supabase initial auto-seed warning:', e?.message || e);
        });
      }

      return cloudRes.data;
    }

    // 2C. Prefer warm memoryCache if external stores temporarily failed
    if (memoryCache) {
      return memoryCache;
    }

    // 2D. Final fallback: bundled data/store.json
    const diskData = readSeedFromDisk();
    if (diskData) {
      memoryCache = diskData;
      memoryCacheAt = Date.now();

      if (!hasSeededPrimary) {
        hasSeededPrimary = true;
        const seedPromise = useSupabasePrimary
          ? writeToSupabase(diskData)
          : uploadToCloudinary(diskData);
        seedPromise.catch((e) => {
          hasSeededPrimary = false;
          console.error('Initial cloud seed warning:', e?.message || e);
        });
      }

      return diskData;
    }

    return null;
  };

  if (options?.forceFresh) {
    return doRead();
  }

  if (!inFlightCloudRead) {
    inFlightCloudRead = doRead().finally(() => {
      inFlightCloudRead = null;
    });
  }

  return inFlightCloudRead;
}

/**
 * Persists store mutations atomically to Supabase PostgreSQL (primary when configured),
 * encrypted Cloudinary backup mirror, local disk (when writable), and warm memory cache.
 */
export async function persistRawStore(data: any): Promise<void> {
  const isVercel = Boolean(process.env.VERCEL);
  const useSupabasePrimary = isSupabasePrimaryEnabled();

  // 1. Update local disk if writable (succeeds locally / VPS, returns false on Vercel)
  const diskOk = tryWriteToDisk(data);

  // 2. Primary persistence: Supabase PostgreSQL when secret key is configured
  if (useSupabasePrimary) {
    try {
      await writeToSupabase(data);
    } catch (err: any) {
      console.error('Supabase persist error:', err?.message || err);
      // Try Cloudinary backup so user data is never lost; throw if on Vercel and Supabase fails
      try {
        await uploadToCloudinary(data);
      } catch {}
      throw new Error(
        `Failed to save changes to Supabase database: ${err?.message || 'Database unreachable'}`
      );
    }

    // Mirror encrypted backup snapshot to Cloudinary in parallel/best-effort
    uploadToCloudinary(data).catch((err) => {
      console.error('Cloudinary backup mirror warning:', err?.message || err);
    });
  } else {
    // Fallback primary mode when SUPABASE_SERVICE_ROLE_KEY is not yet configured in environment
    try {
      await uploadToCloudinary(data);
    } catch (err: any) {
      console.error('Cloud store persist error:', err?.message || err);
      if (isVercel || !diskOk) {
        throw new Error(
          `Failed to save changes to persistent storage: ${err?.message || 'Storage unreachable'}`
        );
      }
    }
  }

  // 3. Update warm memory cache & bump writeEpoch immediately after successful persistence
  writeEpoch += 1;
  memoryCache = data;
  memoryCacheAt = Date.now();
}

export function invalidateStoreCache(): void {
  memoryCacheAt = 0;
}
