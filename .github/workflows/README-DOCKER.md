# 统一镜像 CI

`unified.yml` 是当前发布入口。`main` 和 `dev` 的推送以及 PR 都会运行中文资源检查、前后端静态检查和依赖审计，通过后构建根目录 Dockerfile。`main` 是默认主线和正式发布分支，`dev` 用于日常开发。

仅 main 上的手动 workflow_dispatch，且 publish 勾选为 true 时，才在静态检查、依赖审计和构建完成后推送 `ghcr.io/<仓库所有者>/picflow:<固定版本>`。工作流不会创建 GitHub Release；发布者需在镜像推送成功后创建同版本 Release，设置页的更新检查才会发现它。不推送 latest，不自动合并上游，也不分别发布前后端和 Bridge。

镜像版本从根目录 `compose.yaml` 的固定标签读取，无需修改工作流。发布步骤见 [RELEASING.md](../../RELEASING.md)。生产数据卷与 NAS 原片挂载按 [备份与升级说明](../../README.md#备份与升级)保留。
