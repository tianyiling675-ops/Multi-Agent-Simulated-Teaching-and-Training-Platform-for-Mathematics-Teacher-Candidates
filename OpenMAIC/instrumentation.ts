/** Keep Node-only dependencies out of the Edge instrumentation bundle. */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { registerNode } = await import('@/lib/server/register-node');
    await registerNode();
  }
}
