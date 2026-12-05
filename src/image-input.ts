/**
 * Product-side image input contract for one chat message.
 *
 * The DSH SDK admits inline encoded images atomically (it decodes, normalizes,
 * deduplicates and stores the original). This module performs the same
 * cheap checks the local HTTP boundary can perform before a turn is created:
 * shape, declared type, canonical base64, source byte/pixel/dimension limits,
 * and a header-level raster probe. DSH remains the final authority; its
 * admission still runs before the remote request is assembled.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from './errors.js';
import type { StateStore } from './state.js';

export const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type ImageMimeType = (typeof IMAGE_MIME_TYPES)[number];

/** Limits follow the DSH attachment-local defaults; the product never widens them. */
export const IMAGE_LIMITS = Object.freeze({
  maxImagesPerMessage: 20,
  maxImageBytes: 50 * 1024 * 1024,
  maxMessageImageBytes: 200 * 1024 * 1024,
  maxImagePixels: 64_000_000,
  maxImageDimension: 65_535,
});

/** JSON bytes needed for a maximum-size base64 image batch, plus names and text. */
export const MESSAGE_JSON_BODY_BYTES = Math.ceil(IMAGE_LIMITS.maxMessageImageBytes * 4 / 3) + 1024 * 1024 + 32_768;

export interface ImageInput {
  data: string;
  mimeType: ImageMimeType;
  name?: string;
}

export interface ValidatedImage {
  /** Canonical base64, unchanged from the request. */
  data: string;
  mimeType: ImageMimeType;
  name: string;
  /** Source bytes before DSH normalization. */
  bytes: number;
  width: number;
  height: number;
  /** Source hash used only for request-idempotency fingerprints; never persisted as an attachment id. */
  sha256: string;
}

export interface AdmittedImage {
  attachmentId: string;
  mediaType: string;
  name: string;
  width: number;
  height: number;
  bytes: number;
}

interface Limits {
  maxImagesPerMessage: number;
  maxImageBytes: number;
  maxMessageImageBytes: number;
  maxImagePixels: number;
  maxImageDimension: number;
}

const EXTENSIONS: Readonly<Record<ImageMimeType, string>> = Object.freeze({
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
});
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function decodeImage(data: string, mimeType: ImageMimeType, limits: Limits): { bytes: Buffer; width: number; height: number } {
  if (data.length === 0 || data.length % 4 !== 0 || !BASE64.test(data)) throw new AppError('image_corrupt');
  // Bound the allocation before decoding a request that is already over the image cap.
  if (data.length > Math.ceil(limits.maxImageBytes * 4 / 3)) throw new AppError('image_too_large', 413);
  const bytes = Buffer.from(data, 'base64');
  // Reject non-canonical encodings (URL-safe variants, ignored trailing bits, embedded whitespace).
  if (bytes.length === 0 || bytes.toString('base64') !== data) throw new AppError('image_corrupt');
  if (bytes.byteLength > limits.maxImageBytes) throw new AppError('image_too_large', 413);
  const detected = probe(bytes);
  if (detected.mimeType !== mimeType) throw new AppError('image_type_mismatch', 415);
  if (detected.width < 1 || detected.height < 1
    || detected.width > limits.maxImageDimension || detected.height > limits.maxImageDimension
    || detected.width * detected.height > limits.maxImagePixels) throw new AppError('image_dimensions_unsupported', 413);
  return { bytes, width: detected.width, height: detected.height };
}

function ascii(bytes: Buffer, offset: number, length: number): string {
  return bytes.subarray(offset, offset + length).toString('latin1');
}

type Probe = { mimeType: ImageMimeType; width: number; height: number };

function probe(bytes: Buffer): Probe {
  const png = probePng(bytes);
  if (png) return png;
  const jpeg = probeJpeg(bytes);
  if (jpeg) return jpeg;
  const webp = probeWebp(bytes);
  if (webp) return webp;
  const gif = probeGif(bytes);
  if (gif) return gif;
  throw new AppError('image_corrupt');
}

