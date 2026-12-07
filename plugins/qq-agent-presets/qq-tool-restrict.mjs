// 兼容转发壳：保留这个名字是因为旧 preset 行与若干测试仍按 ./qq-tool-restrict.mjs 引用。
//
// 2026-10-28 起指向精干版；2026-12-07 复核：现在实际转发的是 lean6（lean5 是历史副本，运行时没人引用）。
//   · fullpower 是「完全体」（放行一切），只给主人私聊，由 qq-chat-v2-owner 直接按文件名引用，
//     不需要经过本壳；
//   · 此前壳指向 fullpower，导致「权威守卫」在测试里表现为完全不设边界（fail-closed 断言必红）。
//   · 运行时没有任何 preset 行引用本说明符（都直接引 lean6 / fullpower），所以这次改向
//     只影响 import 本名字的测试与旧脚本。
export * from './qq-tool-restrict-lean6.mjs'
