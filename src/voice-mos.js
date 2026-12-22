export function mosResult(item) {
  if (!item || item.ok === false) return { ok: false, reason: String((item && (item.err || 'MOS 无输出')) || 'MOS 无输出') };
  const pick = (...keys) => {
    for (const k of keys) {
      if (item[k] !== undefined && item[k] !== null && item[k] !== '') return item[k];
    }
    return undefined;
  };
  const ovrl = Number(pick('ovrl_mos', 'ovr_mos', 'ovr', 'ovrl'));
  const sig = Number(pick('sig_mos', 'sig'));
  const bak = Number(pick('bak_mos', 'bak'));
  if (![ovrl, sig, bak].every(Number.isFinite)) return { ok: false, reason: 'MOS 字段缺失或无效' };
  const raw808 = pick('p808_mos', 'p808');
  const p808 = raw808 === undefined ? null : Number(raw808);
  if (p808 !== null && !Number.isFinite(p808)) return { ok: false, reason: 'MOS 字段缺失或无效' };
  return { ok: true, ovrl, sig, bak, p808 };
}
