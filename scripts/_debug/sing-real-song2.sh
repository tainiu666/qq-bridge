set -e
cd /e/qq-bridge
N=C:/Users/TaiNiu/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe
URL=$(/e/program/tools/yt-dlp.exe --no-playlist --print "%(webpage_url)s" "bilisearch1:海底 一支榴莲" 2>/dev/null | tail -1)
echo "URL=$URL"
[ -n "$URL" ] || { echo NO_URL; exit 1; }
BODY=$($N -e "console.log(JSON.stringify({source:process.argv[1],separate:true,maxSeconds:45,name:'sing-haidi'}))" "$URL")
echo "BODY=$BODY"
curl -s -m 900 -X POST 'http://127.0.0.1:3100/api/socialV2/sing' -H 'content-type: application/json' -H 'x-console-token: e2807fc0c6ec2267dc0ed3d37cd19cbba7079050b24c8fc9' -d "$BODY"
