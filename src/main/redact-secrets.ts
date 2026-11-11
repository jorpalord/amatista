// Secretos con forma reconocible que nunca se guardan en un extracto (API keys y tokens comunes). Lo usan las
// comprobaciones de las tareas (check-runner.ts, E2.6) y los errores clasificados de las ejecuciones (run-error.ts,
// E4.2). Modulo hoja, sin dependencias: lo pueden importar los runtimes sin arrastrar nada.

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\btvly-[A-Za-z0-9_-]{16,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi
]

export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((current, pattern) => current.replace(pattern, (match, bearer?: string) =>
    (typeof bearer === 'string' && /^Bearer/i.test(bearer) ? `${bearer}[secreto omitido]` : '[secreto omitido]')), text)
}
