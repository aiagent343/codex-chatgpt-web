/** Capture ownership synchronously: a timed-out hook may still be awaiting stop
 * while the test runner starts the next test and its cleanup hook. */
export async function cleanupOwnedFixtures(
  handles: Array<{ stop(): void | Promise<void> }>,
  roots: string[],
  remove: (root: string) => void,
): Promise<void> {
  const ownedHandles = handles.splice(0);
  const ownedRoots = roots.splice(0);
  for (const handle of ownedHandles) await handle.stop();
  // Never remove a fixture until all its handles have actually stopped. Errors
  // deliberately propagate; a failed close or cleanup must remain a test failure.
  for (const root of ownedRoots) remove(root);
}
