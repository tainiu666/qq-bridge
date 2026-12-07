#!/usr/bin/env bash
# 分段并发下载 SDXL openpose 控制网到 ComfyUI 的 controlnet 目录
set -u
URL="https://hf-mirror.com/xinsir/controlnet-openpose-sdxl-1.0/resolve/main/diffusion_pytorch_model.safetensors"
TOTAL=2502139104
DIR="/f/Comfy-Desktop/ComfyUI-Shared/models/controlnet"
OUT="$DIR/controlnet-openpose-sdxl-1.0.safetensors"
TMP="$DIR/.dl_parts"
N=10

mkdir -p "$TMP"
SIZE=$(( (TOTAL + N - 1) / N ))
pids=()
for i in $(seq 0 $((N - 1))); do
  S=$(( i * SIZE ))
  E=$(( S + SIZE - 1 ))
  if [ "$E" -ge "$TOTAL" ]; then E=$((TOTAL - 1)); fi
  curl -sL -m 2400 --retry 4 --retry-delay 2 -r "${S}-${E}" -o "$TMP/part_$i" "$URL" &
  pids+=($!)
done

fail=0
for p in "${pids[@]}"; do
  if ! wait "$p"; then echo "chunk $p failed"; fail=1; fi
done

: > "$OUT"
for i in $(seq 0 $((N - 1))); do cat "$TMP/part_$i" >> "$OUT"; done
GOT=$(stat -c%s "$OUT" 2>/dev/null || echo 0)
echo "final=$GOT target=$TOTAL fail=$fail"
if [ "$GOT" = "$TOTAL" ]; then
  rm -rf "$TMP"
  echo "OK 完整下载"
else
  echo "SIZE MISMATCH 保留分片以便续传"
fi
