# 依赖与构建产物位置说明

本目录**不放 `node_modules` 和 `dist`**,也不要在这里建指向别处的软链。

## 原因

本目录位于 Dropbox(Maestral)同步盘内。Dropbox 公共 API 不支持软链,
此处一旦出现指向 `~/.openclaw/runtime/` 的软链,会产生持续同步错误:

    FileExistsError: [Errno 17] File exists:
      '/Users/gengwande/.openclaw/runtime/deepseekdeck-shell/node_modules'
      -> '.../projects/deepseekdeck-shell/node_modules'
    maestral.exceptions.ConflictError: Could not download file.
      There already is an item at the given path.

成因:云端存的是**真目录**(由另一台机器 `gengwande` 上传),而本机该位置是软链。
Maestral 每轮尝试把云端目录拉下来,发现位置被占用即报错。

注:本项目未被加入 Maestral `excluded` 列表,所以只是持续报错,
没有像 `abacus-crypto/scripts/node_modules` 那样滚成
`(selective sync conflict) (conflicted copy ...)` 无限嵌套。
(2026-09-19 处理记录)

## 实际位置

    /Users/admin/.openclaw/runtime/deepseekdeck-shell/
    ├── package.json
    ├── node_modules/     <- 依赖本体(305 项)
    └── dist/             <- 构建产物

## 安装与构建

    cd /Users/admin/.openclaw/runtime/deepseekdeck-shell
    npm install
    npm run build

本目录仅同步源码与 `package.json` / `package-lock.json`,
不在此处安装依赖或构建。
