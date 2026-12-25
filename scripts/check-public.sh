#!/usr/bin/env bash
# 🔐 公開前にリポジトリ内の秘密情報と個人インフラ詳細をスキャンする。
# パターンは断片から組み立てるため、このスクリプトは自身に一致しない。
# 一致した行の内容は決して出力しない（CIログへ秘密情報を再掲しない）。
# ファイル名とパターン種別だけを報告する。
set -u
cd "$(dirname "$0")/.." || exit 2

patterns=(
  "discord"'\.com/api/webhooks/[0-9]+'
  "hooks"'\.slack\.com/services/[A-Z0-9]+'
  "BEGIN [A-Z ]*PRIVATE"" KEY"
  "ghp_[A-Za-z0-9]{20,}"
  "github_pat_[A-Za-z0-9_]{20,}"
  "AKIA[0-9A-Z]{16}"
  "xox[baprs]-[A-Za-z0-9-]{10,}"
  "sk""-[A-Za-z0-9_-]{20,}"
  "npm""_[A-Za-z0-9]{20,}"
  "AIza[0-9A-Za-z_-]{35}"
  "[A-Za-z0-9_-]{24,}"'\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}'
  "eyJ[A-Za-z0-9_-]{10,}"'\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}'
  "100"'\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]+\.[0-9]+'
  "i-""ma""bu"
  "(^|[^A-Za-z])ya""nagi([^A-Za-z]|$)"
  "(^|[^A-Za-z])mina""se([^A-Za-z]|$)"
  "Cono""Ha"
  # 🔐 汎用: ATLAS系トークン／秘密鍵への実値代入
  "ATLAS_[A-Z_]*(TOKEN|SECRET|API_KEY|PASSWORD)=[A-Za-z0-9_-]{16,}"
  "ATLAS_COMPAT_TOKEN_[A-Z0-9_]+=[A-Za-z0-9_-]{16,}"
  # 📁 tailnetホスト名・私的IP・ホームディレクトリ
  "[A-Za-z0-9-]+\.tail[0-9a-f]+\.ts\.net"
  "(^|[^0-9])192\.168\.[0-9]+\.[0-9]+"
  "(^|[^0-9])172\.(1[6-9]|2[0-9]|3[01])\.[0-9]+\.[0-9]+"
  "/home/[a-z][a-z0-9_-]*/"
  "/Users/[A-Za-z][A-Za-z0-9_-]*/"
)

# 🔐 --history: 同じパターンでgit全履歴をスキャンし、コミット後に
# 削除された秘密情報でも失敗させる。完全クローン必須
# （CI: fetch-depth: 0）。全パッチをメモリへ読み込まず、
# コミットごとにgit grepでファイル名だけを報告する。
if [ "${1:-}" = "--history" ]; then
  status=0
  for pat in "${patterns[@]}"; do
    hits="$(git rev-list --all | while read -r commit; do
      out="$(git grep -I -l -E "$pat" "$commit" -- . \
        ':!package-lock.json' ':!scripts/check-public.sh' 2>/dev/null)"
      rc=$?
      if [ "$rc" -gt 1 ]; then
        echo "check-public --history: git grepが失敗しました（$commit）" >&2
        echo "__SCAN_ERROR__"
      elif [ -n "$out" ]; then
        printf '%s\n' "$out"
      fi
    done | sort -u)"
    if [ -n "$hits" ]; then
      echo "check-public --history: パターンに一致しました: $pat" >&2
      printf '%s\n' "$hits" >&2
      status=1
    fi
  done
  if [ "$status" -eq 0 ]; then
    echo "check-public --history: 問題ありません"
  fi
  exit "$status"
fi

status=0
# ⚠️ .env自体が作業ツリーにあれば警告でなく失敗
for envfile in .env .env.*; do
  [ -f "$envfile" ] || continue
  [ "$envfile" = ".env.example" ] && continue
  echo "check-public: 作業ツリーに $envfile ファイルがあります。公開前に削除してください" >&2
  status=1
done
for pat in "${patterns[@]}"; do
  # 📁 linked worktreeでは.gitがファイルのため--excludeでも除く。
  hits="$(grep -RIlE \
      --exclude-dir=node_modules \
      --exclude-dir=dist \
      --exclude-dir=dist-exe \
      --exclude-dir=.git \
      --exclude=.git \
      --exclude=package-lock.json \
      --exclude=check-public.sh \
      "$pat" .)"
  rc=$?
  if [ "$rc" -gt 1 ]; then
    echo "check-public: grepが失敗しました（パターン: $pat）" >&2
    status=1
    continue
  fi
  if [ -n "$hits" ]; then
    echo "check-public: パターンに一致しました: $pat" >&2
    printf '%s\n' "$hits" >&2
    status=1
  fi
done
if [ "$status" -eq 0 ]; then
  echo "check-public: 問題ありません"
fi
exit "$status"
