import { compressImageToBase64 } from '../utils/imageUtils';
import { getFirebaseAuthHeaders } from '../lib/firebase';

/**
 * ImgBB Image Upload Service
 * 1. Primary path: Server-side proxy POST /api/upload-image (reads IMGBB_API_KEY on server + media fallback).
 * 2. Automatic fallback: When deployed on static-only hosting where /api/upload-image returns HTTP 404/405
 *    or is unreachable, seamlessly uploads directly to ImgBB using import.meta.env.VITE_IMGBB_API_KEY.
 */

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
 * Direct browser-to-ImgBB fallback used ONLY when the backend /api/upload-image proxy
 * is unavailable (e.g., static-only hosting returning HTTP 404/405).
 */
async function uploadDirectlyToImgBB(
  strippedBase64: string,
  cleanName: string,
  sizeLabel: string
): Promise<ImgBBUploadResult | null> {
  const clientKey = String((import.meta as any)?.env?.VITE_IMGBB_API_KEY || '').trim();
  if (!clientKey) {
    return null;
  }

  try {
    const formData = new FormData();
    formData.append('image', strippedBase64);
    formData.append('name', cleanName);

    const directResp = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(clientKey)}`, {
      method: 'POST',
      body: formData
    });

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
        provider: 'imgbb_direct'
      };
    }

    return {
      success: false,
      url: '',
      displayUrl: '',
      title: cleanName,
      size: sizeLabel,
      error: directJson?.error?.message || `ImgBB upload failed (HTTP ${directResp.status})`
    };
  } catch (err: any) {
    return {
      success: false,
      url: '',
      displayUrl: '',
      title: cleanName,
      size: sizeLabel,
      error: err?.message || 'Network error contacting ImgBB'
    };
  }
}

/**
 * Shared resilient uploader:
 * 1. Tries server-side proxy POST /api/upload-image (keeps IMGBB_API_KEY server-side).
 * 2. If the proxy returns HTTP 404/405 (static hosting), fails, or had to downgrade because
 *    ImgBB blocked a shared cloud datacenter IP, seamlessly uploads to ImgBB from the user's
 *    browser IP using VITE_IMGBB_API_KEY to obtain a permanent https://i.ibb.co/... URL.
 * 3. If direct ImgBB is also unreachable, preserves the server's dedicated media fallback URL.
 */
async function uploadPayloadWithFallback(
  payloadDataUrl: string,
  cleanName: string,
  sizeLabel: string
): Promise<ImgBBUploadResult> {
  const strippedBase64 = payloadDataUrl.includes(',') ? payloadDataUrl.split(',')[1] : payloadDataUrl;
  let proxyError = '';
  let mediaFallbackResult: ImgBBUploadResult | null = null;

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
      const result: ImgBBUploadResult = {
        success: true,
        url: json.url,
        displayUrl: json.displayUrl || json.url,
        thumbUrl: json.thumbUrl,
        deleteUrl: json.deleteUrl,
        title: json.title || cleanName,
        size: json.size || sizeLabel,
        provider: json.provider || 'imgbb'
      };

      // Primary ImgBB upload succeeded cleanly on the server
      if (result.provider === 'imgbb') {
        return result;
      }

      // Server had to fall back to firestore_media (e.g., ImgBB blocked cloud IP):
      // keep it as backup and try direct browser-IP ImgBB upload for a permanent i.ibb.co URL
      mediaFallbackResult = result;
    } else {
      proxyError = json?.message || json?.error || `Image upload failed (HTTP ${response.status})`;
    }
  } catch (err: any) {
    proxyError = err?.message || 'Upload server unreachable';
  }

  // Try direct browser-to-ImgBB upload (resolves HTTP 404 on static hosting and cloud IP blocks)
  const directResult = await uploadDirectlyToImgBB(strippedBase64, cleanName, sizeLabel);
  if (directResult?.success) {
    return directResult;
  }

  // If server's dedicated media fallback already succeeded, return it seamlessly
  if (mediaFallbackResult) {
    return mediaFallbackResult;
  }

  return {
    success: false,
    url: '',
    displayUrl: '',
    title: cleanName,
    size: sizeLabel,
    error: directResult?.error || proxyError || 'Image upload failed'
  };
}

/**
 * Upload an inline data:image/... URL via /api/upload-image (with automatic ImgBB fallback)
 * to obtain a short hosted URL.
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
 * Upload an image File via backend /api/upload-image proxy (with automatic direct ImgBB fallback)
 * and return short hosted URL metadata. Compresses oversized mobile camera photos cleanly before upload.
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
