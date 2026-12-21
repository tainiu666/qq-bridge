/** Offline patch for SnowLuma 2.4.2. Extracted into its upload operation, before any PUT. */
export function inspectGroupVideoUpload(upload, expected) {
  const nodes = upload?.msgInfo?.msgInfoBody ?? [];
  const sub = upload?.subFileInfos ?? [];
  const main = nodes[0]?.index;
  const thumb = nodes[1]?.index;
  const mainPut = !!upload?.uKey;
  const thumbPut = !!sub[0]?.uKey;
  const matches = (value, reference) => {
    if (!value || !reference) return 'unknown';
    return value.toLowerCase() === reference.toLowerCase() ? 'yes' : 'no';
  };
  const hash = (node, n) => {
    const value = node?.info?.fileHash;
    const reference = expected[n]?.fileInfo?.fileHash;
    return /^[a-f0-9]{32}$/i.test(value) && /^[a-f0-9]{32}$/i.test(reference) ? matches(value, reference) : 'unknown';
  };
  // Absent thumbnail upload instructions can be legitimate. Never assume a PUT or
  // reuse the main UUID in their place. Compare only explicit, comparable hashes.
  let issue = '';
  if (!main?.fileUuid) issue = 'missing-main-index';
  else if (hash(main, 0) === 'no') issue = 'main-hash-mismatch';
  else if (thumbPut && !thumb?.fileUuid) issue = 'missing-thumb-index';
  else if (thumbPut && hash(thumb, 1) === 'no') issue = 'thumb-hash-mismatch';
  else if (thumbPut && sub[0]?.subType != null && sub[0].subType !== expected[1].subFileType
    && sub.some(s => s.subType === expected[1].subFileType)) issue = 'ambiguous-thumb-slot';
  const meta = expected[0].fileInfo;
  const equal = name => main?.info?.[name] == null ? '-' : String(main.info[name] === meta[name]);
  return { issue, diagnostics: {
    main: mainPut ? 'put' : 'no-put', thumb: !sub[0] ? 'omitted' : thumbPut ? 'put' : 'no-put',
    nodes: nodes.length, subs: sub.length, mainId: !!main?.fileUuid, thumbId: !!thumb?.fileUuid,
    mainExists: nodes[0]?.fileExist ?? null, thumbExists: nodes[1]?.fileExist ?? null,
    mainMatch: hash(main, 0), thumbMatch: hash(thumb, 1),
    sizeMatch: equal('fileSize'), widthMatch: equal('width'), heightMatch: equal('height'), durationMatch: equal('time'),
    videoExt: !!upload?.msgInfo?.extBizInfo?.video, compat: !!upload?.compatQMsg?.length
  }};
}

export async function negotiateGroupVideo(params, requestUpload, log) {
  const check = params.isGroup && params.label === 'video' && params.oidbCmd === 4586;
  let upload = await requestUpload(true);
  if (!check) return upload;
  for (const fast of [true, false]) {
    const { issue, diagnostics } = inspectGroupVideoUpload(upload, params.uploadInfo);
    log.debug('video negotiation v1 fast=%s issue=%s fields=%j', fast, issue || 'none', diagnostics);
    if (!issue) return upload;
    // Request a fresh descriptor only. No PUT or group message has happened yet.
    if (!fast || !params.uploads[0].fileSource) throw new Error('video upload response invalid: ' + issue);
    upload = await requestUpload(false);
  }
}
