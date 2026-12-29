@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem Faz o sistema ligar sozinho quando o Windows iniciar (e religar se cair).
schtasks /Create /SC ONLOGON /TN "RestaurantePDV" /TR "cmd /c start \"\" /min \"%~dp0iniciar-servidor.bat\"" /F
if errorlevel 1 (echo Não consegui instalar. Clique com o botão direito neste arquivo e escolha "Executar como administrador".) else (echo Pronto! O sistema vai ligar sozinho quando este computador iniciar. Para ligar agora, abra iniciar-servidor.bat.)
pause
