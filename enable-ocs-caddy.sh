#!/usr/bin/env bash
set -euo pipefail
if [[ $EUID -ne 0 ]]; then
  echo "Run: sudo bash enable-ocs-caddy.sh DOMAIN"
  exit 1
fi
domain="${1:-}"
if [[ ! "$domain" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,}$ || "$domain" == *..* ]]; then
  echo "Usage: sudo bash enable-ocs-caddy.sh DOMAIN"; exit 1
fi
domain="${domain,,}"
conf=/etc/caddy/Caddyfile
[[ -f "$conf" ]] || { echo "Caddyfile not found: $conf"; exit 1; }
command -v caddy >/dev/null && command -v python3 >/dev/null || { echo "Caddy and Python 3 are required"; exit 1; }
systemctl is-active --quiet caddy || { echo "Caddy is not running"; exit 1; }
# Fail closed unless the existing switcher responds through its configured host.
if [[ "$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 -H "Host: $domain" http://127.0.0.1:17744/ocs/signal)" != 426 ]]; then
  echo "Install the new SRT Switcher first and confirm its public origin is https://$domain"
  exit 1
fi
backup="$(mktemp -d /var/backups/egk-ocs-caddy.XXXXXX)"
cp -a "$conf" "$backup/Caddyfile"
changed=0
cleanup() {
  result=$?
  if (( result != 0 && changed == 1 )); then
    cp -a "$backup/Caddyfile" "$conf"
    caddy validate --config "$conf" --adapter caddyfile >/dev/null 2>&1 && systemctl reload caddy || true
    echo "Caddy configuration restored from $backup/Caddyfile"
  fi
}
trap cleanup EXIT
# Modify only the standalone switcher virtual host produced by the original
# setup. Decline custom/multi-host/imported configurations rather than removing
# authentication from any other routes.
changed=1
python3 - "$conf" "$domain" <<'PY'
import re, sys
from pathlib import Path
path, domain = Path(sys.argv[1]), sys.argv[2]
lines = path.read_text().splitlines(keepends=True)
start = [i for i, line in enumerate(lines) if re.fullmatch(r'[ \t]*' + re.escape(domain) + r'[ \t]*\{[ \t]*(?:#.*)?\r?\n?', line)]
if len(start) != 1:
    sys.exit('Could not uniquely identify the standalone domain block. No other site was changed.')
i = start[0]
indent = re.match(r'[ \t]*', lines[i]).group()
end = next((k for k in range(i+1,len(lines)) if re.fullmatch(re.escape(indent)+r'}[ \t]*(?:#.*)?\r?\n?',lines[k])), None)
if end is None:
    sys.exit('Could not safely locate the end of the domain block.')
block = ''.join(lines[i+1:end])
if not re.search(r'(?m)^\s*reverse_proxy\s+127\.0\.0\.1:17744(?:\s|$)', block):
    sys.exit('The domain does not use the expected switcher upstream.')
if re.search(r'(?m)^\s*@egk_ocs_admin\s+not\s+path\s+/ocs/watch\s+/ocs/watch\.js\s+/ocs/watch\.css\s+/ocs/signal\s*$',block) and re.search(r'(?m)^\s*(?:basic_auth|basicauth)\s+@egk_ocs_admin\s*\{',block):
    print('OCS signaling exception is already configured.')
    sys.exit(0)
auth = [k for k in range(i+1,end) if re.fullmatch(r'[ \t]*(?:basic_auth|basicauth)[ \t]*\{[ \t]*(?:#.*)?\r?\n?',lines[k])]
if len(auth) != 1 or '@egk_ocs_admin' in block:
    sys.exit('Custom authentication configuration detected; automatic modification refused.')
k=auth[0]; margin=re.match(r'[ \t]*',lines[k]).group()
lines[k]=re.sub(r'(basic_auth|basicauth)([ \t]*\{)',r'\1 @egk_ocs_admin\2',lines[k],count=1)
lines.insert(k, margin+'@egk_ocs_admin not path /ocs/watch /ocs/watch.js /ocs/watch.css /ocs/signal\n')
path.write_text(''.join(lines))
PY
caddy validate --config "$conf" --adapter caddyfile
systemctl reload caddy
# No credentials are sent in these checks. Control routes must stay protected;
# only the caster page/assets and token-authenticated OCS signaling may be public.
for attempt in {1..10}; do
  root_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 --resolve "$domain:443:127.0.0.1" "https://$domain/" || true)"
  api_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 --resolve "$domain:443:127.0.0.1" -H 'X-EGK-Switcher: 1' "https://$domain/api/state" || true)"
  signal_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 --resolve "$domain:443:127.0.0.1" "https://$domain/ocs/signal" || true)"
  watch_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 --resolve "$domain:443:127.0.0.1" "https://$domain/ocs/watch" || true)"
  js_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 --resolve "$domain:443:127.0.0.1" "https://$domain/ocs/watch.js" || true)"
  css_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 --resolve "$domain:443:127.0.0.1" "https://$domain/ocs/watch.css" || true)"
  secret_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 --resolve "$domain:443:127.0.0.1" -H 'X-EGK-Switcher: 1' "https://$domain/api/ocs-settings" || true)"
  if [[ "$root_code" == 401 && "$api_code" == 401 && "$secret_code" == 401 && "$signal_code" == 426 && "$watch_code" == 200 && "$js_code" == 200 && "$css_code" == 200 ]]; then
    changed=0
    echo "OCS caster monitor is ready at https://$domain/ocs/watch. Admin authentication remains enabled."
    echo "Original Caddyfile backup: $backup/Caddyfile"
    exit 0
  fi
  sleep 1
done
echo "Unexpected HTTP status: dashboard=$root_code api=$api_code secrets=$secret_code signal=$signal_code watch=$watch_code js=$js_code css=$css_code"
exit 1