function probePng(bytes: Buffer): Probe | undefined {
  const signature = '89504e470d0a1a0a';
  if (bytes.length < 45 || bytes.subarray(0, 8).toString('hex') !== signature) return;
  if (bytes.readUInt32BE(8) !== 13 || ascii(bytes, 12, 4) !== 'IHDR') throw new AppError('image_corrupt');
  // A PNG with no pixel data cannot be decoded even if its header is intact.
  if (bytes.indexOf('IDAT', 0, 'latin1') < 0) throw new AppError('image_corrupt');
  // Enforce the trailing IEND chunk; truncated uploads must fail before a turn exists.
  const end = bytes.length - 12;
  if (end < 0 || bytes.readUInt32BE(end) !== 0 || ascii(bytes, end + 4, 4) !== 'IEND') throw new AppError('image_corrupt');
  return { mimeType: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function probeJpeg(bytes: Buffer): Probe | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
  let offset = 2, dimensions: { width: number; height: number } | undefined;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) throw new AppError('image_corrupt');
    const marker = bytes[offset + 1]!;
    offset += 2;
    if (marker === 0xd9) break;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) throw new AppError('image_corrupt');
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) throw new AppError('image_corrupt');
    if (JPEG_SOF.has(marker)) {
      if (length < 7) throw new AppError('image_corrupt');
      dimensions = { height: bytes.readUInt16BE(offset + 3), width: bytes.readUInt16BE(offset + 5) };
    }
    if (marker === 0xda) break;
    offset += length;
  }
  if (!dimensions) throw new AppError('image_corrupt');
  // The scan may contain escaped 0xff00 bytes; a real EOI is the final marker.
  if (bytes.lastIndexOf(Buffer.from([0xff, 0xd9])) < bytes.length - 64) throw new AppError('image_corrupt');
  return { mimeType: 'image/jpeg', ...dimensions };
}

