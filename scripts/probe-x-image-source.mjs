// Dry run with known public posts. The lookup is given only the downloaded bytes.
import { safeFetchBuffer } from '../src/safe-fetch.js';
import { extractPostIds, readPublicXPost } from '../src/x-image-candidates.js';
import { lookupXImageSource } from '../src/x-image-source.js';

const urls = process.argv.slice(2);
if (!urls.length) {
  console.error('用法：node scripts/probe-x-image-source.mjs https://x.com/账号/status/帖子ID […]');
  process.exit(2);
}
let tested = 0, matchedPosts = 0, matchedAccounts = 0;
for (const url of urls) {
  try {
    const id = extractPostIds(url)[0];
    const known = await readPublicXPost(id);
    if (!known?.images?.length) throw new Error('无法公开读取该帖的照片与作者');
    const { buffer } = await safeFetchBuffer(known.images[0], 10 * 1024 * 1024);
    const result = await lookupXImageSource(buffer);
    const post = result.accounts.some((p) => p.postId === known.postId);
    const account = result.accounts.some((p) => p.handle.toLowerCase() === known.handle.toLowerCase());
    tested++;
    if (post) matchedPosts++;
    if (account) matchedAccounts++;
    console.log(JSON.stringify({ knownPost: known.postUrl, status: result.status, post, account,
      ms: result.totalMs, found: result.accounts.map((p) => p.postUrl),
      attempts: result.attempts.map(({ source, status }) => [source, status]) }));
  } catch (error) {
    console.log(JSON.stringify({ skipped: url, reason: error.message }));
  }
}
console.log(JSON.stringify({ tested, matchedPosts, matchedAccounts, skipped: urls.length - tested }));
if (!tested) process.exitCode = 1;
