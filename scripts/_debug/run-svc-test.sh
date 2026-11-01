cd /f/tts/seed-vc-main
export HF_HUB_DISABLE_TELEMETRY=1
F:/tts/svc/Scripts/python.exe inference.py \
  --source "examples/source/See You Again [vocals]_[cut_28sec].wav" \
  --target "E:/qq-bridge/state/voices/kobo-auto/ref.wav" \
  --output "F:/tts/svc-out" \
  --f0-condition True \
  --checkpoint "checkpoints/DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema.pth" \
  --config "configs/presets/config_dit_mel_seed_uvit_whisper_base_f0_44k.yml" \
  --diffusion-steps 30 2>&1 | tail -30
echo "== output =="
ls -l /f/tts/svc-out/ 2>/dev/null
