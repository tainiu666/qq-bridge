set -e
A=F:/tts/svc-assets
mkdir -p $A
get(){ R=$1; F=$2; OUT="$A/$(echo $R | tr '/' '_')__$(echo $F | tr '/' '_')"; if [ -s "$OUT" ]; then echo "SKIP $OUT"; else curl -L --retry 3 -m 1800 -sS -o "$OUT" "https://huggingface.co/$R/resolve/main/$F"; echo "GOT $OUT $(du -m "$OUT" | cut -f1)MB"; fi }
get lj1995/VoiceConversionWebUI rmvpe.pt &
get openai/whisper-small config.json &
get openai/whisper-small preprocessor_config.json &
get openai/whisper-small model.safetensors &
get nvidia/bigvgan_v2_44khz_128band_512x config.json &
wait
get nvidia/bigvgan_v2_44khz_128band_512x bigvgan_generator.pt
wait
echo "== assets =="
ls -l $A
