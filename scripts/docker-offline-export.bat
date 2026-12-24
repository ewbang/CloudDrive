@echo off
rem 本文件以 GBK(936) 保存，请勿用 UTF-8 另存，否则中文提示会被 cmd 解析错位。
chcp 936 >nul
setlocal enabledelayedexpansion
rem ============================================================
rem  CloudDrive 离线镜像构建 + 导出（Windows / cmd）
rem
rem  产物（默认 release\）：
rem    clouddrive-<版本>-<架构>-offline\          解压后的目录
rem      ├── clouddrive-<版本>-<架构>.tar.gz      docker save 的镜像（gzip）
rem      ├── clouddrive-<版本>-<架构>.tar.gz.sha256
rem      ├── docker-compose.offline.yml
rem      ├── .env.example
rem      ├── OFFLINE-DEPLOY.md
rem      ├── install.sh
rem      └── MANIFEST.txt
rem    clouddrive-<版本>-<架构>-offline.tar       整包（拷到离线机解压）
rem
rem  用法：
rem    scripts\docker-offline-export.bat                     构建并导出
rem    scripts\docker-offline-export.bat --skip-build        用已有镜像导出
rem    scripts\docker-offline-export.bat --mirror docker.m.daocloud.io
rem                                                          预拉基础镜像（国内网络）
rem    scripts\docker-offline-export.bat --out D:\dist       指定输出目录
rem    scripts\docker-offline-export.bat --no-pause          不等待按键（供自动化调用）
rem ============================================================

set "SKIP_BUILD=0"
set "MIRROR="
set "NO_PAUSE=0"

cd /d "%~dp0.." || (echo [错误] 无法进入项目根目录 & goto :fail)
set "ROOT=%CD%"
set "OUT_DIR=%ROOT%\release"

:parse
if "%~1"=="" goto :parsed
if /i "%~1"=="--skip-build" ( set "SKIP_BUILD=1" & shift & goto :parse )
if /i "%~1"=="--out"        ( set "OUT_DIR=%~2"    & shift & shift & goto :parse )
if /i "%~1"=="--mirror"     ( set "MIRROR=%~2"      & shift & shift & goto :parse )
if /i "%~1"=="--no-pause"   ( set "NO_PAUSE=1"      & shift & goto :parse )
if /i "%~1"=="-h"     goto :help
if /i "%~1"=="--help" goto :help
echo [错误] 未知参数：%~1
goto :help

:help
for %%p in (%*) do if /i "%%p"=="--no-pause" set "NO_PAUSE=1"
echo.
echo 用法：docker-offline-export.bat [--skip-build] [--out 目录] [--mirror 镜像站] [--no-pause]
echo.
echo   --skip-build    直接用本地已有的 clouddrive 镜像导出，不重新构建
echo   --out 目录      输出目录，默认 release
echo   --mirror 站点   构建前先从这个镜像站拉 node:22-alpine / node:22-slim
echo                   国内网络拉不到 Docker Hub 时使用，例如 docker.m.daocloud.io
echo   --no-pause      结束后不等待按键
echo.
goto :end

:parsed

rem ---------- 环境检查 ----------
where docker >nul 2>&1 || (echo [错误] 未找到 docker 命令，请先安装 Docker Desktop 并加入 PATH & goto :fail)
docker info >nul 2>&1 || (echo [错误] Docker 守护进程未运行，请先启动 Docker Desktop & goto :fail)
where powershell >nul 2>&1 || (echo [错误] 未找到 powershell，无法压缩镜像 & goto :fail)

rem ---------- 版本与架构 ----------
for /f "usebackq delims=" %%v in (`powershell -NoProfile -Command "(Get-Content -Raw '%ROOT%\package.json' | ConvertFrom-Json).version"`) do set "VERSION=%%v"
if not defined VERSION (echo [错误] 无法从 package.json 读取版本号 & goto :fail)

for /f "usebackq delims=" %%a in (`docker version --format "{{.Server.Arch}}"`) do set "ARCH=%%a"
if not defined ARCH set "ARCH=amd64"

set "IMAGE=clouddrive"
set "TAG=latest"
set "NAME=clouddrive-latest-%ARCH%"
set "PKG_DIR=%OUT_DIR%\%NAME%-offline"
set "IMG_GZ=%PKG_DIR%\%NAME%.tar.gz"

echo.
echo ==^> 目标：%IMAGE%:%TAG%（%ARCH%），输出到 %OUT_DIR%

rem ---------- 构建 ----------
if "%SKIP_BUILD%"=="1" (
  docker image inspect "%IMAGE%:%TAG%" >nul 2>&1 || (
    echo [错误] 本地没有 %IMAGE%:%TAG%，请去掉 --skip-build 或先自行构建
    goto :fail
  )
  echo ==^> 跳过构建，使用已有镜像
) else (
  if defined MIRROR (
    echo ==^> 从镜像站 %MIRROR% 预拉基础镜像
    docker pull --quiet %MIRROR%/library/node:22-alpine || goto :fail
    docker pull --quiet %MIRROR%/library/node:22-slim   || goto :fail
    docker tag  %MIRROR%/library/node:22-alpine node:22-alpine || goto :fail
    docker tag  %MIRROR%/library/node:22-slim   node:22-slim   || goto :fail
  )
  echo ==^> 构建镜像（前端 vite build 约需 1GB 内存）
  set "BUILDKIT_PROGRESS=plain"
  docker build --provenance=false --sbom=false -t "%IMAGE%:latest" "%ROOT%"
  if errorlevel 1 (
    echo.
    echo [错误] 镜像构建失败。
    echo        若报错是拉取 node:22-alpine / node:22-slim 超时，说明 Docker 连不上 Docker Hub，
    echo        加 --mirror docker.m.daocloud.io 重试即可。
    goto :fail
  )
)

