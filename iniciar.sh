#!/bin/sh
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Instale o Node.js 22 em https://nodejs.org"; exit 1; }
[ -d node_modules ] || npm install --omit=dev
(sleep 2; (xdg-open http://localhost:3000 || open http://localhost:3000) >/dev/null 2>&1) &
echo "Sistema em http://localhost:3000 (Ctrl+C para parar)"
export ADMIN_PASS=${ADMIN_PASS:-admin123}
exec node --watch server.js
