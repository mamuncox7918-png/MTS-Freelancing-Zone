import { auth } from './firebase';
import { executeClientFirestoreFallback } from './clientFirestoreOps';

function detectKnownStaticHost(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname.toLowerCase();
  return (
    host.endsWith('.vercel.app') ||
    host.endsWith('.netlify.app') ||
    host.endsWith('.web.app') ||
    host.endsWith('.firebaseapp.com') ||
    host.endsWith('.pages.dev') ||
    host.endsWith('.github.io')
  );
}

let staticHostDetected = detectKnownStaticHost();
let directRegistrationInFlight = false;
let inFlightAutoSettle: Promise<unknown> | null = null;

export function setDirectRegistrationActive(active: boolean) {
  directRegistrationInFlight = active;
}

export function isDirectRegistrationActive(): boolean {
  return directRegistrationInFlight;
}

function toReadableError(err: unknown): Error {
  if (err instanceof Error) {
    const raw = err.message.trim();
    if (raw.startsWith('{') && raw.endsWith('}')) {
      try {
        const parsed = JSON.parse(raw) as { error?: string; path?: string; operationType?: string };
        if (parsed.error) {
          if (parsed.error.includes('Missing or insufficient permissions')) {
            const p = parsed.path || '';
            if (p.startsWith('spinRecords') || p.startsWith('spinSessions') || p.startsWith('spinAuditLogs')) {
              return new Error(
                'স্পিন সম্পন্ন করা যায়নি। অনুগ্রহ করে পেজ রিফ্রেশ করে রাত ১০:০০ টার পর আবার চেষ্টা করুন।'
              );
            }
            if (p.startsWith('withdrawals') || p.startsWith('submissions') || p.startsWith('customTasks')) {
              return new Error(
                `অনুমতি পাওয়া যায়নি (${p})। অনুগ্রহ করে পেজ রিফ্রেশ করে আবার চেষ্টা করুন।`
              );
            }
            return new Error(
              `Permission denied while updating ${p || 'database'}. Please refresh and verify Admin login.`
            );
          }
          return new Error(parsed.error);
        }
      } catch {
        // Keep original Error below
      }
    }
    if (
      raw.includes('Missing or insufficient permissions') &&
      (raw.includes('spin') || raw.includes('Spin'))
    ) {
      return new Error(
        'স্পিন সম্পন্ন করা যায়নি। অনুগ্রহ করে পেজ রিফ্রেশ করে রাত ১০:০০ টার পর আবার চেষ্টা করুন।'
      );
    }
    return err;
  }
  return new Error('Operation failed. Please try again.');
}

async function performApiRequest<T = Record<string, unknown>>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    body?: Record<string, unknown>;
    forceRefreshToken?: boolean;
  } = {}
): Promise<T> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('Please sign in to continue.');
  }

  const method = options.method || 'GET';

  if (staticHostDetected) {
    try {
      return await executeClientFirestoreFallback<T>(path, method, options.body);
    } catch (err) {
      throw toReadableError(err);
    }
  }

  const idToken = await currentUser.getIdToken(Boolean(options.forceRefreshToken));

  try {
    const res = await fetch(path, {
      method,
      headers: {
        'X-Firebase-Token': idToken,
        'Content-Type': 'application/json',
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });

    if (
      res.status === 404 ||
      res.status === 405 ||
      res.status === 502 ||
      res.status === 503 ||
      res.status === 504
    ) {
      if (res.status === 404 || res.status === 405) {
        staticHostDetected = true;
      }
      return await executeClientFirestoreFallback<T>(path, method, options.body);
    }

    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      if (res.ok) {
        // Static host (e.g., Netlify/Vercel/Firebase Hosting) returned SPA HTML instead of Express JSON API
        staticHostDetected = true;
      }
      return await executeClientFirestoreFallback<T>(path, method, options.body);
    }

    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  } catch (err) {
    if (err instanceof TypeError) {
      // Network fetch error when no backend server is present
      staticHostDetected = true;
      try {
        return await executeClientFirestoreFallback<T>(path, method, options.body);
      } catch (fallbackErr) {
        throw toReadableError(fallbackErr);
      }
    }
    throw toReadableError(err);
  }
}

export async function apiRequest<T = Record<string, unknown>>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    body?: Record<string, unknown>;
    forceRefreshToken?: boolean;
  } = {}
): Promise<T> {
  const method = options.method || 'GET';
  if (method === 'POST' && path === '/api/admin/leaderboard/auto-settle') {
    if (inFlightAutoSettle) {
      return inFlightAutoSettle as Promise<T>;
    }
    const req = performApiRequest<T>(path, options).finally(() => {
      if (inFlightAutoSettle === req) {
        inFlightAutoSettle = null;
      }
    });
    inFlightAutoSettle = req;
    return req;
  }
  return performApiRequest<T>(path, options);
}

