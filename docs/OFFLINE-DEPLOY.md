# 离线部署（无外网环境）

适用场景：目标机器**完全不能访问外网**（内网服务器、政务/医疗专网、隔离测试机），
无法 `docker pull` 基础镜像、也无法在机器上 `npm install`。做法是在一台能上网的机器上
构建好镜像、导出成归档，再拷进去导入。

镜像自带一切运行期依赖：Node 22 运行时、全部后端依赖、编译好的前端静态产物、
`sharp` 二进制、字体（验证码要用）都已打进镜像层，**目标机器不需要 Node、npm 或任何外网**。

---

## 一、在能上网的机器上导出

前置：Docker 已安装并运行，仓库已克隆到本地。

```bash
cd CloudDrive
scripts/docker-offline-export.sh
```

产物（默认在 `release/`）：

```
release/
├── clouddrive-1.0.0-amd64-offline.tar        ← 整个包，拷这一个文件即可
└── clouddrive-1.0.0-amd64-offline/
    ├── clouddrive-1.0.0-amd64.tar.gz         docker save 的镜像（约 135 MB）
    ├── clouddrive-1.0.0-amd64.tar.gz.sha256  校验和
    ├── docker-compose.offline.yml            只运行、不构建的编排
    ├── .env.example                          环境变量样例
    ├── install.sh                            一键导入并启动
    ├── MANIFEST.txt                          版本、架构、构建时间
    └── OFFLINE-DEPLOY.md                     本文件
```

常用参数：

| 参数 | 作用 |
| --- | --- |
| `--skip-build` | 用本地已有镜像直接导出，不重新构建 |
| `--out DIR` | 改输出目录，例如 `--out /mnt/nas/release` |
| `--platform arm64` | 交叉构建给 ARM 服务器（需 buildx + qemu，导出的是 `linux/arm64`） |

> 架构必须和目标机器一致。`x86_64` 服务器用默认的 `amd64`；
> 鲲鹏 / 飞腾 / Apple Silicon / 树莓派选 `--platform arm64`。
> 导出的文件名里带架构，导入后 `docker image inspect` 的 `Architecture` 应与宿主机相符。

**小内存机器不要在这台机器上构建**：`vite build` 峰值内存约 1GB，2GB 内存的云主机
会 OOM。要么在开发机上构建好再拷镜像，要么用 `--skip-build` 复用 CI 产物。

---

## 二、拷到离线机器

U 盘、内网 SCP、堡垒机文件摆渡都行，**传 `-offline.tar` 这一个文件**即可。

传完先核对大小与校验和，避免半截文件：

```bash
sha256sum clouddrive-1.0.0-amd64-offline.tar      # 与来源机器上的一致即可
```

---

## 三、在离线机器上导入并启动

前置：Docker 已安装（`docker info` 有输出），`docker compose` 可用（v2 插件或 `docker-compose` v1 都行）。

```bash
tar -xf clouddrive-1.0.0-amd64-offline.tar
cd clouddrive-1.0.0-amd64-offline
./install.sh
```

`install.sh` 会依次完成：

1. 校验镜像归档的 sha256；
2. `docker load` 导入镜像；
3. 生成 `.env`，**自动写入随机的管理员密码与两个独立密钥**；
4. `docker compose -f docker-compose.offline.yml up -d` 启动；
5. 轮询 `/health` 直到就绪，然后把访问地址和本次生成的密码打印出来。

看到下面这样的输出就成功了：

```
============================================================
 CloudDrive 已启动
 地址：http://127.0.0.1:5052（局域网用本机 IP 访问）
 用户：admin
 密码：<随机 24 位十六进制串>
============================================================
```

---

## 四、手工导入（不想用脚本时）

```bash
tar -xf clouddrive-1.0.0-amd64-offline.tar
cd clouddrive-1.0.0-amd64-offline

# 1) 校验 + 导入
sha256sum -c clouddrive-1.0.0-amd64.tar.gz.sha256
docker load -i clouddrive-1.0.0-amd64.tar.gz

# 2) 首次部署请设置强 ADMIN_PASSWORD。登录与分享密钥自动生成并加密存入数据库。
cp .env.example .env
# TRUST_PROXY 默认开启，直连部署请关闭。初始化后在站点设置中修改。
# 迁移请使用网页导出的 .db，手动复制运行目录时须保留 .settings.key。

# 3) 启动
docker compose -f docker-compose.offline.yml up -d
docker compose -f docker-compose.offline.yml ps
```

