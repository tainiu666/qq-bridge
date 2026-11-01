set -e
cd /f/tts/seed-vc-main
grep -v -E '^(torch|torchvision|torchaudio|resemblyzer)' requirements.txt > req2.txt
echo "== pip install (no resemblyzer) =="
F:/tts/svc/Scripts/python.exe -m pip install -q -r req2.txt -i https://pypi.tuna.tsinghua.edu.cn/simple 2>&1 | tail -8
echo "== webrtcvad-wheels =="
F:/tts/svc/Scripts/python.exe -m pip install -q webrtcvad-wheels -i https://pypi.tuna.tsinghua.edu.cn/simple 2>&1 | tail -3 || echo SKIP_VAD
F:/tts/svc/Scripts/python.exe -m pip install -q --no-deps resemblyzer -i https://pypi.tuna.tsinghua.edu.cn/simple 2>&1 | tail -3 || echo SKIP_RESEMBLYZER
echo "== torch check =="
F:/tts/svc/Scripts/python.exe -c "import torch;print('TORCH',torch.__version__,torch.cuda.is_available())" 2>&1 | tail -2
echo "== checkpoint via hf-mirror =="
export HF_ENDPOINT=https://hf-mirror.com
F:/tts/svc/Scripts/python.exe - <<'PY'
from huggingface_hub import hf_hub_download
import os
p=hf_hub_download(repo_id='Plachta/Seed-VC', filename='DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema.pth', cache_dir='./checkpoints')
print('CKPT', p, os.path.getsize(p)//1024//1024, 'MB')
PY
echo "== done =="
