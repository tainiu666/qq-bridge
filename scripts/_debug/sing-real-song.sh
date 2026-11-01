set -e
cd /e/qq-bridge
URL=$(/e/program/tools/yt-dlp.exe --no-playlist --get-id --get-url --print "%(webpage_url)s" "bilisearch1:海底 一支榴莲" 2>/dev/null | tail -1 || true)
echo "URL=$URL"
if [ -z "$URL" ]; then /e/program/tools/yt-dlp.exe --no-playlist -j "bilisearch1:海底 一支榴莲" 2>&1 | tail -5; exit 1; fi
BODY=$(python -c "import json,sys;print(json.dumps({'source':sys.argv[1],'separate':True,'maxSeconds':45,'name':'sing-haidi'},ensure_ascii=False))" "$URL")
curl -s -m 900 -X POST 'http://127.0.0.1:3100/api/socialV2/sing' -H 'content-type: application/json' -H 'x-console-token: e2807fc0c6ec2267dc0ed3d37cd19cbba7079050b24c8fc9' -d "$BODY"
