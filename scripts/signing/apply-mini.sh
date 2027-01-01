#!/bin/bash
set -euo pipefail
trap 'echo "Install paused line $LINENO" >&2' ERR
umask 077
stage="$1"
sha="$2"
expected_new="$4"
expected_old="$5"
[[ "$expected_new" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$expected_old" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$expected_new" != "$expected_old" ]]
[[ "$stage" =~ ^/Applications/\.neko-[0-9]+\.[0-9]+\.[0-9]+\.[a-zA-Z0-9]{8}$ && "$stage" == "/Applications/.neko-$expected_new."* ]]
unset PYTHONOPTIMIZE
test ! -L "$stage"
test "$(stat -f '%Su:%Lp' "$stage")" = "$(id -un):700"
target="/Applications/Neko Agent.app"
app="$target"
if test -e /Applications/Paseo.app; then
  test ! -e "$target" && test ! -L "$target" || exit 5
  app=/Applications/Paseo.app
fi
test ! -L "$app"
exe=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")
[[ "$exe" == "Paseo" || "$exe" == "Neko Agent" ]]
new="$stage/Neko Agent.app"
cli="$app/Contents/Resources/bin/paseo"
home="$HOME/.paseo"
team=$(/usr/bin/codesign -dv --verbose=4 "$app" 2>&1 | sed -n 's/^TeamIdentifier=//p')
test "$team" = 3S673N48Y4
requirement='=anchor apple generic and identifier "sh.paseo.local" and certificate leaf[subject.OU] = "3S673N48Y4"'
version() { /usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$1/Contents/Info.plist"; }
pids() { /bin/ps -axo pid=,uid=,comm= | awk -v u="$(id -u)" -v exe="$app/Contents/MacOS/$exe" '$2==u && substr($0,index($0,"/"))==exe{ print $1 }'; }
check_health() { "$cli" daemon status --home "$home" --no-providers --json; }
sessions() { "$cli" agent ls --home "$home" --global --all --json; }
ptys() { "$cli" terminal ls --home "$home" --all --json; }
permissions() { "$cli" permit ls --home "$home" --json; }
python3 - "$stage/installer.zip" "$sha" <<'PY'
import hashlib,sys
h=hashlib.sha256()
with open(sys.argv[1],"rb") as f:
    for b in iter(lambda:f.read(1<<20),b""): h.update(b)
assert h.hexdigest()==sys.argv[2]
PY
if ! test -d "$new"; then /usr/bin/ditto -x -k "$stage/installer.zip" "$stage"; fi
test "$(version "$new")" = "$expected_new"
test "$(/usr/bin/shasum -a 256 "$new/Contents/Resources/app.asar" | cut -d " " -f1)" = "$3"
/usr/bin/codesign --verify --deep --strict -R "$requirement" "$new"
/usr/bin/xcrun stapler validate "$new"
/usr/sbin/spctl --assess --type execute --verbose=2 "$new"
test "$(version "$app")" = "$expected_old"
test ! -e "$HOME/.paseo-installed/daemon.json"
test ! -L "$new"
test ! -L "$app"
# Only execute the candidate helper after the signed bundle passes verification.
NODE_OPTIONS= /opt/homebrew/bin/node "$new/Contents/Resources/neko-dependencies.cjs"
check_health > "$stage/before-health.json"
sessions > "$stage/before-sessions.json"
ptys > "$stage/before-terminals.json"
permissions > "$stage/before-permits.json"
python3 - "$stage" <<'CHECK'
import json,sys,pathlib
def read(k):return json.loads((pathlib.Path(sys.argv[1])/('before-'+k+'.json')).read_text())
assert read('health')['connectedDaemon']=='reachable'
assert all(a['status'] in ('closed','idle','error') for a in read('sessions'))
assert not any(a.get('thinking') is True or a.get('pendingPrompts') or a.get('pendingPermissions') for a in read('sessions'))
assert len(read('permits'))==0
assert not read('terminals'), "Wait for terminal sessions to finish"

CHECK
find "$home/agents" -type f -name '*.json'|sort > "$stage/agent-files"

oldpid="$(pids)"
[[ "$oldpid" =~ ^[0-9]+$ ]]
echo "validated idle state and terminal inventory"
trap 'echo "Install paused line $LINENO" >&2; /usr/bin/open -g "$app" || true' ERR
"$cli" daemon stop --home "$home" --keep-terminals --timeout 30 --json >"$stage/stop.json"

if test "$(pids)" = "$oldpid";then /bin/kill -TERM "$oldpid";fi
for i in $(seq 1 90);do test -z "$(pids)" && test ! -e "$home/paseo.pid" && break; sleep 1;done
echo "checked app exit"
test -z "$(pids)"
test ! -e "$home/paseo.pid"
if /usr/bin/pgrep -x 'Paseo Daemon|Neko Agent Daemon|Neko Agent Daem' >/dev/null; then /usr/bin/open -g "$app"; exit 5; fi
python3 - "$app" "$new" "$target" <<'PY'
import ctypes,os,sys
if os.stat(sys.argv[1]).st_dev!=os.stat(sys.argv[2]).st_dev: raise SystemExit('Not the same volume')
lib=ctypes.CDLL(None,use_errno=True)
rc=lib.renameatx_np(-2,os.fsencode(sys.argv[1]),-2,os.fsencode(sys.argv[2]),2)
if rc: raise OSError(ctypes.get_errno(),'App atomic exchange failed')
if sys.argv[1]!=sys.argv[3]:
    if lib.renamex_np(os.fsencode(sys.argv[1]),os.fsencode(sys.argv[3]),4):
        raise OSError(ctypes.get_errno(),'App rename failed')
PY
app="$target"
cli="$app/Contents/Resources/bin/paseo"
test "$(version "$app")" = "$expected_new"
/usr/bin/codesign --verify --deep --strict -R "$requirement" "$app"
test "$(version "$new")" = "$expected_old"
find "$home/agents" -type f -name '*.json'|sort|cmp - "$stage/agent-files"
printf 'MINI_ON_DISK_VERIFIED sessions=%s\n' "$(wc -l <"$stage/agent-files")"

open -g "$app"
for i in $(seq 1 60);do
 if check_health > "$stage/after-health.json" 2>/dev/null && grep -q '"connectedDaemon": "reachable"' "$stage/after-health.json";then echo MINI_REACHABLE;exit 0;fi
 sleep 1
done
exit 6
