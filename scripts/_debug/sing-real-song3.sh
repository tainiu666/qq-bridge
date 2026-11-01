cd /e/qq-bridge
N=C:/Users/TaiNiu/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe
BODY=$($N -e "console.log(JSON.stringify({source:'https://www.bilibili.com/video/av883945086',separate:true,maxSeconds:45,name:'sing-haidi'}))")
curl -s -m 900 -X POST 'http://127.0.0.1:3100/api/socialV2/sing' -H 'content-type: application/json' -H 'x-console-token: e2807fc0c6ec2267dc0ed3d37cd19cbba7079050b24c8fc9' -d "$BODY"
