import { setTimeout as sleep } from "node:timers/promises";

// probe が null 以外を返すまで繰り返す。probe が投げても、期限までは「まだ」と見て続ける。
// 殻を立ち上げた直後は、画面の中の eval が殻の 10 秒の待ちを超えて失敗することがあり（L-048）、
// その 1 回で止めると、段に与えた待ちを使い切らないうちに落ちるため。
// 失敗と決める確かめは、期限を過ぎてから始めたものにする。遅い確かめが期限をまたいでも、
// 期限の時点の様子を見てから決めるため（負荷が高いと、期限の前の確かめが 1 回で終わることがある。T-348）
export async function waitFor<T>(
  label: string,
  timeoutMs: number,
  probe: () => Promise<T | null>,
  pollMs = 250,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: string | null = null;
  for (;;) {
    const expired = Date.now() >= deadline;
    try {
      const value = await probe();
      if (value !== null) return value;
      lastError = null;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (expired) break;
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
  const cause = lastError === null ? "" : `。最後の失敗: ${lastError}`;
  throw new Error(`${label}（${timeoutMs / 1000} 秒待った）${cause}`);
}
