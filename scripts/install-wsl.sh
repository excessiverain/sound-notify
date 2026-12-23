#!/usr/bin/env bash
# ============================================================================
#  install-wsl.sh —— 把 sound-notify 接进 WSL 侧的 dsh profile。
#
#  机制（WSL 侧通常没有 pnpm，所以不走 bundle 依赖）：
#    1. 在 profile 的 node_modules 下建一个指向本插件源码的软链（解析用）
#    2. 在 profile 的用户 patch 层插一条 insert（激活用；带 POSIX 路径的 logFile）
#    3. 等几秒看日志有没有出现，判断有没有被 HMR 热加载上
#
#  用法：
#    bash scripts/install-wsl.sh
#
#  可用环境变量覆盖（都有合理默认）：
#    DSH_HOME          dsh 家目录        默认 $HOME/.dsh
#    DSH_PROFILE       profile 名        默认 web
#    SOUND_NOTIFY_LOG  诊断日志路径      默认 $DSH_HOME/sound-notify.log
#    NODE_BIN / DSH_BIN                 仅用于可选的 YAML 预检
#
#  注意：dsh 在**宿主启动时**才组合插件层，所以插进去之后通常要**重启那个宿主**才生效；
#  若该 profile 的启动器带 --expose-internals（HMR 活着），本脚本会顺带看它有没有直接热加载成功。
# ============================================================================
set -eu

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
PLUGIN_DIR=$(cd "$SCRIPT_DIR/.." && pwd)

DSH_HOME_DIR=${DSH_HOME:-"$HOME/.dsh"}
PROFILE_NAME=${DSH_PROFILE:-web}
PROFILE_DIR="$DSH_HOME_DIR/profiles/$PROFILE_NAME"
LOG_FILE=${SOUND_NOTIFY_LOG:-"$DSH_HOME_DIR/sound-notify.log"}
STAMP=$(date +%Y%m%d-%H%M%S)

echo "===== 0) 参数 ====="
echo "  插件源码 : $PLUGIN_DIR"
echo "  profile  : $PROFILE_DIR"
echo "  诊断日志 : $LOG_FILE"

[ -f "$PLUGIN_DIR/index.mjs" ] || { echo "找不到 $PLUGIN_DIR/index.mjs，脚本位置不对？"; exit 1; }
[ -d "$PROFILE_DIR" ] || { echo "找不到 profile 目录：$PROFILE_DIR（先启动一次 dsh 让它初始化）"; exit 1; }

echo "===== 1) profile node_modules 软链 ====="
mkdir -p "$PROFILE_DIR/node_modules"
ln -sfn "$PLUGIN_DIR" "$PROFILE_DIR/node_modules/sound-notify"
ls -l "$PROFILE_DIR/node_modules/" | sed 's/^/  /'

echo "===== 2) 备份原 patch 并写入插入条目 ====="
PATCH="$PROFILE_DIR/cordis.patch.yml"
if [ -f "$PATCH" ]; then
  cp "$PATCH" "$PATCH.bak-$STAMP"
  echo "  备份 -> cordis.patch.yml.bak-$STAMP"
fi
cat > "$PATCH" <<YAML
# 本 profile 的用户 patch 层：在组合层之上生效。
#
# sound-notify —— 宿主侧「工作完成提示音」。
#   * 源码：$PLUGIN_DIR（经同目录 node_modules/sound-notify 软链解析）
#   * WSL 侧通常没有 pnpm，所以用这一层插入，而不是 profile 的 bundle 依赖
#   * logFile 显式指到 dsh 家目录下，方便排查；插件默认是 os.tmpdir()/sound-notify.log
- insert:
    - id: sound-notify
      name: sound-notify
      config:
        logFile: $LOG_FILE
YAML
echo "  --- 写入后的 patch ---"
sed 's/^/  /' "$PATCH"

echo "===== 3) 清旧日志，等热加载 ====="
rm -f "$LOG_FILE"
sleep 8
if [ -f "$LOG_FILE" ]; then
  echo "  [OK] 日志出现了 —— 配置层被热加载了"
  sed 's/^/  /' "$LOG_FILE"
else
  echo "  [--] 还没有日志：这个 profile 大概没开 HMR，**重启宿主**后即生效"
fi

echo "===== 4) 宿主进程 ====="
ps aux 2>/dev/null | grep 'bin\.js' | grep -v grep | sed 's/^/  /' || echo "  (没有宿主在跑)"

echo "===== 5) YAML 语法预检（可选）====="
NODE_BIN=${NODE_BIN:-$(command -v node 2>/dev/null || true)}
if [ -z "$NODE_BIN" ]; then
  NODE_BIN=$(ls -1 "$HOME"/.vscode-server/bin/*/node 2>/dev/null | head -1 || true)
fi
if [ -z "$NODE_BIN" ] || [ -z "${DSH_BIN:-}" ]; then
  echo "  跳过（想跑：NODE_BIN=<node> DSH_BIN=<dsh 的 lib/bin.js> bash $0）"
else
  "$NODE_BIN" -e "
const fs = require('fs')
const { createRequire } = require('module')
const yaml = createRequire(process.env.DSH_BIN)('js-yaml')
const doc = yaml.load(fs.readFileSync(process.argv[1], 'utf8'))
console.log('  YAML-OK entries=' + doc.length + ' name=' + doc[0].insert[0].name)
" "$PATCH" || echo "  预检失败：请检查上面的 YAML"
fi

echo "===== 结束 ====="
echo "  卸载：删掉 $PROFILE_DIR/node_modules/sound-notify 与 patch 里那一段，重启宿主即可"
