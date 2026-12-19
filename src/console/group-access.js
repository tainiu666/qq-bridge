import { VOICE_OUTPUT_TOOLS } from '../social-tool-flags.js';

export const groupToolNames = Object.freeze({
  getPrompt: 'qq_get_prompt',
  getUnread: 'qq_get_unread_messages',
  getRecent: 'qq_get_recent_messages',
  socialState: 'qq_social_state',
  reply: 'qq_reply',
  videoClip: 'qq_video_clip',
  sendBurst: 'qq_send_burst',
  sendMessage: 'qq_send_message',
  recallMessage: 'qq_recall_message',
  waitMessages: 'qq_wait_for_messages',
  feedback: 'qq_report_feedback',
  getMyRecent: 'qq_get_my_recent_messages',
  getMessageDetail: 'qq_get_message_detail',
  getActiveMembers: 'qq_get_active_members',
  getGroupMembers: 'qq_get_group_members',
  setWakeConfig: 'qq_set_wake_config',
  markRead: 'qq_mark_read',
  memory: 'qq_memory_append / qq_memory_query / qq_memory_remove / qq_memory_clear',
  slangQuery: 'qq_slang_query',
  slangSubmit: 'qq_slang_submit',
  aliasRemember: 'qq_alias_remember',
  generateImage: 'qq_send_local_image',
  getImages: 'qq_get_message_images',
  getForwardMsg: 'qq_get_forward_msg',
  sendPoke: 'qq_send_poke',
  listStickers: 'qq_list_stickers',
  getStickerImage: 'qq_get_sticker_image',
  sendSticker: 'qq_send_sticker',
  setStickerRemark: 'qq_set_sticker_remark',
  stickerNote: 'qq_sticker_note',
  collectSticker: 'qq_collect_sticker',
  getSelfImage: 'qq_get_self_image',
  sendVoice: VOICE_OUTPUT_TOOLS.join(' / ')
});

// 由桥接先完成控制台鉴权。带会话令牌的请求还要逐项检查目标和工具开关。
export function createGroupAccess({ agentTokenOk, v2SessionAllowed, v2ToolEnabled }) {
  return function authorizeGroup(req, key, flag, sendJson) {
    const token = req.headers['x-agent-token'];
    if (!token) return true;
    let error;
    if (!agentTokenOk(key, token)) error = 'agent token 无效';
    else if (!v2SessionAllowed(key)) error = '目标不在当前模式允许范围内';
    else if (!v2ToolEnabled(flag)) error = '工具未启用：' + groupToolNames[flag];
    else return true;
    sendJson({ ok: false, error }, 403);
    return false;
  };
}
