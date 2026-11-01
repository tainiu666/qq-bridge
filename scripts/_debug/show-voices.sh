#!/bin/bash
cd /e/qq-bridge || exit 1
echo "== state/voices (克隆音色库) =="
for d in state/voices/*/; do
  n=$(basename "$d")
  s=$(stat -c%s "$d/ref.wav" 2>/dev/null || echo 0)
  t=$(head -c 36 "$d/ref.txt" 2>/dev/null)
  echo "$n | $s B | $t"
done
echo "== audio (可发语音库) =="
ls -la audio | tail -5
echo "== audio/tts (合成缓存) =="
ls -la audio/tts 2>/dev/null | tail -3
echo "== config cloneRef =="
grep -n 'cloneRef' config.json | head -4