function probeWebp(bytes: Buffer): Probe | undefined {
  if (bytes.length < 16 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') return;
  if (bytes.readUInt32LE(4) + 8 > bytes.length) throw new AppError('image_corrupt');
  let offset = 12, dimensions: { width: number; height: number } | undefined;
  while (offset + 8 <= bytes.length) {
    const fourcc = ascii(bytes, offset, 4);
    const size = bytes.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > bytes.length) throw new AppError('image_corrupt');
    if (fourcc === 'VP8X') {
      if (size < 10) throw new AppError('image_corrupt');
      dimensions = { width: 1 + bytes.readUIntLE(body + 4, 3), height: 1 + bytes.readUIntLE(body + 7, 3) };
    } else if (fourcc === 'VP8 ' && dimensions === undefined) {
      if (size < 10 || bytes[body + 3] !== 0x9d || bytes[body + 4] !== 0x01 || bytes[body + 5] !== 0x2a) throw new AppError('image_corrupt');
      dimensions = { width: bytes.readUInt16LE(body + 6) & 0x3fff, height: bytes.readUInt16LE(body + 8) & 0x3fff };
    } else if (fourcc === 'VP8L' && dimensions === undefined) {
      if (size < 5 || bytes[body] !== 0x2f) throw new AppError('image_corrupt');
      const bits = bytes.readUInt32LE(body + 1);
      dimensions = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    offset = body + size + (size % 2);
  }
  if (!dimensions) throw new AppError('image_corrupt');
  return { mimeType: 'image/webp', ...dimensions };
}

function probeGif(bytes: Buffer): Probe | undefined {
  const header = ascii(bytes, 0, 6);
  if (header !== 'GIF87a' && header !== 'GIF89a') return;
  if (bytes.length < 14) throw new AppError('image_corrupt');
  // A trailer is required; extra bytes after it are tolerated by decoders.
  if (bytes.indexOf(0x3b, 13) < 0) throw new AppError('image_corrupt');
  return { mimeType: 'image/gif', width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
}

function displayName(value: unknown, index: number, mimeType: ImageMimeType): string {
  if (value === undefined) return `image-${index + 1}.${EXTENSIONS[mimeType]}`;
  if (typeof value !== 'string') throw new AppError('image_name_invalid');
  const name = value.trim();
  if (!name || name.length > 160 || /[\x00-\x1f\x7f]/.test(name)) throw new AppError('image_name_invalid');
  return name;
}

/** Validate the optional `images` field of one message before any turn is admitted. */
export function validateImages(value: unknown, limits: Limits = IMAGE_LIMITS): ValidatedImage[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new AppError('invalid_images');
  // An explicit empty array is the same as omitting the field.
  if (value.length === 0) return [];
  if (value.length > limits.maxImagesPerMessage) throw new AppError('too_many_images', 413);
  let total = 0;
  const result: ValidatedImage[] = [];
  for (const [index, raw] of value.entries()) {
    const input = object(raw);
    if (!input || Object.keys(input).some((key) => !['data', 'mimeType', 'name'].includes(key))) throw new AppError('invalid_images');
    if (typeof input.data !== 'string' || typeof input.mimeType !== 'string'
      || !(IMAGE_MIME_TYPES as readonly string[]).includes(input.mimeType)) throw new AppError('image_type_unsupported', 415);
    const mimeType = input.mimeType as ImageMimeType;
    const image = decodeImage(input.data, mimeType, limits);
    const name = displayName(input.name, index, mimeType);
    total += image.bytes.byteLength;
    if (total > limits.maxMessageImageBytes) throw new AppError('image_message_too_large', 413);
    result.push({ data: input.data, mimeType, name, bytes: image.bytes.byteLength, width: image.width, height: image.height,
      sha256: createHash('sha256').update(image.bytes).digest('hex') });
  }
  return result;
}

/**
 * Keep the bytes the user sent, addressed by their source hash, on one or more
 * turns. Project delivery reads these before a later DSH run normalizes them.
 */
export function persistSubmittedImages(dshHome: string, store: StateStore, turnIds: readonly string[], images: readonly ValidatedImage[]): void {
  if (!images.length || !turnIds.length) return;
  const records = images.map((image) => {
    const bytes = Buffer.from(image.data, 'base64');
    const dir = join(dshHome, 'attachments', 'v1', 'objects', image.sha256.slice(0, 2));
    mkdirSync(dir, { recursive: true });
    const path = join(dir, image.sha256);
    try { writeFileSync(path, bytes, { flag: 'wx' }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = readFileSync(path);
      if (existing.byteLength !== bytes.byteLength || !existing.equals(bytes)) throw new AppError('attachment_changed', 409);
    }
    return {
      attachmentId: `sha256:${image.sha256}`, name: image.name, mediaType: image.mimeType,
      width: image.width, height: image.height, bytes: image.bytes,
    };
  });
  for (const turnId of turnIds) store.recordTurnAttachments(turnId, records);
}

/** Attachment metadata from the DSH admission event; undefined for other events. */
export function admittedImages(event: unknown): AdmittedImage[] | undefined {
  const envelope = object(event);
  if (envelope?.type !== 'user/message') return;
  const message = object(envelope.data);
  const content = message?.content;
  if (!Array.isArray(content)) return;
  const images: AdmittedImage[] = [];
  for (const raw of content) {
    const block = object(raw);
    if (block?.type !== 'image') continue;
    const attachment = object(block.attachment);
    if (!attachment || typeof attachment.attachmentId !== 'string' || !attachment.attachmentId.startsWith('sha256:')
      || typeof attachment.mediaType !== 'string' || typeof attachment.width !== 'number' || !Number.isSafeInteger(attachment.width)
      || typeof attachment.height !== 'number' || !Number.isSafeInteger(attachment.height)
      || typeof attachment.bytes !== 'number' || !Number.isSafeInteger(attachment.bytes)) throw new AppError('image_admission_invalid');
    images.push({
      attachmentId: attachment.attachmentId,
      mediaType: attachment.mediaType,
      name: typeof attachment.name === 'string' ? attachment.name : '',
      width: attachment.width,
      height: attachment.height,
      bytes: attachment.bytes,
    });
  }
  return images.length ? images : undefined;
}