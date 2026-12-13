#!/usr/bin/env bash
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
    echo "Run: sudo bash install-ec2.sh"
    exit 1
fi

source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
service="egk-srt-switcher"
app_dir="/opt/$service"
data_dir="/var/lib/$service"
env_file="/etc/$service.env"
unit_file="/etc/systemd/system/$service.service"
run_user="${SUDO_USER:-}"

if [[ -z "$run_user" || "$run_user" == root ]]; then
    if id ec2-user >/dev/null 2>&1; then
        run_user=ec2-user
    elif id ubuntu >/dev/null 2>&1; then
        run_user=ubuntu
    else
        if ! id "$service" >/dev/null 2>&1; then
            useradd --system --home-dir "$data_dir" --shell /sbin/nologin "$service"
        fi
        run_user="$service"
    fi
fi
run_group="$(id -gn "$run_user")"

supports_node() {
    [[ -x "$1" ]] && "$1" -e 'const [major,minor] = process.versions.node.split(".").map(Number); process.exit(typeof WebSocket === "function" && (major > 22 || (major === 22 && minor >= 15)) ? 0 : 1)' >/dev/null 2>&1
}
find_node() {
    for name in node node-26 node-24 node-22; do
        local candidate
        candidate="$(command -v "$name" || true)"
        if [[ -n "$candidate" ]] && supports_node "$candidate"; then
            printf '%s\n' "$candidate"
            return
        fi
    done
    return 1
}
node_binary="${NODE_BIN:-}"
if [[ -z "$node_binary" ]]; then
    node_binary="$(find_node || true)"
    if [[ -z "$node_binary" ]] && command -v dnf >/dev/null 2>&1 && ( . /etc/os-release; [[ "$ID" == amzn && "$VERSION_ID" == 2023 ]] ); then
        dnf install -y nodejs22
        node_binary="$(find_node || true)"
    fi
fi
if [[ -z "$node_binary" ]] || ! supports_node "$node_binary"; then
    echo "Node.js 22.15 or later is required. If Node is installed with nvm:"
    echo 'sudo env NODE_BIN="$(command -v node)" bash install-ec2.sh'
    exit 1
fi
if [[ "$node_binary" != /* || "$node_binary" =~ [[:space:]] ]]; then
    echo "NODE_BIN must be an absolute executable path without spaces."
    exit 1
fi

if ! runuser -u "$run_user" -- "$node_binary" --version >/dev/null; then
    echo "The service user $run_user cannot execute $node_binary."
    exit 1
fi

# Install the locked OCS WebSocket dependency before replacing the running app.
npm_binary="$(dirname "$node_binary")/npm"
if [[ ! -x "$npm_binary" ]]; then npm_binary="$(command -v npm || true)"; fi
if [[ -z "$npm_binary" || ! -x "$npm_binary" ]]; then
    echo "npm is required to install OCS. Install npm for Node.js 22+ and retry."
    exit 1
fi
dependency_dir="$(mktemp -d)"
trap 'rm -rf -- "$dependency_dir"' EXIT
install -m 0644 "$source_dir/package.json" "$source_dir/package-lock.json" "$dependency_dir/"
PATH="$(dirname "$node_binary"):$PATH" "$npm_binary" ci --prefix "$dependency_dir" --omit=dev --ignore-scripts --no-audit --no-fund
install -d -m 0755 "$app_dir" "$app_dir/public" "$app_dir/node_modules"
cp -a "$dependency_dir/node_modules/." "$app_dir/node_modules/"
install -m 0644 "$source_dir/package.json" "$source_dir/package-lock.json" "$app_dir/"
install -d -o "$run_user" -g "$run_group" -m 0700 "$data_dir"
for file in server.mjs obs.mjs sync.mjs ocs.mjs; do
    install -m 0644 "$source_dir/$file" "$app_dir/$file"
done
for file in "$source_dir"/public/*; do
    install -m 0644 "$file" "$app_dir/public/"
done
if [[ ! -f "$env_file" ]]; then
    umask 077
    cat > "$env_file" <<CONFIG
EGK_SWITCHER_PORT=17744
EGK_SWITCHER_REMOTE_OBS=1
EGK_SWITCHER_OBS_PORT=17745
EGK_SWITCHER_CONFIG=$data_dir/settings.json
EGK_SWITCHER_OBS_MAP_FRAME=C:/Users/Public/Documents/EGK-SRT-Switcher/map-frame.png
CONFIG
    chmod 0600 "$env_file"
fi

cat > "$unit_file" <<UNIT
[Unit]
Description=EGK SRT Switcher
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$run_user
Group=$run_group
WorkingDirectory=$app_dir
EnvironmentFile=$env_file
ExecStart=$node_binary $app_dir/server.mjs
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 "$unit_file"
systemctl daemon-reload
systemctl enable "$service.service"
systemctl restart "$service.service"
for attempt in {1..12}; do
    if curl -fsS --max-time 2 -H 'X-EGK-Switcher: 1' http://127.0.0.1:17744/api/state >/dev/null 2>&1; then
        echo "EGK SRT Switcher is running on 127.0.0.1:17744."
        echo "Start Connect-EC2.cmd on the OBS PC to use it."
        exit 0
    fi
    sleep 1
done
journalctl -u "$service.service" -n 20 --no-pager
exit 1