rem ---------- 导出镜像 ----------
if exist "%PKG_DIR%" rmdir /s /q "%PKG_DIR%"
mkdir "%PKG_DIR%" || (echo [错误] 无法创建输出目录 %PKG_DIR% & goto :fail)

set "TMP_TAR=%TEMP%\%NAME%.tar"
echo ==^> 导出镜像（未压缩约 450MB，请预留 1GB 以上空间）
docker save -o "%TMP_TAR%" "%IMAGE%:latest" || goto :fail

echo ==^> 压缩为 gzip
powershell -NoProfile -Command "$in=[IO.File]::OpenRead('%TMP_TAR%'); $out=[IO.File]::Create('%IMG_GZ%'); $gz=New-Object System.IO.Compression.GZipStream($out,[System.IO.Compression.CompressionMode]::Compress); try { $in.CopyTo($gz) } finally { $gz.Dispose(); $out.Dispose(); $in.Dispose() }"
if errorlevel 1 (
  del /q "%TMP_TAR%" >nul 2>&1
  echo [错误] 压缩失败，检查磁盘剩余空间
  goto :fail
)
del /q "%TMP_TAR%" >nul 2>&1

rem ---------- 校验和（与 Linux sha256sum 的格式一致，离线机可直接校验）----------
echo ==^> 生成校验和
powershell -NoProfile -Command "$h=(Get-FileHash -Algorithm SHA256 '%IMG_GZ%').Hash.ToLower(); Set-Content -Path '%IMG_GZ%.sha256' -Value ($h + '  ' + [IO.Path]::GetFileName('%IMG_GZ%')) -NoNewline -Encoding ASCII"
if errorlevel 1 (echo [错误] 生成校验和失败 & goto :fail)

rem ---------- 收集部署物料 ----------
echo ==^> 收集部署物料
copy /y "%ROOT%\docker-compose.offline.yml" "%PKG_DIR%\" >nul || (echo [错误] 缺少 docker-compose.offline.yml & goto :fail)
copy /y "%ROOT%\.env.example"               "%PKG_DIR%\" >nul || (echo [错误] 缺少 .env.example & goto :fail)
copy /y "%ROOT%\docs\OFFLINE-DEPLOY.md"     "%PKG_DIR%\" >nul || (echo [错误] 缺少 docs\OFFLINE-DEPLOY.md & goto :fail)
copy /y "%ROOT%\scripts\offline-install.sh" "%PKG_DIR%\install.sh" >nul || (echo [错误] 缺少 scripts\offline-install.sh & goto :fail)

rem ---------- 清单 ----------
rem 用 PowerShell 以 UTF-8(无 BOM) 写入：cmd 的 echo 重定向按当前代码页写出 GBK，
rem 而离线机是 Linux，cat 下来会是乱码。
for %%f in ("%IMG_GZ%") do set /a SZ_MB=%%~zf/1048576
for /f "usebackq delims=" %%t in (`powershell -NoProfile -Command "[DateTime]::UtcNow.ToString('yyyy-MM-dd HH:mm:ss')"`) do set "NOW=%%t"
set "GITREV="
for /f "delims=" %%g in ('git rev-parse --short HEAD 2^>nul') do set "GITREV=%%g"
if not defined GITREV set "GITREV=未记录"

powershell -NoProfile -Command "$sep=[char]13+[char]10; $t=@('CloudDrive 离线部署包','镜像：%IMAGE%:latest','架构：linux/%ARCH%','构建时间：%NOW% UTC','镜像大小（压缩后）：约 %SZ_MB% MB','Git 提交：%GITREV%','','导入：','  ./install.sh','  或手动 docker load -i %NAME%.tar.gz') -join $sep; [IO.File]::WriteAllText('%PKG_DIR%\MANIFEST.txt', $t + $sep, (New-Object Text.UTF8Encoding($false)))"
if errorlevel 1 (echo [错误] 生成 MANIFEST 失败 & goto :fail)

rem ---------- 打包为单个归档 ----------
echo ==^> 打包为单个归档
pushd "%OUT_DIR%" || goto :fail
if exist "%NAME%-offline.tar" del /q "%NAME%-offline.tar"
tar -cf "%NAME%-offline.tar" "%NAME%-offline"
if errorlevel 1 (
  popd
  echo [错误] 打包失败（Windows 10 1803 及以上自带 tar，请确认可用）
  goto :fail
)
popd

for %%f in ("%OUT_DIR%\%NAME%-offline.tar") do set /a TAR_MB=%%~zf/1048576

echo.
echo 完成：
echo   目录：%PKG_DIR%
echo   归档：%OUT_DIR%\%NAME%-offline.tar（约 %TAR_MB% MB）
echo   校验：%IMG_GZ%.sha256
echo.
echo 拷到离线机器后：
echo   tar -xf %NAME%-offline.tar ^&^& cd %NAME%-offline ^&^& ./install.sh
echo.
goto :end

:fail
echo.
echo 导出未完成。
if "%NO_PAUSE%"=="0" pause
exit /b 1

:end
if "%NO_PAUSE%"=="0" pause
exit /b 0
