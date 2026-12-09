import { compressImageToBase64 } from '../utils/imageUtils';
import { getFirebaseAuthHeaders } from '../lib/firebase';

/**
 * ImgBB Image Upload Service (via Server-side Proxy with Automatic Dedicated Media Fallback)
 * Proxies image uploads through /api/upload-image so API keys are never exposed in client code
 * and guarantees short hosted URLs instead of bloating Firestore documents with raw base64 payloads.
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
 * Upload an inline data:image/... URL via /api/upload-image to obtain a short hosted URL.
 */
export async function uploadDataUrlToImgBB(
  dataUrl: string,
  customName = `doc_${Date.now()}`
): Promise<ImgBBUploadResult> {
  const cleanName = customName.replace(/\.[^/.]+$/, '');
  try {
    const compactDataUrl = await compressDataUrlToLimit(dataUrl, 1280, 620_000);
    const stripped = compactDataUrl.includes(',') ? compactDataUrl.split(',')[1] : compactDataUrl;
    const sizeLabel = `${Math.max(1, Math.round((stripped.length * 3) / 4 / 1024))} KB`;

    const headers = await getFirebaseAuthHeaders({ 'Content-Type': 'application/json' });
    const response = await fetch('/api/upload-image', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        imageBase64: compactDataUrl,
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
        provider: json.provider
      };
    }

    return {
      success: false,
      url: '',
      displayUrl: '',
      title: cleanName,
      size: sizeLabel,
      error: json?.message || json?.error || `Image upload failed (HTTP ${response.status})`
    };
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
 * Upload an image File via backend /api/upload-image proxy (ImgBB primary + dedicated media store fallback)
 * and return short hosted URL metadata. Compresses oversized mobile camera photos cleanly before upload.
 */
export async function uploadImageToImgBB(
  file: File,
  customName?: string
): Promise<ImgBBUploadResult> {
  const cleanName = (customName || file.name).replace(/\.[^/.]+$/, '');
  const sizeLabel = `${Math.max(1, Math.round(file.size / 1024))} KB`;

  try {
    // Compress large mobile photos to crisp ~150-400 KB JPEGs before posting over mobile networks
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

    const headers = await getFirebaseAuthHeaders({ 'Content-Type': 'application/json' });
    const response = await fetch('/api/upload-image', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        imageBase64: uploadPayloadDataUrl,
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
        provider: json.provider
      };
    }

    return {
      success: false,
      url: '',
      displayUrl: '',
      title: cleanName,
      size: sizeLabel,
      error: json?.message || json?.error || `Image upload failed (HTTP ${response.status})`
    };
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
