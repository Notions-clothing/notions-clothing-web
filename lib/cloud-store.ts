import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import { v2 as cloudinary } from 'cloudinary';

const CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME || process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME || 'fb7zpbif';
const CLOUD_KEY = process.env.CLOUDINARY_API_KEY || '439829747216486';
const CLOUD_SECRET = process.env.CLOUDINARY_API_SECRET || '9sLPFPMON6UV2vYvPsEtvpaj1Mg';

const CLOUD_STORE_PUBLIC_ID = 'notions/db/store.enc';
const STORE_CACHE_TTL_MS = 2_000; // 2 seconds in-memory cache for fast storefront loads & rapid cross-instance sync
const CLOUD_FETCH_TIMEOUT_MS = 4_500;

cloudinary.config({
  cloud_name: CLOUD_NAME,
  api_key: CLOUD_KEY,
  api_secret: CLOUD_SECRET,
  secure: true,
});

const storeFilePath = path.join(process.cwd(), 'data', 'store.json');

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
    // Fallback if plain JSON was ever stored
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

// Module-level memory cache shared across warm Lambda invocations
let memoryCache: any | null = null;
let memoryCacheAt = 0;
let writeEpoch = 0;
let inFlightCloudRead: Promise<any | null> | null = null;
let hasSeededCloud = false;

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

async function fetchFromCloud(): Promise<{ found: boolean; data: any | null }> {
  if (!CLOUD_NAME || !CLOUD_KEY || !CLOUD_SECRET) {
    return { found: false, data: null };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CLOUD_FETCH_TIMEOUT_MS);

  try {
    // Cache-busting version segment forces Cloudinary CDN to return the latest uploaded asset immediately
    const url = `https://res.cloudinary.com/${CLOUD_NAME}/raw/upload/v${Date.now()}/${CLOUD_STORE_PUBLIC_ID}`;
    const res = await fetch(url, {
      cache: 'no-store',
      signal: controller.signal,
    });

    if (res.status === 404) {
      return { found: false, data: null };
    }

    if (!res.ok) {
      throw new Error(`Cloud store HTTP ${res.status}`);
    }

    const arrBuf = await res.arrayBuffer();
    const parsed = decryptPayload(Buffer.from(arrBuf));
    return { found: true, data: parsed };
  } catch (err: any) {
    if (err?.name !== 'AbortError') {
      console.error('Cloud store fetch warning:', err?.message || err);
    }
    return { found: false, data: null };
  } finally {
    clearTimeout(timeout);
  }
}

async function uploadToCloud(data: any): Promise<boolean> {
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
 * permanent cloud persistence across Vercel instances, and safe local fallback.
 */
export async function loadRawStore(options?: { forceFresh?: boolean }): Promise<any> {
  const now = Date.now();
  const isVercel = Boolean(process.env.VERCEL);

  // 1. Serve warm in-memory cache immediately if within TTL and not forceFresh
  if (!options?.forceFresh && memoryCache && now - memoryCacheAt < STORE_CACHE_TTL_MS) {
    return memoryCache;
  }

  // 2. Coalesce simultaneous cloud fetches into one request (unless forceFresh bypasses stale in-flight)
  const doRead = async () => {
    const startEpoch = writeEpoch;
    const cloudRes = await fetchFromCloud();

    // If a write completed while this read was in-flight, return the fresher memoryCache
    if (writeEpoch !== startEpoch && memoryCache) {
      return memoryCache;
    }

    if (cloudRes.found && cloudRes.data) {
      memoryCache = cloudRes.data;
      memoryCacheAt = Date.now();
      if (!isVercel) {
        tryWriteToDisk(cloudRes.data);
      }
      return cloudRes.data;
    }

    // If cloud returned 404 (not seeded yet) or temporarily failed:
    // Prefer warm memoryCache if available; otherwise read bundled data/store.json
    if (memoryCache) {
      return memoryCache;
    }

    const diskData = readSeedFromDisk();
    if (diskData) {
      memoryCache = diskData;
      memoryCacheAt = Date.now();

      // Seed cloud store automatically once on first cold boot if not yet created
      if (!hasSeededCloud) {
        hasSeededCloud = true;
        uploadToCloud(diskData).catch((e) => {
          hasSeededCloud = false;
          console.error('Initial cloud store seed warning:', e?.message || e);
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
 * Persists store mutations atomically to memory, local disk (when writable),
 * and encrypted cloud storage (mandatory on read-only serverless hosts like Vercel).
 */
export async function persistRawStore(data: any): Promise<void> {
  const isVercel = Boolean(process.env.VERCEL);

  // 1. Update local disk if writable (succeeds locally / VPS, returns false on Vercel)
  const diskOk = tryWriteToDisk(data);

  // 2. Persist encrypted gzipped snapshot to Cloudinary so ALL Vercel instances see edits immediately
  try {
    await uploadToCloud(data);
  } catch (err: any) {
    console.error('Cloud store persist error:', err?.message || err);
    // On read-only serverless environments (Vercel), cloud persistence MUST succeed
    if (isVercel || !diskOk) {
      throw new Error(
        `Failed to save changes to persistent storage: ${err?.message || 'Storage unreachable'}`
      );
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
