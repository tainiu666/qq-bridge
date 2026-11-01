cd /f/tts/seed-vc-main
if [ ! -s checkpoints/DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth ]; then
  curl -L --retry 3 -m 1800 -sS -o checkpoints/DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth \
   'https://huggingface.co/Plachta/Seed-VC/resolve/main/DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth'
fi
ls -l checkpoints/*v2.pth
sed -i 's/DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema.pth/DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth/' svc_sing.py
grep -n 'checkpoint=' svc_sing.py
F:/tts/svc/Scripts/python.exe svc_sing.py \
  "F:/tts/seed-vc-main/examples/source/See You Again [vocals]_[cut_28sec].wav" \
  "E:/qq-bridge/state/voices/kobo-auto/ref.wav" \
  "F:/tts/svc-out" 2>&1 | tail -18
echo "== out =="
ls -l /f/tts/svc-out/ 2>/dev/null
