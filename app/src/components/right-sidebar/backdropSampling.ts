export interface BackdropSamplingContext {
  key: string;
  sample: (signal: AbortSignal) => Promise<string | undefined>;
  isCurrent: () => boolean;
}

const SAMPLE_DEADLINE_MS = 1500;

/** Resolve a single tint, or fall back to the default color if local sampling stalls or fails. */
export function requestBackdropTint(
  context: BackdropSamplingContext,
  onResult: (color: string | undefined) => void,
  onSettled: () => void,
): () => void {
  const controller = new AbortController();
  let settled = false;

  const finish = (color: string | undefined) => {
    if (settled) return;
    settled = true;
    clearTimeout(deadline);
    onSettled();
    if (context.isCurrent()) onResult(color);
  };
  const deadline = setTimeout(() => {
    finish(undefined);
    controller.abort();
  }, SAMPLE_DEADLINE_MS);

  void Promise.resolve()
    .then(() => settled ? undefined : context.sample(controller.signal))
    .then(finish, () => finish(undefined));

  return () => {
    if (settled) return;
    settled = true;
    clearTimeout(deadline);
    controller.abort();
  };
}
