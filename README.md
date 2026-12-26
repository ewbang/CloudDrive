# CloudDrive

用 Docker 搭建自己的网盘，支持上传、预览、分享和回收站。默认使用本地磁盘和内置 SQLite，无需单独安装数据库。

[首次部署](#首次部署) · [更新升级](#更新升级) · [常见问题](#常见问题) · [完整手册](docs/REFERENCE.md)

## 首次部署

以下命令在装有 Docker 的 Linux 主机上执行。先运行 `docker ps`，看到容器列表就可以继续，空列表也没关系。

### 1. 准备镜像

已有 `clouddrive:latest` 可以直接跳到第 2 步。否则任选一种方式。

**在线安装（推荐）**。无需下载源码或安装 Node.js。Docker 会根据主机选择 Linux AMD64 或 ARM64 镜像。第二条命令为镜像添加本地名称，方便复用下方启动和升级命令。

```bash
docker pull ghcr.io/ewbang/clouddrive:latest && \
docker tag ghcr.io/ewbang/clouddrive:latest clouddrive:latest
```

`latest` 跟随 main 分支最近一次成功发布。要固定版本，把上面两处 `ghcr.io/ewbang/clouddrive:latest` 中的 `latest` 换成 [Releases](https://github.com/ewbang/CloudDrive/releases) 中的版本标签，保留本地名称不变。

**离线安装**。每次 main 构建成功后，可登录 GitHub 从 [Actions](https://github.com/ewbang/CloudDrive/actions/workflows/docker.yml) 的 Artifacts 下载对应架构的 ZIP，保留 3 天。解压后按[离线部署教程](docs/OFFLINE-DEPLOY.md)安装。正式版可从 [Releases](https://github.com/ewbang/CloudDrive/releases) 下载匹配的 `-offline.tar` 和 `SHA256SUMS`。执行 `uname -m` 查看主机架构，`x86_64` 选 amd64，`aarch64` 选 arm64。用 `sha256sum -c SHA256SUMS --ignore-missing` 校验后按[离线部署教程](docs/OFFLINE-DEPLOY.md)安装，无需再执行第 2 步。

**有离线镜像包**，把镜像文件改名为 `clouddrive.tar.gz`，上传到服务器，在文件所在目录执行：

```bash
docker load -i clouddrive.tar.gz
```

看到 `Loaded image: clouddrive:latest` 即可继续。如果拿到的是包含安装脚本的 `-offline.tar` 整包，请按[离线部署教程](docs/OFFLINE-DEPLOY.md)操作。

**自行构建**。如需修改代码，可以用 Git 下载源码并构建：

```bash
git clone https://github.com/ewbang/CloudDrive.git
cd CloudDrive
docker build -t clouddrive:latest .
```

### 2. 启动网盘

整段复制执行一次即可，无需创建 `.env` 或 Compose 文件。

```bash
docker run -d \
  --name cloudrive \
  --restart unless-stopped \
  -p 127.0.0.1:5052:5052 \
  clouddrive:latest
```

等几秒，在运行 Docker 的主机上检查服务：

```bash
curl -fsS http://127.0.0.1:5052/health
```

能返回健康状态就可以登录了。连接失败时先看[常见问题](#常见问题)。

### 3. 打开网页并登录

**Docker 在当前电脑上**，直接打开 <http://127.0.0.1:5052>。

**Docker 在远程服务器上**，默认只允许服务器本机访问。请在自己电脑的终端执行下面的命令，将 `用户名@服务器IP` 换成平时 SSH 登录的地址。

```bash
ssh -N -L 5052:127.0.0.1:5052 用户名@服务器IP
```

登录 SSH 后保持终端打开，再用浏览器访问 <http://127.0.0.1:5052>。

默认用户名为 **`admin`**，密码为 **`admin123`**。首次登录后请立即修改密码。试着上传一个小文件，刷新后确认文件还在。

需要用域名访问或对外分享时，请参考[配置 HTTPS 和 Nginx](docs/REFERENCE.md#反向代理)。同机 Nginx 的代理地址为 `http://127.0.0.1:5052`。

## 更新升级

适用于按上面命令启动、在同一台主机升级的网盘。**请保留旧容器**，下面的命令会用它找回原来的数据卷。

1. 在「站点设置 → 系统管理 → 备份与恢复」点击「立即备份」，将 `.db` 下载到安全位置。**数据库不包含网盘文件**，请另行备份本地文件。
2. 在线安装的用户重新执行第 1 步的拉取和标记命令，离线用户导入新版镜像。如果之前用源码构建，在原来的 `CloudDrive` 目录执行 `git pull --ff-only && docker build -t clouddrive:latest .`。
3. 新镜像准备好后，执行以下命令切换版本。期间网盘会短暂停止服务。

```bash
docker stop cloudrive && \
docker rename cloudrive cloudrive-old && \
docker run -d \
  --name cloudrive \
  --restart unless-stopped \
  --volumes-from cloudrive-old \
  -p 127.0.0.1:5052:5052 \
  clouddrive:latest
```

重新登录，确认原来的账号、文件和设置都正常，再清理旧容器。若升级失败，请保留旧容器，按[回退说明](docs/REFERENCE.md#docker-更新升级)处理。

```bash
docker rm cloudrive-old
```

## 常见问题

| 遇到的问题 | 处理方法 |
| --- | --- |
| 网页打不开 | 执行 `docker ps -a` 查看状态，再用 `docker logs --tail 50 cloudrive` 查看日志。远程访问请确认 SSH 连接仍在运行。 |
| 容器名已被占用 | 已创建过容器。若状态为 `Exited`，执行 `docker start cloudrive`。 |
| 文件和配置在哪？ | Docker 自动创建两个数据卷。容器内的 `/data` 保存本地文件，`/app/config` 保存数据库、主密钥和备份。详见[备份与迁移](docs/REFERENCE.md#备份与迁移)。 |

[界面预览](docs/REFERENCE.md#界面预览) · [云存储配置](docs/REFERENCE.md#云存储挂载) · [更多排障方法](docs/REFERENCE.md#故障排查) · [MIT 许可证](LICENSE)
