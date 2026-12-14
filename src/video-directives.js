import { extractBiliUrls, extractBiliUrlsFromSegments, sanitizeVideoUrl } from './bili-video.js';
import { videoLinkCommands } from './share-card.js';
import { detectVideoClipIntent } from './video-clip.js';
import { detectGifIntent } from './video-gif.js';
import { extractMultiPlatformVideoUrls } from './video-link-batch.js';

export function videoDirectives(text, segments, onSanitized) {
  const commands = videoLinkCommands(text, sanitizeVideoUrl);
  const commandFor = url => commands.get(url) ?? (commands.size ? '' : text);
  const clips = new Set();
  const gifs = new Set();
  const bili = [...extractBiliUrls(text), ...extractBiliUrlsFromSegments(segments)];
  const multi = extractMultiPlatformVideoUrls(text, segments, sanitizeVideoUrl, onSanitized);
  for (const url of new Set([...bili, ...multi])) {
    const command = commandFor(url);
    if (detectVideoClipIntent(command)) clips.add(url);
    else if (detectGifIntent(command)) gifs.add(url);
  }
  return { clips, gifs, bili, multi };
}
