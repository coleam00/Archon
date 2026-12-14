/** Whether `promise` settles within `ms`. A rejection counts as settled. */
export async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>(resolve => {
    timer = setTimeout(() => {
      resolve(false);
    }, ms);
  });
  const settled = promise.then(
    () => true as const,
    () => true as const
  );
  const result = await Promise.race([settled, timeout]);
  clearTimeout(timer);
  return result;
}
