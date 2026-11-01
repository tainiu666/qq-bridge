set -e
cd /f/tts
echo "== step1 download repo =="
curl -sL -o seed-vc.zip "https://gh-proxy.com/https://github.com/Plachtaa/seed-vc/archive/refs/heads/main.zip"
ls -l seed-vc.zip
F:/tts/py310/python.exe -c "import zipfile;zipfile.ZipFile('seed-vc.zip').extractall('F:/tts')"
ls -d /f/tts/seed-vc-main 2>/dev/null || ls -d /f/tts/*seed* 
echo "== step2 venv =="
F:/tts/py310/python.exe -m venv F:/tts/svc
F:/tts/svc/Scripts/python.exe -m pip install -q -U pip -i https://pypi.tuna.tsinghua.edu.cn/simple
echo "== step3 torch cu124 =="
F:/tts/svc/Scripts/python.exe -m pip install --no-cache-dir --index-url https://mirrors.nju.edu.cn/pytorch/whl/cu124 "torch==2.5.1+cu124" "torchaudio==2.5.1+cu124" 2>&1 | tail -3
F:/tts/svc/Scripts/python.exe -c "import torch;print('TORCH',torch.__version__,torch.cuda.is_available())"
