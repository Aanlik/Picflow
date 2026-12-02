#!/bin/sh
# Keep the old entry point as a migration notice for existing operators.
printf '%s\n' '此脚本只支持旧的拆分部署，已停用；没有创建备份。' \
  '日常应用备份请使用 Picflow「设置 → 备份」。' \
  '升级前的数据卷、配置与项目交付目录备份范围见 README.md 的「备份与升级」。' >&2
exit 1
