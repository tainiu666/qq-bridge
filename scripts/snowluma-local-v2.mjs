import assert from 'node:assert/strict';

// Resolve thumbnail instructions by subtype, independent of the server's order.
// Do not rewrite msgInfoBody: it is also the metadata sent in the group message.
export function resolveThumbnail(upload, expected) {
  const subs = upload?.subFileInfos ?? [];
  const type = expected[1].subFileType;
  const candidates = subs.filter(item => item?.subType === type);
  let issue = '';
  if (candidates.length > 1) issue = 'duplicate-thumb-slot';
  if (!candidates.length && subs.some(item => item?.uKey)
      && !(subs.length === 1 && subs[0]?.subType == null)) issue = 'unknown-thumb-slot';
  const chosen = candidates[0] ?? (subs.length === 1 && subs[0]?.subType == null ? subs[0] : undefined);
  const index = upload?.msgInfo?.msgInfoBody?.[1]?.index;
  const main = upload?.msgInfo?.msgInfoBody?.[0]?.index;
  if (chosen?.uKey && index?.fileUuid && index.fileUuid === main?.fileUuid) issue = 'shared-thumb-id';
  if (chosen?.uKey && index?.subType != null && index.subType !== 0 && index.subType !== type) issue = 'wrong-thumb-index';
  const size = Number(main?.info?.fileSize);
  const input = Number(expected[0].fileInfo.fileSize);
  if (size > 0 && input > 0 && size !== input) issue = 'main-size-mismatch';
  return { issue, resolved: chosen === subs[0] ? upload : { ...upload, subFileInfos: chosen ? [chosen] : [] } };
}

export function receiptShape(response, elements) {
  const unknown = response[Symbol.for('snowluma.proton.unknownFields')]?.fields ?? [];
  const classified = elements.length === 1 && ['video', 'image', 'text'].includes(elements[0]?.type)
    ? elements[0].type : 'other';
  return {
    kind: classified,
    missing: !(response.groupSequence > 0),
    unknown: unknown.slice(0, 12).map(x => [x.fieldNumber, x.wireType, x.totalByteLength]),
    detail: !!(response.reviewResult || response.serverResult?.code || response.errMsg || response.serverResult?.message),
  };
}

export function upgrade(source) {
  const once = (needle, value) => {
    assert.equal(source.split(needle).length, 2, 'Unexpected runtime layout');
    source = source.replace(needle, () => value);
  };
  const start = 'async function negotiateGroupVideo(params, requestUpload, log) {';
  once(start, resolveThumbnail.toString() + '\n' + start);
  once('const { issue, diagnostics } = inspectGroupVideoUpload(upload, params.uploadInfo);',
    `const { issue: slotIssue, resolved } = resolveThumbnail(upload, params.uploadInfo);
    const checked = inspectGroupVideoUpload(resolved, params.uploadInfo);
    const issue = slotIssue || checked.issue;
    const diagnostics = { ...checked.diagnostics, remapped: resolved !== upload };`);
  once('if (!issue) return upload;', 'if (!issue) return resolved;');
  once('video negotiation v1 fast=', 'video negotiation v2 fast=');
  const seq = 'const seq = response.groupSequence ?? 0;';
  once(seq, seq + '\n' + receiptShape.toString() + `
    const localShape = receiptShape(response, elements);
    try { log$27.debug("group receipt shape v2 %j", localShape); } catch {}`);
  const missing = 'throw new Error("group message delivery was not confirmed: QQ returned no message receipt; check the conversation before retrying");';
  // Preserve "unconfirmed" semantics, but avoid automatic retries on explicit server feedback.
  once(missing, `if (localShape.detail) throw new Error("group message delivery was not confirmed: QQ returned additional status without a sequence; check the conversation before retrying");
            ` + missing);
  return source;
}
