@echo off
echo Building FlashforgeDash Executable...
echo.

echo Installing dependencies...
call npm install

echo.
echo Building executable for Windows...
call npm run build-win

echo.
echo Build complete!
echo.
echo The executable will be in the 'dist' folder:
echo - FlashforgeDash Setup X.X.X.exe (Installer)
echo - FlashforgeDash-Portable-X.X.X.exe (Portable)
echo.
pause
