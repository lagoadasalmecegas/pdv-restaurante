@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul || (echo Instale o Node.js 22 em https://nodejs.org e rode de novo. & pause & exit /b)
if not exist node_modules (echo Instalando... & call npm install --omit=dev)
set ADMIN_PASS=admin123
if exist configuracao.bat call configuracao.bat
start "" http://localhost:3000
echo Sistema rodando em http://localhost:3000  usuario: admin  senha: admin123  (feche esta janela para parar)
node --watch server.js
pause
