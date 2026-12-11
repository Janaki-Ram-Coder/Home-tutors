import { compressImageToBase64 } from '../utils/imageUtils';
import { getFirebaseAuthHeaders } from '../lib/firebase';

/**
 * ImgBB Image Upload Service
 * 1. Primary path: Direct browser-to-ImgBB FormData upload using the scoped public upload key
 *    (avoids static-host HTTP 404 on /api/upload-image AND avoids cloud datacenter IP blocks on ImgBB).
 * 2. Automatic fallback: Server-side proxy POST /api/upload-image (with dedicated Firestore media store backup)
 *    if direct browser access to api.imgbb.com is blocked by a local firewall.
 */

const IMGBB_UPLOAD_API_KEY = (
  import.meta.env.VITE_IMGBB_API_KEY || 'd4024707630f570bdbc685d55813ecd8'
).trim();

export interface ImgBBUploadResult {
  success: boolean;
  url: string;
  displayUrl: string;
  thumbUrl?: string;
  deleteUrl?: string;
  title: string;
  size: string;
  provider?: string;
  error?: string;
}

/**
 * Converts a File or Blob into a raw base64 string (without the data URL prefix)
 */
export async function fileToBase64(file: File | Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onload = () => {
      const result = reader.result as string;
      const base64 = result.includes(',') ? result.split(',')[1] : result;
      resolve(base64);
    };
    reader.onerror = (error) => reject(error);
  });
}

function sanitizeImageName(rawName: string): string {
  const withoutExt = String(rawName || 'upload').replace(/\.[^/.]+$/, '');
  const clean = withoutExt
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 60);
  return clean || `upload_${Date.now()}`;
}

/**
 * Re-compresses an image Data URL using an HTML canvas until its base64 payload fits safely under maxBase64Chars.
 */
async function compressDataUrlToLimit(dataUrl: string, maxWidth = 1280, maxBase64Chars = 620_000): Promise<string> {
  if (!dataUrl.startsWith('data:image/')) return dataUrl;
  const currentRaw = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
  if (currentRaw.length <= maxBase64Chars) return dataUrl;

  if (typeof window === 'undefined' || typeof Image === 'undefined') {
    return dataUrl;
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const attempts: Array<{ width: number; quality: number }> = [
          { width: maxWidth, quality: 0.78 },
          { width: 1000, quality: 0.7 },
          { width: 800, quality: 0.62 },
          { width: 640, quality: 0.55 }
        ];
        let best = dataUrl;
        for (const step of attempts) {
          const canvas = document.createElement('canvas');
          let w = img.width;
          let h = img.height;
          if (w > step.width) {
            h = Math.round((h * step.width) / w);
            w = step.width;
          }
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (!ctx) break;
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          const candidate = canvas.toDataURL('image/jpeg', step.quality);
          best = candidate;
          const raw = candidate.includes(',') ? candidate.split(',')[1] : candidate;
          if (raw.length <= maxBase64Chars) break;
        }
        resolve(best);
      } catch {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

/**
 * Direct browser-to-ImgBB upload via FormData (works cleanly on both static and full-stack deployments
 * without hitting /api/upload-image 404 or shared cloud datacenter IP blocks).
 */
async function uploadDirectlyToImgBB(
  strippedBase64: string,
  cleanName: string,
  sizeLabel: string
): Promise<ImgBBUploadResult> {
  if (!IMGBB_UPLOAD_API_KEY) {
    return {
      success: false,
      url: '',
      displayUrl: '',
      title: cleanName,
      size: sizeLabel,
      error: 'ImgBB API key is not configured.'
    };
  }

  let lastError = 'ImgBB upload failed';

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const formData = new FormData();
      formData.append('image', strippedBase64);
      formData.append('name', cleanName);

      const directResp = await fetch(
        `https://api.imgbb.com/1/upload?key=${encodeURIComponent(IMGBB_UPLOAD_API_KEY)}`,
        {
          method: 'POST',
          body: formData
        }
      );

      const directJson = await directResp.json().catch(() => null);
      if (directResp.ok && directJson?.success && directJson?.data?.url) {
        return {
          success: true,
          url: directJson.data.url,
          displayUrl: directJson.data.display_url || directJson.data.url,
          thumbUrl: directJson.data.thumb?.url,
          deleteUrl: directJson.data.delete_url,
          title: directJson.data.title || cleanName,
          size: directJson.data.size
            ? `${Math.max(1, Math.round(Number(directJson.data.size) / 1024))} KB`
            : sizeLabel,
          provider: 'imgbb'
        };
      }

      lastError = directJson?.error?.message || `ImgBB upload failed (HTTP ${directResp.status})`;
      // Do not retry on definitive 4xx client errors
      if (directResp.status >= 400 && directResp.status < 500) {
        break;
      }
    } catch (err: any) {
      lastError = err?.message || 'Network error contacting ImgBB';
    }
  }

  return {
    success: false,
    url: '',
    displayUrl: '',
    title: cleanName,
    size: sizeLabel,
    error: lastError
  };
}

