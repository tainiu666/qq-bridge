cd /f/tts/seed-vc-main
F:/tts/svc/Scripts/python.exe svc_sing.py \
  "F:/tts/seed-vc-main/examples/source/See You Again [vocals]_[cut_28sec].wav" \
  "E:/qq-bridge/state/voices/kobo-auto/ref.wav" \
  "F:/tts/svc-out" 2>&1 | tail -25
echo "== out =="
ls -l /f/tts/svc-out/ 2>/dev/null
