// npm test uses saved schedules without starting TLC. test:model:replay
// supplies newly discovered schedules and must never silently fall back.
import { scenarios } from "./scenarios.mjs";
export function replaySteps(name: keyof typeof scenarios) {
  const raw = process.env.ADAPTER_K8S_MODEL_TRACES;
  const actions: unknown = raw === undefined ? scenarios[name].steps : JSON.parse(raw)[name];
  if (!Array.isArray(actions) || !actions.length || !actions.every((a) => typeof a === "string"))
    throw new Error("Missing or invalid counterexample for " + name);
  const pending: string[] = [...actions];
  return {
    peek: () => pending[0],
    take(expected: string) {
      const action = pending.shift();
      if (action !== expected)
        throw new Error(
          `${name}: expected ${expected}, received ${action} in ${actions.join(" → ")}`,
        );
    },
    done() {
      if (pending.length) throw new Error(name + " has unreplayed steps: " + pending.join(", "));
    },
  };
}
