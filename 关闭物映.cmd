@echo off
chcp 65001 >nul
title 关闭物映（含云端算力停机）
echo 正在优雅关闭物映平台与云端算力…
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'SilentlyContinue';" ^
  "try { $res = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8881/api/workspace/shutdown' -Headers @{ Origin = 'http://127.0.0.1:8881' } -ContentType 'application/json' -Body '{\"shutdownCloud\":true}' -TimeoutSec 12; Write-Output ('工作区与云端已下发关闭：' + ($res | ConvertTo-Json -Compress)) } catch { Write-Output '工作区 8881 未运行或已关闭，继续清理残留进程…' }" ^
  "Start-Sleep -Milliseconds 600;" ^
  "foreach ($p in @(8881, 8882, 8190)) { $c = Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue; Write-Output ('已停止端口 ' + $p + ' 进程 PID=' + $c.OwningProcess) } }"
echo.
echo 物映平台已关闭，云端 ComfyUI 与 AutoDL 实例关机指令已发送（停止计费）。
echo 如需再次使用，请先在 AutoDL 控制台确认开机后再双击「打开物映.cmd」。
pause
