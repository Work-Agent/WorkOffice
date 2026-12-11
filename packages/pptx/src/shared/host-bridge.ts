/**
 * Thin, testable wrapper over the host bridge (`window.workStudio`).
 *
 * Plugin pages probe optional host capabilities instead of assuming them:
 * a missing bridge, a denied command, or a thrown error all collapse to
 * `null`, and the caller falls back to its in-page implementation.
 */

interface HostCommandBridge {
  command?: (
    domain: string,
    resource: string,
    action: string,
    input?: unknown,
  ) => Promise<{ ok?: boolean; data?: unknown } | null | undefined>
}

export async function callHost(
  bridge: unknown,
  domain: string,
  resource: string,
  action: string,
  input?: unknown,
): Promise<unknown | null> {
  const host = bridge as HostCommandBridge | null | undefined
  if (typeof host?.command !== 'function') return null
  try {
    const result = await host.command(domain, resource, action, input)
    return result?.ok === true ? result.data : null
  } catch {
    return null
  }
}
