// The agents that run between two questions, so that a reply does not start one again.

/** Agents between turns, each kept for a while in case the reader asks on. */
export interface IdleAgents {
  /** Keeps an agent until it is taken, `ms` pass or too many others come; then `end` is called. */
  keep(agent: object, end: () => void): void;
  take(agent: object): void;
}

export const createIdleAgents = ({ most = 3, ms = 5 * 60_000 } = {}): IdleAgents => {
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: agents between turns, the longest idle first; bounded by `most` and `ms`
  const idle = new Map<object, { end: () => void; timer: NodeJS.Timeout }>();
  const take = (agent: object): void => {
    clearTimeout(idle.get(agent)?.timer);
    idle.delete(agent);
  };
  const drop = (agent: object): void => {
    const end = idle.get(agent)?.end;
    take(agent);
    end?.();
  };
  return {
    keep: (agent, end) => {
      const timer = setTimeout(() => drop(agent), ms);
      timer.unref();
      idle.set(agent, { end, timer });
      for (const oldest of [...idle.keys()].slice(0, Math.max(0, idle.size - most))) drop(oldest);
    },
    take,
  };
};
