cd /f/tts/seed-vc-main
SRC=$(ls examples/source/*"See You Again"*.wav | head -1)
echo "SRC=$SRC"
F:/tts/svc/Scripts/python.exe svc_sing.py "$SRC" "E:/qq-bridge/state/voices/kobo-auto/ref.wav" "F:/tts/svc-out" 2>&1 | tail -14
echo "== out =="
ls -l /f/tts/svc-out/ 2>/dev/null
