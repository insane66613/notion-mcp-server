import { AsyncLocalStorage } from "node:async_hooks";

export const ADMISSION_HARD_CEILING_MS = 16_000;
export const ADMISSION_COMMIT_RESERVE_MS = 2_500;

type AdmissionContext = {
  deadlineAt: number;
  signal: AbortSignal;
  disarmed: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};

const active = new AsyncLocalStorage<AdmissionContext>();

function deadlineError(): Error & { code: string } {
  return Object.assign(new Error("Protected Dashboard admission deadline exceeded."), {
    code: "idempotency_admission_deadline_exceeded",
  });
}

function budgetMs(): number {
  const raw = Number(process.env.NOTION_MCP_ADMISSION_LOCK_BUDGET_MS);
  return Number.isInteger(raw) && raw > 0
    ? Math.min(ADMISSION_HARD_CEILING_MS, raw)
    : ADMISSION_HARD_CEILING_MS;
}

export function currentAdmission(): AdmissionContext | undefined {
  return active.getStore();
}
export function assertAdmissionActive(deadlineAt = currentAdmission()?.deadlineAt ?? 0, reserve = 0): void {
  const context = currentAdmission();
  // Only the admission step is bounded. Once its durable reservation is
  // accepted, the provider write uses its own request/write budgets.
  if (context?.disarmed) return;
  if ((context?.signal.aborted ?? false) ||
      (deadlineAt > 0 && Date.now() + reserve >= deadlineAt)) {
    throw deadlineError();
  }
}

export async function awaitAdmission<T>(promise: Promise<T>): Promise<T> {
  const context = currentAdmission();
  if (!context || context.disarmed) return promise;
  assertAdmissionActive();
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      if (context.signal.aborted) return reject(deadlineError());
      const abort = () => reject(deadlineError());
      context.signal.addEventListener("abort", abort, { once: true });
      void promise.finally(() => context.signal.removeEventListener("abort", abort)).catch(() => {});
    }),
  ]);
}

export function completeAdmissionWindow(): void {
  const context = currentAdmission();
  if (!context || context.disarmed) return;
  assertAdmissionActive(context.deadlineAt);
  context.disarmed = true;
  if (context.timer) clearTimeout(context.timer);
}

export async function withBoundedAdmission<T>(action: () => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const deadlineAt = Date.now() + budgetMs();
  const context: AdmissionContext = {
    deadlineAt, signal: controller.signal, disarmed: false, timer: null,
  };
  context.timer = setTimeout(() => controller.abort(deadlineError()),
    Math.max(1, deadlineAt - Date.now()));
  try {
    return await active.run(context, () => awaitAdmission(Promise.resolve().then(action)));
  } finally {
    if (context.timer) clearTimeout(context.timer);
    controller.abort(deadlineError());
  }
}
