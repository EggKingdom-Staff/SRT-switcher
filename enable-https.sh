#!/usr/bin/env bash
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
    echo "Run: sudo bash enable-https.sh your-switcher-domain.example.com"
    exit 1
fi
domain="${1:-}"
login="${2:-operator}"
if [[ ! "$domain" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,}$ || "$domain" == *..* || ! "$login" =~ ^[a-zA-Z0-9_-]+$ ]]; then
    echo "Usage: sudo bash enable-https.sh DOMAIN [USERNAME]"
    exit 1
fi
domain="${domain,,}"
service="egk-srt-switcher"
env_file="/etc/$service.env"
config_file="/etc/nginx/conf.d/$service.conf"
pass_file="/etc/nginx/$service.htpasswd"
webroot="/var/www/$service-acme"

if [[ ! -f "$env_file" ]]; then
    echo "Run install-ec2.sh first."
    exit 1
fi
if ! command -v nginx >/dev/null 2>&1 || ! command -v certbot >/dev/null 2>&1; then
    echo "Install Nginx and Certbot on this EC2 instance first."
    exit 1
fi
if ! command -v htpasswd >/dev/null 2>&1; then
    if command -v dnf >/dev/null 2>&1; then
        dnf install -y httpd-tools
    elif command -v apt-get >/dev/null 2>&1; then
        apt-get install -y apache2-utils
    else
        echo "Install htpasswd and try again."
        exit 1
    fi
fi

# Do not replace another website that already uses this hostname.
if [[ -f "$config_file" ]]; then
    if ! awk -v host="$domain" '$1=="server_name" && $2==host";"{found=1} END{exit !found}' "$config_file"; then
        echo "$config_file has an existing domain. Review it before moving to a different domain."
        exit 1
    fi
elif nginx -T 2>/dev/null | awk -v host="$domain" '$1=="server_name"{for (i=2;i<=NF;i++){gsub(";","",$i); if ($i==host) found=1}} END{exit !found}'; then
    echo "The domain already has an Nginx configuration. Use a free hostname."
    exit 1
fi

worker_user="$(nginx -T 2>/dev/null | awk '$1=="user" && !found {gsub(";","",$2); print $2; found=1}')"
if [[ -z "$worker_user" ]]; then
    if id nginx >/dev/null 2>&1; then
        worker_user=nginx
    else
        worker_user=www-data
    fi
fi
worker_group="$(id -gn "$worker_user")"
if [[ ! -f "$pass_file" ]]; then
    echo "Set the password for the switcher operator account."
    htpasswd -B -c "$pass_file" "$login"
elif ! cut -d: -f1 "$pass_file" | grep -Fxq "$login"; then
    htpasswd -B "$pass_file" "$login"
fi
chown "root:$worker_group" "$pass_file"
chmod 0640 "$pass_file"

install -d -m 0755 /etc/nginx/conf.d "$webroot"
backup_dir="$(mktemp -d)"
changed_config=0
changed_env=0
if [[ -f "$config_file" ]]; then cp -p "$config_file" "$backup_dir/nginx"; fi
cp -p "$env_file" "$backup_dir/env"

cleanup() {
    local result=$?
    if [[ $result -ne 0 ]]; then
        if [[ $changed_config -eq 1 ]]; then
            if [[ -f "$backup_dir/nginx" ]]; then
                cp -p "$backup_dir/nginx" "$config_file"
            else
                rm -f "$config_file"
            fi
            nginx -t && systemctl reload nginx || true
        fi
        if [[ $changed_env -eq 1 ]]; then
            cp -p "$backup_dir/env" "$env_file"
            systemctl restart "$service.service" || true
        fi
    fi
    rm -rf "$backup_dir"
}
trap cleanup EXIT

certificate="/etc/letsencrypt/live/$domain"
if [[ ! -s "$certificate/fullchain.pem" || ! -s "$certificate/privkey.pem" ]]; then
    changed_config=1
    cat > "$config_file" <<NGINX
server {
    listen 80;
    server_name $domain;
    location ^~ /.well-known/acme-challenge/ { root $webroot; }
    location / { return 404; }
}
NGINX
    nginx -t
    systemctl reload nginx
    certbot certonly --webroot -w "$webroot" --cert-name "$domain" -d "$domain"
fi

changed_config=1
cat > "$config_file" <<NGINX
server {
    listen 80;
    server_name $domain;
    location ^~ /.well-known/acme-challenge/ { root $webroot; }
    location / { return 301 https://$domain\$request_uri; }
}
server {
    listen 443 ssl;
    server_name $domain;
    ssl_certificate $certificate/fullchain.pem;
    ssl_certificate_key $certificate/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    auth_basic "EGK SRT Switcher";
    auth_basic_user_file $pass_file;
    # Only the read-only caster page/assets and token-authenticated signaling are public.
    location ~ ^/ocs/watch(?:\.js|\.css)?\$ {
        auth_basic off;
        proxy_pass http://127.0.0.1:17744;
        proxy_set_header Host \$host;
    }
    location = /ocs/signal {
        auth_basic off;
        proxy_pass http://127.0.0.1:17744;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 120s;
    }
    location / {
        proxy_pass http://127.0.0.1:17744;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header Authorization "";
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_read_timeout 45s;
    }
}
NGINX
nginx -t
changed_env=1
{
    awk '!/^EGK_SWITCHER_PUBLIC_ORIGIN=/' "$backup_dir/env"
    printf 'EGK_SWITCHER_PUBLIC_ORIGIN=https://%s\n' "$domain"
} > "$env_file"
chmod 0600 "$env_file"
systemctl restart "$service.service"
for attempt in {1..12}; do
    if curl -fsS --max-time 2 -H 'X-EGK-Switcher: 1' -H "Host: $domain" http://127.0.0.1:17744/api/state >/dev/null 2>&1; then
        systemctl reload nginx
        echo "https://$domain/"
        echo "Username: $login"
        echo "For additional operators: sudo htpasswd -B $pass_file USERNAME"
        exit 0
    fi
    sleep 1
done
echo "The switcher did not start. Check journalctl -u $service."
exit 1
