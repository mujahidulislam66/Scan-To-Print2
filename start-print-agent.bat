@echo off
title Scan to Print - Server
cd /d "C:\Users\user\Desktop\mujahidulislam66\qr-print-system"

set PORT=4000
set BASE_URL=http://localhost:4000
set DEV_SECRET=MY_SUPER_DEV_KEY_123
set BKASH_NUMBER=017XXXXXXXX
set NAGAD_NUMBER=018XXXXXXXX
set ROCKET_NUMBER=019XXXXXXXX

node server/server.js
pause