@echo off
rem Inicia só o servidor (sem abrir o navegador). Usado pelo início automático do Windows.
chcp 65001 >nul
cd /d "%~dp0"
set ADMIN_PASS=admin123
if exist configuracao.bat call configuracao.bat
:loop
node server.js >> servidor.log 2>&1
timeout /t 5 /nobreak >nul
goto loop
