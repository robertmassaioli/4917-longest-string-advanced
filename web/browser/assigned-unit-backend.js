/**
 * Selects one complete assigned-unit evaluation. The CPU callback owns the
 * entire assignment, so an automatic GPU failure cannot merge partial work.
 */
export async function evaluateAssignedUnitBackend({ backend, gpu, cpu, stopReason = () => null }) {
  if (!['auto', 'gpu', 'cpu'].includes(backend)) throw new RangeError('backend must be auto, gpu, or cpu');
  if (backend === 'cpu') return { ...(await cpu()), backendUsed: 'cpu', fallbackReason: null };
  try {
    return { ...(await gpu()), backendUsed: 'webgpu', fallbackReason: null };
  } catch (error) {
    const stopped = stopReason();
    if (stopped) return { ...stopped };
    if (backend === 'gpu') throw error;
    const result = await cpu();
    return { ...result, backendUsed: 'cpu', fallbackReason: error?.message ?? String(error) };
  }
}