/**
 * Fallback upload via backend Express proxy /api/upload-image (used only if direct ImgBB is blocked).
 */
async function uploadViaServerProxy(
  payloadDataUrl: string,
  cleanName: string,
  sizeLabel: string
): Promise<ImgBBUploadResult> {
  try {
    const headers = await getFirebaseAuthHeaders({ 'Content-Type': 'application/json' });
    const response = await fetch('/api/upload-image', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        imageBase64: payloadDataUrl,
        name: cleanName
      })
    });

    const json = await response.json().catch(() => null);
    if (response.ok && json?.success && json?.url) {
      return {
        success: true,
        url: json.url,
        displayUrl: json.displayUrl || json.url,
        thumbUrl: json.thumbUrl,
        deleteUrl: json.deleteUrl,
        title: json.title || cleanName,
        size: json.size || sizeLabel,
        provider: json.provider || 'imgbb'
      };
    }

    return {
      success: false,
      url: '',
      displayUrl: '',
      title: cleanName,
      size: sizeLabel,
      error: json?.message || json?.error || `Upload fallback failed (HTTP ${response.status})`
    };
  } catch (err: any) {
    return {
      success: false,
      url: '',
      displayUrl: '',
      title: cleanName,
      size: sizeLabel,
      error: err?.message || 'Upload server unreachable'
    };
  }
}

/**
 * Shared resilient uploader:
 * 1. Uploads directly from the browser to ImgBB using FormData (fast, works on static hosts like
 *    kumariinstitute.in with zero HTTP 404, and uses the user's own IP instead of a blocked cloud IP).
 * 2. If direct ImgBB is unreachable on the user's network, falls back to /api/upload-image.
 */
async function uploadPayloadWithFallback(
  payloadDataUrl: string,
  cleanName: string,
  sizeLabel: string
): Promise<ImgBBUploadResult> {
  const strippedBase64 = payloadDataUrl.includes(',') ? payloadDataUrl.split(',')[1] : payloadDataUrl;

  const directResult = await uploadDirectlyToImgBB(strippedBase64, cleanName, sizeLabel);
  if (directResult.success && directResult.url) {
    return directResult;
  }

  const proxyResult = await uploadViaServerProxy(payloadDataUrl, cleanName, sizeLabel);
  if (proxyResult.success && proxyResult.url) {
    return proxyResult;
  }

  return {
    success: false,
    url: '',
    displayUrl: '',
    title: cleanName,
    size: sizeLabel,
    error: directResult.error || proxyResult.error || 'Image upload failed'
  };
}

/**
 * Upload an inline data:image/... URL to ImgBB (with server proxy fallback) to obtain a short hosted URL.
 */
export async function uploadDataUrlToImgBB(
  dataUrl: string,
  customName = `doc_${Date.now()}`
): Promise<ImgBBUploadResult> {
  const cleanName = sanitizeImageName(customName);
  try {
    const compactDataUrl = await compressDataUrlToLimit(dataUrl, 1280, 620_000);
    const stripped = compactDataUrl.includes(',') ? compactDataUrl.split(',')[1] : compactDataUrl;
    const sizeLabel = `${Math.max(1, Math.round((stripped.length * 3) / 4 / 1024))} KB`;
    return await uploadPayloadWithFallback(compactDataUrl, cleanName, sizeLabel);
  } catch (err: any) {
    return {
      success: false,
      url: '',
      displayUrl: '',
      title: cleanName,
      size: '0 KB',
      error: err?.message || 'Network error uploading image'
    };
  }
}

/**
 * Upload an image File directly to ImgBB (with automatic compression & server proxy fallback)
 * and return short hosted URL metadata.
 */
export async function uploadImageToImgBB(
  file: File,
  customName?: string
): Promise<ImgBBUploadResult> {
  const cleanName = sanitizeImageName(customName || file.name);
  const sizeLabel = `${Math.max(1, Math.round(file.size / 1024))} KB`;

  try {
    let uploadPayloadDataUrl = '';
    if (file.type.startsWith('image/')) {
      try {
        const compressed = await compressImageToBase64(file, 1300, 0.8);
        uploadPayloadDataUrl = await compressDataUrlToLimit(compressed, 1200, 620_000);
      } catch {
        const raw = await fileToBase64(file);
        uploadPayloadDataUrl = `data:${file.type || 'image/jpeg'};base64,${raw}`;
      }
    } else {
      const raw = await fileToBase64(file);
      uploadPayloadDataUrl = raw;
    }

    return await uploadPayloadWithFallback(uploadPayloadDataUrl, cleanName, sizeLabel);
  } catch (err: any) {
    return {
      success: false,
      url: '',
      displayUrl: '',
      title: cleanName,
      size: sizeLabel,
      error: err?.message || 'Network error uploading image'
    };
  }
}
