export interface CompactInertiaFrame {
  phase: string;
  time: number;
  top: number;
}

export interface CompactInertiaWindow<T extends CompactInertiaFrame> {
  inputEndFrameIndex: number;
  inputEndTime: number;
  inputEndTop: number;
  postFrames: T[];
  postDeltas: number[];
  timeDeltas: number[];
  maxFrameGapMs: number;
  blockMax: number[] | null;
  blockDurations: number[] | null;
  blockDisplacements: number[] | null;
}

// Require an observed input-end marker and judge inertia only from frames at or
// after that marker. A touch drag before release must never satisfy the
// post-release positive-movement or decay checks.
export function validateCompactInertia<T extends CompactInertiaFrame>(
  frames: T[],
  input: "wheel" | "touch",
  inputEndPhase: string,
  settledTop: number,
  options: { requireMonotonicDecay?: boolean } = {},
): CompactInertiaWindow<T> {
  const invalidFrame = frames.findIndex(
    (frame) =>
      typeof frame.phase !== "string" ||
      !Number.isFinite(frame.time) ||
      !Number.isFinite(frame.top),
  );
  if (invalidFrame >= 0) {
    throw new Error(`Invalid frame diagnostics at index ${invalidFrame}`);
  }
  const inputEndFrameIndex = frames.findIndex((frame) => frame.phase === inputEndPhase);
  if (inputEndFrameIndex < 0) {
    throw new Error(`Missing input end marker: ${inputEndPhase}`);
  }
  const inputEndFrame = frames[inputEndFrameIndex]!;
  const postFrames = frames.slice(inputEndFrameIndex);
  if (postFrames.length < 12) {
    throw new Error(`Insufficient post-input samples: ${postFrames.length}`);
  }
  if (!postFrames.slice(-12).every((frame) => Math.abs(frame.top - settledTop) < 0.5)) {
    throw new Error("Post-input frames did not settle");
  }
  const postDeltas = postFrames.slice(1).map((frame, index) => frame.top - postFrames[index]!.top);
  const timeDeltas = postFrames
    .slice(1)
    .map((frame, index) => frame.time - postFrames[index]!.time);
  if (!timeDeltas.every((delta) => delta >= 0)) {
    throw new Error(`Frame time moved backwards: ${JSON.stringify(timeDeltas)}`);
  }
  const blockDurations = timeDeltas
    .map((_, index, all) => {
      if (index % 4 !== 0) return null;
      return all.slice(index, index + 4).reduce((total, value) => total + value, 0);
    })
    .filter((value): value is number => value !== null);
  let blockMax: number[] | null = null;
  let blockDisplacements: number[] | null = null;
  if (input === "touch") {
    if (!postDeltas.every((delta) => delta >= -0.5)) {
      throw new Error(`Post-release scroll moved backwards: ${JSON.stringify(postDeltas)}`);
    }
    if (!postDeltas.some((delta) => delta > 0.5)) {
      throw new Error(`No observed post-release inertia: ${JSON.stringify(postDeltas)}`);
    }
    const blocks: number[] = [];
    const displacements: number[] = [];
    for (let index = 0; index < postDeltas.length; index += 4) {
      const slice = postDeltas.slice(index, index + 4);
      blocks.push(Math.max(...slice, 0));
      displacements.push(slice.reduce((total, value) => total + value, 0));
    }
    if (
      options.requireMonotonicDecay !== false &&
      !blocks.every((value, index) => index === 0 || value <= blocks[index - 1]! + 1)
    ) {
      throw new Error(
        `Post-release inertia did not decay monotonically: ${JSON.stringify(postDeltas)}`,
      );
    }
    blockMax = blocks;
    blockDisplacements = displacements;
  }
  return {
    inputEndFrameIndex,
    inputEndTime: inputEndFrame.time,
    inputEndTop: inputEndFrame.top,
    postFrames,
    postDeltas,
    timeDeltas,
    maxFrameGapMs: timeDeltas.length > 0 ? Math.max(...timeDeltas) : 0,
    blockMax,
    blockDurations: blockDurations.length > 0 ? blockDurations : null,
    blockDisplacements,
  };
}
