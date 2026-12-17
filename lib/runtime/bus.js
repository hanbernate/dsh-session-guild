/**
 * In-process event bus between the agent's `guild_report` and the
 * receiver's event-stream subscribers.
 *
 * It carries no durable state: a report is durable in the agent Session's
 * own `guild.report` block, and an publisher that was disconnected reconciles
 * from the status route. A bus with no subscriber is therefore harmless.
 * @module dsh-session-guild/lib/runtime/bus
 */

/**
 * @returns {{
 *   publish: (event: object) => void,
 *   subscribe: (listener: (event: object) => void) => (() => void),
 *   size: () => number,
 * }}
 */
function createEventBus() {
  const listeners = new Set()
  return {
    publish(event) {
      for (const listener of [...listeners]) {
        try {
          listener(event)
        } catch {
          // One broken SSE subscriber must not affect the report or others.
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    size() {
      return listeners.size
    },
  }
}

export const bus = Object.freeze({ createEventBus })
