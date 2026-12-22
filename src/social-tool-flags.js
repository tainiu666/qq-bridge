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

// 语音输出由 voice.enabled 控制，听语音和素材工具只随 sendVoice 工具组开关。
export const VOICE_OUTPUT_TOOLS = Object.freeze([
  'qq_send_voice', 'qq_list_voices', 'qq_voice_profiles', 'qq_voice_switch', 'qq_voice_learn', 'qq_sing_song'
]);
export const VOICE_INPUT_TOOLS = Object.freeze([
  'qq_listen_voice', 'qq_asmr_search', 'qq_asmr_tracks', 'qq_asmr_learn', 'qq_asmr_styles'
]);

export function isSocialToolEnabled(name, flag, flags, voiceOutputEnabled) {
  if (flag && flags?.[flag] === false) return false;
  return !VOICE_OUTPUT_TOOLS.includes(name) || voiceOutputEnabled === true;
}

export function isVoiceOutputEnabled(voice) {
  return voice?.enabled === true || voice?.enabled === 'true';
}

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
