/**
 * ------------------------------------------------------------------
 * 自由文エラーメッセージ内に乗り得る秘密情報を秘匿化する。
 *
 * coreロガーはフィールド*名*（token/secret/...キー）で秘匿化するが、
 * エラー文字列は単一値である: 取得失敗、上流解析エラー、保存された
 * `lastError`テキストには、webhook URL（Discord/Slack式webhookでは
 * URL自体が認証情報）、Authorizationヘッダー値、認証情報クエリパラメータが
 * 埋め込まれ得る。自由文エラーを運ぶサーバー側ログ行とAPIフィールドは
 * 全てまずここを通る。
 * ------------------------------------------------------------------
 */
export function redactSensitiveText(text: string): string {
  return (
    text
      // ------------------
      // Discord/Slack式webhook URL: パストークンが秘密情報。
      // ------------------
      .replace(
        /(discord(?:app)?\.com\/api\/webhooks\/\d+\/)[^\s"'<>]+/gi,
        '$1[redacted]',
      )
      .replace(/(hooks\.slack\.com\/services\/)[^\s"'<>]+/gi, '$1[redacted]')
      // ------------------
      // URLユーザー情報: scheme://user:pass@host
      // ------------------
      .replace(
        /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:"'<>]+(?::[^\s/@:"'<>]*)?@/gi,
        '$1[redacted]@',
      )
      // ------------------
      // 認証情報らしいクエリパラメータ。
      // ------------------
      .replace(
        /([?&](?:api[_-]?key|access[_-]?token|auth|token|secret|password|key)=)[^&\s"'<>]+/gi,
        '$1[redacted]',
      )
      // ------------------
      // メッセージ内に引用されたAuthorizationヘッダー値。
      // ------------------
      .replace(
        /\b(authorization\s*[:=]\s*)(?:Bearer|Bot|Basic|Digest)\s+[^\s,;"'<>]+/gi,
        '$1[redacted]',
      )
      .replace(
        /\b(Bearer|Bot|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g,
        '$1 [redacted]',
      )
      // ------------------
      // Cookieヘッダー（セッション値を含む）。
      // ------------------
      .replace(/\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi, '$1[redacted]')
      // ------------------
      // JWT形式（ヘッダー名なしで引用された場合）。
      // ------------------
      .replace(
        /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
        '[redacted]',
      )
      /* ------------------
       秘密情報らしい名前のkey=value／key: valueペア。
       ATLAS_ADMIN_TOKEN=... のような環境変数名でも当たるよう、
       前後に英数字・アンダースコアが続く形も対象にする。
       ------------------ */
      .replace(
        /([A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|credential|private[_-]?key)[A-Za-z0-9_-]*)(\s*[:=]\s*)[^\s,;"'<>]+/gi,
        '$1$2[redacted]',
      )
      // ------------------
      // x-api-key等のヘッダー形式。
      // ------------------
      .replace(
        /\b(x-(?:api-key|auth-token|access-token)\s*[:=]\s*)[^\s,;"'<>]+/gi,
        '$1[redacted]',
      )
  );
}

/**
 * ------------------
 * Error -> 秘匿化メッセージ。ログと運用者向けAPIに安全。
 * ------------------
 */
export function safeErrorMessage(err: unknown): string {
  return redactSensitiveText(err instanceof Error ? err.message : String(err));
}
