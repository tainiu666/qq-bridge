export { finishConcern } from './emotion/prompt.js';
// 情绪 V3 对外兼容入口。状态与判定均可在隔离副本中回放，桥接负责持久化。
import { EMOTION_VERSION, EMOTION_PRIMITIVES, BASELINE_MOOD, HALF_LIFE_MIN, DEFAULT_EMOTION,
  normalizeEmotionConfig, emptyEmotionStore, normalizeEmotionStore, migrateAttitudeStore,
  emotionKey, baselineMood, decayMood, valenceOf, arousalOf, dominantOf, snapshotOf,
  FATIGUE_MAX_PER_KEY, FATIGUE_MAX_KEYS } from './emotion/state.js';
import { appraise } from './emotion/appraisal.js';
import { relationTierOf, decayedAffinity, getRelation, listRelations, listRelationLedger } from './emotion/relations.js';
import { noteSelfSpoke, observe, sootheMood, resetMood, setMoodState, setRelationValues,
  removeRelation, forgive } from './emotion/engine.js';
import { toneProfile, grudgeHeatOf, personHeatOf, personWarmthOf, personChillOf, voiceToneParams } from './emotion/tone.js';
import { renderMoodPrompt, renderRelationPrompt, expressionFor, forgetEmotionMessage,
  formatEmotionPrompt, describeEmotion } from './emotion/prompt.js';

export {
  EMOTION_VERSION, EMOTION_PRIMITIVES, BASELINE_MOOD, HALF_LIFE_MIN, DEFAULT_EMOTION,
  normalizeEmotionConfig, emptyEmotionStore, normalizeEmotionStore, migrateAttitudeStore,
  emotionKey, baselineMood, decayMood, valenceOf, arousalOf, dominantOf, snapshotOf,
  FATIGUE_MAX_PER_KEY, FATIGUE_MAX_KEYS, appraise, relationTierOf, decayedAffinity,
  getRelation, listRelations, listRelationLedger, noteSelfSpoke, observe, sootheMood,
  resetMood, setMoodState, setRelationValues, removeRelation, forgive, toneProfile,
  grudgeHeatOf, personHeatOf, personWarmthOf, personChillOf, voiceToneParams,
  renderMoodPrompt, renderRelationPrompt, expressionFor, forgetEmotionMessage,
  formatEmotionPrompt, describeEmotion
};

export default {
  EMOTION_VERSION,
  EMOTION_PRIMITIVES,
  DEFAULT_EMOTION,
  BASELINE_MOOD,
  HALF_LIFE_MIN,
  FATIGUE_MAX_PER_KEY,
  FATIGUE_MAX_KEYS,
  normalizeEmotionConfig,
  emptyEmotionStore,
  normalizeEmotionStore,
  migrateAttitudeStore,
  emotionKey,
  baselineMood,
  decayMood,
  valenceOf,
  arousalOf,
  dominantOf,
  snapshotOf,
  appraise,
  relationTierOf,
  decayedAffinity,
  getRelation,
  listRelations,
  noteSelfSpoke,
  observe,
  sootheMood,
  resetMood,
  forgive,
  toneProfile,
  voiceToneParams,
  renderMoodPrompt,
  renderRelationPrompt,
  formatEmotionPrompt,
  describeEmotion
};
export { mediaRequest } from './emotion/media-policy.js';
export { lockOwnerRecords } from './emotion/relations.js';
