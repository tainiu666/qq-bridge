set -e
cd /f/tts/seed-vc-main
mkdir -p checkpoints
echo "== direct HF download =="
curl -L --retry 3 -m 900 -o checkpoints/DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema.pth \
 'https://huggingface.co/Plachta/Seed-VC/resolve/main/DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema.pth' \
 -w 'HTTP %{http_code} size=%{size_download} speed=%{speed_download}B/s time=%{time_total}s\n'
ls -l checkpoints/ | tail -3