export async function compressImageFile(
  file: File,
  purpose: 'avatar' | 'proof'
): Promise<{ dataUrl: string; mimeType: 'image/webp' | 'image/jpeg'; sizeBytes: number }> {
  if (!file.type.startsWith('image/')) {
    throw new Error('Please choose a valid image file (PNG, JPG, or WebP).');
  }
  if (file.size > 12 * 1024 * 1024) {
    throw new Error('Selected image must be smaller than 12 MB.');
  }

  const bitmapUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode selected image.'));
      el.src = bitmapUrl;
    });

    const maxDim = purpose === 'avatar' ? 240 : 640;
    let width = img.naturalWidth || img.width;
    let height = img.naturalHeight || img.height;

    if (purpose === 'avatar') {
      // Center-crop square avatar
      const side = Math.min(width, height);
      const sx = Math.floor((width - side) / 2);
      const sy = Math.floor((height - side) / 2);
      const targetSide = Math.min(side, maxDim);
      const canvas = document.createElement('canvas');
      canvas.width = targetSide;
      canvas.height = targetSide;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Image processing unavailable.');
      ctx.drawImage(img, sx, sy, side, side, 0, 0, targetSide, targetSide);
      return encodeCanvasWithinLimit(canvas);
    } else {
      if (width > maxDim || height > maxDim) {
        const scale = Math.min(maxDim / width, maxDim / height);
        width = Math.max(1, Math.round(width * scale));
        height = Math.max(1, Math.round(height * scale));
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Image processing unavailable.');
      ctx.drawImage(img, 0, 0, width, height);
      return encodeCanvasWithinLimit(canvas);
    }
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}

function encodeCanvasWithinLimit(canvas: HTMLCanvasElement): {
  dataUrl: string;
  mimeType: 'image/webp' | 'image/jpeg';
  sizeBytes: number;
} {
  const encodeAt = (q: number) => {
    let mimeType: 'image/webp' | 'image/jpeg' = 'image/webp';
    let dataUrl = canvas.toDataURL('image/webp', q);
    if (!dataUrl.startsWith('data:image/webp')) {
      mimeType = 'image/jpeg';
      dataUrl = canvas.toDataURL('image/jpeg', q);
    }
    const base64Part = dataUrl.split(',')[1] || '';
    const sizeBytes = Math.ceil((base64Part.length * 3) / 4);
    return { dataUrl, mimeType, sizeBytes };
  };

  // First pass: aim for ultra-lightweight ~45 KB payload (<= 16 Enterprise read units)
  for (const q of [0.68, 0.56, 0.45, 0.35]) {
    const encoded = encodeAt(q);
    if (encoded.sizeBytes <= 48000 && encoded.dataUrl.length <= 66000) {
      return encoded;
    }
  }

  // Fallback pass for dense text screenshots up to 115 KB
  for (const q of [0.42, 0.32, 0.25]) {
    const encoded = encodeAt(q);
    if (encoded.sizeBytes <= 115000 && encoded.dataUrl.length <= 155000) {
      return encoded;
    }
  }

  throw new Error('Image is too complex to compress securely. Please crop or choose a clearer screenshot.');
}

export async function uploadCompressedMedia(
  file: File,
  purpose: 'avatar' | 'proof'
): Promise<{ assetId: string; previewDataUrl: string }> {
  const compressed = await compressImageFile(file, purpose);
  const res = await apiRequest<{ ok: boolean; assetId: string }>('/api/media/upload', {
    method: 'POST',
    body: {
      purpose,
      mimeType: compressed.mimeType,
      dataUrl: compressed.dataUrl,
    },
  });
  return { assetId: res.assetId, previewDataUrl: compressed.dataUrl };
}

export function formatBdt(amount: number | undefined | null): string {
  const num = Number(amount || 0);
  return `৳${num.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

export function toMillis(ts: unknown): number {
  if (!ts) return 0;
  if (typeof ts === 'number') return ts;
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  if (typeof ts === 'object') {
    const candidate = ts as { toMillis?: () => number; seconds?: number };
    if (typeof candidate.toMillis === 'function') {
      return candidate.toMillis();
    }
    if (typeof candidate.seconds === 'number') {
      return candidate.seconds * 1000;
    }
  }
  return 0;
}

export function formatDateTime(ts: unknown): string {
  const ms = toMillis(ts);
  if (!ms) return 'Just now';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(ms));
}

export function formatShortDate(ts: unknown): string {
  const ms = toMillis(ts);
  if (!ms) return 'Recent';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(ms));
}

export const TASK_DURATION_HOURS = 48;
export const TASK_DURATION_MS = TASK_DURATION_HOURS * 60 * 60 * 1000; // 172,800,000 ms

export function isTaskExpired(
  task: { createdAt?: unknown } | null | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!task || !task.createdAt) return false;
  const createdMs = toMillis(task.createdAt);
  if (!createdMs) return false;
  return nowMs - createdMs >= TASK_DURATION_MS;
}

export function isTaskActiveAndAvailable(
  task: { isActive?: boolean; createdAt?: unknown } | null | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!task || !task.isActive) return false;
  return !isTaskExpired(task, nowMs);
}

export function getTaskRemainingTime(
  task: { createdAt?: unknown } | null | undefined,
  nowMs: number = Date.now()
): { isExpired: boolean; remainingMs: number; formatted: string } {
  if (!task || !task.createdAt) {
    return { isExpired: false, remainingMs: TASK_DURATION_MS, formatted: '৪৮ ঘণ্টা বাকি' };
  }
  const createdMs = toMillis(task.createdAt);
  if (!createdMs) {
    return { isExpired: false, remainingMs: TASK_DURATION_MS, formatted: '৪৮ ঘণ্টা বাকি' };
  }
  const elapsed = nowMs - createdMs;
  const remainingMs = Math.max(0, TASK_DURATION_MS - elapsed);
  if (remainingMs <= 0) {
    return { isExpired: true, remainingMs: 0, formatted: 'মেয়াদ শেষ (Expired)' };
  }
  const totalMinutes = Math.floor(remainingMs / (60 * 1000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) {
    return { isExpired: false, remainingMs, formatted: `${hours} ঘণ্টা ${minutes} মিনিট বাকি` };
  }
  return { isExpired: false, remainingMs, formatted: `${minutes} মিনিট বাকি` };
}
