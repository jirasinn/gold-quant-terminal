/**
 * Browser origins allowed to call the API and open the Socket.IO channel.
 * Defaults to the dashboard served by this same process.
 */
export function resolveAllowedOrigins(): string[] {
  const port = Number(process.env.PORT ?? 3005);
  return (process.env.CORS_ORIGIN ?? `http://localhost:${port},http://127.0.0.1:${port}`)
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
}
