import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION = 1600;

export interface SavedPhoto {
  fileName: string;
  width: number;
  height: number;
}

export async function processAndSavePhoto(
  buffer: Buffer,
  uploadsDir: string,
): Promise<SavedPhoto> {
  if (buffer.length === 0) {
    throw new Error('Empty image upload.');
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new Error('Photo is larger than 15 MB.');
  }

  fs.mkdirSync(uploadsDir, { recursive: true });
  const fileName = `${crypto.randomUUID()}.jpg`;
  const targetPath = path.join(uploadsDir, fileName);

  // rotate() applies EXIF orientation before sharp strips all EXIF/GPS metadata by default.
  const info = await sharp(buffer, { failOn: 'error' })
    .rotate()
    .resize(MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION, {
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: 82 })
    .toFile(targetPath);

  return {
    fileName,
    width: info.width,
    height: info.height,
  };
}

export function safePhotoPath(uploadsDir: string, fileName: string): string {
  if (!/^[a-f0-9-]+\.jpg$/i.test(fileName)) {
    throw new Error('Invalid photo filename.');
  }
  return path.join(uploadsDir, fileName);
}
