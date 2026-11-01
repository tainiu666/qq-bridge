set -e
cd /f/tts/seed-vc-main
grep -v -E '^(torch|torchvision|torchaudio)' requirements.txt > req_filtered.txt
cat req_filtered.txt | tr '\n' ' '
echo ""
echo "== pip install deps =="
F:/tts/svc/Scripts/python.exe -m pip install -q -r req_filtered.txt -i https://pypi.tuna.tsinghua.edu.cn/simple 2>&1 | tail -12
echo "== torch check =="
F:/tts/svc/Scripts/python.exe -c "import torch;print('TORCH',torch.__version__,torch.cuda.is_available())" 2>&1 | tail -2
echo "== checkpoint via hf-mirror =="
export HF_ENDPOINT=https://hf-mirror.com
F:/tts/svc/Scripts/python.exe - <<'PY'
from huggingface_hub import hf_hub_download
import os
os.environ['HF_ENDPOINT']='https://hf-mirror.com'
p=hf_hub_download(repo_id='Plachta/Seed-VC', filename='DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema.pth', cache_dir='./checkpoints')
print('CKPT', p, os.path.getsize(p)//1024//1024, 'MB')
PY
echo "== done =="
