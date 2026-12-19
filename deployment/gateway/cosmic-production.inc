# Production API (api.cosmicforge-healthnet.com) on the shared gateway.
#
# One nginx container (cosmic_gateway_dev) owns ports 80/443 on the server and serves several
# systems. Each system adds its own file at /etc/letsencrypt/<name>-gateway/api.inc, which
# deployment/nginx.staging.conf includes inside its http block. deploy-prod.yml installs this
# file as /etc/letsencrypt/cosmic-prod-gateway/api.inc and reloads nginx; it never replaces
# the gateway.
#
# Upstreams are variables resolved per request, so the gateway still starts, and every other
# system keeps working, while production is stopped or being redeployed.
# HSTS and the other security headers are set by the backend (helmet); adding them here would
# send them twice.

limit_req_zone $binary_remote_addr zone=cosmic_prod_api:10m rate=10r/s;
limit_req_zone $binary_remote_addr zone=cosmic_prod_upload:10m rate=5r/s;

map $http_upgrade $cosmic_prod_connection_upgrade {
    default upgrade;
    ''      '';
}

server {
    listen 80;
    server_name api.cosmicforge-healthnet.com;

    location ^~ /.well-known/acme-challenge/ {
        root /etc/letsencrypt/cosmic-prod-gateway/web;
        default_type text/plain;
        try_files $uri =404;
    }

    location / {
        return 301 https://$host$request_uri;
    }
}

server {
    listen 443 ssl;
    http2 on;
    server_name api.cosmicforge-healthnet.com;

    ssl_certificate     /etc/letsencrypt/live/api.cosmicforge-healthnet.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.cosmicforge-healthnet.com/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers off;
    ssl_session_cache shared:SSL:10m;

    client_max_body_size 100M;

    resolver 127.0.0.11 valid=10s;
    set $cosmic_prod_backend http://cosmic_backend_prod:5000;
    set $cosmic_prod_brain   http://cosmic_brain_prod:8001;

    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $cosmic_prod_connection_upgrade;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 300s;
    proxy_connect_timeout 75s;

    # Health check (no rate limiting)
    location /health {
        proxy_pass $cosmic_prod_backend;
        access_log off;
    }

    # AI service (FastAPI)
    location /ai/ {
        limit_req zone=cosmic_prod_api burst=20 nodelay;
        rewrite ^/ai/(.*) /$1 break;
        proxy_pass $cosmic_prod_brain;
    }

    # Uploads: stricter rate limit, longer timeout
    location /api/upload {
        limit_req zone=cosmic_prod_upload burst=10 nodelay;
        proxy_read_timeout 600s;
        proxy_pass $cosmic_prod_backend;
    }

    # Node backend: REST, WebSockets and uploaded images
    location / {
        limit_req zone=cosmic_prod_api burst=20 nodelay;
        proxy_pass $cosmic_prod_backend;
    }
}
