#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

# 始终发布到官方 npm，避免受本机 npm 镜像配置影响。
readonly registry="https://registry.npmjs.org/"

usage() {
  cat <<EOF
用法：
  ./publish.sh --dry-run
  ./publish.sh
  ./publish.sh <patch|minor|major|prepatch|preminor|premajor|prerelease|x.y.z>

示例：
  ./publish.sh --dry-run        # 只检查语法和 npm 打包内容，不修改版本、不发布
  ./publish.sh                  # 发布当前 package.json 版本
  ./publish.sh patch            # 升级 patch 版本，提交、打 tag 并发布
  ./publish.sh 1.2.0            # 使用指定版本，提交、打 tag 并发布

说明：
  - 正式发布会要求 Git 工作区干净，并且已登录官方 npm：
    npm login --registry=${registry}
  - 发布使用官方 registry：${registry}
  - 发布成功后会在本地提交版本变更并创建 v<version> tag，然后自动执行：
    git push && git push --tags
EOF
}

read_version() {
  node -p "JSON.parse(require('node:fs').readFileSync('package.json', 'utf8')).version"
}

read_name() {
  node -p "JSON.parse(require('node:fs').readFileSync('package.json', 'utf8')).name"
}

dry_run=0
version_arg=""
for arg in "$@"; do
  case "$arg" in
    -h|--help)
      usage
      exit 0
      ;;
    -n|--dry-run)
      dry_run=1
      ;;
    -*)
      echo "未知选项：$arg" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [[ -n "$version_arg" ]]; then
        echo "只能指定一个版本参数" >&2
        exit 2
      fi
      version_arg="$arg"
      ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 node" >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "未找到 npm" >&2
  exit 1
fi

if [[ -f package.json ]]; then
  name="$(read_name)"
  if [[ -z "$name" || "$name" == "null" ]]; then
    echo "package.json 缺少 name" >&2
    exit 1
  fi
else
  echo "未找到 package.json" >&2
  exit 1
fi

if [[ "$dry_run" == "1" ]]; then
  if [[ -n "$version_arg" ]]; then
    echo "--dry-run 不会修改版本，请先检查当前版本，或去掉 --dry-run 再指定版本" >&2
    exit 2
  fi
  echo "检查插件语法..."
  node --check keep-user-messages.ts
  echo "检查 npm 打包内容..."
  npm pack --dry-run
  echo "dry-run 通过：当前版本为 $(read_version)，未发布任何内容"
  exit 0
fi

if ! git diff --quiet || ! git diff --cached --quiet || [[ -n "$(git ls-files --others --exclude-standard)" ]]; then
  echo "Git 工作区不干净，请先提交或处理未跟踪文件后再发布" >&2
  exit 1
fi

if ! npm whoami --registry="$registry" >/dev/null 2>&1; then
  echo "npm 未登录官方 registry（npmmirror 登录无效），请先执行：" >&2
  echo "  npm login --registry=$registry" >&2
  exit 1
fi

bumped=0
published=0
cleanup() {
  if [[ "$bumped" == "1" && "$published" == "0" ]]; then
    git checkout -- package.json >/dev/null 2>&1 || true
    if git ls-files --error-unmatch package-lock.json >/dev/null 2>&1; then
      git checkout -- package-lock.json >/dev/null 2>&1 || true
    else
      rm -f package-lock.json
    fi
    echo "已恢复 package.json" >&2
  fi
}
trap cleanup EXIT

if [[ -n "$version_arg" ]]; then
  echo "更新版本：$version_arg"
  npm version "$version_arg" --no-git-tag-version >/dev/null
  bumped=1
fi

version="$(read_version)"
if npm view "${name}@${version}" --registry="$registry" version >/dev/null 2>&1; then
  echo "版本 ${name}@${version} 已存在于 npm，请升级版本后再发布" >&2
  exit 1
fi

echo "检查插件语法..."
node --check keep-user-messages.ts
echo "检查 npm 打包内容..."
npm pack --dry-run

echo "发布 ${name}@${version} 到 ${registry}..."
npm publish --access public --registry="$registry"
published=1

if [[ "$bumped" == "1" ]]; then
  git add package.json
  if [[ -f package-lock.json ]]; then
    git add package-lock.json
  fi
  git commit -m "chore(release): v${version}"
fi

if ! git rev-parse -q --verify "refs/tags/v${version}" >/dev/null; then
  git tag "v${version}"
fi

echo "发布成功：${name}@${version}"
echo "推送到 GitHub..."
if ! git push || ! git push --tags; then
  echo "npm 已发布，但推送到 GitHub 失败，请手动执行：git push && git push --tags" >&2
  exit 1
fi
echo "发布并推送完成：${name}@${version}"
