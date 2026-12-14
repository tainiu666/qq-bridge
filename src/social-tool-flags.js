export const SOCIAL_TOOL_DEFAULTS = Object.freeze({
  getPrompt: true,
  getUnread: true,
  getRecent: true,
  socialState: true,
  sendGroup: true,
  sendPrivate: true,
  reply: true,
  sendBurst: true,
  sendMessage: true,
  recallMessage: true,
  waitMessages: true,
  feedback: true,
  getMyRecent: true,
  getMessageDetail: true,
  getActiveMembers: true,
  getGroupMembers: true,
  setWakeConfig: true,
  markRead: true,
  memory: true,
  slangQuery: true,
  slangSubmit: true,
  aliasRemember: true,
  getImages: true,
  getForwardMsg: true,
  sendPoke: true,
  listStickers: true,
  getStickerImage: true,
  sendSticker: true,
  setStickerRemark: false,
  stickerNote: true,
  collectSticker: true,
  getSelfImage: true,
  generateImage: true,
  videoClip: true,
  sendVoice: false
});

export function normalizeSocialToolFlags(raw) {
  const flags = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  for (const [key, fallback] of Object.entries(SOCIAL_TOOL_DEFAULTS)) {
    const value = flags[key];
    // Older console versions could write these two strings as-is.
    if (value === 'true' || value === 'false') flags[key] = value === 'true';
    else flags[key] = typeof value === 'boolean' ? value : fallback;
  }
  return flags;
}
