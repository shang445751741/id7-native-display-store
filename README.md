# ID7 原厂仪表显示修复 · MGU Store 工具

这个目录是独立的 Store 工具项目，不是 OAP 仪表页面。安装后，补丁仍作用于原厂的两处 G 圆点。当前版本是**离线内测候选**，尚未通过实车 Store 安装或启动验证。增压逻辑未改、不随安装或重启自动开启；正压时原厂条形显示是否跟随，仍待有负荷验证。

## 支持范围

- ID7，Store 的 `mgu-deploy` 需要 0.7.0 或更新版本。首次内测只支持已装 `joint-recovery-20261117-v0.2.2-587f70d3d343` 的匹配车辆，不支持从原厂状态全新安装，也不支持 ID8。
- 保留 120 ms 低通和 250 ms getter；0.003 g 的显示迟滞不做自动归零。
- 安装检查旧发布包、两处启动入口、兼容回退状态和固件指纹。匹配后才准备下一次正常启动，不修改 systemd 单元、不重新挂载根分区、不重启 HMI，也不清除车主禁用标记。
- **卸载后下次正常启动恢复到 v0.2.2。** 卸载恢复它的两个入口及回退检查文件，不删除仍可能被运行中的 HMI 或来源进程引用的原生发布目录。不清除已用过的增压试验标记。不认识或已修改的入口不会被覆盖。
- 不要在使用 Store 安装或移除期间并行运行旧的手工安装器。本版本只处理上述升级和自身的同版重复安装；新的发布版本需要单独审查迁移路径。

## 本地构建与测试

需要 Python 3.9+；离线测试另需 Node 18+ 和 Linux 的 `sh`、`sha256sum`。车机上的生命周期钩子使用 Node 8 兼容语法。无需从 GitHub 下载依赖。

```sh
python3 -I -m unittest discover -s tests -v
node tests/test_lifecycle.js
```

构建需要单独提供**本地已审的 v0.2.3 原生载荷**。下例适用于原补丁仓库和本目录同级的工作区；也可以把 `--payload` 改成归档实际位置。不依赖原仓库源码或 Git 状态，构建不会修改输入文件。

```sh
python3 -I tools/build_release.py \
  --payload ../idrive7-mgu-origin/native_display_trial/build/hysteresis-v0.2.3.tar.gz \
  --output dist/usb/mgu-repo/id7-native-display-fix
```

构建器校验原归档和内部清单，重新命名 Store 用的原生发布目录，去掉打包元数据中的实车诊断字段，保留模块、G 供数和增压代码字节不变。输出包含 `id7-native-display-fix@0.2.3.tgz` 和 `catalog.json`。同一输入产生相同包字节；输出目录须是新的。

## 实车内测与 GitHub 发布

1. 先在匹配的 v0.2.2 上完成原候选的整包预检、隔离 CDS2 取数。再把生成的 `mgu-repo` 目录复制到 U 盘，用同一个 Store 工具包演练：安装 → 正常重启 → 核对两处圆点、启动健康和增压 idle → 卸载 → 正常重启 → 核对 v0.2.2 恢复。不在行驶中安装、卸载或重启。
2. 实车往返验证后，再把本目录的**源码**推到个人 GitHub 仓库。包与 USB 目录是 `dist/` 中的构建产物，不提交。源码仓库不含原厂 SDK、固件、VIN、密钥、已装回退档案或原始采样；上传 Release 二进制资产前另行核对可分发性。
3. 将同一个 `.tgz` 作为版本 Release 的资产上传。用构建命令加 `--asset-url`、另指定输出目录，生成 GitHub 用的 `catalog.json`，并把它上传到标签为 `catalog` 的 Release。公有仓库填资产的 HTTPS 下载 URL；私有仓库填该资产的 GitHub API URL，并在 Store 授权读取仓库。不要把 token 写进 URL 或仓库。
4. 车上在 Store 添加该 GitHub 仓库（`owner/repo`），选 **Releases**。单独推送源码并不会让 Store 找到工具包。不要用不同包覆盖同一个已发布版本；更新源包或钩子后，先验证再随新版本发布。