确认导入的镜像标签与编排里的 `CLOUDRIVE_TAG` 一致：

```bash
docker images | grep clouddrive        # 应看到 clouddrive:1.0.0
```

---

## 五、验证

```bash
# 容器健康状态应为 healthy（start-period 30s，刚起来时是 starting）
docker ps --filter name=clouddrive

# 接口自检
curl -s http://127.0.0.1:5052/health
```

浏览器打开 `http://<服务器IP>:5052`，用 `install.sh` 打印的密码登录。
登录页的**图形验证码必须能看清字母**——如果只看到一片底色，说明镜像里的字体层缺失，
这是精简镜像最典型的翻车点（本镜像已装 `fontconfig` 与 `fonts-dejavu-core`）。

有外网的开发机上可以跑完整回归（含上传 / 下载 / 验证码栅格化）：

```bash
BASE_URL=http://127.0.0.1:5052 ADMIN_PASSWORD='<密码>' node scripts/check-docker-deploy.mjs
```

---

## 六、离线环境里的常见问题

| 现象 | 原因与处理 |
| --- | --- |
| `docker load` 报 `no space left on device` | 镜像解压后约 600MB，加上数据盘要预留 2GB 以上；清理 `docker system prune -a` 后重试 |
| `exec format error` | 架构不匹配（amd64 镜像跑在 ARM 机器上）。用 `--platform arm64` 重新导出 |
| 容器起来但登录 403 | 反代后面没开 `TRUST_PROXY`。`docker-compose.offline.yml` 默认 `true`，纯内网直连才改 `false` |
| 验证码是空白图片 | 镜像被裁剪过字体。用本仓库导出的镜像不会出现；若自行改造请保留 `fontconfig fonts-dejavu-core` |
| `docker compose` 命令不存在 | 离线机器只装了 docker 引擎没装 compose 插件。装 `docker-compose-plugin` 离线包，或改用 `docker run` 手工起容器 |
| 升级到新版本 | 在原部署目录解压新包后重跑 `./install.sh`：会保留 `.env`、自动把 `CLOUDRIVE_TAG` 对齐到新镜像、重建容器。`clouddrive_data/` 与 `config/` 不动，数据保留。升级前建议备份 `config/`，并 `docker tag clouddrive:latest clouddrive:prev` 留一个可回滚标签 |

---

## 七、升级到新版本

在服务器上的**原部署目录**里操作，不要换目录。

```bash
cd /path/to/clouddrive-latest-amd64-offline     # 上次部署的那个目录

# 1) 留后路：备份配置，并给当前镜像打一个可回滚的标签
cp -a config "config.bak-$(date +%F-%H%M)"
docker tag clouddrive:latest clouddrive:prev

# 2) 覆盖部署物料。包里不含 config/ 与 clouddrive_data/，不会碰数据
tar -xf clouddrive-latest-amd64-offline.tar

# 3) 导入新镜像并重启：保留 .env，自动对齐 CLOUDRIVE_TAG
./install.sh

# 4) 确认
curl -fsS http://127.0.0.1:5052/health && echo " OK"
```

### 回滚

```bash
# 只回滚镜像
docker tag clouddrive:prev clouddrive:latest
docker compose -f docker-compose.offline.yml up -d --force-recreate

# 新版本改过数据库结构时，还要还原配置（旧代码读新库可能直接报错）
docker compose -f docker-compose.offline.yml down
rm -rf config && cp -a config.bak-2026-11-23-1800 config
docker compose -f docker-compose.offline.yml up -d
```

### 三个不要

| 不要 | 原因 |
| --- | --- |
| 把新包解压到**新目录**再启动 | 新目录没有 `config/`，会起来一个空配置实例，表现为「数据全丢了」 |
| `rm -rf config` 或 `clouddrive_data` | 数据库、加密密钥、所有文件都在里面 |
| 跳过 `docker tag ... prev` | 覆盖 `latest` 后旧镜像变成悬空镜像，回滚只能靠镜像 ID 翻找 |

---

## 八、不带镜像的纯源码离线部署（不推荐）

若目标机器连 Docker 都没有，只能在离线机器上跑 Node 源码，需要自己准备：
Node ≥ 22.5 安装包、`node_modules` 全量（含 `sharp` 的平台二进制）、
`npm run build` 产出的 `public/`。任一步漏掉都会在启动或预览时炸，且排查成本远高于导镜像。
**有 Docker 就用镜像**，这是唯一被完整验证过的离线路径。
