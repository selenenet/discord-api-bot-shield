'use strict';

// Only preserve links to this channel's Discord attachments. Validate again
// at render time, since the local cache can outlive the collector version.
const attachmentPath = /^\/attachments\/([1-9]\d{16,19})\/([1-9]\d{16,19})\/([^/]+)$/;
const imageExtension = /\.(?:png|jpe?g|webp|gif|avif)$/i;
const imageType = /^image\/(?:png|jpeg|webp|gif|avif)$/i;

function safeMedia(file, channelId) {
  if (!file || typeof file.url !== 'string' || file.url.length > 2048 ||
      !file.url.startsWith('https://cdn.discordapp.com/attachments/') || /[\\#\s]/.test(file.url)) return null;
  try {
    const url = new URL(file.url);
    const match = attachmentPath.exec(url.pathname);
    if (!match || match[1] !== channelId || match[2] !== file.id ||
        url.origin !== 'https://cdn.discordapp.com' || url.username || url.password) return null;
    const name = decodeURIComponent(match[3]);
    if (/[/\\\x00-\x1f]/.test(name)) return null;
    for (const [key,value] of url.searchParams) {
      if (!['ex','is','hm'].includes(key) || !/^[0-9a-f]+$/i.test(value) ||
          url.searchParams.getAll(key).length !== 1) return null;
    }
    const image = imageExtension.test(name) && (file.image === true || imageType.test(file.content_type));
    return { id:file.id, url:url.href, image };
  } catch {
    return null;
  }
}

module.exports = { safeMedia };
