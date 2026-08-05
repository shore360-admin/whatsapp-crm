const { Transform } = require('node:stream');

const LIMITS = {
  image: 5 * 1024 * 1024,
  audio: 16 * 1024 * 1024,
  video: 16 * 1024 * 1024,
  document: 100 * 1024 * 1024,
  sticker: 100 * 1024,
};

function baseMime(value) {
  return String(value || '').split(';', 1)[0].trim().toLowerCase();
}

function mimeAllowed(type, mime) {
  const value = baseMime(mime);
  if (type === 'image') return value.startsWith('image/') && value !== 'image/webp';
  if (type === 'sticker') return value === 'image/webp';
  if (type === 'audio') return value.startsWith('audio/');
  if (type === 'video') return value.startsWith('video/');
  if (type === 'document') {
    return value.startsWith('application/') || value.startsWith('text/') || value === 'image/jpeg' || value === 'image/png';
  }
  return false;
}

function sanitizeFilename(value, type) {
  const fallback = type === 'sticker' ? 'sticker.webp' : `whatsapp-${type}`;
  const basename = String(value || fallback).replace(/\\/g, '/').split('/').pop();
  const cleaned = basename
    .normalize('NFKC')
    .replace(/[\0-\x1f\x7f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 150);
  return cleaned || fallback;
}

function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function sizeLimiter(limit) {
  let received = 0;
  return new Transform({
    transform(chunk, encoding, callback) {
      received += chunk.length;
      if (received > limit) {
        const error = new Error('Media exceeds the allowed size');
        error.code = 'MEDIA_TOO_LARGE';
        callback(error);
        return;
      }
      callback(null, chunk);
    },
  });
}

function validateMedia(message, metadata, responseHeaders) {
  const type = message.message_type;
  const limit = LIMITS[type];
  if (!limit) throw Object.assign(new Error('Unsupported media type'), { status: 415 });
  if (metadata.id && String(metadata.id) !== String(message.media_id)) {
    throw Object.assign(new Error('Meta returned a different media object'), { status: 502 });
  }
  const mime = baseMime(metadata.mime_type || message.media_mime_type);
  if (!mimeAllowed(type, mime)) throw Object.assign(new Error('Media MIME type is inconsistent'), { status: 415 });
  if (message.media_mime_type && baseMime(message.media_mime_type) !== mime) {
    throw Object.assign(new Error('Media MIME type is inconsistent'), { status: 415 });
  }
  const responseMime = baseMime(responseHeaders?.get?.('content-type'));
  if (responseMime && responseMime !== mime) {
    throw Object.assign(new Error('Media download MIME type is inconsistent'), { status: 502 });
  }
  const declaredSizes = [metadata.file_size, responseHeaders?.get?.('content-length')]
    .filter((value) => value !== undefined && value !== null)
    .map(Number);
  if (declaredSizes.some((size) => !Number.isFinite(size) || size < 0 || size > limit)) {
    throw Object.assign(new Error('Media exceeds the allowed size'), { status: 413 });
  }
  return { type, mime, limit };
}

module.exports = {
  LIMITS,
  baseMime,
  contentDisposition,
  mimeAllowed,
  sanitizeFilename,
  sizeLimiter,
  validateMedia,
};
