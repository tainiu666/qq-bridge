// 用本机 ComfyUI（Qwen-Image 2.1）生成一张图并存到 state 目录
const BASE = 'http://127.0.0.1:8188'
const prompt = process.argv[2]
const outPath = process.argv[3] || 'E:/qq-bridge/state/gen-out.png'
const width = Number(process.argv[4] || 832)
const height = Number(process.argv[5] || 1216)

const wf = {
  1: { class_type: 'UNETLoader', inputs: { unet_name: 'qwen_image_2.1_int8_convrot.safetensors', weight_dtype: 'default' } },
  2: { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_8b_fp8_scaled.safetensors', type: 'qwen_image' } },
  3: { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_2.1_vae_bf16.safetensors' } },
  4: { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['1', 0], shift: 3.1 } },
  5: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
  6: { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
  7: { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } },
  8: { class_type: 'KSampler', inputs: { model: ['4', 0], positive: ['5', 0], negative: ['6', 0], latent_image: ['7', 0], seed: Math.floor(Math.random() * 1e9), steps: 20, cfg: 2.5, sampler_name: 'euler', scheduler: 'simple', denoise: 1 } },
  9: { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
  10: { class_type: 'SaveImage', inputs: { images: ['9', 0], filename_prefix: 'qq-bridge-gen' } },
}
const res = await fetch(`${BASE}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: wf, client_id: 'gen-cli' }) })
const j = await res.json().catch(() => null)
if (!j?.prompt_id) { console.log('提交失败:', JSON.stringify(j).slice(0, 400)); process.exit(1) }
const deadline = Date.now() + 300000
let entry = null
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 1500))
  const h = await fetch(`${BASE}/history/${j.prompt_id}`).then((r) => r.json()).catch(() => null)
  entry = h?.[j.prompt_id]
  if (entry) break
}
if (!entry) { console.log('超时'); process.exit(1) }
let img = null
for (const node of Object.values(entry.outputs ?? {})) for (const it of node?.images ?? []) if (!img) img = it
if (!img) { console.log('没有产出图片:', JSON.stringify(entry.status).slice(0, 300)); process.exit(1) }
const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder ?? '', type: img.type ?? 'output' })
const buf = Buffer.from(await (await fetch(`${BASE}/view?${q}`)).arrayBuffer())
const fs = await import('node:fs')
fs.writeFileSync(outPath, buf)
console.log('OK', outPath, buf.length, 'bytes')
